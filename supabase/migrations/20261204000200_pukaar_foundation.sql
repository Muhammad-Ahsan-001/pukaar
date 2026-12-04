-- Pukaar F0 foundation (docs/CONTRACT-PUKAAR.md §3.2). Shared Phase-1 schema every workstream codes against:
--   helpers    is_command(), mask_phone(text), redact_phones(text), can_view_cluster_ops(uuid);
--              can_view_private_cluster(uuid) += command
--   profiles   + location_mode, receives_all_demo_alerts, hamdard_voice, phone_verified_at (protected columns kept)
--   organizations + capabilities, is_demo, expires_at, receives_all_demo_alerts, available, source, osm_ref, demo_anchor_key
--   reports    + captured_at, channel, conversation_id, location_mode, is_demo, dispatched_first_at, enrichment_status, ai_degraded
--   clusters   + is_demo, dispatched_first, first_alerted_at, possible_duplicate_of
--   assignments + ack / decline / escalation / ETA / score / reason columns (no new assignment_status values)
--   new tables conversations, report_attributes (+ report_attributes_current view, fill/sync triggers; phone-like
--              values redacted on insert), agent_trace (select also via the SOS session's cluster),
--              coverage_grid_cells (Phase-2 cache, created empty)
--   policies   reports / assignments / sos_sessions select += command
--   views      org_directory (owner hidden + phone masked for non-owners, expired demo units hidden, appended columns),
--              my_assignments (+ command, appended columns)
--   realtime   report_attributes, agent_trace
-- Idempotent where Postgres allows it (IF NOT EXISTS / OR REPLACE / DROP ... IF EXISTS). New enum values from
-- 20261204000100_pukaar_enums.sql are compared as text here (role::text = 'command') so this file never depends on
-- the enum migration having been committed in a separate transaction.

-- ================================================================ helpers
-- Command Centre (or admin): sees every incident, alert and trace. No admin powers.
create or replace function public.is_command()
returns boolean
language sql stable security definer
set search_path = public, extensions
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role::text in ('admin', 'command')
  );
$$;

-- Phone mask for every public / cross-user view: '+92 3•• ••• •567' (only the last 3 digits survive).
create or replace function public.mask_phone(p text)
returns text
language sql immutable
set search_path = ''
as $$
  select case
    when p is null then null
    when regexp_replace(p, '[^0-9]', '', 'g') = '' then null
    else '+92 3•• ••• •' || right(regexp_replace(p, '[^0-9]', '', 'g'), 3)
  end;
$$;

-- Replace phone-like runs (10-14 digits with optional single spaces / dashes, optional '+'; also CNIC-shaped
-- numbers) with '[phone]'. Dates ('2026-12-04'), clock times, small counts and coordinates survive. Mirrors
-- stripPhones() in _shared/trace.ts. Used on report_attributes values, which reach public map pins and responders.
create or replace function public.redact_phones(p text)
returns text
language sql immutable
set search_path = ''
as $$
  select case
    when p is null then null
    else regexp_replace(p, '\+?[0-9](?:[ -]?[0-9]){9,13}', '[phone]', 'g')
  end;
$$;

-- Operational view of a cluster (trace, attributes): command/admin, or an org of the caller assigned to it.
create or replace function public.can_view_cluster_ops(p_cluster uuid)
returns boolean
language sql stable security definer
set search_path = public, extensions
as $$
  select auth.uid() is not null and (
    public.is_command()
    or exists (select 1 from public.assignments a
               where a.cluster_id = p_cluster and a.org_id = any (public.my_org_ids()))
  );
$$;

-- Same signature as 20261111000010_phase1b.sql; old rule OR command.
create or replace function public.can_view_private_cluster(p_cluster_id uuid)
returns boolean
language sql stable security definer
set search_path = public, extensions
as $$
  select auth.uid() is not null and (
    public.is_admin()
    or public.is_command()
    or exists (select 1 from public.assignments a
               where a.cluster_id = p_cluster_id and a.org_id = any (public.my_org_ids()))
    or exists (select 1 from public.reports r
               where r.cluster_id = p_cluster_id and r.reporter_id = auth.uid())
    or exists (select 1 from public.sos_sessions s
               where s.cluster_id = p_cluster_id and s.user_id = auth.uid())
  );
$$;

-- ================================================================ profiles
alter table public.profiles
  add column if not exists location_mode text
    constraint profiles_location_mode_chk check (location_mode is null or location_mode in ('islamabad', 'my_location')),
  add column if not exists receives_all_demo_alerts boolean not null default false,
  add column if not exists hamdard_voice text not null default 'marin'
    constraint profiles_hamdard_voice_chk check (hamdard_voice in
      ('marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse')),
  add column if not exists phone_verified_at timestamptz;

-- client-writable: the location mode choice and the Hamdard voice (RLS: own row only)
grant update (location_mode, hamdard_voice) on table public.profiles to authenticated;

-- Latest body from 20261111000010_phase1b.sql (+ onboarded_at) plus the two new protected columns.
create or replace function public.protect_profile_columns()
returns trigger
language plpgsql
set search_path = public, extensions
as $$
begin
  if current_user in ('postgres', 'service_role', 'supabase_admin', 'supabase_auth_admin') then
    return new;
  end if;
  new.id                       := old.id;
  new.role                     := old.role;
  new.trust_score              := old.trust_score;
  new.is_demo                  := old.is_demo;
  new.created_at               := old.created_at;
  new.onboarded_at             := old.onboarded_at;              -- set only by complete_onboarding() (security definer)
  new.receives_all_demo_alerts := old.receives_all_demo_alerts;  -- demo seeding (service role) only
  new.phone_verified_at        := old.phone_verified_at;         -- set by the phone-session Edge Function only
  return new;
end
$$;

-- ================================================================ organizations
alter table public.organizations
  add column if not exists capabilities text[] not null default '{}',
  add column if not exists is_demo boolean not null default false,
  add column if not exists expires_at timestamptz,
  add column if not exists receives_all_demo_alerts boolean not null default false,
  add column if not exists available boolean not null default true,
  add column if not exists source text not null default 'registered'
    constraint organizations_source_chk check (source in ('registered', 'seed', 'overpass', 'offset')),
  add column if not exists osm_ref text,
  add column if not exists demo_anchor_key text;

create index if not exists organizations_capabilities_gin on public.organizations using gin (capabilities);
create index if not exists organizations_demo_expires_idx on public.organizations (expires_at) where is_demo;
create unique index if not exists organizations_demo_anchor_key_uq
  on public.organizations (demo_anchor_key) where demo_anchor_key is not null;

-- ================================================================ conversations (before reports.conversation_id)
create table if not exists public.conversations (
  id                  uuid primary key default gen_random_uuid(),   -- client may supply (idempotent upsert)
  user_id             uuid not null references public.profiles (id) on delete cascade,
  report_id           uuid references public.reports (id) on delete set null,
  mode                public.conversation_mode not null,             -- latest mode; realtime -> turn on fallback
  language            text check (language is null or language in ('ur', 'en', 'roman')),
  category            text,                                          -- PlaybookKey
  transcript          jsonb not null default '[]'::jsonb check (jsonb_typeof(transcript) = 'array'),  -- ConversationTurn[]
  state               jsonb not null default '{}'::jsonb check (jsonb_typeof(state) = 'object'),      -- ConversationState
  status              text not null default 'active' check (status in ('active', 'submitted', 'ended', 'abandoned')),
  questions_asked     int not null default 0 check (questions_asked >= 0),
  model               text,
  voice               text,
  realtime_session_id text,
  started_at          timestamptz not null default now(),
  ended_at            timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create index if not exists conversations_user_started_idx on public.conversations (user_id, started_at desc);
create index if not exists conversations_report_idx on public.conversations (report_id) where report_id is not null;

drop trigger if exists conversations_set_updated_at on public.conversations;
create trigger conversations_set_updated_at before update on public.conversations
  for each row execute function public.set_updated_at();

-- ================================================================ reports
-- The existing unique (reporter_id, client_id) IS the idempotency key: client_id is generated once per draft and
-- reused on every retry and offline replay. location_source (free text) now also takes 'demo_pin' and 'confirmed'.
alter table public.reports
  add column if not exists captured_at timestamptz,                -- client capture time (offline replay); code clamps to 24 h
  add column if not exists channel text
    constraint reports_channel_chk check (channel is null or channel in
      ('hamdard_realtime', 'hamdard_turn', 'hamdard_text', 'voice_note', 'photo', 'photo_voice', 'text', 'sos')),
  add column if not exists conversation_id uuid references public.conversations (id) on delete set null,
  add column if not exists location_mode text
    constraint reports_location_mode_chk check (location_mode is null or location_mode in ('islamabad', 'my_location')),
  add column if not exists is_demo boolean not null default false,
  add column if not exists dispatched_first_at timestamptz,
  add column if not exists enrichment_status text not null default 'done'
    constraint reports_enrichment_status_chk check (enrichment_status in ('pending', 'done', 'failed')),
  add column if not exists ai_degraded text
    constraint reports_ai_degraded_chk check (ai_degraded is null or ai_degraded in ('quota', 'timeout', 'error'));

create index if not exists reports_conversation_idx on public.reports (conversation_id) where conversation_id is not null;
create index if not exists reports_enrichment_pending_idx on public.reports (created_at) where enrichment_status = 'pending';

-- ================================================================ clusters
alter table public.clusters
  add column if not exists is_demo boolean not null default false,
  add column if not exists dispatched_first boolean not null default false,
  add column if not exists first_alerted_at timestamptz,
  add column if not exists possible_duplicate_of uuid references public.clusters (id) on delete set null;

create index if not exists clusters_possible_duplicate_idx
  on public.clusters (possible_duplicate_of) where possible_duplicate_of is not null;

-- ================================================================ assignments (ack / decline / escalation)
alter table public.assignments
  add column if not exists acknowledged_at timestamptz,
  add column if not exists declined_at timestamptz,
  add column if not exists decline_reason text
    constraint assignments_decline_reason_chk check (decline_reason is null or decline_reason in
      ('busy', 'too_far', 'no_capability', 'duplicate', 'other')),
  add column if not exists escalation_level int not null default 0,
  add column if not exists escalated_from uuid references public.assignments (id) on delete set null,
  add column if not exists escalated_at timestamptz,                -- set on the assignment that timed out or was declined
  add column if not exists eta_s int,
  add column if not exists eta_source text
    constraint assignments_eta_source_chk check (eta_source is null or eta_source in ('osrm', 'straight_line')),
  add column if not exists score real,
  add column if not exists reason_en text,                          -- why this unit
  add column if not exists reason_ur text,
  add column if not exists via_demo_broadcast boolean not null default false;

create index if not exists assignments_unacked_idx on public.assignments (alerted_at)
  where acknowledged_at is null and declined_at is null and status = 'alerted';
create index if not exists assignments_escalated_from_idx
  on public.assignments (escalated_from) where escalated_from is not null;

-- ================================================================ report_attributes (source of truth for facts)
create table if not exists public.report_attributes (
  id           uuid primary key default gen_random_uuid(),
  report_id    uuid not null references public.reports (id) on delete cascade,
  cluster_id   uuid references public.clusters (id) on delete set null,   -- filled by trigger from reports.cluster_id
  key          text not null check (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label_en     text not null,
  label_ur     text not null,
  value        text not null,            -- display value in English / Roman Urdu: '80', '6 ghante', 'yes', 'unknown'
  value_ur     text,                     -- Urdu-script display value
  value_num    numeric,                  -- parsed number when numeric
  value_ts     timestamptz,              -- derived absolute time (UTC): safe_until, pickup_until, needed_by_at
  unit         text,                     -- persons | households | units | packs | hours | minutes | rs | null
  source       public.attribute_source not null,
  confidence   real not null default 1 check (confidence between 0 and 1),
  icon         text not null default 'info',
  severity     text not null default 'info' check (severity in ('info', 'warn', 'danger')),
  is_new_info  boolean not null default false,       -- arrived after dispatch -> dashboards flash "New info"
  derived_from uuid references public.report_attributes (id) on delete set null,
  created_by   uuid references public.profiles (id) on delete set null,   -- reporter / responder; null = agent
  created_at   timestamptz not null default now()
);
create index if not exists report_attributes_report_key_idx on public.report_attributes (report_id, key, created_at desc);
create index if not exists report_attributes_cluster_idx on public.report_attributes (cluster_id, created_at desc);

-- Latest row per (report_id, key) is the current value. security_invoker: report_attributes RLS applies.
create or replace view public.report_attributes_current with (security_invoker = true) as
select distinct on (ra.report_id, ra.key)
  ra.id,
  ra.report_id,
  ra.cluster_id,
  ra.key,
  ra.label_en,
  ra.label_ur,
  ra.value,
  ra.value_ur,
  ra.value_num,
  ra.value_ts,
  ra.unit,
  ra.source,
  ra.confidence,
  ra.icon,
  ra.severity,
  ra.is_new_info,
  ra.derived_from,
  ra.created_by,
  ra.created_at
from public.report_attributes ra
order by ra.report_id, ra.key, ra.created_at desc, ra.id desc;

-- BEFORE INSERT: cluster_id from the report when not given; phone numbers never stored in a fact (attribute values
-- are mirrored into clusters.attributes -> public map_pins, and are readable by assigned responders).
create or replace function public.report_attributes_fill()
returns trigger
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  new.cluster_id := coalesce(new.cluster_id, (select r.cluster_id from public.reports r where r.id = new.report_id));
  new.value      := public.redact_phones(new.value);
  new.value_ur   := public.redact_phones(new.value_ur);
  return new;
end
$$;

drop trigger if exists report_attributes_fill on public.report_attributes;
create trigger report_attributes_fill before insert on public.report_attributes
  for each row execute function public.report_attributes_fill();

-- AFTER INSERT: mirror the fact into the legacy JSON maps (reports.attributes, clusters.attributes) in the
-- Phase-1b shape plus value_ts / unit / src / confidence / new_info / at, so existing views, map pins and chips keep
-- working. Updating clusters bumps clusters.updated_at (trigger) so map pins refresh. value_en appends the unit only
-- when the value is a plain number ('80' + persons -> '80 persons'; '6 ghante' stays '6 ghante').
create or replace function public.report_attributes_sync()
returns trigger
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_obj jsonb;
begin
  v_obj := jsonb_build_object(
    'key',        new.key,
    'label_en',   new.label_en,
    'label_ur',   new.label_ur,
    'value_en',   case
                    when new.unit is not null and btrim(new.unit) <> ''
                         and new.value ~ '^\s*-?[0-9]+([.,][0-9]+)?\s*$'
                      then btrim(new.value) || ' ' || btrim(new.unit)
                    else new.value
                  end,
    'value_ur',   coalesce(new.value_ur, new.value),
    'icon',       new.icon,
    'severity',   new.severity,
    'source',     case when new.source = 'photo' then 'ai' else 'user' end,
    'value_ts',   new.value_ts,
    'unit',       new.unit,
    'src',        new.source::text,
    'confidence', new.confidence,
    'new_info',   new.is_new_info,
    'at',         new.created_at
  );

  update public.reports r
     set attributes = (case when jsonb_typeof(r.attributes) = 'object' then r.attributes else '{}'::jsonb end)
                      || jsonb_build_object(new.key, v_obj)
   where r.id = new.report_id;

  if new.cluster_id is not null then
    update public.clusters c
       set attributes = (case when jsonb_typeof(c.attributes) = 'object' then c.attributes else '{}'::jsonb end)
                        || jsonb_build_object(new.key, v_obj),
           updated_at = now()
     where c.id = new.cluster_id;
  end if;
  return null;
end
$$;

drop trigger if exists report_attributes_sync on public.report_attributes;
create trigger report_attributes_sync after insert on public.report_attributes
  for each row execute function public.report_attributes_sync();

-- A report attached to (or moved between) clusters after its facts were written: keep report_attributes.cluster_id
-- in step so cluster-level reads (dashboards, trace) see them.
create or replace function public.reports_sync_attribute_cluster()
returns trigger
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  update public.report_attributes ra
     set cluster_id = new.cluster_id
   where ra.report_id = new.id
     and ra.cluster_id is distinct from new.cluster_id;
  return null;
end
$$;

drop trigger if exists reports_sync_attribute_cluster on public.reports;
create trigger reports_sync_attribute_cluster after update of cluster_id on public.reports
  for each row when (old.cluster_id is distinct from new.cluster_id)
  execute function public.reports_sync_attribute_cluster();

-- ================================================================ agent_trace
create table if not exists public.agent_trace (
  id                  uuid primary key default gen_random_uuid(),
  cluster_id          uuid references public.clusters (id) on delete cascade,
  report_id           uuid references public.reports (id) on delete cascade,
  conversation_id     uuid references public.conversations (id) on delete cascade,
  sos_session_id      uuid references public.sos_sessions (id) on delete cascade,
  blood_request_id    uuid,        -- no FK (W8 table)
  medicine_request_id uuid,        -- no FK (W9 table)
  agent               text not null check (agent in ('hamdard', 'orchestrator', 'intake', 'verification', 'dispatch',
                        'vision', 'guardian', 'qatra', 'milgayi', 'care_coordinator', 'command_advisor', 'system')),
  step                text not null check (step ~ '^[a-z][a-z0-9_]{0,39}$'),
  input_summary       text,        -- <= 500 chars, no phone numbers, no raw audio (trace.ts enforces)
  output_summary      text,
  reason              text,
  latency_ms          int,
  model               text,
  status              text not null default 'ok' check (status in ('ok', 'fallback', 'error', 'skipped', 'cached')),
  public              boolean not null default false,   -- safe for the citizen's compact view
  data                jsonb,
  created_at          timestamptz not null default now()
);
create index if not exists agent_trace_cluster_idx on public.agent_trace (cluster_id, created_at) where cluster_id is not null;
create index if not exists agent_trace_report_idx on public.agent_trace (report_id, created_at) where report_id is not null;
create index if not exists agent_trace_conversation_idx
  on public.agent_trace (conversation_id, created_at) where conversation_id is not null;
create index if not exists agent_trace_sos_idx on public.agent_trace (sos_session_id, created_at) where sos_session_id is not null;
create index if not exists agent_trace_blood_idx
  on public.agent_trace (blood_request_id, created_at) where blood_request_id is not null;
create index if not exists agent_trace_medicine_idx
  on public.agent_trace (medicine_request_id, created_at) where medicine_request_id is not null;
create index if not exists agent_trace_created_idx on public.agent_trace (created_at desc);

-- ================================================================ coverage_grid_cells (Phase-2 cache; empty now)
create table if not exists public.coverage_grid_cells (
  id               text primary key,                       -- 'r{row}c{col}'
  row              int not null,
  col              int not null,
  cell_m           int not null default 1000,
  bounds           extensions.geography(Polygon, 4326) not null,
  center           extensions.geography(Point, 4326) not null,
  eta_1122_s       int,
  eta_fire_s       int,
  nearest_1122_org uuid references public.organizations (id) on delete set null,
  nearest_fire_org uuid references public.organizations (id) on delete set null,
  eta_source       text check (eta_source is null or eta_source in ('osrm', 'straight_line')),
  computed_at      timestamptz not null default now()
);
create index if not exists coverage_grid_cells_center_gix on public.coverage_grid_cells using gist (center);

-- ================================================================ RLS
alter table public.conversations       enable row level security;
alter table public.report_attributes   enable row level security;
alter table public.agent_trace         enable row level security;
alter table public.coverage_grid_cells enable row level security;

-- conversations: own or admin. No client writes (Edge Functions, service role).
drop policy if exists conversations_select on public.conversations;
create policy conversations_select on public.conversations
  for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_admin()));

-- report_attributes: whoever can see the report (reports RLS applies inside the subquery), or command.
drop policy if exists report_attributes_select on public.report_attributes;
create policy report_attributes_select on public.report_attributes
  for select to authenticated
  using (
    exists (select 1 from public.reports r where r.id = report_attributes.report_id)
    or (select public.is_command())
  );

-- agent_trace: command; or ops on an assigned cluster (also via the SOS session's cluster, so police see the
-- Guardian reasoning); or the citizen's own items, public rows only. Qatra / Mil Gayi rows (blood_request_id /
-- medicine_request_id) get extra permissive policies from the W8 / W9 migrations (§3.3 exception).
drop policy if exists agent_trace_select on public.agent_trace;
create policy agent_trace_select on public.agent_trace
  for select to authenticated
  using (
    (select public.is_command())
    or (agent_trace.cluster_id is not null and public.can_view_cluster_ops(agent_trace.cluster_id))
    or (agent_trace.sos_session_id is not null and exists (
         select 1 from public.sos_sessions s
         where s.id = agent_trace.sos_session_id
           and s.cluster_id is not null
           and public.can_view_cluster_ops(s.cluster_id)))
    or (
      agent_trace.public
      and (
        (agent_trace.report_id is not null and exists (
           select 1 from public.reports r
           where r.id = agent_trace.report_id and r.reporter_id = (select auth.uid())))
        or (agent_trace.cluster_id is not null and exists (
           select 1 from public.reports r
           where r.cluster_id = agent_trace.cluster_id and r.reporter_id = (select auth.uid())))
        or (agent_trace.conversation_id is not null and exists (
           select 1 from public.conversations cv
           where cv.id = agent_trace.conversation_id and cv.user_id = (select auth.uid())))
        or (agent_trace.sos_session_id is not null and exists (
           select 1 from public.sos_sessions s
           where s.id = agent_trace.sos_session_id and s.user_id = (select auth.uid())))
      )
    )
  );

-- coverage_grid_cells: aggregate data, no PII.
drop policy if exists coverage_grid_cells_select on public.coverage_grid_cells;
create policy coverage_grid_cells_select on public.coverage_grid_cells
  for select to anon, authenticated
  using (true);

-- reports: old rule OR command.
drop policy if exists reports_select on public.reports;
create policy reports_select on public.reports
  for select to authenticated
  using (
    reporter_id = (select auth.uid())
    or (select public.is_admin())
    or (select public.is_command())
    or (
      cluster_id is not null
      and exists (
        select 1 from public.assignments a
        where a.cluster_id = reports.cluster_id
          and a.org_id in (select unnest(public.my_org_ids()))
      )
    )
  );

-- assignments: old rule OR command.
drop policy if exists assignments_select on public.assignments;
create policy assignments_select on public.assignments
  for select to authenticated
  using (
    org_id in (select unnest(public.my_org_ids()))
    or (select public.is_admin())
    or (select public.is_command())
  );

-- sos_sessions: old rule OR command.
drop policy if exists sos_sessions_select on public.sos_sessions;
create policy sos_sessions_select on public.sos_sessions
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or (select public.is_admin())
    or (select public.is_command())
    or (
      cluster_id is not null
      and exists (
        select 1 from public.assignments a
        where a.cluster_id = sos_sessions.cluster_id
          and a.org_id in (select unnest(public.my_org_ids()))
      )
    )
  );

-- ================================================================ views (same columns, same order; new ones appended)
-- org_directory: owner_id only for the owner / admin, phone masked unless owner / admin, expired demo units hidden
-- from non-owners. Appended: capabilities, is_demo, expires_at, available, receives_all_demo_alerts, source.
create or replace view public.org_directory with (security_invoker = false) as
select
  o.id,
  o.name,
  o.org_type,
  o.categories,
  extensions.st_y(o.center::extensions.geometry)::float8 as lat,
  extensions.st_x(o.center::extensions.geometry)::float8 as lng,
  o.radius_m,
  o.approved,
  case when o.owner_id = auth.uid() or (select public.is_admin()) then o.owner_id end as owner_id,
  case when o.owner_id = auth.uid() or (select public.is_admin()) then o.phone else public.mask_phone(o.phone) end as phone,
  o.created_at,
  o.capabilities,
  o.is_demo,
  o.expires_at,
  o.available,
  o.receives_all_demo_alerts,
  o.source
from public.organizations o
where (o.approved
       or o.owner_id = auth.uid()
       or (select public.is_admin()))
  and (o.expires_at is null
       or o.expires_at > now()
       or o.owner_id = auth.uid()
       or (select public.is_admin()));

-- my_assignments: latest body from 20261111000010_phase1b.sql; where += command; appended columns.
create or replace view public.my_assignments with (security_invoker = false) as
select
  a.id as assignment_id,
  a.org_id,
  o.name as org_name,
  o.org_type,
  a.status,
  a.distance_m,
  a.note,
  a.alerted_at,
  a.claimed_at,
  a.in_progress_at,
  a.resolved_at,
  a.cluster_id,
  c.category,
  c.urgency,
  c.status as cluster_status,
  extensions.st_y(c.centroid::extensions.geometry)::float8 as lat,
  extensions.st_x(c.centroid::extensions.geometry)::float8 as lng,
  c.report_count,
  c.confidence,
  c.ai_reason,
  c.title_en,
  c.title_ur,
  c.summary_en,
  c.summary_ur,
  public.report_image_url(c.photo_path) as photo_url,
  c.food_servings,
  c.food_type,
  c.safe_until,
  -- extras (beyond the contract list)
  a.report_id,
  c.reporter_count,
  c.confirm_count,
  c.dispute_count,
  c.claimed_org_id,
  c.claimed_org_name,
  pr.address_text,
  c.created_at as cluster_created_at,
  c.last_report_at,
  -- Phase 1b
  c.attributes,
  c.user_urgency,
  c.is_private,
  c.sos_session_id,
  -- Pukaar F0
  a.acknowledged_at,
  a.declined_at,
  a.decline_reason,
  a.escalation_level,
  a.escalated_at,
  a.eta_s,
  a.eta_source,
  a.reason_en,
  a.reason_ur,
  a.via_demo_broadcast,
  c.is_demo as cluster_is_demo,
  c.dispatched_first,
  pr.channel as report_channel,
  c.updated_at as cluster_updated_at
from public.assignments a
join public.organizations o on o.id = a.org_id
join public.clusters c on c.id = a.cluster_id
left join public.reports pr on pr.id = c.primary_report_id
where o.owner_id = auth.uid()
   or (select public.is_admin())
   or (select public.is_command());

-- ================================================================ grants
-- tables (the project default grants everything to anon/authenticated; tighten)
revoke all on table
  public.conversations, public.report_attributes, public.agent_trace, public.coverage_grid_cells,
  public.report_attributes_current
from anon, authenticated, public;

grant all on table
  public.conversations, public.report_attributes, public.agent_trace, public.coverage_grid_cells,
  public.report_attributes_current
to service_role;

grant select on table
  public.report_attributes, public.report_attributes_current, public.agent_trace, public.conversations
to authenticated;
grant select on table public.coverage_grid_cells to anon, authenticated;

-- views: re-assert the read-only grants exactly as in 20261111000007_grants.sql
revoke all on table public.org_directory, public.my_assignments from anon, authenticated, public;
grant select on table public.org_directory to anon, authenticated;
grant select on table public.my_assignments to authenticated;
grant all on table public.org_directory, public.my_assignments to service_role;

-- functions
revoke execute on function
  public.is_command(),
  public.mask_phone(text),
  public.redact_phones(text),
  public.can_view_cluster_ops(uuid),
  public.can_view_private_cluster(uuid),
  public.report_attributes_fill(),
  public.report_attributes_sync(),
  public.reports_sync_attribute_cluster()
from public, anon, authenticated;

grant execute on function
  public.is_command(),
  public.mask_phone(text),
  public.redact_phones(text),
  public.can_view_cluster_ops(uuid),
  public.can_view_private_cluster(uuid),
  public.report_attributes_fill(),
  public.report_attributes_sync(),
  public.reports_sync_attribute_cluster()
to service_role;

-- helpers referenced by RLS policies and views (evaluated as the querying role)
grant execute on function
  public.is_command(),
  public.mask_phone(text),
  public.can_view_cluster_ops(uuid),
  public.can_view_private_cluster(uuid)
to anon, authenticated;

-- ================================================================ realtime
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'report_attributes') then
    alter publication supabase_realtime add table public.report_attributes;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'agent_trace') then
    alter publication supabase_realtime add table public.agent_trace;
  end if;
end
$$;

-- ================================================================ data: existing demo responders join the demo broadcast
-- Seeded demo orgs (owner is a demo profile) ring for every judge-session report in their categories (§8.3) and get
-- the default capabilities of their type when they have none. Demo rows only; nothing else is touched.
update public.organizations o
   set receives_all_demo_alerts = true,
       source = case when o.source = 'registered' then 'seed' else o.source end,
       capabilities = case
         when coalesce(array_length(o.capabilities, 1), 0) > 0 then o.capabilities
         when o.org_type::text = 'rescue_1122' then array['als_ambulance']
         when o.org_type::text = 'fire'        then array['ladder_truck']
         when o.org_type::text = 'food_bank'   then array['food_transport']
         when o.org_type::text = 'hospital'    then array['burn_unit', 'icu', 'trauma', 'blood_bank']
         when o.org_type::text = 'blood_bank'  then array['blood_bank']
         when o.org_type::text = 'pharmacy'    then array['pharmacy_24h']
         else o.capabilities
       end
  from public.profiles p
 where p.id = o.owner_id
   and p.is_demo
   and (not o.receives_all_demo_alerts or o.source = 'registered' or coalesce(array_length(o.capabilities, 1), 0) = 0);

update public.profiles p
   set receives_all_demo_alerts = true
 where p.is_demo
   and p.role::text in ('ngo', 'responder')
   and not p.receives_all_demo_alerts;

notify pgrst, 'reload schema';
