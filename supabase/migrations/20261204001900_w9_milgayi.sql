-- W9: Mil Gayi (medicine) — docs/CONTRACT-PUKAAR.md §3.3 W9 row, §4.3 milgayi, §8.6.
--   tables     medicine_catalog (public read), medicine_requests, pharmacy_replies, medicine_reservations (RLS on all four)
--   rpc        find_pharmacies(p_lat, p_lng, p_radius_m [, p_demo, p_limit])   approved, on-shift, non-expired pharmacy
--                                                                            orgs within the radius, nearest first;
--                                                                            p_demo adds demo-broadcast pharmacies
--              expire_reservations()                                         held > 2 h -> expired (request reopens);
--                                                                            requests past expires_at -> expired
--   views      medicine_requests_v, pharmacy_queue_v (definer, masked: requester initial only, no phone, no raw text,
--              no prescription path; pharmacies see the request point rounded to ~100 m)
--   policies   own tables; agent_trace_select_milgayi (the §3.3 allowed exception on an F0 table)
--   realtime   pharmacy_replies (pharmacy chime + patient's live replies map), medicine_requests (owner status)
--   seed       118 common Pakistani medicines (brands + generics) grouped by salt + strength, so same-salt
--              alternatives exist; idempotent (inserts only missing rows, never edits existing ones)
-- Safety rules (code, never AI): alternatives = rows with the same salt_key only; reservations held 2 h; one held
-- reservation per request; one reply row per pharmacy per request. New enum values are compared as text only.
-- Idempotent: safe to re-run.

-- ================================================================ medicine_catalog
create table if not exists public.medicine_catalog (
  id               uuid primary key default gen_random_uuid(),
  brand            text not null check (length(btrim(brand)) between 2 and 120),
  salt             text not null check (length(btrim(salt)) between 2 and 200),
  strength         text,
  form             text not null check (form in ('tablet','capsule','syrup','injection','inhaler','drops','cream','other')),
  pack             text,
  typical_price_rs int check (typical_price_rs is null or typical_price_rs between 1 and 200000),
  -- lower(salt)||'|'||coalesce(lower(strength),'') with whitespace removed from the strength ("500 mg" = "500mg"), so
  -- same-salt alternatives never depend on how a strength was typed
  salt_key         text generated always as (
                     lower(regexp_replace(btrim(salt), '\s+', ' ', 'g')) || '|' ||
                     coalesce(lower(regexp_replace(strength, '\s+', '', 'g')), '')
                   ) stored,
  aliases          text[] not null default '{}',
  name_ur          text,
  rx_required      boolean not null default false,
  created_at       timestamptz not null default now()
);
create index if not exists medicine_catalog_salt_key_idx on public.medicine_catalog (salt_key);
create unique index if not exists medicine_catalog_identity_uidx
  on public.medicine_catalog (lower(brand), (coalesce(lower(regexp_replace(strength, '\s+', '', 'g')), '')), form);

-- ================================================================ medicine_requests
create table if not exists public.medicine_requests (
  id               uuid primary key default gen_random_uuid(),
  requester_id     uuid not null references public.profiles (id) on delete cascade,
  source           text not null check (source in ('voice','prescription_photo','text','hamdard')),
  raw_text         text check (raw_text is null or length(raw_text) <= 4000),
  catalog_id       uuid references public.medicine_catalog (id) on delete set null,
  medicine_name    text not null check (length(btrim(medicine_name)) between 1 and 200),
  strength         text,
  form             text,
  quantity         int check (quantity is null or quantity between 1 and 100),
  alternatives_ok  boolean not null default true,
  prescription_path text,                      -- private report-audio bucket: {uid}/rx/{uuid}.jpg (server reads it)
  location         extensions.geography(Point, 4326) not null,
  radius_m         int not null default 5000 check (radius_m between 500 and 50000),
  status           text not null default 'open'
                     check (status in ('open','widened','reserved','fulfilled','no_stock','cancelled','expired')),
  widened_at       timestamptz,
  conversation_id  uuid references public.conversations (id) on delete set null,
  client_id        text check (client_id is null or length(client_id) between 1 and 160),
  is_demo          boolean not null default false,
  location_mode    text check (location_mode is null or location_mode in ('islamabad','my_location')),
  match_method     text,                       -- exact | alias | fuzzy | salt | ai_text | prescription | none
  match_score      real,
  parse            jsonb not null default '{}' check (jsonb_typeof(parse) = 'object'),   -- AI reading + match details
  expires_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (requester_id, client_id)
);
create index if not exists medicine_requests_requester_idx on public.medicine_requests (requester_id, created_at desc);
create index if not exists medicine_requests_status_idx on public.medicine_requests (status, created_at desc);
create index if not exists medicine_requests_location_gix on public.medicine_requests using gist (location);

-- ================================================================ pharmacy_replies (one row per pharmacy per request)
create table if not exists public.pharmacy_replies (
  id             uuid primary key default gen_random_uuid(),
  request_id     uuid not null references public.medicine_requests (id) on delete cascade,
  org_id         uuid not null references public.organizations (id) on delete cascade,
  status         text not null default 'pending' check (status in ('pending','available','unavailable','alternative')),
  price_rs       int check (price_rs is null or price_rs between 1 and 500000),
  alt_catalog_id uuid references public.medicine_catalog (id) on delete set null,
  alt_text       text check (alt_text is null or length(alt_text) <= 300),
  distance_m     real,
  notified_at    timestamptz default now(),
  replied_at     timestamptz,
  replied_by     uuid references public.profiles (id) on delete set null,
  reserved_at    timestamptz,                  -- set while a held reservation points at this reply (pharmacy chime)
  updated_at     timestamptz not null default now(),
  unique (request_id, org_id)
);
create index if not exists pharmacy_replies_org_idx on public.pharmacy_replies (org_id, notified_at desc);
create index if not exists pharmacy_replies_request_idx on public.pharmacy_replies (request_id);

-- ================================================================ medicine_reservations (held 2 h)
create table if not exists public.medicine_reservations (
  id          uuid primary key default gen_random_uuid(),
  request_id  uuid not null references public.medicine_requests (id) on delete cascade,
  reply_id    uuid not null references public.pharmacy_replies (id) on delete cascade,
  org_id      uuid not null references public.organizations (id),
  user_id     uuid not null references public.profiles (id) on delete cascade,
  status      text not null default 'held' check (status in ('held','picked_up','expired','cancelled')),
  held_until  timestamptz not null,            -- created_at + interval '2 hours'
  created_at  timestamptz default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists medicine_reservations_request_idx on public.medicine_reservations (request_id, created_at desc);
create index if not exists medicine_reservations_org_idx on public.medicine_reservations (org_id, created_at desc);
create index if not exists medicine_reservations_user_idx on public.medicine_reservations (user_id, created_at desc);
create index if not exists medicine_reservations_held_idx on public.medicine_reservations (held_until) where status = 'held';
-- at most one held reservation per request
create unique index if not exists medicine_reservations_one_held_uidx
  on public.medicine_reservations (request_id) where status = 'held';

-- ================================================================ updated_at triggers (shared helper from the base schema)
drop trigger if exists medicine_requests_set_updated_at on public.medicine_requests;
create trigger medicine_requests_set_updated_at before update on public.medicine_requests
  for each row execute function public.set_updated_at();
drop trigger if exists pharmacy_replies_set_updated_at on public.pharmacy_replies;
create trigger pharmacy_replies_set_updated_at before update on public.pharmacy_replies
  for each row execute function public.set_updated_at();
drop trigger if exists medicine_reservations_set_updated_at on public.medicine_reservations;
create trigger medicine_reservations_set_updated_at before update on public.medicine_reservations
  for each row execute function public.set_updated_at();

-- ================================================================ RLS (no client writes: everything goes through the milgayi function)
alter table public.medicine_catalog      enable row level security;
alter table public.medicine_requests     enable row level security;
alter table public.pharmacy_replies      enable row level security;
alter table public.medicine_reservations enable row level security;

drop policy if exists medicine_catalog_select on public.medicine_catalog;
create policy medicine_catalog_select on public.medicine_catalog
  for select to anon, authenticated
  using (true);

drop policy if exists medicine_requests_select on public.medicine_requests;
create policy medicine_requests_select on public.medicine_requests
  for select to authenticated
  using (requester_id = (select auth.uid()) or (select public.is_command()));

-- the requester sees every reply to their request (live replies map); a pharmacy sees its own orgs' rows
drop policy if exists pharmacy_replies_select on public.pharmacy_replies;
create policy pharmacy_replies_select on public.pharmacy_replies
  for select to authenticated
  using (
    pharmacy_replies.org_id = any (public.my_org_ids())
    or exists (select 1 from public.medicine_requests r
               where r.id = pharmacy_replies.request_id and r.requester_id = (select auth.uid()))
    or (select public.is_command())
  );

drop policy if exists medicine_reservations_select on public.medicine_reservations;
create policy medicine_reservations_select on public.medicine_reservations
  for select to authenticated
  using (
    medicine_reservations.user_id = (select auth.uid())
    or medicine_reservations.org_id = any (public.my_org_ids())
    or (select public.is_command())
  );

-- §3.3 allowed exception on an F0 table: Mil Gayi trace rows for the requester and for the pharmacies broadcast to
drop policy if exists agent_trace_select_milgayi on public.agent_trace;
create policy agent_trace_select_milgayi on public.agent_trace
  for select to authenticated
  using (
    agent_trace.medicine_request_id is not null
    and (
      exists (select 1 from public.medicine_requests r
              where r.id = agent_trace.medicine_request_id and r.requester_id = (select auth.uid()))
      or exists (select 1 from public.pharmacy_replies pr
                 where pr.request_id = agent_trace.medicine_request_id and pr.org_id = any (public.my_org_ids()))
    )
  );

-- ================================================================ grants
revoke all on table public.medicine_catalog, public.medicine_requests, public.pharmacy_replies, public.medicine_reservations
  from anon, authenticated;
grant select on table public.medicine_catalog to anon, authenticated;
grant select on table public.medicine_requests, public.pharmacy_replies, public.medicine_reservations to authenticated;
grant all on table public.medicine_catalog, public.medicine_requests, public.pharmacy_replies, public.medicine_reservations
  to service_role;

-- ================================================================ find_pharmacies
-- Step 1 (geographic): approved, on-shift, non-expired pharmacy orgs whose location is within p_radius_m of the point,
-- nearest first. Step 2 (p_demo, judge sessions): demo-broadcast pharmacies (receives_all_demo_alerts) at any distance
-- that step 1 did not return, flagged via_demo_broadcast, at most 6. The milgayi function uses step 2 only as the
-- last resort, so a judge anywhere in Pakistan still reaches a pharmacy dashboard.
create or replace function public.find_pharmacies(
  p_lat      float8,
  p_lng      float8,
  p_radius_m float8 default 5000,
  p_demo     boolean default false,
  p_limit    int default 25
)
returns table (
  org_id             uuid,
  org_name           text,
  owner_id           uuid,
  lat                float8,
  lng                float8,
  distance_m         float8,
  is_demo            boolean,
  via_demo_broadcast boolean
)
language sql stable security definer
set search_path = public, extensions
as $$
  with pt as (
    select st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography as g
  ),
  geo as (
    select o.id, o.name, o.owner_id,
           st_y(o.center::geometry)::float8 as lat, st_x(o.center::geometry)::float8 as lng,
           st_distance(o.center, pt.g)::float8 as d, o.is_demo
    from public.organizations o, pt
    where o.org_type::text = 'pharmacy'
      and o.approved
      and o.available
      and (o.expires_at is null or o.expires_at > now())
      and st_dwithin(o.center, pt.g, least(greatest(coalesce(p_radius_m, 5000), 100), 50000))
    order by d
    limit greatest(1, least(coalesce(p_limit, 25), 50))
  ),
  demo as (
    select o.id, o.name, o.owner_id,
           st_y(o.center::geometry)::float8 as lat, st_x(o.center::geometry)::float8 as lng,
           st_distance(o.center, pt.g)::float8 as d, o.is_demo
    from public.organizations o, pt
    where coalesce(p_demo, false)
      and o.org_type::text = 'pharmacy'
      and o.approved
      and o.available
      and o.receives_all_demo_alerts
      and (o.expires_at is null or o.expires_at > now())
      and o.id not in (select geo.id from geo)
    order by d
    limit 6
  )
  select geo.id, geo.name, geo.owner_id, geo.lat, geo.lng, geo.d, geo.is_demo, false from geo
  union all
  select demo.id, demo.name, demo.owner_id, demo.lat, demo.lng, demo.d, demo.is_demo, true from demo;
$$;

-- ================================================================ expire_reservations (called by the function on every read)
create or replace function public.expire_reservations()
returns int
language plpgsql volatile security definer
set search_path = public, extensions
as $$
declare
  v_expired int := 0;
begin
  with ex as (
    update public.medicine_reservations m
       set status = 'expired'
     where m.status = 'held' and m.held_until <= now()
    returning m.request_id, m.reply_id
  ), reopen as (
    update public.medicine_requests r
       set status = case when r.widened_at is not null then 'widened' else 'open' end
     where r.id in (select ex.request_id from ex)
       and r.status = 'reserved'
       and not exists (select 1 from public.medicine_reservations h
                       where h.request_id = r.id and h.status = 'held' and h.held_until > now())
    returning r.id
  ), unflag as (
    update public.pharmacy_replies p
       set reserved_at = null
     where p.id in (select ex.reply_id from ex)
    returning p.id
  )
  select count(*) into v_expired from ex;

  update public.medicine_requests r
     set status = 'expired'
   where r.status in ('open', 'widened', 'no_stock')
     and r.expires_at is not null
     and r.expires_at <= now();

  return v_expired;
end
$$;

revoke execute on function public.find_pharmacies(float8, float8, float8, boolean, int), public.expire_reservations()
  from public, anon, authenticated;
grant execute on function public.find_pharmacies(float8, float8, float8, boolean, int), public.expire_reservations()
  to service_role;

-- ================================================================ masked definer views
-- medicine_requests_v: the requester's own requests (exact point), requests broadcast to the caller's pharmacy orgs
-- (requester initial only, point rounded to ~100 m), everything for command/admin. Never phone, raw text or the
-- prescription path.
create or replace view public.medicine_requests_v
with (security_invoker = false) as
select
  r.id,
  r.medicine_name,
  r.strength,
  r.form,
  r.quantity,
  r.catalog_id,
  c.brand            as matched_brand,
  c.salt             as matched_salt,
  c.strength         as matched_strength,
  c.form             as matched_form,
  c.pack             as matched_pack,
  c.typical_price_rs as matched_price_rs,
  r.alternatives_ok,
  case when r.requester_id = auth.uid() or public.is_command()
       then st_y(r.location::geometry) else round(st_y(r.location::geometry)::numeric, 3)::float8 end as lat,
  case when r.requester_id = auth.uid() or public.is_command()
       then st_x(r.location::geometry) else round(st_x(r.location::geometry)::numeric, 3)::float8 end as lng,
  r.radius_m,
  r.status,
  (r.requester_id = auth.uid()) as is_mine,
  coalesce(upper(nullif(left(btrim(p.display_name), 1), '')) || '.', 'Citizen') as requester_label,
  (r.prescription_path is not null) as has_prescription,
  r.source,
  r.is_demo,
  r.widened_at,
  r.expires_at,
  r.created_at,
  r.updated_at
from public.medicine_requests r
left join public.medicine_catalog c on c.id = r.catalog_id
left join public.profiles p on p.id = r.requester_id
where r.requester_id = auth.uid()
   or public.is_command()
   or exists (select 1 from public.pharmacy_replies pr
              where pr.request_id = r.id and pr.org_id = any (public.my_org_ids()));

-- pharmacy_queue_v: one row per (request, pharmacy org) for the caller's pharmacy orgs (command/admin: all), with the
-- org's own reply and the held reservation at that org, if any.
create or replace view public.pharmacy_queue_v
with (security_invoker = false) as
select
  pr.id              as reply_id,
  pr.org_id,
  o.name             as org_name,
  st_y(o.center::geometry) as org_lat,
  st_x(o.center::geometry) as org_lng,
  r.id               as request_id,
  r.medicine_name,
  r.strength,
  r.form,
  r.quantity,
  r.catalog_id,
  c.brand            as matched_brand,
  c.salt             as matched_salt,
  c.strength         as matched_strength,
  c.form             as matched_form,
  c.typical_price_rs as matched_price_rs,
  r.alternatives_ok,
  (r.prescription_path is not null) as has_prescription,
  coalesce(upper(nullif(left(btrim(p.display_name), 1), '')) || '.', 'Citizen') as requester_label,
  r.status           as request_status,
  r.radius_m,
  r.is_demo,
  r.created_at       as request_created_at,
  pr.status          as reply_status,
  pr.price_rs,
  pr.alt_catalog_id,
  pr.alt_text,
  pr.distance_m,
  pr.notified_at,
  pr.replied_at,
  pr.reserved_at,
  m.id               as reservation_id,
  m.status           as reservation_status,
  m.held_until
from public.pharmacy_replies pr
join public.medicine_requests r on r.id = pr.request_id
join public.organizations o on o.id = pr.org_id
left join public.medicine_catalog c on c.id = r.catalog_id
left join public.profiles p on p.id = r.requester_id
left join lateral (
  select mr.id, mr.status, mr.held_until
  from public.medicine_reservations mr
  where mr.reply_id = pr.id
  order by mr.created_at desc
  limit 1
) m on true
where pr.org_id = any (public.my_org_ids())
   or public.is_command();

revoke all on table public.medicine_requests_v, public.pharmacy_queue_v from public, anon;
grant select on table public.medicine_requests_v, public.pharmacy_queue_v to authenticated;
grant select on table public.medicine_requests_v, public.pharmacy_queue_v to service_role;

-- ================================================================ realtime
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'pharmacy_replies') then
    alter publication supabase_realtime add table public.pharmacy_replies;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'medicine_requests') then
    alter publication supabase_realtime add table public.medicine_requests;
  end if;
end
$$;

-- ================================================================ seed: common Pakistani medicines (approximate prices)
-- Brands and generics grouped by salt + strength so same-salt alternatives exist. Prices are typical retail per pack
-- (approximate; pharmacies quote their own price). Controlled substances are deliberately left out.
insert into public.medicine_catalog (brand, salt, strength, form, pack, typical_price_rs, name_ur, aliases, rx_required)
select v.brand, v.salt, v.strength, v.form, v.pack, v.price, v.name_ur, v.aliases, v.rx
from (values
  -- pain / fever
  ('Panadol', 'Paracetamol', '500 mg', 'tablet', '10 tablets', 45, 'پیناڈول', array['panadol','panadole','panadool','پینا ڈول','پناڈول'], false),
  ('Calpol', 'Paracetamol', '500 mg', 'tablet', '10 tablets', 40, 'کیلپول', array['calpol','kalpol','کالپول'], false),
  ('Febrol', 'Paracetamol', '500 mg', 'tablet', '10 tablets', 35, 'فیبرول', array['febrol'], false),
  ('Paracetamol (generic)', 'Paracetamol', '500 mg', 'tablet', '10 tablets', 25, 'پیراسیٹامول', array['paracetamol','parasetamol','paracitamol','پیراسٹامول'], false),
  ('Calpol Syrup', 'Paracetamol', '120 mg/5 ml', 'syrup', '60 ml', 150, 'کیلپول سیرپ', array['calpol syrup','calpol suspension'], false),
  ('Panadol Syrup', 'Paracetamol', '120 mg/5 ml', 'syrup', '60 ml', 160, 'پیناڈول سیرپ', array['panadol syrup','panadol suspension'], false),
  ('Disprol Suspension', 'Paracetamol', '120 mg/5 ml', 'syrup', '90 ml', 140, 'ڈسپرول', array['disprol'], false),
  ('Panadol Extra', 'Paracetamol + Caffeine', '500 mg/65 mg', 'tablet', '10 tablets', 75, 'پیناڈول ایکسٹرا', array['panadol extra'], false),
  ('Brufen', 'Ibuprofen', '400 mg', 'tablet', '20 tablets', 160, 'بروفین', array['brufen','brufin','brofen','بروفن'], false),
  ('Ibuprofen (generic)', 'Ibuprofen', '400 mg', 'tablet', '20 tablets', 90, 'آئبوپروفین', array['ibuprofen'], false),
  ('Brufen Syrup', 'Ibuprofen', '100 mg/5 ml', 'syrup', '90 ml', 140, 'بروفین سیرپ', array['brufen syrup','brufen suspension'], false),
  ('Nurofen for Children', 'Ibuprofen', '100 mg/5 ml', 'syrup', '100 ml', 380, 'نیوروفین', array['nurofen'], false),
  ('Arinac', 'Ibuprofen + Pseudoephedrine', '200 mg/30 mg', 'tablet', '10 tablets', 130, 'ارینیک', array['arinac','arinak','آرینیک'], false),
  ('Ponstan Forte', 'Mefenamic Acid', '500 mg', 'tablet', '20 tablets', 300, 'پونسٹان فورٹ', array['ponstan','ponstan forte','ponston','پونسٹان'], false),
  ('Mefenamic Acid (generic)', 'Mefenamic Acid', '500 mg', 'tablet', '20 tablets', 160, null, array['mefenamic acid'], false),
  ('Caflam', 'Diclofenac Potassium', '50 mg', 'tablet', '20 tablets', 320, 'کیفلام', array['caflam','kaflam','کافلام'], true),
  ('Diclofenac Potassium (generic)', 'Diclofenac Potassium', '50 mg', 'tablet', '20 tablets', 150, null, array['diclofenac potassium'], true),
  ('Voltral', 'Diclofenac Sodium', '50 mg', 'tablet', '20 tablets', 260, 'وولٹرال', array['voltral','voltaren'], true),
  ('Dicloran', 'Diclofenac Sodium', '50 mg', 'tablet', '20 tablets', 200, 'ڈائکلوران', array['dicloran','diclofenac'], true),
  ('Disprin', 'Aspirin', '300 mg', 'tablet', '10 soluble tablets', 30, 'ڈسپرین', array['disprin','dispirin','ڈسپرن'], false),
  ('Loprin', 'Aspirin', '75 mg', 'tablet', '30 tablets', 90, 'لوپرین', array['loprin'], false),
  ('Ascard 75', 'Aspirin', '75 mg', 'tablet', '30 tablets', 85, 'ایسکارڈ', array['ascard'], false),
  -- antibiotics
  ('Augmentin 625', 'Amoxicillin + Clavulanic Acid', '625 mg', 'tablet', '6 tablets', 850, 'آگمنٹن', array['augmentin','augmantin','agmentin','aogmentin','augmenten','آگمینٹن','اگمنٹن','آگمنٹن'], true),
  ('Amclav 625', 'Amoxicillin + Clavulanic Acid', '625 mg', 'tablet', '6 tablets', 560, 'ایم کلاو', array['amclav'], true),
  ('Calamox 625', 'Amoxicillin + Clavulanic Acid', '625 mg', 'tablet', '6 tablets', 520, 'کیلاموکس', array['calamox'], true),
  ('Augmentin 1g', 'Amoxicillin + Clavulanic Acid', '1 g', 'tablet', '6 tablets', 1150, 'آگمنٹن 1 گرام', array['augmentin 1g','augmentin 1000'], true),
  ('Amclav 1g', 'Amoxicillin + Clavulanic Acid', '1 g', 'tablet', '6 tablets', 760, null, array['amclav 1g'], true),
  ('Augmentin DS Syrup', 'Amoxicillin + Clavulanic Acid', '312.5 mg/5 ml', 'syrup', '60 ml', 480, 'آگمنٹن سیرپ', array['augmentin syrup','augmentin ds','augmentin suspension'], true),
  ('Amclav DS Syrup', 'Amoxicillin + Clavulanic Acid', '312.5 mg/5 ml', 'syrup', '60 ml', 330, null, array['amclav syrup','amclav ds'], true),
  ('Amoxil', 'Amoxicillin', '500 mg', 'capsule', '20 capsules', 380, 'اموکسل', array['amoxil','amoxyl','amoxicillin','اموکسیل'], true),
  ('Amoxicillin (generic)', 'Amoxicillin', '500 mg', 'capsule', '20 capsules', 220, null, array['amoxicillin generic'], true),
  ('Velosef', 'Cephradine', '500 mg', 'capsule', '12 capsules', 520, 'ویلوسیف', array['velosef','vilosef'], true),
  ('Cephradine (generic)', 'Cephradine', '500 mg', 'capsule', '12 capsules', 300, null, array['cephradine'], true),
  ('Flagyl', 'Metronidazole', '400 mg', 'tablet', '10 tablets', 130, 'فلیجل', array['flagyl','flagel','falgyl','فلیجائل'], true),
  ('Metronidazole (generic)', 'Metronidazole', '400 mg', 'tablet', '10 tablets', 70, null, array['metronidazole'], true),
  ('Flagyl Suspension', 'Metronidazole', '200 mg/5 ml', 'syrup', '90 ml', 160, 'فلیجل سیرپ', array['flagyl syrup','flagyl suspension'], true),
  ('Ciproxin', 'Ciprofloxacin', '500 mg', 'tablet', '10 tablets', 650, 'سپروکسن', array['ciproxin','cipro'], true),
  ('Novidat', 'Ciprofloxacin', '500 mg', 'tablet', '10 tablets', 400, 'نوویڈیٹ', array['novidat','novidaat','نووی ڈیٹ'], true),
  ('Azomax', 'Azithromycin', '500 mg', 'capsule', '6 capsules', 680, 'ازومیکس', array['azomax','azomex'], true),
  ('Zetro', 'Azithromycin', '500 mg', 'tablet', '6 tablets', 620, 'زیٹرو', array['zetro'], true),
  ('Azomax Suspension', 'Azithromycin', '200 mg/5 ml', 'syrup', '15 ml', 360, null, array['azomax syrup','azomax suspension'], true),
  ('Zetro Suspension', 'Azithromycin', '200 mg/5 ml', 'syrup', '15 ml', 340, null, array['zetro syrup','zetro suspension'], true),
  ('Klaricid', 'Clarithromycin', '500 mg', 'tablet', '10 tablets', 1250, 'کلیریسڈ', array['klaricid','klarisid'], true),
  ('Claritek', 'Clarithromycin', '500 mg', 'tablet', '10 tablets', 980, 'کلیریٹیک', array['claritek'], true),
  ('Leflox', 'Levofloxacin', '500 mg', 'tablet', '10 tablets', 560, 'لیفلوکس', array['leflox'], true),
  ('Tavanic', 'Levofloxacin', '500 mg', 'tablet', '5 tablets', 900, null, array['tavanic'], true),
  ('Rocephin', 'Ceftriaxone', '1 g', 'injection', '1 vial', 680, 'روسیفن', array['rocephin','rocefin'], true),
  ('Oxidil', 'Ceftriaxone', '1 g', 'injection', '1 vial', 430, 'آکسیڈل', array['oxidil'], true),
  -- stomach
  ('Risek', 'Omeprazole', '20 mg', 'capsule', '14 capsules', 390, 'رائزک', array['risek','risec','rizek','رائیزک','ریسک'], false),
  ('Omeprazole (generic)', 'Omeprazole', '20 mg', 'capsule', '14 capsules', 200, null, array['omeprazole','omiprazole'], false),
  ('Risek 40', 'Omeprazole', '40 mg', 'capsule', '14 capsules', 620, null, array['risek 40'], false),
  ('Nexum', 'Esomeprazole', '40 mg', 'tablet', '14 tablets', 660, 'نیکسم', array['nexum','esomeprazole'], true),
  ('Nexium', 'Esomeprazole', '40 mg', 'tablet', '14 tablets', 950, 'نیکسیم', array['nexium'], true),
  ('Controloc', 'Pantoprazole', '40 mg', 'tablet', '14 tablets', 620, null, array['controloc','pantoprazole'], true),
  ('Pantoprazole (generic)', 'Pantoprazole', '40 mg', 'tablet', '14 tablets', 330, null, array['pantoprazole generic'], true),
  ('Motilium', 'Domperidone', '10 mg', 'tablet', '20 tablets', 260, 'موٹیلیم', array['motilium','motilum'], false),
  ('Domperidone (generic)', 'Domperidone', '10 mg', 'tablet', '20 tablets', 140, null, array['domperidone'], false),
  ('Gravinate', 'Dimenhydrinate', '50 mg', 'tablet', '10 tablets', 70, 'گریوینیٹ', array['gravinate','gravinet'], false),
  ('Imodium', 'Loperamide', '2 mg', 'capsule', '6 capsules', 160, 'ایموڈیم', array['imodium','loperamide'], false),
  ('Duspatalin', 'Mebeverine', '135 mg', 'tablet', '30 tablets', 620, null, array['duspatalin','mebeverine'], true),
  ('Colofac', 'Mebeverine', '135 mg', 'tablet', '30 tablets', 560, null, array['colofac'], true),
  ('Mucaine', 'Oxethazaine + Aluminium Hydroxide + Magnesium Hydroxide', '10 mg/291 mg/98 mg per 5 ml', 'syrup', '120 ml', 260, 'میوکین', array['mucaine','mucain'], false),
  ('Gaviscon', 'Sodium Alginate + Sodium Bicarbonate + Calcium Carbonate', '500 mg/267 mg/160 mg per 10 ml', 'syrup', '120 ml', 460, 'گیویسکون', array['gaviscon'], false),
  ('Duphalac', 'Lactulose', '3.35 g/5 ml', 'syrup', '120 ml', 560, null, array['duphalac','lactulose'], false),
  ('Lilac', 'Lactulose', '3.35 g/5 ml', 'syrup', '120 ml', 420, null, array['lilac'], false),
  ('Nimkol ORS', 'Oral Rehydration Salts', '1 sachet', 'other', '1 sachet', 30, 'نمکول', array['nimkol','namkol','ors','او آر ایس'], false),
  ('ORS (WHO formula)', 'Oral Rehydration Salts', '1 sachet', 'other', '1 sachet', 25, 'او آر ایس', array['ors sachet','oral rehydration'], false),
  ('Zentel', 'Albendazole', '400 mg', 'tablet', '1 tablet', 120, 'زینٹل', array['zentel','albendazole'], false),
  ('Albendazole (generic)', 'Albendazole', '400 mg', 'tablet', '1 tablet', 60, null, array['albendazole generic'], false),
  ('Zofran', 'Ondansetron', '4 mg', 'tablet', '10 tablets', 750, null, array['zofran','ondansetron'], true),
  ('Ondansetron (generic)', 'Ondansetron', '4 mg', 'tablet', '10 tablets', 380, null, array['ondansetron generic'], true),
  -- diabetes
  ('Glucophage', 'Metformin', '500 mg', 'tablet', '30 tablets', 160, 'گلوکوفیج', array['glucophage','glucofage','metformin','گلوکو فیج'], true),
  ('Neodipar', 'Metformin', '500 mg', 'tablet', '30 tablets', 120, null, array['neodipar'], true),
  ('Glucophage 850', 'Metformin', '850 mg', 'tablet', '30 tablets', 230, null, array['glucophage 850'], true),
  ('Getryl', 'Glimepiride', '2 mg', 'tablet', '20 tablets', 360, 'گیٹرل', array['getryl'], true),
  ('Amaryl', 'Glimepiride', '2 mg', 'tablet', '30 tablets', 620, 'ایمرل', array['amaryl'], true),
  ('Diamicron MR', 'Gliclazide', '60 mg', 'tablet', '30 tablets', 700, null, array['diamicron','gliclazide'], true),
  ('Mixtard 30', 'Human Insulin 30/70', '100 IU/ml', 'injection', '10 ml vial', 1150, 'مکسٹارڈ', array['mixtard','insulin','insolin','انسولین'], true),
  ('Humulin 70/30', 'Human Insulin 30/70', '100 IU/ml', 'injection', '10 ml vial', 1250, 'ہیومولن', array['humulin'], true),
  ('Lantus', 'Insulin Glargine', '100 IU/ml', 'injection', '3 ml pen', 2900, 'لینٹس', array['lantus'], true),
  -- heart / blood pressure
  ('Norvasc', 'Amlodipine', '5 mg', 'tablet', '20 tablets', 460, 'نورواسک', array['norvasc','amlodipine'], true),
  ('Amlodipine (generic)', 'Amlodipine', '5 mg', 'tablet', '20 tablets', 180, null, array['amlodipine generic'], true),
  ('Norvasc 10', 'Amlodipine', '10 mg', 'tablet', '20 tablets', 660, null, array['norvasc 10'], true),
  ('Tenormin', 'Atenolol', '50 mg', 'tablet', '14 tablets', 210, 'ٹینورمن', array['tenormin','atenolol'], true),
  ('Atenolol (generic)', 'Atenolol', '50 mg', 'tablet', '14 tablets', 90, null, array['atenolol generic'], true),
  ('Concor', 'Bisoprolol', '5 mg', 'tablet', '30 tablets', 460, 'کونکور', array['concor','bisoprolol'], true),
  ('Cozaar', 'Losartan', '50 mg', 'tablet', '14 tablets', 460, 'کوزار', array['cozaar','losartan'], true),
  ('Losartan (generic)', 'Losartan', '50 mg', 'tablet', '14 tablets', 220, null, array['losartan generic'], true),
  ('Lipiget', 'Atorvastatin', '20 mg', 'tablet', '10 tablets', 360, 'لیپیجیٹ', array['lipiget','atorvastatin'], true),
  ('Lipitor', 'Atorvastatin', '20 mg', 'tablet', '30 tablets', 1250, 'لیپیٹر', array['lipitor'], true),
  ('Crestor', 'Rosuvastatin', '10 mg', 'tablet', '14 tablets', 920, null, array['crestor','rosuvastatin'], true),
  ('Rosuvastatin (generic)', 'Rosuvastatin', '10 mg', 'tablet', '14 tablets', 400, null, array['rosuvastatin generic'], true),
  ('Plavix', 'Clopidogrel', '75 mg', 'tablet', '14 tablets', 950, 'پلاویکس', array['plavix','clopidogrel'], true),
  ('Clopidogrel (generic)', 'Clopidogrel', '75 mg', 'tablet', '14 tablets', 380, null, array['clopidogrel generic'], true),
  ('Angised', 'Glyceryl Trinitrate', '0.5 mg', 'tablet', '25 tablets', 110, 'اینجیسڈ', array['angised','angisid','nitroglycerin'], true),
  -- breathing / allergy
  ('Ventolin Inhaler', 'Salbutamol', '100 mcg/dose', 'inhaler', '200 doses', 480, 'وینٹولن انہیلر', array['ventolin','ventolin inhaler','inhaler','salbutamol','انہیلر'], false),
  ('Salbutamol Inhaler (generic)', 'Salbutamol', '100 mcg/dose', 'inhaler', '200 doses', 330, null, array['salbutamol inhaler'], false),
  ('Ventolin Syrup', 'Salbutamol', '2 mg/5 ml', 'syrup', '60 ml', 95, null, array['ventolin syrup'], false),
  ('Seretide', 'Fluticasone + Salmeterol', '125 mcg/25 mcg', 'inhaler', '120 doses', 1550, null, array['seretide'], true),
  ('Montiget', 'Montelukast', '10 mg', 'tablet', '14 tablets', 560, 'مونٹیجیٹ', array['montiget','montelukast'], true),
  ('Singulair', 'Montelukast', '10 mg', 'tablet', '14 tablets', 920, null, array['singulair'], true),
  ('Zyrtec', 'Cetirizine', '10 mg', 'tablet', '10 tablets', 260, 'زرٹیک', array['zyrtec','cetirizine'], false),
  ('Rigix', 'Cetirizine', '10 mg', 'tablet', '10 tablets', 160, 'ریجکس', array['rigix'], false),
  ('Zyrtec Syrup', 'Cetirizine', '5 mg/5 ml', 'syrup', '60 ml', 220, null, array['zyrtec syrup'], false),
  ('Rigix Syrup', 'Cetirizine', '5 mg/5 ml', 'syrup', '60 ml', 160, null, array['rigix syrup'], false),
  ('Telfast', 'Fexofenadine', '120 mg', 'tablet', '10 tablets', 460, null, array['telfast','fexofenadine'], false),
  ('Fexet', 'Fexofenadine', '120 mg', 'tablet', '10 tablets', 360, null, array['fexet'], false),
  ('Piriton', 'Chlorpheniramine', '4 mg', 'tablet', '10 tablets', 35, 'پریٹون', array['piriton'], false),
  ('Hydryllin', 'Aminophylline + Diphenhydramine + Ammonium Chloride', '32 mg/8 mg/30 mg per 5 ml', 'syrup', '120 ml', 160, 'ہائیڈریلین', array['hydryllin','hydrilin','ہائیڈرلین'], false),
  -- vitamins
  ('Surbex-Z', 'Multivitamin + Zinc', null, 'tablet', '30 tablets', 680, 'سربیکس زیڈ', array['surbex','surbex z'], false),
  ('CaC-1000 Plus', 'Calcium Lactate Gluconate + Calcium Carbonate + Vitamin C', '1000 mg', 'tablet', '10 effervescent tablets', 320, null, array['cac 1000','cac'], false),
  ('Folic Acid (generic)', 'Folic Acid', '5 mg', 'tablet', '30 tablets', 60, 'فولک ایسڈ', array['folic acid','folic'], false),
  -- skin / eyes / steroids
  ('Canesten Cream', 'Clotrimazole', '1%', 'cream', '20 g', 360, null, array['canesten','clotrimazole'], false),
  ('Polyfax Ointment', 'Polymyxin B + Bacitracin', '10000 IU/500 IU per g', 'cream', '20 g', 320, 'پولی فیکس', array['polyfax'], false),
  ('Fucidin Cream', 'Fusidic Acid', '2%', 'cream', '15 g', 480, null, array['fucidin','fusidic'], true),
  ('Betnovate Cream', 'Betamethasone Valerate', '0.1%', 'cream', '30 g', 230, null, array['betnovate'], true),
  ('Tobradex', 'Tobramycin + Dexamethasone', '0.3%/0.1%', 'drops', '5 ml', 520, null, array['tobradex','eye drops'], true),
  ('Deltacortril', 'Prednisolone', '5 mg', 'tablet', '30 tablets', 120, null, array['deltacortril','prednisolone'], true)
) as v(brand, salt, strength, form, pack, price, name_ur, aliases, rx)
where not exists (
  select 1 from public.medicine_catalog c
  where lower(c.brand) = lower(v.brand)
    and coalesce(lower(regexp_replace(c.strength, '\s+', '', 'g')), '') = coalesce(lower(regexp_replace(v.strength, '\s+', '', 'g')), '')
    and c.form = v.form
);

-- ================================================================ self-check
do $$
declare
  v_rows int;
  v_alt_groups int;
begin
  select count(*) into v_rows from public.medicine_catalog;
  if v_rows < 60 then
    raise exception 'w9 self-check: medicine_catalog has % rows, expected at least 60', v_rows;
  end if;
  select count(*) into v_alt_groups
  from (select salt_key from public.medicine_catalog group by salt_key having count(*) >= 2) g;
  if v_alt_groups < 20 then
    raise exception 'w9 self-check: only % salt groups have a same-salt alternative, expected at least 20', v_alt_groups;
  end if;
  -- the salt key ignores whitespace in the strength: "500 mg" and "500mg" are the same product strength
  if (select salt_key from public.medicine_catalog where brand = 'Panadol' and form = 'tablet' limit 1)
     is distinct from 'paracetamol|500mg' then
    raise exception 'w9 self-check: unexpected salt_key format';
  end if;
end
$$;
