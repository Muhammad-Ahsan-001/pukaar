-- P2-command: Command Centre insights, Command Advisor actions (merge / unmerge / reassign / broadcast targets),
-- hotspots and unit options. Owner: P2-command. Spec §8; docs/CONTRACT-PUKAAR.md §3 (RLS on every new table,
-- RPCs revoke-then-grant, search_path pinned), §8 (safety logic is code, not AI). Idempotent.
--   table   command_merges                 reversible duplicate merges (from -> merged_into), command-readable
--   rpc     command_insights()             duplicates (same category within 300 m), delayed responses (no ack 60 s /
--                                          no start 10 min), shortages, conflict flags (command_flags when P2-coord's
--                                          table exists, otherwise computed here), units for the map, active merges
--   rpc     command_unit_options(cluster)  next units for "Reassign" (approved, on shift, not yet on the incident)
--   rpc     command_merge / command_unmerge / command_reassign   one-click advisor actions, traced (command_advisor)
--   rpc     command_hotspots(days)         density of real reports (~400 m buckets), "patterns, not predictions"
--   rpc     command_broadcast_targets(...) service role only: citizens seen within N km in the last 48 h
-- New enum values are compared as text only (contract §3 enum literal rule).

-- ================================================================ table: command_merges
create table if not exists public.command_merges (
  id                uuid primary key default gen_random_uuid(),
  from_cluster_id   uuid not null references public.clusters (id) on delete cascade,
  merged_into       uuid not null references public.clusters (id) on delete cascade,
  prev_duplicate_of uuid,
  note              text check (note is null or length(note) <= 300),
  created_by        uuid references public.profiles (id) on delete set null,
  created_at        timestamptz not null default now(),
  undone_at         timestamptz,
  undone_by         uuid references public.profiles (id) on delete set null,
  constraint command_merges_not_self check (from_cluster_id <> merged_into)
);
create unique index if not exists command_merges_active_from_key
  on public.command_merges (from_cluster_id) where undone_at is null;
create index if not exists command_merges_into_idx on public.command_merges (merged_into);
create index if not exists command_merges_created_idx on public.command_merges (created_at desc);

alter table public.command_merges enable row level security;
drop policy if exists command_merges_select on public.command_merges;
create policy command_merges_select on public.command_merges
  for select to authenticated using (public.is_command());
revoke all on public.command_merges from anon, authenticated;
grant select on public.command_merges to authenticated;
grant all on public.command_merges to service_role;

-- ================================================================ helpers
create or replace function public.p2c_assert_command()
returns uuid
language plpgsql stable security definer
set search_path = public, extensions
as $$
begin
  if coalesce(auth.jwt() ->> 'role', '') = 'service_role' then
    return null;
  end if;
  if auth.uid() is null or not public.is_command() then
    raise exception 'forbidden';
  end if;
  return auth.uid();
end
$$;

-- which unit types an incident category needs (mirror of the dispatch playbook order; code, not AI)
create or replace function public.p2c_needed_types(p_category text)
returns text[]
language sql immutable
set search_path = public, extensions
as $$
  select case p_category
    when 'accident' then array['rescue_1122', 'hospital']
    when 'fire'     then array['fire', 'rescue_1122']
    when 'flood'    then array['rescue_1122']
    when 'hazard'   then array['rescue_1122']
    when 'health'   then array['hospital', 'rescue_1122']
    when 'safety'   then array['police']
    else array[]::text[]
  end;
$$;

-- ================================================================ rpc: command_insights
create or replace function public.command_insights()
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_dups      jsonb := '[]'::jsonb;
  v_delayed   jsonb := '[]'::jsonb;
  v_uncovered jsonb := '[]'::jsonb;
  v_capacity  jsonb := '[]'::jsonb;
  v_supply    jsonb := '[]'::jsonb;
  v_conf      jsonb := '[]'::jsonb;
  v_flags     jsonb := '[]'::jsonb;
  v_units     jsonb := '[]'::jsonb;
  v_merged    jsonb := '[]'::jsonb;
  v_src       text := 'computed';
begin
  perform public.p2c_assert_command();

  -- duplicates: unresolved incidents of the same category within 300 m (last 24 h), not already merged
  with act as (
    select c.* from public.clusters c
    where c.status <> 'resolved'
      and c.created_at > now() - interval '24 hours'
      and not exists (select 1 from public.command_merges m where m.from_cluster_id = c.id and m.undone_at is null)
  )
  select coalesce(jsonb_agg(to_jsonb(d) order by d.distance_m), '[]'::jsonb) into v_dups
  from (
    select
      case when a.reporter_count > b.reporter_count or (a.reporter_count = b.reporter_count and a.created_at <= b.created_at)
           then a.id else b.id end as keep_id,
      case when a.reporter_count > b.reporter_count or (a.reporter_count = b.reporter_count and a.created_at <= b.created_at)
           then b.id else a.id end as merge_id,
      a.category::text as category,
      round(extensions.st_distance(a.centroid, b.centroid))::int as distance_m,
      a.id as a_id, a.title_en as a_title_en, a.title_ur as a_title_ur, a.report_count as a_reports,
      a.created_at as a_created_at,
      extensions.st_y(a.centroid::extensions.geometry) as a_lat, extensions.st_x(a.centroid::extensions.geometry) as a_lng,
      b.id as b_id, b.title_en as b_title_en, b.title_ur as b_title_ur, b.report_count as b_reports,
      b.created_at as b_created_at,
      extensions.st_y(b.centroid::extensions.geometry) as b_lat, extensions.st_x(b.centroid::extensions.geometry) as b_lng,
      (a.possible_duplicate_of = b.id or b.possible_duplicate_of = a.id) as flagged_by_verification
    from act a
    join act b on b.category = a.category and a.id < b.id
      and a.is_private = b.is_private
      and extensions.st_dwithin(a.centroid, b.centroid, 300)
    limit 30
  ) d;

  -- delayed responses: no acknowledgement within 60 s, or acknowledged but not started within 10 min
  select coalesce(jsonb_agg(to_jsonb(x) order by x.waited_s desc), '[]'::jsonb) into v_delayed
  from (
    select
      case when x.acknowledged_at is null and x.status = 'alerted' then 'no_ack' else 'no_start' end as kind,
      x.id as assignment_id, x.cluster_id, x.org_id, o.name as org_name, o.org_type::text as org_type,
      x.escalation_level, x.escalated_at, x.alerted_at, x.acknowledged_at,
      greatest(0, extract(epoch from (now() - coalesce(x.acknowledged_at, x.claimed_at, x.alerted_at))))::int as waited_s,
      c.category::text as category, c.urgency::text as urgency, c.title_en, c.title_ur, c.is_private,
      extensions.st_y(c.centroid::extensions.geometry) as lat, extensions.st_x(c.centroid::extensions.geometry) as lng
    from public.assignments x
    join public.clusters c on c.id = x.cluster_id
    join public.organizations o on o.id = x.org_id
    where c.status <> 'resolved' and x.status <> 'resolved'
      and x.declined_at is null
      and x.alerted_at > now() - interval '24 hours'
      and (
        (x.status = 'alerted' and x.acknowledged_at is null and x.alerted_at < now() - interval '60 seconds')
        or (x.in_progress_at is null and x.status in ('alerted', 'claimed')
            and (x.acknowledged_at is not null or x.status = 'claimed')
            and coalesce(x.acknowledged_at, x.claimed_at) < now() - interval '10 minutes')
      )
    limit 40
  ) x;

  -- shortage 1: urgent incidents (last 24 h) with no unit still on them (none alerted, or every unit declined)
  select coalesce(jsonb_agg(to_jsonb(u) order by u.created_at desc), '[]'::jsonb) into v_uncovered
  from (
    select c.id as cluster_id, c.category::text as category, c.urgency::text as urgency, c.title_en, c.title_ur,
           c.created_at, c.is_private,
           extensions.st_y(c.centroid::extensions.geometry) as lat, extensions.st_x(c.centroid::extensions.geometry) as lng,
           (select count(*) from public.assignments x where x.cluster_id = c.id)::int as declined_units
    from public.clusters c
    where c.status <> 'resolved'
      and c.created_at > now() - interval '24 hours'
      and c.created_at < now() - interval '2 minutes'
      and c.urgency::text in ('high', 'critical')
      and cardinality(public.p2c_needed_types(c.category::text)) > 0
      and not exists (select 1 from public.command_merges m where m.from_cluster_id = c.id and m.undone_at is null)
      and not exists (select 1 from public.assignments x where x.cluster_id = c.id and x.declined_at is null)
    limit 20
  ) u;

  -- shortage 2: free units per type vs live incidents that need that type
  with types(t) as (values ('rescue_1122'), ('fire'), ('police'), ('hospital')),
  orgs as (
    select o.id, o.org_type::text as t, o.available
    from public.organizations o
    where o.approved and (o.expires_at is null or o.expires_at > now())
  ),
  busy as (
    select distinct x.org_id
    from public.assignments x join public.clusters c on c.id = x.cluster_id
    where c.status <> 'resolved' and x.status in ('claimed', 'in_progress')
  ),
  demand as (
    select nt as t, count(*)::int as n
    from public.clusters c, unnest(public.p2c_needed_types(c.category::text)) nt
    where c.status <> 'resolved' and c.created_at > now() - interval '24 hours'
    group by nt
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'org_type', types.t,
           'total', (select count(*) from orgs where orgs.t = types.t),
           'on_shift', (select count(*) from orgs where orgs.t = types.t and orgs.available),
           'busy', (select count(*) from orgs join busy on busy.org_id = orgs.id where orgs.t = types.t),
           'free', (select count(*) from orgs where orgs.t = types.t and orgs.available
                      and not exists (select 1 from busy where busy.org_id = orgs.id)),
           'live_incidents', coalesce((select n from demand where demand.t = types.t), 0))), '[]'::jsonb)
    into v_capacity
  from types;

  -- shortage 3: module supply gaps when those modules exist (Mil Gayi no-stock clusters, Qatra requests waiting)
  begin
    if to_regclass('public.medicine_requests') is not null then
      execute $q$
        select coalesce(jsonb_agg(jsonb_build_object('kind', 'medicine', 'label', m.medicine_name, 'count', m.n,
                                                    'last_at', m.last_at)), '[]'::jsonb)
        from (select lower(btrim(medicine_name)) as medicine_name, count(*)::int as n, max(created_at) as last_at
              from public.medicine_requests
              where created_at > now() - interval '24 hours' and status in ('no_stock', 'widened', 'open')
              group by 1 having count(*) >= 2 order by 2 desc limit 5) m
      $q$ into v_supply;
    end if;
    if to_regclass('public.blood_requests') is not null then
      execute $q$
        select $1 || coalesce(jsonb_agg(jsonb_build_object('kind', 'blood', 'label', b.blood_group, 'count', b.n,
                                                          'last_at', b.last_at)), '[]'::jsonb)
        from (select blood_group, count(*)::int as n, max(created_at) as last_at
              from public.blood_requests
              where merged_into is null and status in ('open', 'matching')
                and created_at < now() - interval '15 minutes' and created_at > now() - interval '24 hours'
              group by 1 order by 2 desc limit 5) b
      $q$ into v_supply using v_supply;
    end if;
  exception when others then
    v_supply := coalesce(v_supply, '[]'::jsonb);
  end;

  -- conflict flags: P2-coord's command_flags when it exists, plus the computed ones below
  begin
    if to_regclass('public.command_flags') is not null then
      execute $q$
        select coalesce(jsonb_agg(jsonb_build_object('kind', f.kind, 'cluster_id', f.cluster_id, 'org_id', f.org_id,
                                                    'org_name', coalesce(o.name, (select string_agg(m.value, ', ')
                                                      from jsonb_array_elements_text(
                                                        case when jsonb_typeof(f.detail -> 'medicines') = 'array'
                                                             then f.detail -> 'medicines' else '[]'::jsonb end) m)),
                                                    'detail', to_jsonb(f.detail), 'created_at', f.created_at,
                                                    'source', 'coordination')
                                  order by f.created_at desc), '[]'::jsonb)
        from (select * from public.command_flags where resolved_at is null order by created_at desc limit 30) f
        left join public.organizations o on o.id = f.org_id
      $q$ into v_flags;
      v_src := 'command_flags';
    end if;
  exception when others then
    v_flags := '[]'::jsonb;
    v_src := 'computed';
  end;

  select coalesce(jsonb_agg(to_jsonb(k) order by k.created_at desc), '[]'::jsonb) into v_conf
  from (
    -- one unit committed to two live incidents at once
    select 'unit_double_booked' as kind, null::uuid as cluster_id, x.org_id, max(o.name) as org_name,
           jsonb_build_object('incidents', count(distinct x.cluster_id),
                              'cluster_ids', jsonb_agg(distinct x.cluster_id)) as detail,
           max(coalesce(x.in_progress_at, x.claimed_at, x.acknowledged_at, x.alerted_at)) as created_at,
           'computed' as source
    from public.assignments x
    join public.clusters c on c.id = x.cluster_id
    join public.organizations o on o.id = x.org_id
    where c.status <> 'resolved' and x.status in ('claimed', 'in_progress')
    group by x.org_id
    having count(distinct x.cluster_id) >= 2
    union all
    -- two units of the same type both took the same incident
    select 'double_claim', x.cluster_id, null::uuid, string_agg(o.name, ' + '),
           jsonb_build_object('org_type', o.org_type::text, 'units', count(*)),
           max(coalesce(x.claimed_at, x.acknowledged_at, x.alerted_at)), 'computed'
    from public.assignments x
    join public.clusters c on c.id = x.cluster_id
    join public.organizations o on o.id = x.org_id
    where c.status <> 'resolved' and (x.status in ('claimed', 'in_progress') or x.acknowledged_at is not null)
      and x.declined_at is null and x.status <> 'resolved'
    group by x.cluster_id, o.org_type
    having count(*) >= 2
    union all
    -- alerted unit is off shift
    select 'unit_off_shift', x.cluster_id, x.org_id, o.name,
           jsonb_build_object('assignment_id', x.id), x.alerted_at, 'computed'
    from public.assignments x
    join public.clusters c on c.id = x.cluster_id
    join public.organizations o on o.id = x.org_id
    where c.status <> 'resolved' and x.status = 'alerted' and x.acknowledged_at is null and x.declined_at is null
      and not o.available and x.alerted_at > now() - interval '24 hours'
    limit 30
  ) k;

  -- units on the map (permanent + live demo units), with busy flag
  select coalesce(jsonb_agg(to_jsonb(u)), '[]'::jsonb) into v_units
  from (
    select o.id, o.name, o.org_type::text as org_type, o.available, o.is_demo, o.capabilities,
           extensions.st_y(o.center::extensions.geometry) as lat, extensions.st_x(o.center::extensions.geometry) as lng,
           exists (select 1 from public.assignments x join public.clusters c on c.id = x.cluster_id
                   where x.org_id = o.id and c.status <> 'resolved' and x.status in ('claimed', 'in_progress')) as busy
    from public.organizations o
    where o.approved and (o.expires_at is null or o.expires_at > now())
      and o.org_type::text in ('rescue_1122', 'fire', 'police', 'hospital', 'blood_bank', 'pharmacy', 'water',
                               'food_bank', 'shelter', 'health_ngo')
    order by o.is_demo, o.created_at
    limit 400
  ) u;

  select coalesce(jsonb_agg(to_jsonb(m) order by m.created_at desc), '[]'::jsonb) into v_merged
  from (
    select m.id, m.from_cluster_id, m.merged_into, m.created_at, m.note,
           f.title_en as from_title_en, f.title_ur as from_title_ur, f.category::text as category,
           i.title_en as into_title_en, i.title_ur as into_title_ur
    from public.command_merges m
    join public.clusters f on f.id = m.from_cluster_id
    join public.clusters i on i.id = m.merged_into
    where m.undone_at is null and m.created_at > now() - interval '48 hours'
    limit 30
  ) m;

  return jsonb_build_object(
    'duplicates', v_dups,
    'delayed', v_delayed,
    'uncovered', v_uncovered,
    'capacity', v_capacity,
    'supply', coalesce(v_supply, '[]'::jsonb),
    'conflicts', v_flags || v_conf,
    'conflicts_source', v_src,
    'units', v_units,
    'merged', v_merged,
    'generated_at', now()
  );
end
$$;

-- ================================================================ rpc: command_unit_options
create or replace function public.command_unit_options(p_cluster uuid, p_limit int default 8)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_c   public.clusters%rowtype;
  v_cat text;
  v_out jsonb;
begin
  perform public.p2c_assert_command();
  select * into v_c from public.clusters where id = p_cluster;
  if not found then
    raise exception 'cluster_not_found';
  end if;
  v_cat := case when v_c.is_private then 'safety' else v_c.category::text end;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.rank_type, x.busy, x.distance_m), '[]'::jsonb) into v_out
  from (
    select o.id as org_id, o.name, o.org_type::text as org_type, o.is_demo, o.capabilities,
           round(extensions.st_distance(o.center, v_c.centroid))::int as distance_m,
           round(extensions.st_distance(o.center, v_c.centroid) * 1.4 / 8.33)::int as eta_s,
           coalesce(array_position(public.p2c_needed_types(v_cat), o.org_type::text), 9) as rank_type,
           exists (select 1 from public.assignments x join public.clusters c on c.id = x.cluster_id
                   where x.org_id = o.id and c.status <> 'resolved' and x.status in ('claimed', 'in_progress')) as busy
    from public.organizations o
    where o.approved and o.available
      and (o.expires_at is null or o.expires_at > now())
      and (v_cat = any (o.categories::text[]) or o.org_type::text = any (public.p2c_needed_types(v_cat)))
      and extensions.st_dwithin(o.center, v_c.centroid, 30000)
      and not exists (select 1 from public.assignments x
                      where x.cluster_id = v_c.id and x.org_id = o.id and x.declined_at is null)
    order by rank_type, busy, distance_m
    limit greatest(1, least(coalesce(p_limit, 8), 20))
  ) x;
  return v_out;
end
$$;

-- ================================================================ rpc: command_merge / command_unmerge
create or replace function public.command_merge(p_from uuid, p_into uuid, p_note text default null)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid  uuid := public.p2c_assert_command();
  v_f    public.clusters%rowtype;
  v_i    public.clusters%rowtype;
  v_dist float8;
  v_id   uuid;
  v_note text := nullif(left(btrim(coalesce(p_note, '')), 300), '');
begin
  if p_from is null or p_into is null or p_from = p_into then
    raise exception 'invalid_input';
  end if;
  -- lock both incidents in a stable order
  perform 1 from public.clusters where id in (p_from, p_into) order by id for update;
  select * into v_f from public.clusters where id = p_from;
  select * into v_i from public.clusters where id = p_into;
  if v_f.id is null or v_i.id is null then
    raise exception 'cluster_not_found';
  end if;
  if v_f.category <> v_i.category then
    return jsonb_build_object('ok', false, 'code', 'different_category');
  end if;
  if v_f.status = 'resolved' or v_i.status = 'resolved' then
    return jsonb_build_object('ok', false, 'code', 'resolved');
  end if;
  v_dist := extensions.st_distance(v_f.centroid, v_i.centroid);
  if v_dist > 1000 then
    return jsonb_build_object('ok', false, 'code', 'too_far', 'distance_m', round(v_dist));
  end if;
  if exists (select 1 from public.command_merges where from_cluster_id = p_from and undone_at is null) then
    return jsonb_build_object('ok', false, 'code', 'already_merged');
  end if;
  if exists (select 1 from public.command_merges where from_cluster_id = p_into and undone_at is null) then
    return jsonb_build_object('ok', false, 'code', 'target_merged');
  end if;

  insert into public.command_merges (from_cluster_id, merged_into, prev_duplicate_of, note, created_by)
  values (p_from, p_into, v_f.possible_duplicate_of, v_note, v_uid)
  returning id into v_id;
  -- the duplicate points at the incident it was merged into; reports, units and status stay untouched (reversible)
  update public.clusters set possible_duplicate_of = p_into where id = p_from;

  insert into public.agent_trace (cluster_id, report_id, agent, step, input_summary, output_summary, reason, status, public, data)
  values
    (p_into, v_i.primary_report_id, 'command_advisor', 'merge',
     left(format('Duplicate %s incident %s m away (%s reports)', v_f.category, round(v_dist), v_f.report_count), 500),
     'Merged a duplicate into this incident',
     left('Same category within 300 m and both unresolved: one incident, one response. Accepted by the Command Centre'
          || coalesce(' — ' || v_note, '') || '. Reversible.', 500),
     'ok', false, jsonb_build_object('merge_id', v_id, 'from_cluster_id', p_from, 'into_cluster_id', p_into,
                                     'distance_m', round(v_dist))),
    (p_from, v_f.primary_report_id, 'command_advisor', 'merge',
     left(format('Same %s incident %s m away', v_f.category, round(v_dist)), 500),
     'Merged into the other incident',
     left('Duplicate of a nearby incident; follow that incident. Accepted by the Command Centre. Reversible.', 500),
     'ok', false, jsonb_build_object('merge_id', v_id, 'from_cluster_id', p_from, 'into_cluster_id', p_into,
                                     'distance_m', round(v_dist)));

  return jsonb_build_object('ok', true, 'merge_id', v_id, 'from_cluster_id', p_from, 'merged_into', p_into,
                            'distance_m', round(v_dist));
end
$$;

create or replace function public.command_unmerge(p_merge uuid)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := public.p2c_assert_command();
  v_m   public.command_merges%rowtype;
begin
  select * into v_m from public.command_merges where id = p_merge for update;
  if not found then
    raise exception 'merge_not_found';
  end if;
  if v_m.undone_at is not null then
    return jsonb_build_object('ok', false, 'code', 'already_undone');
  end if;
  update public.command_merges set undone_at = now(), undone_by = v_uid where id = p_merge;
  update public.clusters set possible_duplicate_of = v_m.prev_duplicate_of
   where id = v_m.from_cluster_id and possible_duplicate_of is not distinct from v_m.merged_into;
  insert into public.agent_trace (cluster_id, agent, step, input_summary, output_summary, reason, status, public, data)
  values (v_m.from_cluster_id, 'command_advisor', 'unmerge', 'Merge undone by the Command Centre',
          'Incident is separate again', 'Command Centre reversed the merge.', 'ok', false,
          jsonb_build_object('merge_id', p_merge, 'into_cluster_id', v_m.merged_into));
  return jsonb_build_object('ok', true, 'merge_id', p_merge, 'from_cluster_id', v_m.from_cluster_id);
end
$$;

-- ================================================================ rpc: command_reassign
-- Alerted (not yet acknowledged) unit: it is released (declined_at + escalated_at, so the escalation timer does not
-- escalate it again) and the chosen unit is alerted. A unit that already acknowledged keeps the job; the chosen
-- unit is added as backup. Never cancels a unit that is on the way.
create or replace function public.command_reassign(p_assignment uuid, p_to_org uuid, p_note text default null)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid    uuid := public.p2c_assert_command();
  v_t0     timestamptz := clock_timestamp();
  v_a      public.assignments%rowtype;
  v_c      public.clusters%rowtype;
  v_from   text;
  v_to     public.organizations%rowtype;
  v_dist   float8;
  v_eta    int;
  v_new    uuid;
  v_mode   text;
  v_note   text := nullif(left(btrim(coalesce(p_note, '')), 200), '');
begin
  if p_assignment is null or p_to_org is null then
    raise exception 'invalid_input';
  end if;
  select * into v_a from public.assignments where id = p_assignment;
  if not found then
    raise exception 'assignment_not_found';
  end if;
  select * into v_c from public.clusters where id = v_a.cluster_id for update;
  select * into v_a from public.assignments where id = p_assignment for update;
  if v_c.status = 'resolved' or v_a.status = 'resolved' then
    return jsonb_build_object('ok', false, 'code', 'resolved');
  end if;
  select * into v_to from public.organizations where id = p_to_org;
  if not found or not v_to.approved or (v_to.expires_at is not null and v_to.expires_at <= now()) then
    return jsonb_build_object('ok', false, 'code', 'unit_unavailable');
  end if;
  if v_to.id = v_a.org_id
     or exists (select 1 from public.assignments x where x.cluster_id = v_c.id and x.org_id = v_to.id and x.declined_at is null) then
    return jsonb_build_object('ok', false, 'code', 'already_on_incident');
  end if;
  select name into v_from from public.organizations where id = v_a.org_id;
  v_from := coalesce(v_from, 'Responder');
  v_dist := extensions.st_distance(v_to.center, v_c.centroid);
  v_eta := case when v_dist > 0 then round(v_dist * 1.4 / 8.33)::int end;
  v_mode := case when v_a.status = 'alerted' and v_a.acknowledged_at is null then 'moved' else 'backup' end;

  -- a unit that declined earlier can be alerted again: reopen its row instead of inserting a duplicate
  update public.assignments
     set status = 'alerted', alerted_at = now(), declined_at = null, decline_reason = null, acknowledged_at = null,
         escalated_at = null, escalated_from = v_a.id, escalation_level = coalesce(v_a.escalation_level, 0),
         distance_m = v_dist, eta_s = v_eta, eta_source = 'straight_line',
         reason_en = left(format('Reassigned by Command Centre from %s.', v_from), 500),
         reason_ur = left(format('کمانڈ سینٹر نے %s سے منتقل کیا۔', v_from), 500)
   where cluster_id = v_c.id and org_id = v_to.id and status <> 'resolved'
  returning id into v_new;
  if v_new is null then
    insert into public.assignments (cluster_id, report_id, org_id, status, distance_m, note, escalation_level,
                                    escalated_from, eta_s, eta_source, reason_en, reason_ur)
    values (v_c.id, coalesce(v_a.report_id, v_c.primary_report_id), v_to.id, 'alerted', v_dist,
            left('Reassigned by Command Centre from ' || v_from || coalesce(' — ' || v_note, ''), 1000),
            coalesce(v_a.escalation_level, 0), v_a.id, v_eta, 'straight_line',
            left(format('Reassigned by Command Centre: %s (%s km away by straight line).', v_from,
                        round((v_dist / 1000.0)::numeric, 1)), 500),
            left(format('کمانڈ سینٹر نے منتقل کیا: %s سے (%s کلومیٹر)۔', v_from, round((v_dist / 1000.0)::numeric, 1)), 500))
    on conflict (cluster_id, org_id) do nothing
    returning id into v_new;
  end if;
  if v_new is null then
    return jsonb_build_object('ok', false, 'code', 'already_on_incident');
  end if;

  if v_mode = 'moved' then
    update public.assignments
       set declined_at = coalesce(declined_at, now()), decline_reason = coalesce(decline_reason, 'other'),
           escalated_at = coalesce(escalated_at, now()),
           note = left(coalesce(note || ' · ', '') || 'Reassigned by Command Centre', 1000)
     where id = v_a.id;
  end if;

  insert into public.agent_trace (cluster_id, report_id, agent, step, input_summary, output_summary, reason,
                                  latency_ms, status, public, data)
  values (v_c.id, coalesce(v_a.report_id, v_c.primary_report_id), 'command_advisor', 'reassign',
          left(format('%s: %s', v_from, case when v_mode = 'moved' then 'no acknowledgement' else 'slow to start' end), 500),
          left(format('%s alerted (%s)', v_to.name, case when v_mode = 'moved' then 'reassigned' else 'backup' end), 500),
          left(case when v_mode = 'moved'
                    then 'Command Centre moved the job to another unit; the first unit is released.'
                    else 'First unit already accepted, so it keeps the job; the chosen unit is added as backup.' end
               || coalesce(' Note: ' || v_note, ''), 500),
          extract(milliseconds from clock_timestamp() - v_t0)::int, 'ok', true,
          jsonb_build_object('from_assignment_id', v_a.id, 'to_assignment_id', v_new, 'from_org_id', v_a.org_id,
                             'to_org_id', v_to.id, 'mode', v_mode, 'distance_m', round(v_dist), 'eta_s', v_eta));

  return jsonb_build_object('ok', true, 'mode', v_mode, 'cluster_id', v_c.id, 'assignment_id', v_new,
                            'to_org_id', v_to.id, 'to_org_name', v_to.name, 'to_owner_id', v_to.owner_id,
                            'category', v_c.category::text, 'urgency', v_c.urgency::text,
                            'title_en', v_c.title_en, 'title_ur', v_c.title_ur,
                            'distance_m', round(v_dist), 'eta_s', v_eta);
end
$$;

-- ================================================================ rpc: command_hotspots
-- Density of real (non-spam) reports in ~400 m buckets. Private (SOS) incidents are left out. Not a prediction.
create or replace function public.command_hotspots(p_days int default 30)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_out jsonb;
begin
  perform public.p2c_assert_command();
  select coalesce(jsonb_agg(to_jsonb(h) order by h.n desc), '[]'::jsonb) into v_out
  from (
    select round(avg(extensions.st_y(r.location::extensions.geometry))::numeric, 4)::float8 as lat,
           round(avg(extensions.st_x(r.location::extensions.geometry))::numeric, 4)::float8 as lng,
           count(*)::int as n,
           mode() within group (order by r.category::text) as top_category
    from public.reports r
    left join public.clusters c on c.id = r.cluster_id
    where not r.is_spam
      and r.created_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 30), 90)))
      and coalesce(c.is_private, false) = false
    group by floor(extensions.st_y(r.location::extensions.geometry) / 0.004),
             floor(extensions.st_x(r.location::extensions.geometry) / 0.0045)
    order by count(*) desc
    limit 400
  ) h;
  return v_out;
end
$$;

-- ================================================================ rpc: command_broadcast_targets (service role)
create or replace function public.command_broadcast_targets(p_lat float8, p_lng float8, p_radius_m float8)
returns table (user_id uuid)
language sql stable security definer
set search_path = public, extensions
as $$
  select p.id
  from public.profiles p
  where p.role::text = 'citizen'
    and p.last_location is not null
    and p.last_location_at > now() - interval '48 hours'
    and extensions.st_dwithin(p.last_location,
          extensions.st_setsrid(extensions.st_makepoint(p_lng, p_lat), 4326)::extensions.geography,
          greatest(100, least(coalesce(p_radius_m, 2000), 10000)))
  limit 5000;
$$;

-- ================================================================ grants
revoke execute on function
  public.p2c_assert_command(),
  public.p2c_needed_types(text),
  public.command_insights(),
  public.command_unit_options(uuid, int),
  public.command_merge(uuid, uuid, text),
  public.command_unmerge(uuid),
  public.command_reassign(uuid, uuid, text),
  public.command_hotspots(int),
  public.command_broadcast_targets(float8, float8, float8)
from public, anon, authenticated;

grant execute on function
  public.p2c_assert_command(),
  public.p2c_needed_types(text),
  public.command_insights(),
  public.command_unit_options(uuid, int),
  public.command_merge(uuid, uuid, text),
  public.command_unmerge(uuid),
  public.command_reassign(uuid, uuid, text),
  public.command_hotspots(int)
to authenticated, service_role;

grant execute on function public.command_broadcast_targets(float8, float8, float8) to service_role;
