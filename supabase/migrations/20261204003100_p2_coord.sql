-- P2-coord: smart dispatch + Care Coordinator (spec §8). Owner: P2-coord. Idempotent; RLS on every new table.
--   osrm_cache                 road ETA cache for _shared/osrm.ts (service role only)
--   command_flags              conflict / shortage flags the Command Centre reads (command/admin read + resolve)
--   command_flags_open         open flags of the last 12 h with incident + unit names (security_invoker)
--   raise_command_flag()       insert-or-refresh a flag (dedup on kind + cluster + org within a window)
--   cc_medicine_shortage_*     >= 3 Mil Gayi no-stock requests within 5 km in 24 h -> 'medicine_shortage' flag +
--                              agent_trace (care_coordinator / medicine_shortage); trigger on medicine_requests
--   data                       capability tags on demo responder orgs (demo rows only)

-- ================================================================ osrm_cache
create table if not exists public.osrm_cache (
  cache_key  text primary key check (length(cache_key) between 3 and 80),
  duration_s int not null check (duration_s >= 0),
  distance_m int not null check (distance_m >= 0),
  fetched_at timestamptz not null default now()
);
create index if not exists osrm_cache_fetched_idx on public.osrm_cache (fetched_at);
alter table public.osrm_cache enable row level security;
-- no policies: only the service role (Edge Functions) reads and writes it
revoke all on table public.osrm_cache from public, anon, authenticated;
grant all on table public.osrm_cache to service_role;

-- ================================================================ command_flags
create table if not exists public.command_flags (
  id                  uuid primary key default gen_random_uuid(),
  kind                text not null check (kind in ('unit_double_critical', 'no_free_unit', 'medicine_shortage',
                                                    'delayed_response', 'coverage_gap', 'other')),
  severity            text not null default 'warn' check (severity in ('info', 'warn', 'critical')),
  cluster_id          uuid references public.clusters (id) on delete cascade,
  org_id              uuid references public.organizations (id) on delete cascade,
  medicine_request_id uuid,                          -- no FK (W9 table)
  title_en            text not null check (length(title_en) <= 300),
  title_ur            text not null check (length(title_ur) <= 300),
  detail              jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  location            extensions.geography(Point, 4326),
  is_demo             boolean not null default false,
  hits                int not null default 1,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  resolved_at         timestamptz,
  resolved_by         uuid references public.profiles (id) on delete set null
);
create index if not exists command_flags_open_idx on public.command_flags (created_at desc) where resolved_at is null;
create index if not exists command_flags_kind_idx on public.command_flags (kind, org_id, cluster_id, created_at desc);
create index if not exists command_flags_cluster_idx on public.command_flags (cluster_id) where cluster_id is not null;
create index if not exists command_flags_location_gix on public.command_flags using gist (location);

alter table public.command_flags enable row level security;
drop policy if exists command_flags_select on public.command_flags;
create policy command_flags_select on public.command_flags
  for select to authenticated using (public.is_command());
drop policy if exists command_flags_resolve on public.command_flags;
create policy command_flags_resolve on public.command_flags
  for update to authenticated using (public.is_command()) with check (public.is_command());

revoke all on table public.command_flags from public, anon, authenticated;
grant select on table public.command_flags to authenticated;
grant update (resolved_at, resolved_by) on table public.command_flags to authenticated;
grant all on table public.command_flags to service_role;

-- open flags of the last 12 h, newest first, with names (RLS of the underlying tables applies)
create or replace view public.command_flags_open with (security_invoker = true) as
select f.id, f.kind, f.severity, f.cluster_id, f.org_id, f.medicine_request_id, f.title_en, f.title_ur, f.detail,
       case when f.location is null then null else extensions.st_y(f.location::extensions.geometry)::float8 end as lat,
       case when f.location is null then null else extensions.st_x(f.location::extensions.geometry)::float8 end as lng,
       f.is_demo, f.hits, f.created_at, f.updated_at,
       cl.category::text as cluster_category, cl.urgency::text as cluster_urgency, cl.status::text as cluster_status,
       cl.title_en as cluster_title_en, cl.title_ur as cluster_title_ur,
       o.name as org_name, o.org_type::text as org_type
  from public.command_flags f
  left join public.clusters cl on cl.id = f.cluster_id
  left join public.organizations o on o.id = f.org_id
 where f.resolved_at is null
   and f.updated_at > now() - interval '12 hours'
 order by case f.severity when 'critical' then 0 when 'warn' then 1 else 2 end, f.updated_at desc;

revoke all on table public.command_flags_open from public, anon;
grant select on table public.command_flags_open to authenticated, service_role;

-- Insert a flag, or refresh the open one with the same kind + cluster + org raised within p_dedup_minutes.
create or replace function public.raise_command_flag(
  p_kind text, p_severity text, p_cluster uuid, p_org uuid, p_title_en text, p_title_ur text,
  p_detail jsonb default '{}'::jsonb, p_lat float8 default null, p_lng float8 default null,
  p_is_demo boolean default false, p_dedup_minutes int default 120, p_medicine_request uuid default null
)
returns uuid
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_loc extensions.geography;
begin
  if p_lat is not null and p_lng is not null and abs(p_lat) <= 90 and abs(p_lng) <= 180 then
    v_loc := extensions.st_setsrid(extensions.st_makepoint(p_lng, p_lat), 4326)::extensions.geography;
  end if;
  select f.id into v_id
    from public.command_flags f
   where f.kind = p_kind
     and f.resolved_at is null
     and f.cluster_id is not distinct from p_cluster
     and f.org_id is not distinct from p_org
     and f.updated_at > now() - make_interval(mins => greatest(coalesce(p_dedup_minutes, 120), 1))
   order by f.updated_at desc
   limit 1;
  if v_id is not null then
    update public.command_flags
       set detail = coalesce(p_detail, '{}'::jsonb), updated_at = now(), hits = hits + 1,
           severity = case when p_severity = 'critical' then 'critical' else severity end
     where id = v_id;
    return v_id;
  end if;
  insert into public.command_flags (kind, severity, cluster_id, org_id, medicine_request_id, title_en, title_ur, detail,
                                    location, is_demo)
  values (p_kind, coalesce(p_severity, 'warn'), p_cluster, p_org, p_medicine_request, left(p_title_en, 300),
          left(p_title_ur, 300), coalesce(p_detail, '{}'::jsonb), v_loc, coalesce(p_is_demo, false))
  returning id into v_id;
  return v_id;
end
$$;

-- ================================================================ medicine shortage (Care Coordinator, code)
-- A no-stock Mil Gayi request with >= 2 other no-stock requests within 5 km in the last 24 h -> one open
-- 'medicine_shortage' flag for that area (refreshed, not duplicated, while it stays open) + an agent_trace row.
create or replace function public.cc_medicine_shortage_check(p_request uuid)
returns uuid
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  r       record;
  v_n     int;
  v_names text[];
  v_ids   uuid[];
  v_same  int;
  v_flag  uuid;
  v_demo  boolean;
  v_det   jsonb;
begin
  if p_request is null then
    return null;
  end if;
  select m.id, m.location, m.is_demo, m.medicine_name, m.catalog_id, m.status
    into r
    from public.medicine_requests m
   where m.id = p_request;
  if not found or r.status <> 'no_stock' or r.location is null then
    return null;
  end if;

  select count(*)::int, array_agg(distinct m.medicine_name), array_agg(m.id order by m.created_at desc),
         count(*) filter (where (r.catalog_id is not null and m.catalog_id = r.catalog_id)
                             or lower(btrim(m.medicine_name)) = lower(btrim(r.medicine_name)))::int,
         bool_or(m.is_demo)
    into v_n, v_names, v_ids, v_same, v_demo
    from public.medicine_requests m
   where m.status = 'no_stock'
     and m.created_at > now() - interval '24 hours'
     and st_dwithin(m.location, r.location, 5000);
  if coalesce(v_n, 0) < 3 then
    return null;
  end if;

  v_det := jsonb_build_object(
    'requests', v_n, 'same_medicine', v_same, 'medicines', to_jsonb(v_names[1:8]),
    'request_ids', to_jsonb(v_ids[1:12]), 'radius_m', 5000, 'window_h', 24, 'latest_request_id', p_request);

  select f.id into v_flag
    from public.command_flags f
   where f.kind = 'medicine_shortage'
     and f.resolved_at is null
     and f.updated_at > now() - interval '24 hours'
     and f.location is not null
     and st_dwithin(f.location, r.location, 5000)
   order by f.updated_at desc
   limit 1;
  if v_flag is not null then
    update public.command_flags
       set detail = v_det, updated_at = now(), hits = hits + 1, medicine_request_id = p_request,
           title_en = 'Medicine shortage: ' || v_n || ' requests nobody could fill within 5 km',
           title_ur = 'دوا کی قلت: 5 کلومیٹر میں ' || v_n || ' درخواستیں پوری نہ ہو سکیں'
     where id = v_flag;
    return v_flag;
  end if;

  insert into public.command_flags (kind, severity, medicine_request_id, title_en, title_ur, detail, location, is_demo)
  values ('medicine_shortage', 'warn', p_request,
          'Medicine shortage: ' || v_n || ' requests nobody could fill within 5 km',
          'دوا کی قلت: 5 کلومیٹر میں ' || v_n || ' درخواستیں پوری نہ ہو سکیں',
          v_det, r.location, coalesce(v_demo, false))
  returning id into v_flag;

  begin
    insert into public.agent_trace (agent, step, medicine_request_id, input_summary, output_summary, reason, status,
                                    public, data)
    values ('care_coordinator', 'medicine_shortage', p_request,
            left('no-stock Mil Gayi requests within 5 km, last 24 h: ' || v_n, 500),
            left('Command Centre alerted: ' || array_to_string(v_names[1:5], ', '), 500),
            'Three or more requests nobody could fill in one area within a day point to a local shortage (rule in code).',
            'ok', false, v_det || jsonb_build_object('flag_id', v_flag));
  exception when others then
    raise warning 'cc_medicine_shortage trace failed: %', sqlerrm;
  end;
  return v_flag;
end
$$;

-- every no-stock request of the last 24 h (Command Centre refresh / pg_cron safety net); returns flags touched
create or replace function public.cc_medicine_shortage_scan()
returns int
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_n  int := 0;
  v_seen uuid[] := '{}';
  v_flag uuid;
begin
  for v_id in
    select m.id from public.medicine_requests m
     where m.status = 'no_stock' and m.created_at > now() - interval '24 hours'
     order by m.created_at desc
     limit 50
  loop
    begin
      v_flag := public.cc_medicine_shortage_check(v_id);
      if v_flag is not null and not (v_flag = any (v_seen)) then
        v_seen := v_seen || v_flag;
        v_n := v_n + 1;
      end if;
    exception when others then
      raise warning 'cc_medicine_shortage_scan %: %', v_id, sqlerrm;
    end;
  end loop;
  return v_n;
end
$$;

create or replace function public.cc_medicine_shortage_after()
returns trigger
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  begin
    perform public.cc_medicine_shortage_check(new.id);
  exception when others then
    raise warning 'cc_medicine_shortage (request %): %', new.id, sqlerrm;
  end;
  return null;
end
$$;

do $$
begin
  if to_regclass('public.medicine_requests') is not null then
    execute 'drop trigger if exists p2_cc_medicine_shortage on public.medicine_requests';
    execute 'create trigger p2_cc_medicine_shortage after insert or update of status on public.medicine_requests '
         || 'for each row when (new.status = ''no_stock'') execute function public.cc_medicine_shortage_after()';
  end if;
end
$$;

-- ================================================================ grants (functions)
revoke all on function
  public.raise_command_flag(text, text, uuid, uuid, text, text, jsonb, float8, float8, boolean, int, uuid),
  public.cc_medicine_shortage_check(uuid),
  public.cc_medicine_shortage_scan(),
  public.cc_medicine_shortage_after()
from public, anon, authenticated;
grant execute on function
  public.raise_command_flag(text, text, uuid, uuid, text, text, jsonb, float8, float8, boolean, int, uuid),
  public.cc_medicine_shortage_check(uuid),
  public.cc_medicine_shortage_scan(),
  public.cc_medicine_shortage_after()
to service_role;

-- ================================================================ realtime (Command Centre sees flags appear)
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'command_flags') then
    alter publication supabase_realtime add table public.command_flags;
  end if;
end
$$;

-- ================================================================ data: capability tags on demo responders (§8.3)
-- Demo rows only (org is_demo, or owned by a demo profile). Adds missing tags; never removes any.
update public.organizations o
   set capabilities = (select array(select distinct x from unnest(o.capabilities || v.caps) as x order by x))
  from (values
          ('rescue_1122', array['als_ambulance']),
          ('fire',        array['ladder_truck']),
          ('hospital',    array['blood_bank', 'burn_unit', 'icu', 'trauma']),
          ('blood_bank',  array['blood_bank', 'cold_storage']),
          ('food_bank',   array['cold_storage', 'food_transport']),
          ('shelter',     array['food_transport'])
       ) as v(org_type, caps)
 where o.org_type::text = v.org_type
   and not (o.capabilities @> v.caps)
   and (coalesce(o.is_demo, false)
        or exists (select 1 from public.profiles p where p.id = o.owner_id and p.is_demo));
