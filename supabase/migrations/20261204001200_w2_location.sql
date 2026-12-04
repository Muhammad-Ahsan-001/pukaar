-- W2 — location modes, demo responders, demo routing (docs/CONTRACT-PUKAAR.md §3.3, §8.3; spec §5).
--   osm_poi_cache                 Overpass results per ~1 km cell (RLS on, no policies; service role only)
--   find_responders_v2(...)       geographic responders + judge-session demo broadcast (exact §8.3 signature)
--   demo_owner_id(org_type)       seeded demo account that owns temporary units of a type (looked up by email)
--   demo_unit_defaults(org_type)  default categories / capabilities of §8.3
--   upsert_demo_unit(...)         one temporary unit (Overpass or offset), deduped by demo_anchor_key
--   ensure_offset_demo_units(...) instant SQL fallback: plausible 1-4 km offsets for every uncovered type
--   demo_units_near(...)          nearest active unit per demo type covering a point (demo-responders response)
--   cleanup_expired_demo_units()  removes long-expired temporary units nothing was routed to
-- Every function: security definer, search_path public, extensions, execute for service_role only.
-- New enum values (hospital, pharmacy, accident) appear only inside function bodies / dynamic SQL (§3 enum rule).

-- ================================================================ osm_poi_cache
create table if not exists public.osm_poi_cache (
  cell_key   text primary key,
  payload    jsonb not null,
  fetched_at timestamptz not null default now()
);
alter table public.osm_poi_cache enable row level security;
revoke all on table public.osm_poi_cache from public, anon, authenticated;
grant all on table public.osm_poi_cache to service_role;

-- ================================================================ find_responders_v2 (§8.3)
-- 1. Geographic: approved, on shift, not expired, handles the category, service area covers the point, optional
--    capability; nearest first; at most p_limit.
-- 2. Judge session (p_demo): plus approved, non-expired orgs with receives_all_demo_alerts and the category (and the
--    capability when asked), one per owner, skipping owners already in step 1; via_demo_broadcast = true; at most 6.
create or replace function public.find_responders_v2(
  p_lat        float8,
  p_lng        float8,
  p_category   public.report_category,
  p_limit      int default 3,
  p_demo       boolean default false,
  p_capability text default null
)
returns table (
  org_id             uuid,
  org_name           text,
  org_type           public.org_type,
  owner_id           uuid,
  distance_m         float8,
  capabilities       text[],
  is_demo            boolean,
  via_demo_broadcast boolean
)
language plpgsql stable security definer
set search_path = public, extensions
as $$
#variable_conflict use_column
declare
  v_pt    geography;
  v_limit int := least(greatest(coalesce(p_limit, 3), 1), 50);
  v_cap   text := nullif(btrim(coalesce(p_capability, '')), '');
begin
  if p_lat is null or p_lng is null or p_category is null
     or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    return;
  end if;
  v_pt := st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography;

  return query
  with geo as (
    select o.id as gid, o.name as gname, o.org_type as gtype, o.owner_id as gowner,
           st_distance(o.center, v_pt)::float8 as gdist, o.capabilities as gcaps, o.is_demo as gdemo
    from public.organizations o
    where o.approved
      and o.available
      and (o.expires_at is null or o.expires_at > now())
      and p_category = any (o.categories)
      and st_covers(o.service_area, v_pt)
      and (v_cap is null or v_cap = any (o.capabilities))
    order by st_distance(o.center, v_pt) asc, o.created_at asc
    limit v_limit
  ),
  demo as (
    select x.* from (
      select distinct on (o.owner_id)
             o.id as gid, o.name as gname, o.org_type as gtype, o.owner_id as gowner,
             st_distance(o.center, v_pt)::float8 as gdist, o.capabilities as gcaps, o.is_demo as gdemo
      from public.organizations o
      where coalesce(p_demo, false)
        and o.approved
        and o.receives_all_demo_alerts
        and (o.expires_at is null or o.expires_at > now())
        and p_category = any (o.categories)
        and (v_cap is null or v_cap = any (o.capabilities))
        and not exists (select 1 from geo g where g.gowner = o.owner_id or g.gid = o.id)
      order by o.owner_id, st_distance(o.center, v_pt) asc, o.created_at asc
    ) x
    order by x.gdist asc
    limit 6
  )
  select u.gid, u.gname, u.gtype, u.gowner, u.gdist, u.gcaps, u.gdemo, u.via
  from (
    select g.*, false as via from geo g
    union all
    select d.*, true as via from demo d
  ) u
  order by u.via asc, u.gdist asc;
end
$$;

-- ================================================================ demo unit helpers
-- The seeded demo account that owns (and rings for) temporary units of a type (§8.3 Quick Access table).
-- Null when the type has no demo account or the account does not exist (the caller skips that type).
create or replace function public.demo_owner_id(p_org_type text)
returns uuid
language sql stable security definer
set search_path = public, extensions
as $$
  select p.id
  from auth.users u
  join public.profiles p on p.id = u.id
  where lower(u.email) = case p_org_type
      when 'rescue_1122' then 'rescue1122@awaaz.demo'
      when 'fire'        then 'fire@awaaz.demo'
      when 'police'      then 'police@awaaz.demo'
      when 'hospital'    then 'hospital@awaaz.demo'
      when 'pharmacy'    then 'pharmacy@awaaz.demo'
      when 'food_bank'   then 'foodbank@awaaz.demo'
      when 'water'       then 'water@awaaz.demo'
      when 'shelter'     then 'shelter@awaaz.demo'
      when 'health_ngo'  then 'health@awaaz.demo'
      when 'blood_bank'  then 'bloodbank@awaaz.demo'
      else null
    end
  order by u.created_at asc
  limit 1;
$$;

-- Default categories (as text; cast inside function bodies) and capabilities by org type (§8.3).
create or replace function public.demo_unit_defaults(p_org_type text)
returns table (categories text[], capabilities text[])
language sql immutable
set search_path = public, extensions
as $$
  select
    case p_org_type
      when 'rescue_1122' then array['fire', 'accident', 'flood', 'health', 'hazard']
      when 'fire'        then array['fire', 'hazard']
      when 'police'      then array['safety', 'accident']
      when 'water'       then array['water', 'flood']
      when 'hospital'    then array['health', 'accident']
      when 'food_bank'   then array['food']
      when 'shelter'     then array['flood', 'food']
      when 'health_ngo'  then array['health', 'food']
      else array[]::text[]
    end,
    case p_org_type
      when 'rescue_1122' then array['als_ambulance']
      when 'fire'        then array['ladder_truck']
      when 'hospital'    then array['trauma', 'icu', 'blood_bank']
      when 'blood_bank'  then array['blood_bank']
      when 'food_bank'   then array['food_transport']
      else array[]::text[]
    end;
$$;

-- Where temporary demo units may be created: Pakistan (generous box). Elsewhere the judge-session demo broadcast
-- of find_responders_v2 still rings the Quick Access dashboards.
create or replace function public.demo_point_allowed(p_lat float8, p_lng float8)
returns boolean
language sql immutable
set search_path = public, extensions
as $$
  select p_lat is not null and p_lng is not null
     and p_lat between 23.0 and 37.5
     and p_lng between 60.5 and 78.0;
$$;

-- Is an org of this type already serving the point? Pharmacies count when within 4 km (Mil Gayi broadcasts by
-- distance, 5 km first); every other type when its service area covers the point (that is what dispatch uses).
create or replace function public.demo_type_covered(p_org_type text, p_lat float8, p_lng float8)
returns boolean
language sql stable security definer
set search_path = public, extensions
as $$
  select exists (
    select 1
    from public.organizations o
    where o.org_type::text = p_org_type
      and o.approved
      and o.available
      and (o.expires_at is null or o.expires_at > now())
      and case
            when p_org_type = 'pharmacy'
              then st_dwithin(o.center, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography, 4000)
            else st_covers(o.service_area, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography)
          end
  );
$$;

-- One temporary demo unit: is_demo, approved, on shift, radius 15 km, expires in 24 h, owned by the demo account of
-- its type. Deduped by demo_anchor_key ('<lat2>:<lng2>:<org_type>'): an existing unit gets its expiry refreshed,
-- and a plausible-offset unit nothing was routed to yet is moved to the real nearby OSM place when one arrives.
-- Returns the org id, or null when the type has no demo account.
create or replace function public.upsert_demo_unit(
  p_org_type   text,
  p_name       text,
  p_lat        float8,
  p_lng        float8,
  p_source     text,
  p_osm_ref    text,
  p_anchor_key text
)
returns uuid
language plpgsql volatile security definer
set search_path = public, extensions
as $$
declare
  v_owner  uuid;
  v_cats   text[];
  v_caps   text[];
  v_id     uuid;
  v_src    text;
  v_name   text := left(btrim(coalesce(p_name, '')), 160);
  v_pt     geography;
begin
  if p_source not in ('offset', 'overpass') then
    raise exception 'upsert_demo_unit: bad source %', p_source using errcode = '22023';
  end if;
  if p_anchor_key is null or btrim(p_anchor_key) = '' then
    raise exception 'upsert_demo_unit: anchor key required' using errcode = '22023';
  end if;
  if p_lat is null or p_lng is null or p_lat not between -90 and 90 or p_lng not between -180 and 180 then
    raise exception 'upsert_demo_unit: bad point' using errcode = '22023';
  end if;
  if length(v_name) < 2 then v_name := 'Demo unit (Demo)'; end if;

  v_owner := public.demo_owner_id(p_org_type);
  if v_owner is null then
    return null;
  end if;
  v_pt := st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography;

  select o.id, o.source into v_id, v_src
  from public.organizations o
  where o.demo_anchor_key = p_anchor_key
  for update;

  if found then
    if p_source = 'overpass' and v_src = 'offset'
       and not exists (select 1 from public.assignments a where a.org_id = v_id) then
      update public.organizations
         set name = v_name, center = v_pt, osm_ref = p_osm_ref, source = 'overpass',
             expires_at = now() + interval '24 hours', approved = true, available = true
       where id = v_id;
    else
      update public.organizations
         set expires_at = now() + interval '24 hours', approved = true, available = true
       where id = v_id;
    end if;
    return v_id;
  end if;

  select d.categories, d.capabilities into v_cats, v_caps from public.demo_unit_defaults(p_org_type) d;

  begin
    insert into public.organizations (
      owner_id, name, org_type, categories, center, radius_m, approved, phone,
      capabilities, is_demo, expires_at, receives_all_demo_alerts, available, source, osm_ref, demo_anchor_key
    ) values (
      v_owner, v_name, p_org_type::public.org_type, coalesce(v_cats, '{}')::public.report_category[], v_pt, 15000, true, null,
      coalesce(v_caps, '{}'), true, now() + interval '24 hours', false, true, p_source, p_osm_ref, p_anchor_key
    )
    returning id into v_id;
  exception when unique_violation then
    -- a parallel call created the same anchor first
    select o.id into v_id from public.organizations o where o.demo_anchor_key = p_anchor_key;
  end;
  return v_id;
end
$$;

-- Instant SQL fallback (§3.3): for each of rescue_1122, fire, police, hospital, pharmacy, food_bank with no active org
-- serving the point, a temporary unit at a plausible, deterministic 1-4 km offset. Returns the ids of the temporary
-- units created or refreshed by this call. Never raises for a bad point (returns nothing).
create or replace function public.ensure_offset_demo_units(p_lat float8, p_lng float8)
returns setof uuid
language plpgsql volatile security definer
set search_path = public, extensions
as $$
declare
  v_pt     geography;
  v_type   text;
  v_key    text;
  v_cell   text;
  v_bear   float8;
  v_dist   float8;
  v_jit    int;
  v_dest   geometry;
  v_id     uuid;
  v_name   text;
begin
  if not public.demo_point_allowed(p_lat, p_lng) then
    return;
  end if;
  -- runaway guard: at most 200 temporary units per hour across all callers
  if (select count(*) from public.organizations o
      where o.source in ('offset', 'overpass') and o.created_at > now() - interval '1 hour') >= 200 then
    return;
  end if;

  v_pt := st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography;
  v_cell := round(p_lat::numeric, 2)::text || ':' || round(p_lng::numeric, 2)::text;

  foreach v_type in array array['rescue_1122', 'fire', 'police', 'hospital', 'pharmacy', 'food_bank'] loop
    continue when public.demo_type_covered(v_type, p_lat, p_lng);

    v_key := v_cell || ':' || v_type;
    -- deterministic per anchor: a base bearing / distance per type plus a small jitter from the key's hash
    v_jit := ('x' || substr(md5(v_key), 1, 4))::bit(16)::int;
    v_bear := case v_type
                when 'rescue_1122' then 35  when 'fire'     then 110 when 'police'    then 180
                when 'hospital'    then 250 when 'pharmacy' then 310 else 355 end
              + (v_jit % 31) - 15;
    v_dist := case v_type
                when 'rescue_1122' then 2200 when 'fire'     then 3200 when 'police'    then 1500
                when 'hospital'    then 2700 when 'pharmacy' then 1300 else 3500 end
              + ((v_jit / 31) % 401) - 200;
    v_dest := st_project(v_pt, v_dist, radians(v_bear))::geometry;
    v_name := case v_type
                when 'rescue_1122' then 'Rescue 1122 Unit (Demo)'
                when 'fire'        then 'Fire Station (Demo)'
                when 'police'      then 'Police Station (Demo)'
                when 'hospital'    then 'City Hospital (Demo)'
                when 'pharmacy'    then 'Pharmacy (Demo)'
                else 'Food Bank (Demo)' end;

    v_id := public.upsert_demo_unit(v_type, v_name, st_y(v_dest)::float8, st_x(v_dest)::float8, 'offset', null, v_key);
    if v_id is not null then
      return next v_id;
    end if;
  end loop;
  return;
end
$$;

-- Nearest active unit per demo type serving the point (same coverage rule as ensure_offset_demo_units).
create or replace function public.demo_units_near(p_lat float8, p_lng float8)
returns table (
  org_id     uuid,
  name       text,
  org_type   text,
  lat        float8,
  lng        float8,
  source     text,
  is_demo    boolean,
  expires_at timestamptz,
  distance_m float8
)
language sql stable security definer
set search_path = public, extensions
as $$
  select distinct on (o.org_type)
         o.id,
         o.name,
         o.org_type::text,
         st_y(o.center::geometry)::float8,
         st_x(o.center::geometry)::float8,
         o.source,
         o.is_demo,
         o.expires_at,
         st_distance(o.center, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography)::float8
  from public.organizations o
  where p_lat is not null and p_lng is not null
    and o.org_type::text in ('rescue_1122', 'fire', 'police', 'hospital', 'pharmacy', 'food_bank')
    and o.approved
    and o.available
    and (o.expires_at is null or o.expires_at > now())
    and case
          when o.org_type::text = 'pharmacy'
            then st_dwithin(o.center, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography, 4000)
          else st_covers(o.service_area, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography)
        end
  order by o.org_type,
           st_distance(o.center, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography) asc,
           o.created_at asc;
$$;

-- Temporary units expired for more than a day and never routed to are deleted (one by one, so a row another module
-- still references is simply kept); Overpass cache rows older than 7 days go too. Returns the number of units removed.
create or replace function public.cleanup_expired_demo_units()
returns int
language plpgsql volatile security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_n  int := 0;
begin
  for v_id in
    select o.id
    from public.organizations o
    where o.is_demo
      and o.source in ('offset', 'overpass')
      and o.expires_at is not null
      and o.expires_at < now() - interval '24 hours'
      and not exists (select 1 from public.assignments a where a.org_id = o.id)
    limit 500
  loop
    begin
      delete from public.organizations where id = v_id;
      v_n := v_n + 1;
    exception when foreign_key_violation then
      null;   -- still referenced (e.g. a Mil Gayi reservation): keep it, it is expired and not routable anyway
    end;
  end loop;
  delete from public.osm_poi_cache where fetched_at < now() - interval '7 days';
  return v_n;
end
$$;

-- ================================================================ grants (service role only)
revoke execute on function
  public.find_responders_v2(float8, float8, public.report_category, int, boolean, text),
  public.demo_owner_id(text),
  public.demo_unit_defaults(text),
  public.demo_point_allowed(float8, float8),
  public.demo_type_covered(text, float8, float8),
  public.upsert_demo_unit(text, text, float8, float8, text, text, text),
  public.ensure_offset_demo_units(float8, float8),
  public.demo_units_near(float8, float8),
  public.cleanup_expired_demo_units()
from public, anon, authenticated;

grant execute on function
  public.find_responders_v2(float8, float8, public.report_category, int, boolean, text),
  public.demo_owner_id(text),
  public.demo_unit_defaults(text),
  public.demo_point_allowed(float8, float8),
  public.demo_type_covered(text, float8, float8),
  public.upsert_demo_unit(text, text, float8, float8, text, text, text),
  public.ensure_offset_demo_units(float8, float8),
  public.demo_units_near(float8, float8),
  public.cleanup_expired_demo_units()
to service_role;

-- ================================================================ data: seeded demo orgs get the §8.3 default categories
-- Additive only (never removes a category) and only for organisations owned by demo profiles, so an accident report
-- rings Rescue 1122 / Police / the demo hospital. Dynamic SQL inside an exception block: skipped (notice) when the new
-- enum values are not committed yet (e.g. several files applied in one transaction).
do $$
begin
  execute $sql$
    update public.organizations o
       set categories = (
             select array_agg(distinct c order by c)
             from unnest(o.categories::text[]
                         || (select d.categories from public.demo_unit_defaults(o.org_type::text) d)) as c
           )::public.report_category[]
      from public.profiles p
     where p.id = o.owner_id
       and p.is_demo
       and o.source in ('seed', 'registered')
       and coalesce(array_length((select d.categories from public.demo_unit_defaults(o.org_type::text) d), 1), 0) > 0
       and not (o.categories::text[] @> (select d.categories from public.demo_unit_defaults(o.org_type::text) d))
  $sql$;
exception when others then
  raise notice 'w2: demo category top-up skipped: %', sqlerrm;
end
$$;

-- ================================================================ optional hourly cleanup (pg_cron only when installed)
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    execute $sql$ select cron.schedule('pukaar-demo-units-cleanup', '17 * * * *',
                                       'select public.cleanup_expired_demo_units()') $sql$;
  end if;
exception when others then
  raise notice 'w2: pg_cron schedule skipped: %', sqlerrm;
end
$$;
