-- W8 — Qatra (blood) + Phase-1 Care Coordinator (docs/CONTRACT-PUKAAR.md §3.3, §3.4, §8.1; spec §4 "Qatra", §8).
--   tables     blood_donors, blood_requests, blood_donor_responses (RLS on all three; contact_phone and donor
--              locations are never readable cross-user except through the masked definer views)
--   rules      blood_compatible(text)            recipient -> donor groups (mirror of _shared/blood.ts, §8.1)
--              qatra_donation_interval_days()    90 (mirror of DONATION_INTERVAL_DAYS)
--              blood_donor_eligible(date, date)  last donation >= 90 Pakistan calendar days ago (mirror of isEligible)
--              find_eligible_donors(...)         nearest available, compatible, eligible donors not yet asked
--   views      blood_requests_v, donor_tasks_v, hospital_blood_queue_v (definer, phones masked)
--   RPCs       qatra_register_donor(...) (authenticated), qatra_ensure_demo_donor(uuid, text) (service role)
--   helpers    qatra_viewer_role(uuid) (caller's relation), qatra_redact_text(text) (views), and for the qatra Edge
--              Function (service role): qatra_handler_orgs(uuid), qatra_notify_batch(uuid, int) (atomic next batch),
--              qatra_record_donation(uuid, int, uuid) (atomic donated -> fulfilled -> others released),
--              qatra_bump_duplicate(uuid, text[])
--   care       qatra_care_coordinator_check(uuid): an accident cluster that is dispatched AND has heavy_bleeding = yes
--              or conscious = no gets ONE suggested O- standby request at the nearest hospital, status 'held'
--              (held_reason 'standby_pending_hospital') until the hospital confirms; triggers on assignments and
--              report_attributes call it; every step is written to agent_trace (agent 'care_coordinator').
--              Safety-critical logic is code, never AI.
--   policies   own rows; hospital / blood bank via qatra_org_can_see(); agent_trace_select_qatra (allowed F0 exception)
--   realtime   blood_requests, blood_donor_responses
--   seeds      donor rows for the seeded demo citizens and existing per-device judge accounts (demo rows only)
--   self-check raises if blood_compatible() differs from §8.1 for any of the 64 pairs or if find_eligible_donors
--              does not use the 90-day rule.
-- New enum values (hospital, blood_bank, accident) appear only as text comparisons (§3 enum literal rule).
-- Idempotent: IF NOT EXISTS / OR REPLACE / DROP ... IF EXISTS everywhere.

-- ================================================================ tables
create table if not exists public.blood_donors (
  user_id          uuid primary key references public.profiles (id) on delete cascade,
  blood_group      text not null
                   constraint blood_donors_group_chk check (blood_group in ('O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+')),
  last_donation_at date,
  available        boolean not null default true,
  location         extensions.geography(Point, 4326),
  area_label       text constraint blood_donors_area_len_chk check (area_label is null or length(area_label) <= 120),
  is_demo          boolean not null default false,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create table if not exists public.blood_requests (
  id                 uuid primary key default gen_random_uuid(),
  requester_id       uuid not null references public.profiles (id) on delete cascade,
  source             text not null
                     constraint blood_requests_source_chk check (source in ('voice', 'whatsapp_forward', 'form', 'hamdard', 'care_coordinator')),
  raw_text           text constraint blood_requests_raw_len_chk check (raw_text is null or length(raw_text) <= 4000),
  blood_group        text not null
                     constraint blood_requests_group_chk check (blood_group in ('O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+')),
  component          text not null default 'whole_blood'
                     constraint blood_requests_component_chk check (component in ('whole_blood', 'packed_cells', 'platelets', 'plasma')),
  units              int not null default 1 constraint blood_requests_units_chk check (units between 1 and 20),
  units_fulfilled    int not null default 0 constraint blood_requests_units_fulfilled_chk check (units_fulfilled >= 0),
  hospital_name      text constraint blood_requests_hospital_len_chk check (hospital_name is null or length(hospital_name) <= 160),
  hospital_org_id    uuid references public.organizations (id) on delete set null,
  location           extensions.geography(Point, 4326) not null,
  needed_by          timestamptz,
  contact_phone      text,             -- E.164; only ever shown through mask_phone()
  status             text not null default 'open'
                     constraint blood_requests_status_chk check (status in ('held', 'open', 'matching', 'donor_en_route', 'fulfilled', 'cancelled', 'expired')),
  fraud_flags        text[] not null default '{}',
  held_reason        text,
  verified_at        timestamptz,
  verified_by        uuid references public.profiles (id) on delete set null,
  dedupe_hash        text,
  merged_into        uuid references public.blood_requests (id) on delete set null,
  duplicate_count    int not null default 1 constraint blood_requests_dup_chk check (duplicate_count >= 1),
  related_cluster_id uuid references public.clusters (id) on delete set null,
  conversation_id    uuid references public.conversations (id) on delete set null,
  client_id          text,
  notify_batch       int not null default 0 constraint blood_requests_batch_chk check (notify_batch >= 0),
  is_demo            boolean not null default false,
  fulfilled_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  -- W8 addition (optional): request fields were extracted by the AI parser -> shown as "AI-assessed"
  ai_parsed          boolean not null default false,
  constraint blood_requests_requester_client_key unique (requester_id, client_id)
);

create table if not exists public.blood_donor_responses (
  id               uuid primary key default gen_random_uuid(),
  request_id       uuid not null references public.blood_requests (id) on delete cascade,
  donor_id         uuid not null references public.profiles (id) on delete cascade,
  batch            int not null default 1,
  status           text not null default 'notified'
                   constraint blood_donor_responses_status_chk check (status in
                     ('notified', 'accepted', 'declined', 'en_route', 'arrived', 'donated', 'released', 'cancelled')),
  notified_at      timestamptz default now(),
  responded_at     timestamptz,
  eta_s            int,
  last_location    extensions.geography(Point, 4326),
  last_location_at timestamptz,
  donated_at       timestamptz,
  confirmed_by     uuid references public.profiles (id) on delete set null,
  constraint blood_donor_responses_request_donor_key unique (request_id, donor_id)
);

-- ================================================================ indexes
create index if not exists blood_donors_location_idx on public.blood_donors using gist (location) where available;
create index if not exists blood_donors_group_idx on public.blood_donors (blood_group) where available;
create index if not exists blood_requests_location_idx on public.blood_requests using gist (location);
create index if not exists blood_requests_status_idx on public.blood_requests (status, created_at desc);
create index if not exists blood_requests_requester_idx on public.blood_requests (requester_id, created_at desc);
create index if not exists blood_requests_hospital_idx on public.blood_requests (hospital_org_id, created_at desc)
  where hospital_org_id is not null;
create index if not exists blood_requests_dedupe_idx on public.blood_requests (dedupe_hash, created_at desc)
  where dedupe_hash is not null and merged_into is null;
create index if not exists blood_requests_cluster_idx on public.blood_requests (related_cluster_id)
  where related_cluster_id is not null;
-- one Care Coordinator standby per accident cluster
create unique index if not exists blood_requests_care_cluster_uq on public.blood_requests (related_cluster_id)
  where source = 'care_coordinator' and related_cluster_id is not null;
create index if not exists blood_donor_responses_request_idx on public.blood_donor_responses (request_id, status);
create index if not exists blood_donor_responses_donor_idx on public.blood_donor_responses (donor_id, status);

-- ================================================================ updated_at
drop trigger if exists blood_donors_set_updated_at on public.blood_donors;
create trigger blood_donors_set_updated_at before update on public.blood_donors
  for each row execute function public.set_updated_at();
drop trigger if exists blood_requests_set_updated_at on public.blood_requests;
create trigger blood_requests_set_updated_at before update on public.blood_requests
  for each row execute function public.set_updated_at();

-- A donor's status / ETA change touches the parent request, so the requester (who may read only the request row)
-- gets a realtime UPDATE and re-fetches the masked view.
create or replace function public.qatra_touch_request()
returns trigger
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  if tg_op = 'INSERT'
     or old.status is distinct from new.status
     or abs(coalesce(old.eta_s, -100000) - coalesce(new.eta_s, -100000)) >= 60 then
    update public.blood_requests set updated_at = now() where id = new.request_id;
  end if;
  return null;
end
$$;

drop trigger if exists blood_donor_responses_touch on public.blood_donor_responses;
create trigger blood_donor_responses_touch after insert or update on public.blood_donor_responses
  for each row execute function public.qatra_touch_request();

-- ================================================================ rules (mirror of _shared/blood.ts, §8.1)
-- recipient -> acceptable donor groups (exactly the spec table)
create or replace function public.blood_compatible(p_recipient text)
returns text[]
language sql immutable
set search_path = ''
as $$
  select case upper(btrim(coalesce(p_recipient, '')))
    when 'O-'  then array['O-']
    when 'O+'  then array['O+', 'O-']
    when 'A-'  then array['A-', 'O-']
    when 'A+'  then array['A+', 'A-', 'O+', 'O-']
    when 'B-'  then array['B-', 'O-']
    when 'B+'  then array['B+', 'B-', 'O+', 'O-']
    when 'AB-' then array['AB-', 'A-', 'B-', 'O-']
    when 'AB+' then array['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+']
    else array[]::text[]
  end;
$$;

-- minimum days between donations (DONATION_INTERVAL_DAYS)
create or replace function public.qatra_donation_interval_days()
returns int
language sql immutable
set search_path = ''
as $$
  select 90;
$$;

-- eligible when there is no recorded donation or it was >= 90 Pakistan calendar days before p_today
-- (89 days -> no, 90 days -> yes; a future date -> no). Mirror of isEligible() in _shared/blood.ts.
create or replace function public.blood_donor_eligible(p_last date, p_today date default null)
returns boolean
language sql stable
set search_path = public, extensions
as $$
  select p_last is null
      or p_last <= coalesce(p_today, (now() at time zone 'Asia/Karachi')::date) - public.qatra_donation_interval_days();
$$;

-- ================================================================ access helpers (policies + views)
-- The caller owns an approved, non-expired hospital / blood bank org that handles this request: the named hospital;
-- a blood bank within 25 km (or, for a judge-session request, a demo blood bank on the demo broadcast); or, when no
-- hospital org is named, any hospital within 25 km (or on the demo broadcast for judge-session requests).
create or replace function public.qatra_org_can_see(p_request uuid)
returns boolean
language sql stable security definer
set search_path = public, extensions
as $$
  select auth.uid() is not null and exists (
    select 1
    from public.blood_requests r
    join public.organizations o on o.owner_id = auth.uid()
    where r.id = p_request
      and o.approved
      and o.org_type::text in ('hospital', 'blood_bank')
      and (o.expires_at is null or o.expires_at > now())
      and (
        r.hospital_org_id = o.id
        or ((o.org_type::text = 'blood_bank' or r.hospital_org_id is null)
            and (st_dwithin(o.center, r.location, 25000) or (r.is_demo and o.receives_all_demo_alerts)))
      )
  );
$$;

-- Requester, or a hospital / blood bank that handles the request (agent_trace_select_qatra).
create or replace function public.qatra_can_view_request(p_request uuid)
returns boolean
language sql stable security definer
set search_path = public, extensions
as $$
  select auth.uid() is not null and (
    exists (select 1 from public.blood_requests r where r.id = p_request and r.requester_id = auth.uid())
    or public.qatra_org_can_see(p_request)
  );
$$;

-- Phone-redacted text for the masked views. A view's caller needs EXECUTE on every function it uses, and
-- redact_phones() is service-role only, so the views call this definer wrapper (it only removes data).
create or replace function public.qatra_redact_text(p text)
returns text
language sql stable security definer
set search_path = public, extensions
as $$
  select public.redact_phones(p);
$$;

-- ================================================================ RLS
alter table public.blood_donors          enable row level security;
alter table public.blood_requests        enable row level security;
alter table public.blood_donor_responses enable row level security;

-- donors: own row only (locations never cross-user); writes via qatra_register_donor / the qatra function
drop policy if exists blood_donors_select on public.blood_donors;
create policy blood_donors_select on public.blood_donors
  for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_admin()));

-- requests: own rows only (contact_phone); everyone else reads the masked views / the qatra function
drop policy if exists blood_requests_select on public.blood_requests;
create policy blood_requests_select on public.blood_requests
  for select to authenticated
  using (requester_id = (select auth.uid()) or (select public.is_admin()));

-- donor responses (live location of en-route donors): the donor; hospitals / blood banks handling the request;
-- command / admin. The requester gets status changes through the parent request (qatra_touch_request).
drop policy if exists blood_donor_responses_select on public.blood_donor_responses;
create policy blood_donor_responses_select on public.blood_donor_responses
  for select to authenticated
  using (
    donor_id = (select auth.uid())
    or (select public.is_command())
    or public.qatra_org_can_see(request_id)
  );

-- allowed F0 exception (§3.3): Qatra trace rows for the requester and the handling hospital / blood bank
drop policy if exists agent_trace_select_qatra on public.agent_trace;
create policy agent_trace_select_qatra on public.agent_trace
  for select to authenticated
  using (agent_trace.blood_request_id is not null and public.qatra_can_view_request(agent_trace.blood_request_id));

-- ================================================================ views (definer, phones masked)
-- BloodRequestView shape (+ a few W8 extras appended). Visible to the requester, command/admin, the handling
-- hospital / blood bank, and donors who were asked.
create or replace view public.blood_requests_v with (security_invoker = false) as
select
  r.id,
  r.blood_group,
  r.component,
  r.units,
  r.units_fulfilled,
  r.hospital_name,
  r.hospital_org_id,
  extensions.st_y(r.location::extensions.geometry)::float8 as lat,
  extensions.st_x(r.location::extensions.geometry)::float8 as lng,
  r.needed_by,
  r.status,
  r.fraud_flags,
  r.held_reason,
  r.duplicate_count,
  (r.requester_id = (select auth.uid())) as is_mine,
  public.mask_phone(r.contact_phone) as contact_phone_masked,
  r.is_demo,
  r.created_at,
  r.updated_at,
  r.source,
  r.related_cluster_id,
  r.merged_into,
  r.notify_batch,
  r.verified_at,
  r.fulfilled_at,
  r.ai_parsed,
  -- the original text (phones redacted) only for the requester, the handling hospital / blood bank and command
  case when r.requester_id = (select auth.uid()) or (select public.is_command()) or public.qatra_org_can_see(r.id)
       then public.qatra_redact_text(r.raw_text) end as raw_text_masked
from public.blood_requests r
where r.requester_id = (select auth.uid())
   or (select public.is_command())
   or public.qatra_org_can_see(r.id)
   or exists (select 1 from public.blood_donor_responses d where d.request_id = r.id and d.donor_id = (select auth.uid()))
   -- a forward merged into this request: its sender follows the original
   or exists (select 1 from public.blood_requests m where m.merged_into = r.id and m.requester_id = (select auth.uid()));

-- The caller's donor tasks (requests they were asked to give blood for). No requester identity, phone masked.
create or replace view public.donor_tasks_v with (security_invoker = false) as
select
  d.id as response_id,
  d.request_id,
  d.status as response_status,
  d.batch,
  d.notified_at,
  d.responded_at,
  d.eta_s,
  d.donated_at,
  r.blood_group,
  r.component,
  r.units,
  r.units_fulfilled,
  r.hospital_name,
  r.hospital_org_id,
  extensions.st_y(r.location::extensions.geometry)::float8 as lat,
  extensions.st_x(r.location::extensions.geometry)::float8 as lng,
  r.needed_by,
  r.status as request_status,
  public.mask_phone(r.contact_phone) as contact_phone_masked,
  r.is_demo,
  r.created_at
from public.blood_donor_responses d
join public.blood_requests r on r.id = d.request_id
where d.donor_id = (select auth.uid());

-- Hospital / blood bank queue: requests they handle (+ command), with donor counts. Phone masked.
create or replace view public.hospital_blood_queue_v with (security_invoker = false) as
select
  r.id,
  r.blood_group,
  r.component,
  r.units,
  r.units_fulfilled,
  r.hospital_name,
  r.hospital_org_id,
  extensions.st_y(r.location::extensions.geometry)::float8 as lat,
  extensions.st_x(r.location::extensions.geometry)::float8 as lng,
  r.needed_by,
  r.status,
  r.fraud_flags,
  r.held_reason,
  r.duplicate_count,
  public.mask_phone(r.contact_phone) as contact_phone_masked,
  r.is_demo,
  r.source,
  r.related_cluster_id,
  r.created_at,
  r.updated_at,
  (select count(*) from public.blood_donor_responses d where d.request_id = r.id)::int as notified_count,
  (select count(*) from public.blood_donor_responses d where d.request_id = r.id and d.status = 'accepted')::int as accepted_count,
  (select count(*) from public.blood_donor_responses d where d.request_id = r.id and d.status = 'en_route')::int as en_route_count,
  (select count(*) from public.blood_donor_responses d where d.request_id = r.id and d.status = 'arrived')::int as arrived_count,
  (select count(*) from public.blood_donor_responses d where d.request_id = r.id and d.status = 'donated')::int as donated_count,
  public.qatra_redact_text(r.raw_text) as raw_text_masked,
  r.ai_parsed,
  r.verified_at,
  r.fulfilled_at,
  r.notify_batch
from public.blood_requests r
where r.merged_into is null
  and ((select public.is_command()) or public.qatra_org_can_see(r.id));

-- ================================================================ find_eligible_donors (§8.1)
-- Nearest first: available donors whose group can give to the request's group (blood_compatible), eligible by the
-- 90-day rule (blood_donor_eligible), not the requester, not already asked for this request, not in p_exclude, not
-- committed to another active request; within 50 km — or, for a judge-session request, any demo donor anywhere.
create or replace function public.find_eligible_donors(
  p_request uuid,
  p_limit   int default 5,
  p_exclude uuid[] default '{}'
)
returns table (user_id uuid, blood_group text, distance_m float8, is_demo boolean)
language plpgsql stable security definer
set search_path = public, extensions
as $$
#variable_conflict use_column
declare
  r       record;
  v_limit int := least(greatest(coalesce(p_limit, 5), 1), 50);
  v_today date := (now() at time zone 'Asia/Karachi')::date;
begin
  select br.id, br.requester_id, br.blood_group, br.location, br.is_demo
    into r
    from public.blood_requests br
   where br.id = p_request;
  if not found then
    return;
  end if;

  return query
    select d.user_id,
           d.blood_group,
           case when d.location is null then null else st_distance(d.location, r.location)::float8 end,
           d.is_demo
      from public.blood_donors d
     where d.available
       and d.blood_group = any (public.blood_compatible(r.blood_group))
       and public.blood_donor_eligible(d.last_donation_at, v_today)
       and d.user_id <> r.requester_id
       and not (d.user_id = any (coalesce(p_exclude, '{}'::uuid[])))
       and not exists (select 1 from public.blood_donor_responses x
                        where x.request_id = r.id and x.donor_id = d.user_id)
       and not exists (select 1
                         from public.blood_donor_responses x
                         join public.blood_requests o on o.id = x.request_id
                        where x.donor_id = d.user_id
                          and x.status in ('accepted', 'en_route', 'arrived')
                          and o.status in ('open', 'matching', 'donor_en_route')
                          and o.id <> r.id)
       and ((d.location is not null and st_dwithin(d.location, r.location, 50000))
            or (r.is_demo and d.is_demo))
     order by (d.location is null), st_distance(d.location, r.location) nulls last, d.created_at
     limit v_limit;
end
$$;

-- ================================================================ donor RPCs
-- Register / update the caller's donor card. Null location keeps the stored one (or the profile's last location);
-- null last donation keeps the stored date unless p_clear_last ("never" / "more than 90 days ago").
-- Returns the donor status with eligibility (90-day rule).
drop function if exists public.qatra_register_donor(text, date, boolean, float8, float8, text);
create or replace function public.qatra_register_donor(
  p_blood_group      text,
  p_last_donation_at date default null,
  p_available        boolean default true,
  p_lat              float8 default null,
  p_lng              float8 default null,
  p_area_label       text default null,
  p_clear_last       boolean default false
)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_uid   uuid := auth.uid();
  v_group text := upper(btrim(coalesce(p_blood_group, '')));
  v_pt    geography;
  v_row   public.blood_donors;
  v_today date := (now() at time zone 'Asia/Karachi')::date;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if v_group not in ('O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+') then
    raise exception 'invalid_blood_group' using errcode = '22023';
  end if;
  if p_last_donation_at is not null and p_last_donation_at > v_today then
    raise exception 'invalid_last_donation' using errcode = '22023';
  end if;
  if p_lat is not null and p_lng is not null and p_lat between -90 and 90 and p_lng between -180 and 180 then
    v_pt := st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography;
  end if;

  insert into public.blood_donors as d (user_id, blood_group, last_donation_at, available, location, area_label, is_demo)
  select v_uid, v_group, p_last_donation_at, coalesce(p_available, true),
         coalesce(v_pt, p.last_location), nullif(left(btrim(coalesce(p_area_label, '')), 120), ''), p.is_demo
    from public.profiles p
   where p.id = v_uid
  on conflict (user_id) do update
     set blood_group      = excluded.blood_group,
         last_donation_at = case when coalesce(p_clear_last, false) then excluded.last_donation_at
                                 else coalesce(excluded.last_donation_at, d.last_donation_at) end,
         available        = excluded.available,
         location         = coalesce(v_pt, d.location, excluded.location),
         area_label       = coalesce(excluded.area_label, d.area_label)
  returning d.* into v_row;

  if v_row.user_id is null then
    raise exception 'profile_missing' using errcode = 'P0002';
  end if;

  return jsonb_build_object(
    'blood_group',      v_row.blood_group,
    'last_donation_at', v_row.last_donation_at,
    'available',        v_row.available,
    'eligible',         public.blood_donor_eligible(v_row.last_donation_at, v_today),
    'next_eligible_at', case
                          when public.blood_donor_eligible(v_row.last_donation_at, v_today) then null
                          else ((v_row.last_donation_at + public.qatra_donation_interval_days())::timestamp
                                at time zone 'Asia/Karachi')
                        end
  );
end
$$;

-- Quick Access judge citizens become available demo donors (W1 calls this best-effort). Keeps an existing group.
create or replace function public.qatra_ensure_demo_donor(p_user uuid, p_group text default 'O-')
returns void
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_group text := upper(btrim(coalesce(p_group, 'O-')));
begin
  if p_user is null then
    return;
  end if;
  if v_group not in ('O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+') then
    v_group := 'O-';
  end if;
  insert into public.blood_donors (user_id, blood_group, available, location, area_label, is_demo)
  select p.id, v_group, true,
         coalesce(p.last_location, st_setsrid(st_makepoint(73.0479, 33.6844), 4326)::geography),
         'Islamabad', true
    from public.profiles p
   where p.id = p_user
  on conflict (user_id) do update
     set is_demo   = true,
         available = true;
end
$$;

-- ================================================================ request helpers (qatra Edge Function, service role)
-- How the caller relates to a request: 'org' (handling hospital / blood bank; wins, so a hospital also sees its own
-- Care Coordinator standby as the hospital) | 'requester' | 'command' | 'donor' (was asked) | 'merged' (sent a forward
-- merged into it) | null. Used by the qatra function as the caller.
create or replace function public.qatra_viewer_role(p_request uuid)
returns text
language sql stable security definer
set search_path = public, extensions
as $$
  select case
    when auth.uid() is null then null
    when public.qatra_org_can_see(p_request) then 'org'
    when exists (select 1 from public.blood_requests r where r.id = p_request and r.requester_id = auth.uid()) then 'requester'
    when public.is_command() then 'command'
    when exists (select 1 from public.blood_donor_responses d where d.request_id = p_request and d.donor_id = auth.uid()) then 'donor'
    when exists (select 1 from public.blood_requests m where m.merged_into = p_request and m.requester_id = auth.uid()) then 'merged'
    else null
  end;
$$;

-- Hospitals / blood banks that handle a request (same rule as qatra_org_can_see, without a caller): who verifies a
-- held request, confirms a standby and sees donors arrive. Owners get the pushes.
create or replace function public.qatra_handler_orgs(p_request uuid)
returns table (org_id uuid, org_name text, org_type text, owner_id uuid, distance_m float8)
language sql stable security definer
set search_path = public, extensions
as $$
  select o.id, o.name, o.org_type::text, o.owner_id, st_distance(o.center, r.location)::float8
    from public.blood_requests r
    join public.organizations o
      on o.approved
     and o.org_type::text in ('hospital', 'blood_bank')
     and (o.expires_at is null or o.expires_at > now())
     and (
       r.hospital_org_id = o.id
       or ((o.org_type::text = 'blood_bank' or r.hospital_org_id is null)
           and (st_dwithin(o.center, r.location, 25000) or (r.is_demo and o.receives_all_demo_alerts)))
     )
   where r.id = p_request
   order by (r.hospital_org_id = o.id) desc, st_distance(o.center, r.location)
   limit 12;
$$;

-- Notify the next batch: lock the request, pick the nearest eligible compatible donors (find_eligible_donors), insert
-- their 'notified' rows with batch = notify_batch + 1, bump notify_batch and move 'open' -> 'matching'. Atomic, so two
-- concurrent "next batch" calls never ask the same donor twice. Returns the donors just asked (none = nobody left).
create or replace function public.qatra_notify_batch(p_request uuid, p_limit int default 5)
returns table (donor_user_id uuid, donor_group text, donor_distance_m float8, batch_no int, donor_is_demo boolean)
language plpgsql security definer
set search_path = public, extensions
as $$
#variable_conflict use_column
declare
  r      record;
  v_next int;
  v_ids  uuid[];
begin
  select br.id, br.status, br.notify_batch, br.merged_into, br.location
    into r
    from public.blood_requests br
   where br.id = p_request
     for update;
  if not found or r.merged_into is not null or r.status not in ('open', 'matching', 'donor_en_route') then
    return;
  end if;
  v_next := r.notify_batch + 1;

  with picked as (
    select f.user_id from public.find_eligible_donors(p_request, least(greatest(coalesce(p_limit, 5), 1), 20), '{}') f
  ), ins as (
    insert into public.blood_donor_responses as x (request_id, donor_id, batch)
    select p_request, picked.user_id, v_next from picked
    on conflict (request_id, donor_id) do nothing
    returning x.donor_id
  )
  select array_agg(ins.donor_id) into v_ids from ins;

  if v_ids is null or cardinality(v_ids) = 0 then
    return;
  end if;

  update public.blood_requests
     set notify_batch = v_next,
         status = case when status = 'open' then 'matching' else status end
   where id = p_request;

  return query
    select d.user_id, d.blood_group,
           case when d.location is null then null else st_distance(d.location, r.location)::float8 end,
           v_next, d.is_demo
      from public.blood_donors d
     where d.user_id = any (v_ids)
     order by st_distance(d.location, r.location) nulls last;
end
$$;

-- A hospital / blood bank confirms one donation: the response becomes 'donated', the donor's last_donation_at becomes
-- today (Pakistan date, so the 90-day rule applies from now on), units_fulfilled grows and, when it reaches units, the
-- request is 'fulfilled' and every other open response is 'released'. Atomic (row locks). Idempotent per response.
create or replace function public.qatra_record_donation(p_response uuid, p_units int default 1, p_by uuid default null)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  d          record;
  r          record;
  v_units    int := least(greatest(coalesce(p_units, 1), 1), 20);
  v_today    date := (now() at time zone 'Asia/Karachi')::date;
  v_filled   int;
  v_total    int;
  v_status   text;
  v_released uuid[];
begin
  select x.id, x.request_id, x.donor_id, x.status into d
    from public.blood_donor_responses x where x.id = p_response for update;
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  select br.id, br.status, br.units, br.units_fulfilled into r
    from public.blood_requests br where br.id = d.request_id for update;

  if d.status = 'donated' then
    return jsonb_build_object('request_id', r.id, 'donor_id', d.donor_id, 'already', true, 'units', r.units,
                              'units_fulfilled', r.units_fulfilled, 'status', r.status, 'released', '[]'::jsonb);
  end if;
  if d.status not in ('notified', 'accepted', 'en_route', 'arrived') then
    raise exception 'bad_state' using errcode = '22023';
  end if;
  if r.status in ('cancelled', 'expired') then
    raise exception 'request_closed' using errcode = '22023';
  end if;

  update public.blood_donor_responses
     set status = 'donated', donated_at = now(), confirmed_by = p_by, responded_at = coalesce(responded_at, now())
   where id = p_response;

  update public.blood_donors
     set last_donation_at = v_today, updated_at = now()
   where user_id = d.donor_id;

  update public.blood_requests
     set units_fulfilled = units_fulfilled + v_units,
         status = case
                    when units_fulfilled + v_units >= units then 'fulfilled'
                    when status = 'fulfilled' then status
                    when exists (select 1 from public.blood_donor_responses o
                                  where o.request_id = d.request_id and o.id <> p_response
                                    and o.status in ('accepted', 'en_route', 'arrived')) then 'donor_en_route'
                    else 'matching'
                  end,
         fulfilled_at = case when units_fulfilled + v_units >= units then coalesce(fulfilled_at, now()) else fulfilled_at end
   where id = d.request_id
  returning units_fulfilled, units, status into v_filled, v_total, v_status;

  if v_status = 'fulfilled' then
    with rel as (
      update public.blood_donor_responses o
         set status = 'released'
       where o.request_id = d.request_id and o.id <> p_response
         and o.status in ('notified', 'accepted', 'en_route', 'arrived')
      returning o.donor_id
    )
    select array_agg(rel.donor_id) into v_released from rel;
  end if;

  return jsonb_build_object('request_id', d.request_id, 'donor_id', d.donor_id, 'already', false,
                            'units', v_total, 'units_fulfilled', v_filled, 'status', v_status,
                            'released', to_jsonb(coalesce(v_released, '{}'::uuid[])));
end
$$;

-- A duplicate forward arrived: bump the original's duplicate_count and merge the new fraud flags in. Returns the count.
create or replace function public.qatra_bump_duplicate(p_original uuid, p_flags text[] default '{}')
returns int
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_n int;
begin
  update public.blood_requests
     set duplicate_count = duplicate_count + 1,
         fraud_flags = (select coalesce(array_agg(distinct f order by f), '{}')
                          from unnest(fraud_flags || coalesce(p_flags, '{}'::text[])) as f)
   where id = p_original
  returning duplicate_count into v_n;
  return v_n;
end
$$;

-- ================================================================ Care Coordinator (Phase-1 minimal)
-- One agent_trace row from SQL (agent care_coordinator / qatra). Summaries never contain phone numbers.
create or replace function public.qatra_trace(
  p_agent text, p_step text, p_cluster uuid, p_request uuid,
  p_input text, p_output text, p_reason text, p_latency_ms int, p_status text, p_public boolean, p_data jsonb
)
returns void
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  insert into public.agent_trace (agent, step, cluster_id, blood_request_id, input_summary, output_summary, reason,
                                  latency_ms, status, public, data)
  values (p_agent, p_step, p_cluster, p_request,
          left(public.redact_phones(p_input), 500), left(public.redact_phones(p_output), 500),
          left(public.redact_phones(p_reason), 500), greatest(coalesce(p_latency_ms, 0), 0),
          coalesce(p_status, 'ok'), coalesce(p_public, false), p_data);
exception when others then
  raise warning 'qatra_trace %/% failed: %', p_agent, p_step, sqlerrm;
end
$$;

-- An accident cluster that has been dispatched (any assignment) and whose current facts say heavy bleeding or
-- unconscious gets ONE suggested O- standby request at the nearest capable hospital (a hospital already alerted
-- for the cluster first), held until that hospital confirms (qatra function `verify`). Returns the request id or
-- null. Idempotent (partial unique index on related_cluster_id). Never raises to its callers' transactions.
create or replace function public.qatra_care_coordinator_check(p_cluster uuid)
returns uuid
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_t0       timestamptz := clock_timestamp();
  c          record;
  v_existing uuid;
  v_signals  text[];
  v_injured  int;
  v_units    int;
  o          record;
  v_req      uuid;
  v_ms       int;
begin
  if p_cluster is null then
    return null;
  end if;
  select cl.id, cl.category::text as category, cl.centroid, cl.is_demo, cl.status::text as status,
         coalesce(cl.title_en, 'Accident') as title_en
    into c
    from public.clusters cl
   where cl.id = p_cluster;
  if not found or c.category <> 'accident' or c.status = 'resolved' then
    return null;
  end if;

  select br.id into v_existing
    from public.blood_requests br
   where br.related_cluster_id = p_cluster and br.source = 'care_coordinator'
   limit 1;
  if v_existing is not null then
    return v_existing;
  end if;

  -- dispatched? (the standby follows dispatch; it never delays it)
  if not exists (select 1 from public.assignments a where a.cluster_id = p_cluster) then
    return null;
  end if;

  -- current facts of the cluster (latest value per key across its reports)
  select array_agg(x.key || '=' || x.v order by x.key)
    into v_signals
    from (
      select distinct on (ra.key) ra.key, lower(btrim(ra.value)) as v
        from public.report_attributes ra
       where ra.cluster_id = p_cluster and ra.key in ('heavy_bleeding', 'conscious')
       order by ra.key, ra.created_at desc, ra.id desc
    ) x
   where (x.key = 'heavy_bleeding' and x.v in ('yes', 'y', 'true', '1', 'haan', 'han', 'ha', 'jee', 'ji', 'ہاں', 'جی'))
      or (x.key = 'conscious' and x.v in ('no', 'n', 'false', '0', 'nahi', 'nahin', 'na', 'نہیں', 'behosh', 'unconscious', 'بے ہوش'));
  if v_signals is null or cardinality(v_signals) = 0 then
    return null;
  end if;

  select ra.value_num::int into v_injured
    from public.report_attributes ra
   where ra.cluster_id = p_cluster and ra.key = 'injured_count' and ra.value_num is not null
   order by ra.created_at desc
   limit 1;
  -- suggested standby: 2 units per injured person, 2..6 (a suggestion the hospital confirms or declines)
  v_units := least(greatest(coalesce(v_injured, 1), 1) * 2, 6);

  select og.id, og.name, og.owner_id, og.center, og.org_type::text as org_type,
         st_distance(og.center, c.centroid)::float8 as distance_m,
         exists (select 1 from public.assignments a where a.cluster_id = p_cluster and a.org_id = og.id) as assigned
    into o
    from public.organizations og
   where og.approved
     and og.org_type::text in ('hospital', 'blood_bank')
     and (og.expires_at is null or og.expires_at > now())
     and (st_dwithin(og.center, c.centroid, 50000) or (c.is_demo and og.receives_all_demo_alerts))
   order by assigned desc, (og.org_type::text = 'hospital') desc, og.available desc,
            st_distance(og.center, c.centroid) asc
   limit 1;

  if o.id is null then
    if not exists (select 1 from public.agent_trace t
                    where t.cluster_id = p_cluster and t.agent = 'care_coordinator' and t.step = 'no_hospital'
                      and t.created_at > now() - interval '30 minutes') then
      perform public.qatra_trace('care_coordinator', 'no_hospital', p_cluster, null,
        'accident: ' || array_to_string(v_signals, ', '), 'no hospital or blood bank within 50 km',
        'Severe trauma signals, but no capable hospital to hold an O- standby.', null, 'skipped', false, null);
    end if;
    return null;
  end if;

  insert into public.blood_requests (requester_id, source, raw_text, blood_group, component, units, hospital_name,
                                     hospital_org_id, location, needed_by, status, held_reason, related_cluster_id,
                                     client_id, is_demo)
  values (o.owner_id, 'care_coordinator',
          'Care Coordinator: ' || c.title_en || ' (' || array_to_string(v_signals, ', ') || '). Suggested O- standby.',
          'O-', 'whole_blood', v_units, o.name, o.id, o.center, now() + interval '1 hour', 'held',
          'standby_pending_hospital', p_cluster, 'cc:' || p_cluster::text, c.is_demo)
  on conflict do nothing
  returning id into v_req;

  if v_req is null then
    select br.id into v_req
      from public.blood_requests br
     where br.related_cluster_id = p_cluster and br.source = 'care_coordinator'
     limit 1;
    return v_req;
  end if;

  v_ms := (extract(epoch from clock_timestamp() - v_t0) * 1000)::int;
  perform public.qatra_trace('care_coordinator', 'severity_check', p_cluster, v_req,
    'accident cluster, dispatched', array_to_string(v_signals, ', '),
    'Heavy bleeding or an unconscious casualty: blood may be needed on arrival.', v_ms, 'ok', false,
    jsonb_build_object('signals', to_jsonb(v_signals), 'injured_count', v_injured));
  perform public.qatra_trace('care_coordinator', 'pick_hospital', p_cluster, v_req,
    'nearest capable hospital', o.name || ' (' || round((o.distance_m / 1000.0)::numeric, 1) || ' km)',
    case when o.assigned then 'Already alerted for this accident.' else 'Nearest approved hospital / blood bank.' end,
    v_ms, 'ok', false,
    jsonb_build_object('org_id', o.id, 'org_type', o.org_type, 'distance_m', round(o.distance_m), 'assigned', o.assigned));
  perform public.qatra_trace('care_coordinator', 'suggest_standby', p_cluster, v_req,
    'O- standby (universal red-cell donor)', v_units || ' units O- held for ' || o.name || ' to confirm',
    'Donors are asked only after the hospital confirms.', v_ms, 'ok', true,
    jsonb_build_object('units', v_units, 'blood_group', 'O-', 'hospital', o.name));
  return v_req;
end
$$;

-- Fallback sweep (the qatra function runs it when a hospital queue loads): recent dispatched accident clusters.
create or replace function public.qatra_care_coordinator_scan(p_hours int default 6)
returns int
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
  v_n  int := 0;
begin
  for v_id in
    select cl.id
      from public.clusters cl
     where cl.category::text = 'accident'
       and cl.status::text <> 'resolved'
       and cl.created_at > now() - make_interval(hours => least(greatest(coalesce(p_hours, 6), 1), 48))
       and exists (select 1 from public.assignments a where a.cluster_id = cl.id)
       and not exists (select 1 from public.blood_requests br
                        where br.related_cluster_id = cl.id and br.source = 'care_coordinator')
     order by cl.created_at desc
     limit 25
  loop
    begin
      if public.qatra_care_coordinator_check(v_id) is not null then
        v_n := v_n + 1;
      end if;
    exception when others then
      raise warning 'qatra care scan %: %', v_id, sqlerrm;
    end;
  end loop;
  return v_n;
end
$$;

create or replace function public.qatra_cc_after_assignment()
returns trigger
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  begin
    perform public.qatra_care_coordinator_check(new.cluster_id);
  exception when others then
    raise warning 'qatra care coordinator (assignment %): %', new.id, sqlerrm;
  end;
  return null;
end
$$;

create or replace function public.qatra_cc_after_attribute()
returns trigger
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  if new.cluster_id is not null then
    begin
      perform public.qatra_care_coordinator_check(new.cluster_id);
    exception when others then
      raise warning 'qatra care coordinator (attribute %): %', new.id, sqlerrm;
    end;
  end if;
  return null;
end
$$;

drop trigger if exists w8_qatra_care_coordinator on public.assignments;
create trigger w8_qatra_care_coordinator after insert on public.assignments
  for each row execute function public.qatra_cc_after_assignment();

drop trigger if exists w8_qatra_care_coordinator on public.report_attributes;
create trigger w8_qatra_care_coordinator after insert on public.report_attributes
  for each row when (new.key in ('heavy_bleeding', 'conscious'))
  execute function public.qatra_cc_after_attribute();

-- ================================================================ grants
revoke all on table public.blood_donors, public.blood_requests, public.blood_donor_responses
  from public, anon, authenticated;
grant select on table public.blood_donors, public.blood_requests, public.blood_donor_responses to authenticated;
grant all on table public.blood_donors, public.blood_requests, public.blood_donor_responses to service_role;

revoke all on table public.blood_requests_v, public.donor_tasks_v, public.hospital_blood_queue_v
  from public, anon, authenticated;
grant select on table public.blood_requests_v, public.donor_tasks_v, public.hospital_blood_queue_v to authenticated;
grant all on table public.blood_requests_v, public.donor_tasks_v, public.hospital_blood_queue_v to service_role;

revoke execute on function
  public.qatra_touch_request(),
  public.blood_compatible(text),
  public.qatra_donation_interval_days(),
  public.blood_donor_eligible(date, date),
  public.qatra_org_can_see(uuid),
  public.qatra_can_view_request(uuid),
  public.find_eligible_donors(uuid, int, uuid[]),
  public.qatra_register_donor(text, date, boolean, float8, float8, text, boolean),
  public.qatra_ensure_demo_donor(uuid, text),
  public.qatra_viewer_role(uuid),
  public.qatra_redact_text(text),
  public.qatra_handler_orgs(uuid),
  public.qatra_notify_batch(uuid, int),
  public.qatra_record_donation(uuid, int, uuid),
  public.qatra_bump_duplicate(uuid, text[]),
  public.qatra_trace(text, text, uuid, uuid, text, text, text, int, text, boolean, jsonb),
  public.qatra_care_coordinator_check(uuid),
  public.qatra_care_coordinator_scan(int),
  public.qatra_cc_after_assignment(),
  public.qatra_cc_after_attribute()
from public, anon, authenticated;

grant execute on function
  public.qatra_touch_request(),
  public.blood_compatible(text),
  public.qatra_donation_interval_days(),
  public.blood_donor_eligible(date, date),
  public.qatra_org_can_see(uuid),
  public.qatra_can_view_request(uuid),
  public.find_eligible_donors(uuid, int, uuid[]),
  public.qatra_register_donor(text, date, boolean, float8, float8, text, boolean),
  public.qatra_ensure_demo_donor(uuid, text),
  public.qatra_viewer_role(uuid),
  public.qatra_redact_text(text),
  public.qatra_handler_orgs(uuid),
  public.qatra_notify_batch(uuid, int),
  public.qatra_record_donation(uuid, int, uuid),
  public.qatra_bump_duplicate(uuid, text[]),
  public.qatra_trace(text, text, uuid, uuid, text, text, text, int, text, boolean, jsonb),
  public.qatra_care_coordinator_check(uuid),
  public.qatra_care_coordinator_scan(int),
  public.qatra_cc_after_assignment(),
  public.qatra_cc_after_attribute()
to service_role;

-- pure rules: anyone; helpers referenced by policies / views: the querying role; donor card RPC: signed-in users
grant execute on function
  public.blood_compatible(text),
  public.qatra_donation_interval_days(),
  public.blood_donor_eligible(date, date)
to anon, authenticated;
grant execute on function
  public.qatra_org_can_see(uuid),
  public.qatra_can_view_request(uuid),
  public.qatra_viewer_role(uuid),
  public.qatra_redact_text(text),
  public.qatra_register_donor(text, date, boolean, float8, float8, text, boolean)
to authenticated;

-- ================================================================ realtime
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'blood_requests') then
    alter publication supabase_realtime add table public.blood_requests;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'blood_donor_responses') then
    alter publication supabase_realtime add table public.blood_donor_responses;
  end if;
end
$$;

-- ================================================================ seeds (demo rows only)
-- Seeded demo citizens become available donors around Islamabad; existing per-device judge accounts become O-
-- demo donors (new judges get the same through qatra_ensure_demo_donor at Quick Access). Missing accounts are
-- skipped; existing donor rows are never changed.
do $$
begin
  insert into public.blood_donors (user_id, blood_group, available, location, area_label, is_demo)
  select p.id, s.grp, true, st_setsrid(st_makepoint(s.lng, s.lat), 4326)::geography, s.area, true
    from (values
      ('citizen1@awaaz.demo', 'O-', 33.6935, 73.0322, 'G-9, Islamabad'),
      ('citizen2@awaaz.demo', 'O+', 33.7213, 73.0565, 'F-7, Islamabad'),
      ('citizen3@awaaz.demo', 'B+', 33.6679, 73.0745, 'I-8, Islamabad'),
      ('citizen4@awaaz.demo', 'A+', 33.6685, 72.9950, 'G-11, Islamabad'),
      ('citizen5@awaaz.demo', 'O-', 33.7104, 73.0605, 'Blue Area, Islamabad')
    ) as s (email, grp, lat, lng, area)
    join auth.users u on lower(u.email) = s.email
    join public.profiles p on p.id = u.id and p.is_demo
  on conflict (user_id) do nothing;

  insert into public.blood_donors (user_id, blood_group, available, location, area_label, is_demo)
  select p.id, 'O-', true,
         coalesce(p.last_location, st_setsrid(st_makepoint(73.0479, 33.6844), 4326)::geography), 'Islamabad', true
    from auth.users u
    join public.profiles p on p.id = u.id and p.is_demo
   where lower(u.email) like 'judge-%@awaaz.demo'
  on conflict (user_id) do nothing;
end
$$;

-- ================================================================ self-check (§11 W8)
-- Raises (and so aborts the migration) if blood_compatible() differs from the §8.1 table for any of the 64
-- donor/recipient pairs, or if find_eligible_donors does not use the 90-day rule.
do $$
declare
  -- the spec table, written out independently of blood_compatible(): recipient <- donors
  v_spec   constant jsonb := '{
    "O-":  ["O-"],
    "O+":  ["O+", "O-"],
    "A-":  ["A-", "O-"],
    "A+":  ["A+", "A-", "O+", "O-"],
    "B-":  ["B-", "O-"],
    "B+":  ["B+", "B-", "O+", "O-"],
    "AB-": ["AB-", "A-", "B-", "O-"],
    "AB+": ["O-", "O+", "A-", "A+", "B-", "B+", "AB-", "AB+"]
  }';
  v_groups constant text[] := array['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+'];
  v_r      text;
  v_d      text;
  v_pairs  int := 0;
  v_today  date := (now() at time zone 'Asia/Karachi')::date;
  v_def    text;
begin
  foreach v_r in array v_groups loop
    foreach v_d in array v_groups loop
      if ((v_spec -> v_r) ? v_d) is distinct from (v_d = any (public.blood_compatible(v_r))) then
        raise exception 'qatra self-check: blood_compatible(%) wrong for donor % (spec says %)',
          v_r, v_d, (v_spec -> v_r) ? v_d;
      end if;
      v_pairs := v_pairs + 1;
    end loop;
  end loop;
  if v_pairs <> 64 then
    raise exception 'qatra self-check: checked % pairs, expected 64', v_pairs;
  end if;
  if cardinality(public.blood_compatible('XX')) <> 0 then
    raise exception 'qatra self-check: unknown group must have no donors';
  end if;

  if public.qatra_donation_interval_days() <> 90 then
    raise exception 'qatra self-check: donation interval must be 90 days';
  end if;
  if public.blood_donor_eligible(v_today - 89, v_today) then
    raise exception 'qatra self-check: a donor who gave 89 days ago must not be eligible';
  end if;
  if not public.blood_donor_eligible(v_today - 90, v_today) then
    raise exception 'qatra self-check: a donor who gave 90 days ago must be eligible';
  end if;
  if not public.blood_donor_eligible(null, v_today) then
    raise exception 'qatra self-check: a donor with no recorded donation must be eligible';
  end if;
  if public.blood_donor_eligible(v_today + 1, v_today) then
    raise exception 'qatra self-check: a future donation date must not be eligible';
  end if;

  v_def := pg_get_functiondef('public.find_eligible_donors(uuid, int, uuid[])'::regprocedure);
  if position('blood_donor_eligible(' in v_def) = 0 or position('blood_compatible(' in v_def) = 0 then
    raise exception 'qatra self-check: find_eligible_donors must use blood_donor_eligible (90 days) and blood_compatible';
  end if;
end
$$;
