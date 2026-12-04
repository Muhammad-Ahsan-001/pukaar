-- W6: responder dashboards + Command Centre, Phase 1 (docs/CONTRACT-PUKAAR.md §3.3 W6 row, §8.2, §12).
--   w6_ack_timeout_s(category, urgency)      mirror of ackTimeoutS() in _shared/dispatchRules.ts (code, never AI)
--   w6_type_rank(category, org_type)         mirror of ORG_TYPE_PREFERENCE in _shared/dispatchRules.ts
--   set_org_available(p_org, p_available)    Start / End shift: org owner, command or admin. Demo orgs (shared demo
--                                            responders with receives_all_demo_alerts, and is_demo temporary units
--                                            owned by those accounts) never go off shift, so one judge cannot stop
--                                            the alarm loop for everyone else using the same Quick Access account.
--   dashboard_stats(p_org_id)                replaced (same signature): command gets the all-org view; adds
--                                            `unacknowledged` and `escalated_today`
--   command_overview()                       Command Centre counters (command / admin / service role)
--   command_escalate(p_assignment, p_note)   Command Advisor one-click "Escalate to next unit": alerts the next eligible
--                                            unit (find_responders_v2, same org type first, then the §8.2 preference,
--                                            then distance), marks the timed-out assignment escalated (it stays active),
--                                            and writes agent_trace (agent 'command_advisor', step 'escalate' / 'no_unit')
-- Creates only functions (contract §3 ownership rule). New enum values are compared as text only. Idempotent.

-- ================================================================ code mirrors of _shared/dispatchRules.ts
-- ACK_TIMEOUT_S = { critical: 60, high: 60, medium: 300, low: 600 }, FOOD_ACK_TIMEOUT_S = 600
create or replace function public.w6_ack_timeout_s(p_category text, p_urgency text)
returns int
language sql immutable
set search_path = ''
as $$
  select case
    when p_category = 'food' then 600
    when p_urgency in ('critical', 'high') then 60
    when p_urgency = 'low' then 600
    else 300
  end;
$$;

-- ORG_TYPE_PREFERENCE (lower = preferred; 99 = not in the playbook list)
create or replace function public.w6_type_rank(p_category text, p_org_type text)
returns int
language sql immutable
set search_path = ''
as $$
  select coalesce(array_position(
    case p_category
      when 'fire'     then array['fire', 'rescue_1122']
      when 'accident' then array['rescue_1122', 'police', 'hospital']
      when 'health'   then array['rescue_1122', 'hospital', 'health_ngo']
      when 'safety'   then array['police']
      when 'flood'    then array['rescue_1122', 'water', 'shelter']
      when 'water'    then array['water']
      when 'food'     then array['food_bank', 'shelter', 'health_ngo']
      when 'hazard'   then array['rescue_1122', 'fire', 'police']
      else array[]::text[]
    end, p_org_type), 99);
$$;

-- ================================================================ set_org_available (Start / End shift)
create or replace function public.set_org_available(p_org uuid, p_available boolean)
returns json
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid  uuid := auth.uid();
  v_org  public.organizations%rowtype;
  v_keep boolean := false;
begin
  if v_uid is null then
    raise exception 'auth_required';
  end if;
  if p_org is null or p_available is null then
    raise exception 'invalid_input';
  end if;
  select * into v_org from public.organizations where id = p_org for update;
  if not found then
    raise exception 'org_not_found';
  end if;
  if not (v_org.owner_id = v_uid or public.is_command()) then
    raise exception 'forbidden';
  end if;

  if not p_available and (v_org.receives_all_demo_alerts or v_org.is_demo) then
    v_keep := true;   -- shared demo responder or temporary demo unit (owned by a shared Quick Access account):
                      -- stays routable for the other judges
  elsif v_org.available is distinct from p_available then
    update public.organizations set available = p_available where id = p_org;
  end if;

  return json_build_object(
    'org_id', p_org,
    'available', case when v_keep then v_org.available else p_available end,
    'kept_for_demo', v_keep
  );
end
$$;

-- ================================================================ dashboard_stats (replaced; same signature + keys)
-- One org (yours, or command / admin), or all of the caller's orgs (command / admin: every org).
create or replace function public.dashboard_stats(p_org_id uuid default null)
returns json
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_uid       uuid := auth.uid();
  v_cmd       boolean := public.is_command();   -- admin or command
  v_service   boolean := coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  v_all       boolean := false;
  v_orgs      uuid[];
  v_day_start timestamptz := (date_trunc('day', now() at time zone 'Asia/Karachi')) at time zone 'Asia/Karachi';
  v_result    json;
begin
  if v_uid is null and not v_service then
    raise exception 'auth_required';
  end if;

  if p_org_id is not null then
    if not (v_cmd or v_service or p_org_id = any (public.my_org_ids())) then
      raise exception 'forbidden';
    end if;
    v_orgs := array[p_org_id];
  elsif v_cmd or v_service then
    v_all := true;
  else
    v_orgs := public.my_org_ids();
  end if;

  with a as (
    select s.status, s.alerted_at, s.claimed_at, s.resolved_at, s.acknowledged_at, s.declined_at,
           s.escalation_level, c.category
    from public.assignments s
    join public.clusters c on c.id = s.cluster_id
    where v_all or s.org_id = any (v_orgs)
  )
  select json_build_object(
    'open',                 count(*) filter (where a.status = 'alerted'),
    'claimed',              count(*) filter (where a.status = 'claimed'),
    'in_progress',          count(*) filter (where a.status = 'in_progress'),
    'resolved_today',       count(*) filter (where a.status = 'resolved' and a.resolved_at >= v_day_start),
    'resolved_total',       count(*) filter (where a.status = 'resolved'),
    'total',                count(*),
    'unacknowledged',       count(*) filter (where a.status = 'alerted' and a.acknowledged_at is null
                                                  and a.declined_at is null),
    'escalated_today',      count(*) filter (where a.escalation_level > 0 and a.alerted_at >= v_day_start),
    'avg_minutes_to_claim', round((avg(extract(epoch from (a.claimed_at - a.alerted_at)) / 60.0)
                                   filter (where a.claimed_at is not null))::numeric, 1),
    'by_category',          coalesce((
                              select json_object_agg(x.category, x.n)
                              from (select a2.category, count(*) as n from a a2
                                    where a2.status <> 'resolved' group by a2.category) x
                            ), '{}'::json)
  ) into v_result
  from a;

  return v_result;
end
$$;

-- ================================================================ command_overview
create or replace function public.command_overview()
returns json
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_service   boolean := coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  v_day_start timestamptz := (date_trunc('day', now() at time zone 'Asia/Karachi')) at time zone 'Asia/Karachi';
  v_result    json;
begin
  if not (v_service or (auth.uid() is not null and public.is_command())) then
    raise exception 'forbidden';
  end if;

  with live as (
    select a.id, a.cluster_id, a.status, a.alerted_at, a.acknowledged_at, a.declined_at, a.escalated_at,
           c.category::text as category, c.urgency::text as urgency
    from public.assignments a
    join public.clusters c on c.id = a.cluster_id
    where c.status <> 'resolved'
      and a.status <> 'resolved'
      and a.alerted_at > now() - interval '7 days'
  )
  select json_build_object(
    'active_incidents',            (select count(distinct l.cluster_id) from live l),
    'unacknowledged',              (select count(*) from live l
                                     where l.status = 'alerted' and l.acknowledged_at is null and l.declined_at is null),
    'unacknowledged_over_timeout', (select count(*) from live l
                                     where l.status = 'alerted' and l.acknowledged_at is null and l.declined_at is null
                                       and l.alerted_at < now() - make_interval(secs => public.w6_ack_timeout_s(l.category, l.urgency))),
    'escalations_today',           (select count(*) from public.assignments a
                                     where a.escalation_level > 0 and a.alerted_at >= v_day_start),
    -- alerted SOS only (a Guardian session that is just listening is not an emergency); stale sessions drop off
    'sos_active',                  (select count(*) from public.sos_sessions s
                                     where s.status = 'alerted'
                                       and coalesce(s.alerted_at, s.started_at) > now() - interval '24 hours'),
    'resolved_today',              (select count(*) from public.assignments a
                                     where a.status = 'resolved' and a.resolved_at >= v_day_start),
    'generated_at',                now()
  ) into v_result;

  return v_result;
end
$$;

-- ================================================================ command_escalate (Command Advisor, one click)
-- Returns {ok, code?, cluster_id, from_org_id, to_org_id, to_org_name, to_org_type, level, assignment_id, distance_m,
-- eta_s}. Codes when nothing new was alerted: resolved | already_acknowledged | already_escalated (with the unit that
-- was alerted) | no_unit. Serialised per incident (row lock on the cluster), so two Command screens clicking at once
-- alert one unit, not two.
create or replace function public.command_escalate(p_assignment uuid, p_note text default null)
returns json
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid       uuid := auth.uid();
  v_service   boolean := coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  v_t0        timestamptz := clock_timestamp();
  v_a         public.assignments%rowtype;
  v_b         public.assignments%rowtype;
  v_c         public.clusters%rowtype;
  v_from_name text;
  v_from_type text;
  v_report    uuid;
  v_level     int;
  v_age_s     int;
  v_lat       float8;
  v_lng       float8;
  v_cat       public.report_category;
  v_cands     jsonb := '[]'::jsonb;
  v_next      jsonb;
  v_new_id    uuid;
  v_dist      float8;
  v_eta       int;
  v_note      text := nullif(left(btrim(coalesce(p_note, '')), 200), '');
begin
  if not (v_service or (v_uid is not null and public.is_command())) then
    raise exception 'forbidden';
  end if;
  if p_assignment is null then
    raise exception 'invalid_input';
  end if;

  select * into v_a from public.assignments where id = p_assignment;
  if not found then
    raise exception 'assignment_not_found';
  end if;
  -- lock the incident first (one escalation at a time per incident), then re-read the assignment. The row lock also
  -- makes the automatic escalation (assignment-action `tick`, which claims escalated_at only while it is null) wait,
  -- so one timed-out unit is escalated once: by the Command Centre or by the timer, never both.
  select * into v_c from public.clusters where id = v_a.cluster_id for update;
  select * into v_a from public.assignments where id = p_assignment for update;
  -- already escalated (by the timer, a decline or another Command screen): report what happened, do not chain
  if v_a.escalated_at is not null then
    select x.* into v_b from public.assignments x
     where x.escalated_from = v_a.id
     order by x.alerted_at desc
     limit 1;
    return json_build_object(
      'ok', false, 'code', 'already_escalated', 'cluster_id', v_c.id, 'from_org_id', v_a.org_id,
      'to_org_id', v_b.org_id,
      'to_org_name', (select o.name from public.organizations o where o.id = v_b.org_id),
      'to_org_type', (select o.org_type::text from public.organizations o where o.id = v_b.org_id),
      'level', coalesce(v_b.escalation_level, v_a.escalation_level + 1),
      'assignment_id', v_b.id);
  end if;

  select o.name, o.org_type::text into v_from_name, v_from_type from public.organizations o where o.id = v_a.org_id;
  v_from_name := coalesce(v_from_name, 'Responder');
  v_report := coalesce(v_a.report_id, v_c.primary_report_id);
  v_age_s := greatest(0, extract(epoch from (now() - v_a.alerted_at))::int);

  if v_c.status = 'resolved' or v_a.status = 'resolved' then
    return json_build_object('ok', false, 'code', 'resolved', 'cluster_id', v_c.id, 'from_org_id', v_a.org_id);
  end if;
  -- this unit, or another unit of the same type, already took it: nothing to escalate
  if v_a.acknowledged_at is not null or v_a.status in ('claimed', 'in_progress')
     or exists (select 1 from public.assignments x
                join public.organizations xo on xo.id = x.org_id
                where x.cluster_id = v_c.id and x.id <> v_a.id
                  and xo.org_type::text = v_from_type
                  and (x.acknowledged_at is not null or x.status in ('claimed', 'in_progress', 'resolved'))) then
    return json_build_object('ok', false, 'code', 'already_acknowledged', 'cluster_id', v_c.id, 'from_org_id', v_a.org_id);
  end if;

  -- level of this escalation chain (same rule as escalateAssignment in _shared/agents/dispatch.ts: from.level + 1), so
  -- the three units of one accident each have their own chain up to MAX_ESCALATION_LEVEL
  v_level := coalesce(v_a.escalation_level, 0) + 1;
  v_lat := extensions.st_y(v_c.centroid::extensions.geometry);
  v_lng := extensions.st_x(v_c.centroid::extensions.geometry);
  v_cat := case when v_c.is_private then 'safety'::public.report_category else v_c.category end;

  if v_level <= 3 and v_lat is not null and v_lng is not null then
    if to_regprocedure('public.find_responders_v2(double precision,double precision,public.report_category,integer,boolean,text)') is not null then
      select coalesce(jsonb_agg(to_jsonb(x) order by x.rn), '[]'::jsonb) into v_cands
      from (
        select row_number() over (order by (f.org_type::text = v_from_type) desc,
                                           public.w6_type_rank(v_cat::text, f.org_type::text) asc,
                                           f.via_demo_broadcast asc, f.distance_m asc) as rn,
               f.org_id, f.org_name as name, f.org_type::text as org_type,
               round(f.distance_m)::int as distance_m, f.via_demo_broadcast
        from public.find_responders_v2(v_lat, v_lng, v_cat, 20, coalesce(v_c.is_demo, false), null) f
        where not exists (select 1 from public.assignments x where x.cluster_id = v_c.id and x.org_id = f.org_id)
        order by rn
        limit 6
      ) x;
    else
      -- find_responders_v2 not deployed yet: same geographic rule inline (approved, on shift, not expired, category,
      -- service area covers the point)
      select coalesce(jsonb_agg(to_jsonb(x) order by x.rn), '[]'::jsonb) into v_cands
      from (
        select row_number() over (order by (o.org_type::text = v_from_type) desc,
                                           public.w6_type_rank(v_cat::text, o.org_type::text) asc,
                                           extensions.st_distance(o.center, v_c.centroid) asc) as rn,
               o.id as org_id, o.name, o.org_type::text as org_type,
               round(extensions.st_distance(o.center, v_c.centroid))::int as distance_m, false as via_demo_broadcast
        from public.organizations o
        where o.approved
          and o.available
          and (o.expires_at is null or o.expires_at > now())
          and v_cat = any (o.categories)
          and extensions.st_covers(o.service_area, v_c.centroid)
          and not exists (select 1 from public.assignments x where x.cluster_id = v_c.id and x.org_id = o.id)
        order by rn
        limit 6
      ) x;
    end if;
  end if;

  v_next := v_cands -> 0;
  if v_next is null then
    insert into public.agent_trace (cluster_id, report_id, agent, step, input_summary, output_summary, reason,
                                    latency_ms, status, public, data)
    values (v_c.id, v_report, 'command_advisor', 'no_unit',
            left(format('%s: no acknowledgement for %s s', v_from_name, v_age_s), 500),
            left(format('No other unit available after %s', v_from_name), 500),
            case when v_level > 3 then 'Maximum escalation level (3) reached.'
                 when v_lat is null then 'Incident has no location.'
                 else 'No other approved, on-shift unit covers this point.' end,
            extract(milliseconds from clock_timestamp() - v_t0)::int, 'skipped', false,
            jsonb_build_object('from_assignment_id', v_a.id, 'from_org_id', v_a.org_id, 'level', v_level));
    return json_build_object('ok', false, 'code', 'no_unit', 'cluster_id', v_c.id, 'from_org_id', v_a.org_id,
                             'level', v_level);
  end if;

  v_dist := (v_next ->> 'distance_m')::float8;
  v_eta := case when v_dist is null or v_dist <= 0 then null else round(v_dist * 1.4 / 8.33)::int end;

  insert into public.assignments (cluster_id, report_id, org_id, status, distance_m, note, escalation_level,
                                  escalated_from, eta_s, eta_source, reason_en, reason_ur, via_demo_broadcast)
  values (
    v_c.id, v_report, (v_next ->> 'org_id')::uuid, 'alerted', v_dist,
    left('Escalated by Command Centre from ' || v_from_name || coalesce(' — ' || v_note, ''), 1000),
    v_level, v_a.id, v_eta, 'straight_line',
    left(format('Escalated by Command Centre: %s did not acknowledge in %s s. Nearest available unit not yet alerted (%s km).',
                v_from_name, v_age_s, round((coalesce(v_dist, 0) / 1000.0)::numeric, 1)), 500),
    left(format('کمانڈ سینٹر نے آگے بھیجا: %s نے %s سیکنڈ میں جواب نہیں دیا۔ قریب ترین دستیاب یونٹ (%s کلومیٹر)۔',
                v_from_name, v_age_s, round((coalesce(v_dist, 0) / 1000.0)::numeric, 1)), 500),
    coalesce((v_next ->> 'via_demo_broadcast')::boolean, false)
  )
  on conflict (cluster_id, org_id) do nothing
  returning id into v_new_id;

  if v_new_id is null then
    -- raced with another escalation that alerted the same unit
    return json_build_object('ok', false, 'code', 'already_acknowledged', 'cluster_id', v_c.id, 'from_org_id', v_a.org_id);
  end if;

  -- the timed-out assignment stays active (the first unit can still acknowledge)
  update public.assignments set escalated_at = coalesce(escalated_at, now()) where id = v_a.id;

  insert into public.agent_trace (cluster_id, report_id, agent, step, input_summary, output_summary, reason,
                                  latency_ms, status, public, data)
  values (
    v_c.id, v_report, 'command_advisor', 'escalate',
    left(format('%s: no acknowledgement for %s s', v_from_name, v_age_s), 500),
    left(format('%s alerted (level %s)', v_next ->> 'name', v_level), 500),
    left('Next-best action accepted by the Command Centre: alert the nearest available unit not yet alerted '
         || '(same type first, then the playbook order, then distance). The first unit stays alerted.', 500),
    extract(milliseconds from clock_timestamp() - v_t0)::int, 'ok', true,
    jsonb_build_object(
      'from_assignment_id', v_a.id, 'to_assignment_id', v_new_id,
      'from_org_id', v_a.org_id, 'to_org_id', (v_next ->> 'org_id')::uuid, 'level', v_level,
      'candidates', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'org_id', c -> 'org_id', 'name', c -> 'name', 'org_type', c -> 'org_type',
                 'distance_m', c -> 'distance_m',
                 'eta_s', case when (c ->> 'distance_m')::float8 > 0
                               then round((c ->> 'distance_m')::float8 * 1.4 / 8.33)::int end,
                 'chosen', (c ->> 'org_id') = (v_next ->> 'org_id'),
                 'why_en', case when (c ->> 'org_id') = (v_next ->> 'org_id')
                                then 'Nearest available unit not yet alerted' else 'Further away or other type' end,
                 'why_ur', case when (c ->> 'org_id') = (v_next ->> 'org_id')
                                then 'قریب ترین دستیاب یونٹ جسے ابھی اطلاع نہیں ملی' else 'زیادہ دور یا دوسری قسم' end)), '[]'::jsonb)
        from jsonb_array_elements(v_cands) as e(c))
    )
  );

  return json_build_object(
    'ok', true,
    'cluster_id', v_c.id,
    'from_org_id', v_a.org_id,
    'to_org_id', (v_next ->> 'org_id')::uuid,
    'to_org_name', v_next ->> 'name',
    'to_org_type', v_next ->> 'org_type',
    'level', v_level,
    'assignment_id', v_new_id,
    'distance_m', v_dist,
    'eta_s', v_eta
  );
end
$$;

-- ================================================================ grants
revoke execute on function
  public.w6_ack_timeout_s(text, text),
  public.w6_type_rank(text, text),
  public.set_org_available(uuid, boolean),
  public.dashboard_stats(uuid),
  public.command_overview(),
  public.command_escalate(uuid, text)
from public, anon, authenticated;

grant execute on function
  public.set_org_available(uuid, boolean),
  public.dashboard_stats(uuid),
  public.command_overview(),
  public.command_escalate(uuid, text)
to authenticated;

grant execute on function
  public.w6_ack_timeout_s(text, text),
  public.w6_type_rank(text, text),
  public.set_org_available(uuid, boolean),
  public.dashboard_stats(uuid),
  public.command_overview(),
  public.command_escalate(uuid, text)
to service_role;

notify pgrst, 'reload schema';
