-- Pukaar W1 — auth, phone, organisations, demo admin (docs/CONTRACT-PUKAAR.md §3.3, §8.4, §11 W1).
--   normalize_pk_phone(text)   mirror of normalizePkPhone() (_shared/phone.ts, src/lib/phone.ts): '+923XXXXXXXXX' or null
--   complete_onboarding        same signature; phone normalised, invalid -> 'invalid_phone', taken -> 'phone_in_use'
--   profiles.phone             check '^\+923\d{9}$' (NOT VALID: existing rows are never edited); unique among non-demo
--                              profiles only when the current data has no duplicates (otherwise a notice, no index)
--   phone_challenges           mock-OTP challenges for the phone-session Edge Function (RLS on, no policies)
--   phone column               no longer client-writable (phone-session / complete_onboarding only)
--   register_organization      responder may register hospital | blood_bank | pharmacy (+ default categories)
--   set_my_role                rejects anonymous callers and demo accounts; never admin / command
--   admin write RPCs           admin_set_role, admin_set_trust, approve_organization, admin_mark_spam (+ admin_set_cluster_status) raise
--                              'demo_admin_readonly' for a demo admin; admin_list_users masks phone / email for one
-- New enum values (command, hospital, blood_bank, pharmacy) appear only inside function bodies or compared as text.
-- Idempotent: re-running is a no-op.

-- ================================================================ phone normalisation (mirror of §8.4)
create or replace function public.normalize_pk_phone(p text)
returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  v_raw  text;
  v_plus boolean;
  v_d    text;
begin
  if p is null then
    return null;
  end if;
  -- Arabic-Indic (U+0660..) and Urdu / extended (U+06F0..) digits -> ASCII
  v_raw := btrim(translate(p, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'));
  if v_raw = '' then
    return null;
  end if;
  v_plus := left(v_raw, 1) = '+';
  v_d := regexp_replace(v_raw, '[^0-9]', '', 'g');
  if v_plus then
    if left(v_d, 2) <> '92' then
      return null;
    end if;
    v_d := substr(v_d, 3);
  elsif left(v_d, 4) = '0092' then
    v_d := substr(v_d, 5);
  elsif left(v_d, 2) = '92' and length(v_d) = 12 then
    v_d := substr(v_d, 3);
  elsif left(v_d, 1) = '0' and length(v_d) = 11 then
    v_d := substr(v_d, 2);
  end if;
  if v_d ~ '^3[0-9]{9}$' then
    return '+92' || v_d;
  end if;
  return null;
end
$$;

-- ================================================================ profiles.phone: format check + uniqueness
do $$
declare
  v_bad int;
begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_phone_e164_chk' and conrelid = 'public.profiles'::regclass) then
    alter table public.profiles
      add constraint profiles_phone_e164_chk check (phone is null or phone ~ '^\+923[0-9]{9}$') not valid;
  end if;
  -- NOT VALID still checks every later UPDATE of a row: a legacy row with a non-E.164 phone would refuse any update
  -- (location, language, ...). Rows are never edited here; say how many exist so the lead can fix them by hand.
  select count(*) into v_bad from public.profiles where phone is not null and phone !~ '^\+923[0-9]{9}$';
  if v_bad > 0 then
    raise notice 'profiles_phone_e164_chk: % existing profile(s) hold a non-E.164 phone; updates to those rows fail until the phone is normalised (normalize_pk_phone) or cleared', v_bad;
  end if;
end
$$;

do $$
declare
  v_dups int;
begin
  if exists (select 1 from pg_indexes where schemaname = 'public' and indexname = 'profiles_phone_uq') then
    return;
  end if;
  select count(*) into v_dups from (
    select phone from public.profiles
    where phone is not null and not is_demo
    group by phone having count(*) > 1
  ) d;
  if v_dups > 0 then
    raise notice 'profiles_phone_uq skipped: % duplicated phone value(s) among non-demo profiles (rows are never edited here)', v_dups;
  else
    create unique index profiles_phone_uq on public.profiles (phone) where phone is not null and not is_demo;
  end if;
end
$$;

-- phone is written only by the phone-session Edge Function (service role) and complete_onboarding (definer)
revoke update (phone) on table public.profiles from authenticated;

-- ================================================================ mock-OTP challenges (phone-session only)
create table if not exists public.phone_challenges (
  id          uuid primary key default gen_random_uuid(),
  phone_e164  text not null check (phone_e164 ~ '^\+923[0-9]{9}$'),
  code_hash   text not null,
  attempts    int not null default 0 check (attempts >= 0),
  ip_hash     text,
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  created_at  timestamptz default now()
);
create index if not exists phone_challenges_phone_idx on public.phone_challenges (phone_e164, created_at desc);
create index if not exists phone_challenges_ip_idx on public.phone_challenges (ip_hash, created_at desc);
alter table public.phone_challenges enable row level security;
-- no policies: only the service role (phone-session) reads or writes
revoke all on table public.phone_challenges from public, anon, authenticated;
grant all on table public.phone_challenges to service_role;

-- ================================================================ complete_onboarding (same signature)
create or replace function public.complete_onboarding(
  p_display_name text,
  p_home_area    text,
  p_language     text,
  p_phone        text default null
)
returns public.profiles
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid   uuid := auth.uid();
  v_name  text := nullif(btrim(regexp_replace(coalesce(p_display_name, ''), '\s+', ' ', 'g')), '');
  v_area  text := nullif(btrim(regexp_replace(coalesce(p_home_area, ''), '\s+', ' ', 'g')), '');
  v_lang  text := lower(btrim(coalesce(p_language, '')));
  v_phone text;
  v_p     public.profiles;
begin
  if v_uid is null then
    raise exception 'auth_required';
  end if;
  if v_lang = '' then
    v_lang := null;
  elsif v_lang not in ('ur', 'en') then
    raise exception 'invalid_language' using hint = 'ur | en';
  end if;
  if nullif(btrim(coalesce(p_phone, '')), '') is not null then
    v_phone := public.normalize_pk_phone(p_phone);
    if v_phone is null then
      raise exception 'invalid_phone' using hint = 'A Pakistani mobile number: 03XXXXXXXXX or +923XXXXXXXXX';
    end if;
    if exists (select 1 from public.profiles p
               where p.phone = v_phone and p.id <> v_uid and not p.is_demo) then
      raise exception 'phone_in_use' using hint = 'Sign in with this number instead';
    end if;
    -- §8.4: a phone is never mapped to a demo / responder / NGO / admin / command account (a shared demo account
    -- holding a number would also block that number for its real owner in phone-session); such callers keep no phone
    if exists (select 1 from public.profiles p
               where p.id = v_uid and (p.is_demo or p.role::text <> 'citizen')) then
      v_phone := null;
    end if;
  end if;

  -- the auth trigger normally creates the profile; be safe for users created before it existed
  insert into public.profiles (id) values (v_uid) on conflict (id) do nothing;

  update public.profiles p set
    display_name = coalesce(left(v_name, 80), p.display_name),
    home_area    = coalesce(left(v_area, 160), p.home_area),
    language     = coalesce(v_lang, p.language),
    phone        = coalesce(v_phone, p.phone),
    onboarded_at = now()
  where p.id = v_uid
  returning p.* into v_p;

  return v_p;
end
$$;

-- ================================================================ register_organization (same signature)
-- ngo -> shelter | food_bank | health_ngo ; responder -> rescue_1122 | fire | police | water | hospital | blood_bank |
-- pharmacy ; admin -> any. Blood banks and pharmacies serve modules (Qatra / Mil Gayi), so they may have no category.
create or replace function public.register_organization(
  p_name            text,
  p_org_type        public.org_type,
  p_categories      public.report_category[],
  p_lat             float8,
  p_lng             float8,
  p_radius_m        int,
  p_phone           text default null,
  p_polygon_geojson json default null
)
returns uuid
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid     uuid := auth.uid();
  v_role    text;
  v_type    text := p_org_type::text;
  v_name    text := btrim(coalesce(p_name, ''));
  v_cats    public.report_category[];
  v_caps    text[] := '{}';
  v_geom    geometry;
  v_center  geography;
  v_area    geography;
  v_radius  int := p_radius_m;
  v_id      uuid;
  v_gj      json := p_polygon_geojson;
begin
  if v_uid is null then
    raise exception 'auth_required';
  end if;
  select p.role::text into v_role from public.profiles p where p.id = v_uid;
  if v_role is null then
    raise exception 'profile_not_found';
  end if;
  if p_org_type is null then
    raise exception 'org_type_required';
  end if;
  if v_role not in ('ngo', 'responder', 'admin')
     or (v_role = 'ngo' and v_type not in ('shelter', 'food_bank', 'health_ngo'))
     or (v_role = 'responder' and v_type not in ('rescue_1122', 'fire', 'police', 'water', 'hospital', 'blood_bank', 'pharmacy')) then
    raise exception 'org_type_role_mismatch'
      using hint = 'ngo: shelter/food_bank/health_ngo; responder: rescue_1122/fire/police/water/hospital/blood_bank/pharmacy';
  end if;
  if length(v_name) < 2 then
    raise exception 'name_required';
  end if;

  -- categories: de-duplicated; sensible defaults per org type when none given (§8.3)
  select coalesce(array_agg(distinct c), '{}') into v_cats from unnest(coalesce(p_categories, '{}')) c;
  if cardinality(v_cats) = 0 then
    v_cats := case v_type
      when 'shelter'     then array['flood', 'food']::public.report_category[]
      when 'food_bank'   then array['food']::public.report_category[]
      when 'health_ngo'  then array['health', 'food']::public.report_category[]
      when 'rescue_1122' then array['fire', 'accident', 'flood', 'health', 'hazard']::public.report_category[]
      when 'fire'        then array['fire', 'hazard']::public.report_category[]
      when 'police'      then array['safety', 'accident']::public.report_category[]
      when 'water'       then array['water', 'flood']::public.report_category[]
      when 'hospital'    then array['health', 'accident']::public.report_category[]
      else '{}'::public.report_category[]
    end;
  end if;
  if v_type = 'blood_bank' then
    v_caps := array['blood_bank'];
  end if;

  -- optional explicit polygon (GeoJSON Polygon geometry or a Feature wrapping one)
  if v_gj is not null then
    if (v_gj ->> 'type') = 'Feature' then
      v_gj := v_gj -> 'geometry';
    end if;
    begin
      v_geom := st_setsrid(st_geomfromgeojson(v_gj::text), 4326);
    exception when others then
      raise exception 'invalid_polygon';
    end;
    if geometrytype(v_geom) <> 'POLYGON' or not st_isvalid(v_geom) then
      raise exception 'invalid_polygon' using hint = 'A single valid GeoJSON Polygon is required';
    end if;
    v_area := v_geom::geography;
  end if;

  if p_lat is not null and p_lng is not null then
    if p_lat not between -90 and 90 or p_lng not between -180 and 180 then
      raise exception 'invalid_location';
    end if;
    v_center := st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography;
  elsif v_geom is not null then
    v_center := st_pointonsurface(v_geom)::geography;
  else
    raise exception 'location_required';
  end if;

  if v_area is null then
    v_radius := least(greatest(coalesce(v_radius, 5000), 100), 100000);
    v_area := st_buffer(v_center, v_radius::float8);
  elsif v_radius is not null then
    v_radius := least(greatest(v_radius, 100), 100000);
  end if;

  insert into public.organizations (owner_id, name, org_type, categories, capabilities, center, radius_m, service_area, phone, approved)
  values (v_uid, left(v_name, 160), p_org_type, v_cats, v_caps, v_center, v_radius, v_area,
          left(nullif(btrim(coalesce(p_phone, '')), ''), 40), false)
  returning id into v_id;

  return v_id;
end
$$;

-- ================================================================ set_my_role (same signature)
-- Signed-in, non-anonymous, non-demo users only; never admin / command; admin and command accounts keep their role.
create or replace function public.set_my_role(p_role public.user_role)
returns public.user_role
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid     uuid := auth.uid();
  v_current text;
  v_demo    boolean;
begin
  if v_uid is null then
    raise exception 'auth_required';
  end if;
  if coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) then
    raise exception 'anonymous_not_allowed' using hint = 'Create an account first';
  end if;
  if p_role is null or p_role::text in ('admin', 'command') then
    raise exception 'role_not_allowed';
  end if;

  select p.role::text, p.is_demo into v_current, v_demo from public.profiles p where p.id = v_uid;
  if not found then
    insert into public.profiles (id, role) values (v_uid, p_role);
    return p_role;
  end if;
  if v_demo then
    raise exception 'demo_locked' using hint = 'Demo accounts keep their role; use Switch role instead';
  end if;
  if v_current in ('admin', 'command') then
    raise exception 'admin_locked';
  end if;

  update public.profiles set role = p_role where id = v_uid;
  return p_role;
end
$$;

-- ================================================================ demo admin is read-only
-- admin_guard() + the caller must not be a demo account (the demo admin is shared with judges).
create or replace function public.admin_write_guard()
returns void
language plpgsql stable security definer
set search_path = public, extensions
as $$
begin
  perform public.admin_guard();
  if exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_demo) then
    raise exception 'demo_admin_readonly' using hint = 'The demo admin account is read-only';
  end if;
end
$$;

create or replace function public.admin_set_role(p_user uuid, p_role public.user_role)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_p public.profiles;
begin
  perform public.admin_write_guard();
  if p_user = auth.uid() then
    raise exception 'cannot_change_self' using hint = 'Admins cannot change their own role';
  end if;
  if p_role is null then
    raise exception 'invalid_role';
  end if;
  update public.profiles set role = p_role where id = p_user returning * into v_p;
  if not found then
    raise exception 'user_not_found';
  end if;
  return jsonb_build_object('id', v_p.id, 'role', v_p.role);
end
$$;

create or replace function public.admin_set_trust(p_user uuid, p_trust real)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_p public.profiles;
begin
  perform public.admin_write_guard();
  if p_trust is null or p_trust::float8 = 'NaN'::float8 then
    raise exception 'invalid_trust';
  end if;
  update public.profiles set trust_score = least(greatest(p_trust, 0), 1) where id = p_user returning * into v_p;
  if not found then
    raise exception 'user_not_found';
  end if;
  return jsonb_build_object('id', v_p.id, 'trust_score', v_p.trust_score);
end
$$;

create or replace function public.approve_organization(p_org_id uuid, p_approved boolean)
returns void
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  perform public.admin_write_guard();
  update public.organizations set approved = coalesce(p_approved, false) where id = p_org_id;
  if not found then
    raise exception 'org_not_found';
  end if;
end
$$;

create or replace function public.admin_mark_spam(p_report uuid, p_spam boolean)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_r public.reports;
  v_c public.clusters;
begin
  perform public.admin_write_guard();
  update public.reports set
    is_spam = coalesce(p_spam, false),
    spam_reason = case when coalesce(p_spam, false) then coalesce(spam_reason, 'admin') else null end
  where id = p_report
  returning * into v_r;
  if not found then
    raise exception 'report_not_found';
  end if;
  if v_r.cluster_id is not null then
    v_c := public.recompute_cluster(v_r.cluster_id);
  end if;
  return jsonb_build_object('id', v_r.id, 'is_spam', v_r.is_spam, 'cluster_id', v_r.cluster_id,
                            'cluster_report_count', v_c.report_count);
end
$$;

-- Same body as 20261111000020_admin.sql + the demo guard: the fifth admin write RPC (resolving / disputing any pin
-- from the shared demo admin would change the live map for every judge).
create or replace function public.admin_set_cluster_status(p_cluster uuid, p_status public.report_status)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_c public.clusters;
begin
  perform public.admin_write_guard();
  if p_status is null then
    raise exception 'invalid_status';
  end if;
  update public.clusters set status = p_status where id = p_cluster returning * into v_c;
  if not found then
    raise exception 'cluster_not_found';
  end if;
  update public.reports set status = p_status where cluster_id = p_cluster and not is_spam and status <> p_status;
  v_c := public.recompute_cluster(p_cluster);
  return jsonb_build_object('id', v_c.id, 'status', v_c.status, 'report_count', v_c.report_count, 'confidence', v_c.confidence);
end
$$;

-- Same body as 20261111000020_admin.sql, but a demo admin sees masked phones / emails and cannot search by them.
create or replace function public.admin_list_users(
  p_search text default null,
  p_role   text default null,
  p_limit  int default 50,
  p_offset int default 0
)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_q    text := nullif(btrim(coalesce(p_search, '')), '');
  v_demo boolean;
  v      jsonb;
begin
  perform public.admin_guard();
  v_demo := exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_demo);

  with base as (
    select
      p.id, p.role, p.display_name,
      case when v_demo then public.mask_phone(p.phone) else p.phone end as phone,
      p.language, p.trust_score, p.is_demo, p.home_area, p.onboarded_at,
      p.last_location_at, p.created_at,
      case when v_demo and u.email is not null
           then left(u.email::text, 1) || '•••@' || split_part(u.email::text, '@', 2)
           else u.email::text end as email,
      case when v_demo then public.mask_phone(u.phone::text) else u.phone::text end as auth_phone,
      u.last_sign_in_at, coalesce(u.is_anonymous, false) as is_anonymous,
      (select count(*) from public.reports r where r.reporter_id = p.id)::int as report_count,
      (select count(*) from public.reports r where r.reporter_id = p.id and r.is_spam)::int as spam_count,
      (select count(*) from public.organizations o where o.owner_id = p.id)::int as org_count,
      (select count(*) from public.sos_sessions s where s.user_id = p.id)::int as sos_count
    from public.profiles p
    join auth.users u on u.id = p.id
    where (p_role is null or p_role = '' or p_role = 'all'
           or (p_role = 'anonymous' and coalesce(u.is_anonymous, false))
           or p.role::text = p_role)
      and (v_q is null
           or p.display_name ilike '%' || v_q || '%'
           or (not v_demo and (u.email ilike '%' || v_q || '%'
                               or p.phone ilike '%' || v_q || '%'
                               or u.phone ilike '%' || v_q || '%'))
           or p.home_area ilike '%' || v_q || '%'
           or p.id::text ilike v_q || '%')
  ),
  page as (
    select * from base
    order by coalesce(last_sign_in_at, created_at) desc nulls last, id
    limit least(greatest(coalesce(p_limit, 50), 1), 500) offset greatest(coalesce(p_offset, 0), 0)
  )
  select jsonb_build_object(
    'total', (select count(*) from base),
    'rows', coalesce((select jsonb_agg(to_jsonb(pg) order by coalesce(pg.last_sign_in_at, pg.created_at) desc nulls last, pg.id)
                      from page pg), '[]'::jsonb))
  into v;
  return v;
end
$$;

-- ================================================================ grants (explicit; replaced functions re-asserted)
revoke execute on function
  public.normalize_pk_phone(text),
  public.admin_write_guard(),
  public.complete_onboarding(text, text, text, text),
  public.register_organization(text, public.org_type, public.report_category[], float8, float8, int, text, json),
  public.set_my_role(public.user_role),
  public.admin_set_role(uuid, public.user_role),
  public.admin_set_trust(uuid, real),
  public.approve_organization(uuid, boolean),
  public.admin_mark_spam(uuid, boolean),
  public.admin_set_cluster_status(uuid, public.report_status),
  public.admin_list_users(text, text, int, int)
from public, anon, authenticated;

grant execute on function public.normalize_pk_phone(text) to anon, authenticated, service_role;
grant execute on function
  public.admin_write_guard(),
  public.complete_onboarding(text, text, text, text),
  public.register_organization(text, public.org_type, public.report_category[], float8, float8, int, text, json),
  public.set_my_role(public.user_role),
  public.admin_set_role(uuid, public.user_role),
  public.admin_set_trust(uuid, real),
  public.approve_organization(uuid, boolean),
  public.admin_mark_spam(uuid, boolean),
  public.admin_set_cluster_status(uuid, public.report_status),
  public.admin_list_users(text, text, int, int)
to authenticated, service_role;

notify pgrst, 'reload schema';
