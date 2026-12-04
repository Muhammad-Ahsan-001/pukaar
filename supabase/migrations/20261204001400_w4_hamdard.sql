-- Pukaar W4 — Hamdard server, agents, dispatch (docs/CONTRACT-PUKAAR.md §3.3, §5, §8.2).
-- Creates only W4-owned objects on top of the F0 migrations:
--   table    geocode_cache                       Nominatim cache (search + reverse), service role only
--   function overdue_assignments(p_now)          escalation candidates; the timeouts themselves are code (dispatchRules.ts)
--   function report_status_for(p_report_id)      status of a report for its reporter (and command / admin)
--   function hamdard_append_turns(...)           atomic, de-duplicated transcript append for conversations
--   cron     pukaar-escalation-tick (optional)   only when pg_cron + pg_net + vault exist; reads the URL / key from vault
-- No enum literals at top level (§3 enum literal rule); no F0 table is altered.

-- ================================================================ geocode_cache
create table if not exists public.geocode_cache (
  query_norm text not null,
  bias_key   text not null,               -- 'isb|u|en' (Islamabad viewbox), '<lat2>:<lng2>|u|en' (custom bias), 'rev'
  lat        float8,
  lng        float8,
  label      text,
  hits       int not null default 1,
  created_at timestamptz not null default now(),
  primary key (query_norm, bias_key)
);
alter table public.geocode_cache enable row level security;   -- no policies: Edge Functions (service role) only
revoke all on table public.geocode_cache from public, anon, authenticated;
grant all on table public.geocode_cache to service_role;

-- ================================================================ overdue_assignments
-- Unacknowledged 'alerted' assignments older than 55 s (the shortest ack timeout is 60 s) and declined assignments that
-- were not escalated yet, on unresolved clusters. dispatchRules.ackTimeoutS() decides per category / urgency.
-- Only alerts from the last 3 hours (ESCALATION_MAX_AGE_S): legacy assignments never had acknowledged_at, and the live
-- demo history must not be re-alerted on the first tick after deploy. An unacknowledged unit is skipped when another
-- unit of the SAME type already took the incident (police acknowledging never stands the ambulance down, and such rows
-- must not fill the 50-row page and starve newer overdue alerts).
create or replace function public.overdue_assignments(p_now timestamptz default now())
returns table (
  assignment_id    uuid,
  cluster_id       uuid,
  org_id           uuid,
  report_id        uuid,
  status           text,
  alerted_at       timestamptz,
  declined_at      timestamptz,
  escalation_level int,
  category         text,
  urgency          text,
  cluster_status   text,
  cluster_is_demo  boolean,
  is_private       boolean,
  lat              float8,
  lng              float8
)
language sql stable security definer
set search_path = public, extensions
as $$
  select a.id, a.cluster_id, a.org_id, a.report_id, a.status::text, a.alerted_at, a.declined_at, a.escalation_level,
         c.category::text, c.urgency::text, c.status::text, c.is_demo, c.is_private,
         st_y(c.centroid::geometry)::float8, st_x(c.centroid::geometry)::float8
  from public.assignments a
  join public.clusters c on c.id = a.cluster_id
  join public.organizations o on o.id = a.org_id
  where a.escalated_at is null
    and a.status::text <> 'resolved'
    and c.status::text <> 'resolved'
    and coalesce(a.declined_at, a.alerted_at) >= coalesce(p_now, now()) - interval '3 hours'
    and (
      a.declined_at is not null
      or (
        a.status::text = 'alerted' and a.acknowledged_at is null
        and a.alerted_at <= coalesce(p_now, now()) - interval '55 seconds'
        and not exists (
          select 1
          from public.assignments a2
          join public.organizations o2 on o2.id = a2.org_id
          where a2.cluster_id = a.cluster_id and a2.id <> a.id and o2.org_type = o.org_type
            and (a2.acknowledged_at is not null or a2.status::text in ('claimed', 'in_progress', 'resolved'))
        )
      )
    )
  order by a.alerted_at asc
  limit 50
$$;

-- ================================================================ report_status_for
-- Compact status of one report for its reporter (also command / admin): cluster status, titles, every assignment with
-- its org name / type and ack / decline / escalation times, and the current facts. Never exposes phones or reporters.
create or replace function public.report_status_for(p_report_id uuid)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_uid     uuid := auth.uid();
  v_service boolean := coalesce(auth.jwt() ->> 'role', '') = 'service_role';
  v_r       public.reports;
  v_c       public.clusters;
begin
  select * into v_r from public.reports where id = p_report_id;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not (v_service or coalesce(v_r.reporter_id = v_uid, false) or coalesce(public.is_admin(), false) or coalesce(public.is_command(), false)) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select * into v_c from public.clusters where id = v_r.cluster_id;

  return jsonb_build_object(
    'report_id',        v_r.id,
    'cluster_id',       v_r.cluster_id,
    'status',           coalesce(v_c.status, v_r.status),
    'category',         v_r.category,
    'urgency',          coalesce(v_c.urgency, v_r.urgency),
    'title_en',         coalesce(v_c.title_en, v_r.title_en),
    'title_ur',         coalesce(v_c.title_ur, v_r.title_ur),
    'dispatched_first', coalesce(v_c.dispatched_first, false),
    'updated_at',       greatest(v_r.updated_at, coalesce(v_c.updated_at, v_r.updated_at)),
    'assignments', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id',              a.id,
               'org_id',          a.org_id,
               'org_name',        o.name,
               'org_type',        o.org_type,
               'is_demo',         o.is_demo,
               'status',          a.status,
               'distance_m',      a.distance_m,
               'eta_s',           a.eta_s,
               'alerted_at',      a.alerted_at,
               'acknowledged_at', a.acknowledged_at,
               'claimed_at',      a.claimed_at,
               'in_progress_at',  a.in_progress_at,
               'resolved_at',     a.resolved_at,
               'declined_at',     a.declined_at,
               'escalated_at',    a.escalated_at,
               'escalation_level', a.escalation_level
             ) order by a.alerted_at)
      from public.assignments a
      join public.organizations o on o.id = a.org_id
      where v_r.cluster_id is not null and a.cluster_id = v_r.cluster_id
    ), '[]'::jsonb),
    'attributes', coalesce((
      select jsonb_agg(jsonb_build_object(
               'key', x.key, 'label_en', x.label_en, 'label_ur', x.label_ur, 'value', x.value, 'value_ur', x.value_ur,
               'value_num', x.value_num, 'value_ts', x.value_ts, 'unit', x.unit, 'source', x.source,
               'confidence', x.confidence, 'icon', x.icon, 'severity', x.severity, 'is_new_info', x.is_new_info,
               'created_at', x.created_at
             ) order by x.created_at)
      from (
        select distinct on (ra.key) ra.*
        from public.report_attributes ra
        where ra.report_id = v_r.id
        order by ra.key, ra.created_at desc, ra.id desc
      ) x
    ), '[]'::jsonb)
  );
end
$$;

-- ================================================================ hamdard_append_turns
-- Append ConversationTurn objects to conversations.transcript atomically (row lock), skipping ids already present and
-- keeping the newest p_max turns. Returns the number of turns added.
create or replace function public.hamdard_append_turns(p_conversation uuid, p_turns jsonb, p_max int default 300)
returns int
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_cur   jsonb;
  v_new   jsonb := '[]'::jsonb;
  v_ids   text[];
  v_t     jsonb;
  v_count int := 0;
  v_max   int := greatest(coalesce(p_max, 300), 10);
  v_len   int;
begin
  if p_turns is null or jsonb_typeof(p_turns) <> 'array' then
    return 0;
  end if;
  select transcript into v_cur from public.conversations where id = p_conversation for update;
  if not found then
    return 0;
  end if;
  v_cur := case when jsonb_typeof(v_cur) = 'array' then v_cur else '[]'::jsonb end;
  select coalesce(array_agg(e ->> 'id'), '{}'::text[]) into v_ids from jsonb_array_elements(v_cur) e;
  for v_t in select value from jsonb_array_elements(p_turns) loop
    if jsonb_typeof(v_t) = 'object' and (v_t ? 'id') and not ((v_t ->> 'id') = any (v_ids)) then
      v_new := v_new || jsonb_build_array(v_t);
      v_ids := v_ids || (v_t ->> 'id');
      v_count := v_count + 1;
    end if;
  end loop;
  if v_count = 0 then
    return 0;
  end if;
  v_cur := v_cur || v_new;
  v_len := jsonb_array_length(v_cur);
  if v_len > v_max then
    select coalesce(jsonb_agg(t.e order by t.ord), '[]'::jsonb) into v_cur
    from jsonb_array_elements(v_cur) with ordinality as t(e, ord)
    where t.ord > v_len - v_max;
  end if;
  update public.conversations set transcript = v_cur where id = p_conversation;
  return v_count;
end
$$;

-- ================================================================ grants
revoke execute on function public.overdue_assignments(timestamptz) from public, anon, authenticated;
revoke execute on function public.report_status_for(uuid) from public, anon, authenticated;
revoke execute on function public.hamdard_append_turns(uuid, jsonb, int) from public, anon, authenticated;

grant execute on function public.overdue_assignments(timestamptz) to service_role;
grant execute on function public.report_status_for(uuid) to authenticated, service_role;
grant execute on function public.hamdard_append_turns(uuid, jsonb, int) to service_role;

-- ================================================================ optional escalation tick (pg_cron)
-- Dashboards call assignment-action {action:'tick'} every 20 s, the Command page every 15 s and citizen status polls
-- too; this job is a backstop when nobody has a dashboard open. It needs pg_cron + pg_net and two Vault secrets the
-- project owner adds by hand (never in a migration): pukaar_functions_url ('https://<ref>.supabase.co/functions/v1')
-- and pukaar_service_role_key. Without the secrets the job runs but does nothing.
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net')
     and exists (select 1 from pg_namespace where nspname = 'vault') then
    perform cron.unschedule(j.jobid) from cron.job j where j.jobname = 'pukaar-escalation-tick';
    perform cron.schedule(
      'pukaar-escalation-tick',
      '* * * * *',
      $job$
        select net.http_post(
          url     := (select decrypted_secret from vault.decrypted_secrets where name = 'pukaar_functions_url') || '/assignment-action',
          headers := jsonb_build_object(
                       'Content-Type', 'application/json',
                       'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'pukaar_service_role_key')),
          body    := '{"action":"tick"}'::jsonb
        )
        where exists (select 1 from vault.decrypted_secrets where name = 'pukaar_functions_url')
          and exists (select 1 from vault.decrypted_secrets where name = 'pukaar_service_role_key')
      $job$
    );
  else
    raise notice 'pukaar-escalation-tick not scheduled (pg_cron / pg_net / vault missing); dashboards run the tick';
  end if;
end
$$;

notify pgrst, 'reload schema';
