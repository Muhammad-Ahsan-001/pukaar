-- W7 — SOS suite (docs/CONTRACT-PUKAAR.md §3.3, §8.5; spec §4 SOS).
--   sos_sessions        trigger check widened (hold, triple_tap, guardian, hamdard); + silent, disguise, pending_alert_at,
--                       pending_reason (+ pending_reason_ur, extra), location_mode; partial index on pending alerts
--   sos_sessions_view   same columns in the same order; silent, disguise, pending_alert_at, location_mode appended
--   sos_locations       live trail points (RLS: visible when the parent session is visible; realtime). lat / lng are
--                       extra plain columns filled by a trigger so realtime payloads are usable without WKB parsing.
--   sos_tracking_tokens 22-char base64url tokens for the public /track/<token> page (RLS on, select own)
--   track_session(text) anon: status, times, last point, last 50 trail points, first-name initial; never a phone,
--                       user id, cluster id or transcript; no location once the session has ended
--   sos_trail(uuid)     owner, an org with an assignment on the session's cluster (police), command / admin:
--                       {session_id, status, trigger, silent, started_at, alerted_at, ended_at, last, points[]}
-- Only allowed objects (§3 ownership rule). No new enum values used. Idempotent (re-runnable).

-- ================================================================ sos_sessions: new triggers + columns
alter table public.sos_sessions drop constraint if exists sos_sessions_trigger_check;
alter table public.sos_sessions add constraint sos_sessions_trigger_check
  check (trigger in ('button', 'hold', 'volume', 'shake', 'shortcut', 'triple_tap', 'guardian', 'hamdard'));

alter table public.sos_sessions
  add column if not exists silent            boolean not null default false,
  add column if not exists disguise          boolean not null default false,
  add column if not exists pending_alert_at  timestamptz,
  add column if not exists pending_reason    text,
  add column if not exists pending_reason_ur text,
  add column if not exists location_mode     text;

alter table public.sos_sessions drop constraint if exists sos_sessions_location_mode_check;
alter table public.sos_sessions add constraint sos_sessions_location_mode_check
  check (location_mode is null or location_mode in ('islamabad', 'my_location'));

create index if not exists sos_sessions_pending_idx on public.sos_sessions (pending_alert_at)
  where pending_alert_at is not null and alerted_at is null;

comment on column public.sos_sessions.pending_alert_at is
  'W7: Guardian heard a high threat; auto-SOS fires at this time unless the user cancels (10 s silent window).';
comment on column public.sos_sessions.silent is 'W7: silent SOS (no sound / vibration on the phone; responders must not call it).';

-- ================================================================ sos_sessions_view (columns appended)
create or replace view public.sos_sessions_view with (security_invoker = true) as
select
  s.id,
  s.user_id,
  s.trigger,
  s.status,
  s.started_at,
  s.ended_at,
  s.alerted_at,
  s.threat_level,
  s.threat_reason,
  s.transcript,
  s.cluster_id,
  extensions.st_y(s.last_location::extensions.geometry)::float8 as lat,
  extensions.st_x(s.last_location::extensions.geometry)::float8 as lng,
  s.last_location_at,
  s.last_accuracy_m,
  s.created_at,
  s.updated_at,
  -- W7 (appended)
  s.silent,
  s.disguise,
  s.pending_alert_at,
  s.location_mode
from public.sos_sessions s;

revoke all on table public.sos_sessions_view from anon, public;
grant select on table public.sos_sessions_view to authenticated;
grant all on table public.sos_sessions_view to service_role;

-- ================================================================ sos_locations (live trail)
create table if not exists public.sos_locations (
  id          uuid primary key default gen_random_uuid(),
  session_id  uuid not null references public.sos_sessions (id) on delete cascade,
  location    extensions.geography(Point, 4326) not null,
  accuracy_m  real,
  created_at  timestamptz not null default now(),
  -- extra: filled from `location` by sos_locations_fill() so realtime rows carry plain numbers
  lat         float8,
  lng         float8
);
create index if not exists sos_locations_session_idx on public.sos_locations (session_id, created_at desc);

create or replace function public.sos_locations_fill()
returns trigger
language plpgsql
set search_path = public, extensions
as $$
begin
  new.lat := extensions.st_y(new.location::extensions.geometry);
  new.lng := extensions.st_x(new.location::extensions.geometry);
  return new;
end
$$;

drop trigger if exists sos_locations_fill on public.sos_locations;
create trigger sos_locations_fill before insert or update of location on public.sos_locations
  for each row execute function public.sos_locations_fill();

alter table public.sos_locations enable row level security;
drop policy if exists sos_locations_select on public.sos_locations;
-- visible when the parent session is visible (the sos_sessions RLS policy applies inside the subquery)
create policy sos_locations_select on public.sos_locations
  for select to authenticated
  using (exists (select 1 from public.sos_sessions s where s.id = sos_locations.session_id));

revoke all on table public.sos_locations from anon, authenticated, public;
grant select on table public.sos_locations to authenticated;
grant all on table public.sos_locations to service_role;

-- ================================================================ sos_tracking_tokens
create table if not exists public.sos_tracking_tokens (
  token       text primary key check (token ~ '^[A-Za-z0-9_-]{22}$'),
  session_id  uuid not null references public.sos_sessions (id) on delete cascade,
  created_by  uuid references public.profiles (id) on delete set null,
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  created_at  timestamptz default now()
);
create index if not exists sos_tracking_tokens_session_idx on public.sos_tracking_tokens (session_id, created_at desc);

alter table public.sos_tracking_tokens enable row level security;
drop policy if exists sos_tracking_tokens_select on public.sos_tracking_tokens;
create policy sos_tracking_tokens_select on public.sos_tracking_tokens
  for select to authenticated
  using (created_by = (select auth.uid()));

revoke all on table public.sos_tracking_tokens from anon, authenticated, public;
grant select on table public.sos_tracking_tokens to authenticated;
grant all on table public.sos_tracking_tokens to service_role;

-- ================================================================ track_session (public tracking page)
create or replace function public.track_session(p_token text)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_tok    public.sos_tracking_tokens%rowtype;
  v_s      public.sos_sessions%rowtype;
  v_name   text;
  v_active boolean;
  v_trail  jsonb := '[]'::jsonb;
  v_last   jsonb := null;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{22}$' then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into v_tok from public.sos_tracking_tokens t where t.token = p_token;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_tok.revoked_at is not null then
    return jsonb_build_object('ok', false, 'reason', 'revoked');
  end if;
  if v_tok.expires_at <= now() then
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  select * into v_s from public.sos_sessions s where s.id = v_tok.session_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  v_active := v_s.status in ('monitoring', 'alerted');
  select upper(left(btrim(coalesce(p.display_name, '')), 1)) into v_name from public.profiles p where p.id = v_s.user_id;

  if v_active then
    select coalesce(jsonb_agg(jsonb_build_object('lat', x.lat, 'lng', x.lng, 'accuracy_m', x.accuracy_m, 'at', x.created_at)
                              order by x.created_at), '[]'::jsonb)
      into v_trail
      from (select l.lat, l.lng, l.accuracy_m, l.created_at
              from public.sos_locations l
             where l.session_id = v_s.id and l.lat is not null and l.lng is not null
             order by l.created_at desc
             limit 50) x;
    if v_s.last_location is not null then
      v_last := jsonb_build_object(
        'lat', extensions.st_y(v_s.last_location::extensions.geometry),
        'lng', extensions.st_x(v_s.last_location::extensions.geometry),
        'accuracy_m', v_s.last_accuracy_m,
        'at', v_s.last_location_at);
    end if;
  end if;

  return jsonb_build_object(
    'ok', true,
    'status', v_s.status,
    'active', v_active,
    'alerted', v_s.alerted_at is not null,
    'started_at', v_s.started_at,
    'alerted_at', v_s.alerted_at,
    'ended_at', v_s.ended_at,
    'initial', nullif(v_name, ''),
    'silent', coalesce(v_s.silent, false),
    'demo', v_s.location_mode = 'islamabad',
    'last', v_last,
    'trail', v_trail,
    'expires_at', v_tok.expires_at,
    'updated_at', v_s.updated_at);
end
$$;

revoke execute on function public.track_session(text) from public;
grant execute on function public.track_session(text) to anon, authenticated, service_role;

comment on function public.track_session(text) is
  'W7: public live SOS tracking by 22-char token. Status, times, last point + last 50 trail points (only while active), first-name initial. Never a phone, user id or transcript.';

-- ================================================================ sos_trail (dashboards: history when the card opens)
create or replace function public.sos_trail(p_session uuid)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_s      public.sos_sessions%rowtype;
  v_uid    uuid := auth.uid();
  v_points jsonb := '[]'::jsonb;
  v_last   jsonb := null;
begin
  if v_uid is null then
    raise exception 'sign in required' using errcode = '28000';
  end if;
  select * into v_s from public.sos_sessions s where s.id = p_session;
  if not found then
    return null;
  end if;
  if not (
    v_s.user_id = v_uid
    or public.is_admin()
    or public.is_command()
    or (v_s.cluster_id is not null and exists (
          select 1 from public.assignments a
           where a.cluster_id = v_s.cluster_id and a.org_id = any (public.my_org_ids())))
  ) then
    raise exception 'not allowed to read this SOS trail' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('lat', x.lat, 'lng', x.lng, 'accuracy_m', x.accuracy_m, 'at', x.created_at)
                            order by x.created_at), '[]'::jsonb)
    into v_points
    from (select l.lat, l.lng, l.accuracy_m, l.created_at
            from public.sos_locations l
           where l.session_id = v_s.id and l.lat is not null and l.lng is not null
           order by l.created_at desc
           limit 500) x;

  if v_s.last_location is not null then
    v_last := jsonb_build_object(
      'lat', extensions.st_y(v_s.last_location::extensions.geometry),
      'lng', extensions.st_x(v_s.last_location::extensions.geometry),
      'accuracy_m', v_s.last_accuracy_m,
      'at', v_s.last_location_at);
    -- sessions from before the trail table: the last known point is the whole trail
    if v_points = '[]'::jsonb then
      v_points := jsonb_build_array(v_last);
    end if;
  end if;

  return jsonb_build_object(
    'session_id', v_s.id,
    'status', v_s.status,
    'trigger', v_s.trigger,
    'silent', coalesce(v_s.silent, false),
    'started_at', v_s.started_at,
    'alerted_at', v_s.alerted_at,
    'ended_at', v_s.ended_at,
    'last', v_last,
    'points', v_points);
end
$$;

revoke execute on function public.sos_trail(uuid) from public, anon;
grant execute on function public.sos_trail(uuid) to authenticated, service_role;

comment on function public.sos_trail(uuid) is
  'W7: SOS trail history (oldest first, up to 500 points) for the owner, an org assigned to the session cluster, command or admin.';

-- ================================================================ realtime: live trail points
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'sos_locations') then
    alter publication supabase_realtime add table public.sos_locations;
  end if;
end
$$;
