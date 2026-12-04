-- P2-proactive — Proactive Hamdard (spec §2.8): an inbox of short, calm Hamdard messages per user + citizen ratings.
--   tables    proactive_messages (own rows, realtime), report_ratings (own rows + responders/command via can_view_cluster_ops)
--   helpers   proactive_cat_label, proactive_dist_label, proactive_put
--   builders  proactive_gen_hazard / _followup / _sos / _food / _blood (code, never AI; idempotent: unique user+kind+ref)
--   triggers  clusters status (hazard within 1 km, follow-up after resolve), assignments status (food updates),
--             sos_sessions status (check-in), blood_donor_responses insert/update (donor match), blood_requests status
--             (expire), proactive_messages (kick the push dispatcher through pg_net when present)
--   rpc       proactive_scan(user, lat, lng) catch-up + hazard check at the client's point; proactive_dispatch_claim(limit)
--   cron      pukaar-proactive-dispatch (optional; same Vault secrets as W4's tick)
-- Every trigger body swallows its own errors (raise warning): the report -> pin -> verify -> alarm -> resolve loop must
-- never fail because of a proactive message. Blood compatibility / eligibility are already enforced in code by
-- qatra_notify_batch (W8) and re-checked by qatra `respond`; this file only mirrors the rows W8 created.
-- Idempotent: re-running the file is a no-op.

-- ================================================================ tables
create table if not exists public.proactive_messages (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles (id) on delete cascade,
  kind         text not null check (kind in ('hazard_nearby', 'blood_match', 'report_followup', 'sos_checkin', 'food_update')),
  ref_id       uuid not null,               -- cluster / blood_request / sos_session id (no FK: several tables)
  title_en     text not null,
  title_ur     text not null,
  body_en      text not null,
  body_ur      text not null,
  payload      jsonb not null default '{}'::jsonb,
  action       text not null default 'none' check (action in ('none', 'open', 'yes_no', 'rating', 'checkin')),
  created_at   timestamptz not null default now(),
  read_at      timestamptz,
  responded_at timestamptz,
  response     text check (response is null or length(response) <= 40),
  pushed_at    timestamptz,                 -- null = waiting for the push dispatcher; set at insert when no push is wanted
  expires_at   timestamptz,
  constraint proactive_messages_user_kind_ref_key unique (user_id, kind, ref_id)
);
create index if not exists proactive_messages_user_idx on public.proactive_messages (user_id, created_at desc);
create index if not exists proactive_messages_unpushed_idx on public.proactive_messages (created_at) where pushed_at is null;
create index if not exists proactive_messages_ref_idx on public.proactive_messages (ref_id, kind);

alter table public.proactive_messages enable row level security;
drop policy if exists proactive_messages_select_own on public.proactive_messages;
create policy proactive_messages_select_own on public.proactive_messages
  for select to authenticated using (user_id = auth.uid());
revoke insert, update, delete on public.proactive_messages from anon, authenticated;
grant select on public.proactive_messages to authenticated;

create table if not exists public.report_ratings (
  id         uuid primary key default gen_random_uuid(),
  cluster_id uuid not null references public.clusters (id) on delete cascade,
  report_id  uuid references public.reports (id) on delete set null,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  rating     smallint not null check (rating between 1 and 5),
  comment    text check (comment is null or length(comment) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint report_ratings_cluster_user_key unique (cluster_id, user_id)
);
create index if not exists report_ratings_cluster_idx on public.report_ratings (cluster_id);
create index if not exists report_ratings_created_idx on public.report_ratings (created_at desc);

alter table public.report_ratings enable row level security;
drop policy if exists report_ratings_select_own on public.report_ratings;
create policy report_ratings_select_own on public.report_ratings
  for select to authenticated using (user_id = auth.uid());
drop policy if exists report_ratings_select_ops on public.report_ratings;
create policy report_ratings_select_ops on public.report_ratings
  for select to authenticated using (public.can_view_cluster_ops(cluster_id));
revoke insert, update, delete on public.report_ratings from anon, authenticated;
grant select on public.report_ratings to authenticated;

-- ================================================================ copy helpers (immutable, no AI)
create or replace function public.proactive_cat_label(p_cat text, p_lang text)
returns text
language sql
immutable
set search_path = public, extensions
as $$
  select case when p_lang = 'ur' then
    case p_cat
      when 'hazard' then 'خطرہ' when 'fire' then 'آگ' when 'flood' then 'سیلاب' when 'water' then 'پانی کا مسئلہ'
      when 'food' then 'کھانا' when 'health' then 'صحت کا مسئلہ' when 'safety' then 'حفاظتی خطرہ'
      when 'accident' then 'حادثہ' else 'مسئلہ' end
  else
    case p_cat
      when 'hazard' then 'hazard' when 'fire' then 'fire' when 'flood' then 'flooding' when 'water' then 'water problem'
      when 'food' then 'food' when 'health' then 'health problem' when 'safety' then 'safety threat'
      when 'accident' then 'accident' else 'issue' end
  end
$$;

create or replace function public.proactive_dist_label(p_m float8, p_lang text)
returns text
language sql
immutable
set search_path = public, extensions
as $$
  select case
    when p_m is null then null
    when p_m < 1000 then (greatest(50, round(p_m / 50) * 50))::int::text || case when p_lang = 'ur' then ' میٹر' else ' m' end
    else regexp_replace(to_char(round((p_m / 1000)::numeric, 1), 'FM999990.0'), '\.0$', '')
         || case when p_lang = 'ur' then ' کلومیٹر' else ' km' end
  end
$$;

/** Insert one message (no-op when user+kind+ref exists). p_push = false marks it pushed at once (no FCM). */
create or replace function public.proactive_put(
  p_user uuid, p_kind text, p_ref uuid,
  p_title_en text, p_title_ur text, p_body_en text, p_body_ur text,
  p_payload jsonb default '{}'::jsonb, p_action text default 'none', p_expires timestamptz default null,
  p_push boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
begin
  if p_user is null or p_ref is null then
    return null;
  end if;
  insert into public.proactive_messages
    (user_id, kind, ref_id, title_en, title_ur, body_en, body_ur, payload, action, expires_at, pushed_at)
  values
    (p_user, p_kind, p_ref, p_title_en, p_title_ur, p_body_en, p_body_ur, coalesce(p_payload, '{}'::jsonb),
     coalesce(p_action, 'none'), p_expires, case when p_push then null else now() end)
  on conflict (user_id, kind, ref_id) do nothing
  returning id into v_id;
  return v_id;
end
$$;

-- ================================================================ builders
/**
 * Verified hazard within 1 km. With p_user + point: only that user at that point (client scan). Otherwise every
 * citizen whose profiles.last_location (≤ 48 h old) is within 1 km. Reporters of the cluster are skipped (they
 * already get status updates). High / critical clusters are already pushed by notifyNearby, so no second push.
 */
create or replace function public.proactive_gen_hazard(
  p_cluster uuid, p_user uuid default null, p_lat float8 default null, p_lng float8 default null, p_push boolean default true
)
returns int
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  c record;
  u record;
  v_n int := 0;
  v_pt extensions.geography;
  v_push boolean;
begin
  select cl.id, cl.category::text as category, cl.urgency::text as urgency, cl.status::text as status, cl.centroid,
         coalesce((to_jsonb(cl) ->> 'is_private')::boolean, false) as is_private
    into c
    from public.clusters cl where cl.id = p_cluster;
  if not found or c.category in ('food', 'other') or c.is_private or c.status not in ('verified', 'in_progress') then
    return 0;
  end if;
  v_push := p_push and c.urgency not in ('high', 'critical');

  for u in
    select x.uid, x.dist
    from (
      (select p_user as uid,
              st_distance(c.centroid, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography) as dist
        where p_user is not null and p_lat is not null and p_lng is not null)
      union all
      (select p.id, st_distance(c.centroid, p.last_location)
         from public.profiles p
        where p_user is null
          and p.last_location is not null
          and p.last_location_at > now() - interval '48 hours'
          and st_dwithin(p.last_location, c.centroid, 1000)
        limit 500)
    ) x
    where x.dist <= 1000
      and not exists (select 1 from public.reports r where r.cluster_id = c.id and r.reporter_id = x.uid)
  loop
    if public.proactive_put(
      u.uid, 'hazard_nearby', c.id,
      'Careful: ' || initcap(public.proactive_cat_label(c.category, 'en')) || ' nearby',
      'احتیاط: قریب ' || public.proactive_cat_label(c.category, 'ur'),
      'A verified ' || public.proactive_cat_label(c.category, 'en') || ' about ' || public.proactive_dist_label(u.dist, 'en')
        || ' from you. Please avoid that side and stay safe.',
      'آپ سے تقریباً ' || public.proactive_dist_label(u.dist, 'ur') || ' دور ' || public.proactive_cat_label(c.category, 'ur')
        || ' کی تصدیق ہوئی ہے۔ اس طرف جانے سے گریز کریں اور محفوظ رہیں۔',
      jsonb_build_object('cluster_id', c.id, 'category', c.category, 'urgency', c.urgency, 'distance_m', round(u.dist)),
      'open', now() + interval '24 hours', v_push
    ) is not null then
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end
$$;

/** "Madad pahunchi? 1-5" for every reporter of a resolved (non-food, non-private) cluster. */
create or replace function public.proactive_gen_followup(p_cluster uuid, p_user uuid default null, p_push boolean default true)
returns int
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  c record;
  r record;
  v_n int := 0;
begin
  select cl.id, cl.category::text as category, cl.status::text as status,
         coalesce((to_jsonb(cl) ->> 'is_private')::boolean, false) as is_private
    into c
    from public.clusters cl where cl.id = p_cluster;
  if not found or c.status <> 'resolved' or c.category = 'food' or c.is_private then
    return 0;
  end if;
  for r in
    select distinct on (rp.reporter_id) rp.reporter_id, rp.id as report_id
      from public.reports rp
     where rp.cluster_id = c.id and not rp.is_spam and (p_user is null or rp.reporter_id = p_user)
     order by rp.reporter_id, rp.created_at desc
  loop
    if public.proactive_put(
      r.reporter_id, 'report_followup', c.id,
      'Did help reach you?',
      'مدد پہنچی؟',
      'Your ' || public.proactive_cat_label(c.category, 'en') || ' report is marked resolved. How was the help? Tap 1 to 5.',
      'آپ کی ' || public.proactive_cat_label(c.category, 'ur') || ' کی رپورٹ حل ہو گئی ہے۔ مدد کیسی رہی؟ 1 سے 5 تک بتائیں۔',
      jsonb_build_object('cluster_id', c.id, 'report_id', r.report_id, 'category', c.category),
      'rating', now() + interval '7 days', p_push
    ) is not null then
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end
$$;

/** "Aap theek hain?" after an SOS that reached responders ends. Silent / disguise sessions get no push. */
create or replace function public.proactive_gen_sos(p_session uuid, p_push boolean default true)
returns int
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  s record;
  v_quiet boolean;
begin
  select ss.id, ss.user_id, ss.status, ss.alerted_at, ss.ended_at, ss.cluster_id,
         coalesce((to_jsonb(ss) ->> 'silent')::boolean, false) as silent,
         coalesce((to_jsonb(ss) ->> 'disguise')::boolean, false) as disguise
    into s
    from public.sos_sessions ss where ss.id = p_session;
  if not found or s.status not in ('safe', 'resolved', 'cancelled') then
    return 0;
  end if;
  if s.alerted_at is null and s.status <> 'resolved' then
    return 0;   -- cancelled before anyone was alerted: nothing to check on
  end if;
  v_quiet := s.silent or s.disguise;
  return case when public.proactive_put(
    s.user_id, 'sos_checkin', s.id,
    'Are you okay?',
    'آپ ٹھیک ہیں؟',
    'Your SOS has ended. Are you safe now? If you still need help, tap "I need help".',
    'آپ کا SOS ختم ہو گیا ہے۔ کیا آپ اب محفوظ ہیں؟ اگر ابھی بھی مدد چاہیے تو "مدد چاہیے" دبائیں۔',
    jsonb_build_object('session_id', s.id, 'cluster_id', s.cluster_id, 'status', s.status, 'quiet', v_quiet),
    'checkin', now() + interval '24 hours', p_push and not v_quiet
  ) is null then 0 else 1 end;
end
$$;

/**
 * Food donor updates, one evolving card per (reporter, cluster): stage 'claimed' (NGO coming) -> 'picked'
 * (NGO picked it up). No push: assignment-action already sends status_change to reporters.
 */
create or replace function public.proactive_gen_food(p_assignment uuid)
returns int
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  a record;
  r record;
  v_stage text;
  v_org text;
  v_n int := 0;
  v_title_en text; v_title_ur text; v_body_en text; v_body_ur text;
begin
  select asg.id, asg.cluster_id, asg.org_id, asg.status::text as status, cl.category::text as category
    into a
    from public.assignments asg join public.clusters cl on cl.id = asg.cluster_id
   where asg.id = p_assignment;
  if not found or a.category <> 'food' or a.status not in ('claimed', 'in_progress', 'resolved') then
    return 0;
  end if;
  v_stage := case when a.status = 'resolved' then 'picked' else 'claimed' end;
  select coalesce(nullif(btrim(o.name), ''), 'NGO') into v_org from public.organizations o where o.id = a.org_id;
  v_org := coalesce(v_org, 'NGO');
  if v_stage = 'claimed' then
    v_title_en := v_org || ' is coming for your food';
    v_title_ur := v_org || ' آپ کا کھانا لینے آ رہی ہے';
    v_body_en := 'An NGO accepted your food donation. Please keep it ready and covered.';
    v_body_ur := 'ایک تنظیم نے آپ کا عطیہ قبول کر لیا ہے۔ کھانا تیار اور ڈھانپ کر رکھیں۔';
  else
    v_title_en := 'The NGO picked up your food';
    v_title_ur := 'این جی او نے کھانا اٹھا لیا';
    v_body_en := v_org || ' collected your food. Thank you — because of you, someone eats today.';
    v_body_ur := v_org || ' نے آپ کا کھانا اٹھا لیا۔ شکریہ — آپ کی وجہ سے آج کسی کو کھانا ملا۔';
  end if;
  for r in
    select distinct rp.reporter_id from public.reports rp where rp.cluster_id = a.cluster_id and not rp.is_spam
  loop
    insert into public.proactive_messages
      (user_id, kind, ref_id, title_en, title_ur, body_en, body_ur, payload, action, expires_at, pushed_at)
    values
      (r.reporter_id, 'food_update', a.cluster_id, v_title_en, v_title_ur, v_body_en, v_body_ur,
       jsonb_build_object('cluster_id', a.cluster_id, 'assignment_id', a.id, 'stage', v_stage, 'org_name', v_org),
       'open', now() + interval '48 hours', now())
    on conflict (user_id, kind, ref_id) do update
      set title_en = excluded.title_en, title_ur = excluded.title_ur,
          body_en = excluded.body_en, body_ur = excluded.body_ur,
          payload = excluded.payload, expires_at = excluded.expires_at,
          created_at = now(), read_at = null, responded_at = null, response = null
      where public.proactive_messages.payload ->> 'stage' = 'claimed' and excluded.payload ->> 'stage' = 'picked';
    if found then
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end
$$;

/**
 * "Aapka B+ 3 km door chahiye — ja sakte hain?" for a donor W8's qatra_notify_batch asked (compatible + eligible,
 * decided in code there). No push: qatra already pushed donor_request. Yes / No call qatra `respond`.
 */
create or replace function public.proactive_gen_blood(p_response uuid)
returns int
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  x record;
  v_dist float8;
  v_hosp text;
begin
  select r.id, r.donor_id, r.status as resp_status, q.id as request_id, q.blood_group, q.units, q.status as req_status,
         q.hospital_name, q.location as req_loc, q.needed_by, d.blood_group as donor_group, d.location as donor_loc
    into x
    from public.blood_donor_responses r
    join public.blood_requests q on q.id = r.request_id
    left join public.blood_donors d on d.user_id = r.donor_id
   where r.id = p_response;
  if not found or x.resp_status <> 'notified' or x.req_status not in ('open', 'matching', 'donor_en_route') then
    return 0;
  end if;
  v_dist := case when x.donor_loc is not null and x.req_loc is not null then st_distance(x.donor_loc, x.req_loc) end;
  v_hosp := nullif(btrim(coalesce(x.hospital_name, '')), '');
  return case when public.proactive_put(
    x.donor_id, 'blood_match', x.request_id,
    coalesce(x.blood_group, '') || ' blood needed' || coalesce(' · ' || public.proactive_dist_label(v_dist, 'en') || ' away', ''),
    coalesce(x.blood_group, '') || ' خون کی ضرورت' || coalesce(' · ' || public.proactive_dist_label(v_dist, 'ur') || ' دور', ''),
    'Your ' || coalesce(x.donor_group, x.blood_group) || ' is needed'
      || coalesce(' ' || public.proactive_dist_label(v_dist, 'en') || ' away', '')
      || coalesce(' at ' || v_hosp, '') || '. Can you go?',
    'آپ کا ' || coalesce(x.donor_group, x.blood_group) || ' خون'
      || coalesce(' ' || public.proactive_dist_label(v_dist, 'ur') || ' دور', '') || ' چاہیے'
      || coalesce(' — ' || v_hosp, '') || '۔ کیا آپ جا سکتے ہیں؟',
    jsonb_build_object('request_id', x.request_id, 'blood_group', x.blood_group, 'donor_group', x.donor_group,
                       'distance_m', case when v_dist is null then null else round(v_dist) end,
                       'hospital_name', v_hosp, 'units', x.units),
    'yes_no', greatest(least(coalesce(x.needed_by, now() + interval '24 hours'), now() + interval '24 hours'),
                       now() + interval '2 hours'), false
  ) is null then 0 else 1 end;
end
$$;

-- ================================================================ triggers (never break the source transaction)
create or replace function public.proactive_on_cluster()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  begin
    if tg_op = 'UPDATE' and old.status is not distinct from new.status then
      return null;
    end if;
    if new.status::text in ('verified', 'in_progress')
       and (tg_op = 'INSERT' or old.status::text in ('unconfirmed', 'disputed')) then
      perform public.proactive_gen_hazard(new.id);
    elsif new.status::text = 'resolved' then
      perform public.proactive_gen_followup(new.id);
      update public.proactive_messages set expires_at = now()
       where ref_id = new.id and kind = 'hazard_nearby' and (expires_at is null or expires_at > now());
    end if;
  exception when others then
    raise warning '[proactive] cluster trigger skipped: %', sqlerrm;
  end;
  return null;
end
$$;

drop trigger if exists proactive_cluster_status on public.clusters;
create trigger proactive_cluster_status
  after insert or update of status on public.clusters
  for each row execute function public.proactive_on_cluster();

create or replace function public.proactive_on_assignment()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  begin
    if old.status is distinct from new.status and new.status::text in ('claimed', 'in_progress', 'resolved') then
      perform public.proactive_gen_food(new.id);
    end if;
  exception when others then
    raise warning '[proactive] assignment trigger skipped: %', sqlerrm;
  end;
  return null;
end
$$;

drop trigger if exists proactive_assignment_status on public.assignments;
create trigger proactive_assignment_status
  after update of status on public.assignments
  for each row execute function public.proactive_on_assignment();

create or replace function public.proactive_on_sos()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  begin
    if old.status is distinct from new.status
       and new.status in ('safe', 'resolved', 'cancelled')
       and old.status in ('monitoring', 'alerted') then
      perform public.proactive_gen_sos(new.id);
    end if;
  exception when others then
    raise warning '[proactive] sos trigger skipped: %', sqlerrm;
  end;
  return null;
end
$$;

drop trigger if exists proactive_sos_end on public.sos_sessions;
create trigger proactive_sos_end
  after update of status on public.sos_sessions
  for each row execute function public.proactive_on_sos();

create or replace function public.proactive_on_donor_response()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  begin
    if tg_op = 'INSERT' then
      if new.status = 'notified' then
        perform public.proactive_gen_blood(new.id);
      end if;
    elsif old.status is distinct from new.status and new.status <> 'notified' then
      -- answered on the Qatra page (or here): the card shows the answer instead of Yes / No
      update public.proactive_messages
         set responded_at = coalesce(responded_at, now()),
             response = coalesce(response, left(new.status, 40)),
             read_at = coalesce(read_at, now())
       where user_id = new.donor_id and kind = 'blood_match' and ref_id = new.request_id and responded_at is null;
    end if;
  exception when others then
    raise warning '[proactive] donor response trigger skipped: %', sqlerrm;
  end;
  return null;
end
$$;

drop trigger if exists proactive_donor_response on public.blood_donor_responses;
create trigger proactive_donor_response
  after insert or update of status on public.blood_donor_responses
  for each row execute function public.proactive_on_donor_response();

create or replace function public.proactive_on_blood_request()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  begin
    if old.status is distinct from new.status and new.status in ('fulfilled', 'cancelled', 'expired') then
      update public.proactive_messages set expires_at = now()
       where ref_id = new.id and kind = 'blood_match' and responded_at is null
         and (expires_at is null or expires_at > now());
    end if;
  exception when others then
    raise warning '[proactive] blood request trigger skipped: %', sqlerrm;
  end;
  return null;
end
$$;

drop trigger if exists proactive_blood_request_status on public.blood_requests;
create trigger proactive_blood_request_status
  after update of status on public.blood_requests
  for each row execute function public.proactive_on_blood_request();

-- ================================================================ push kick (pg_net) + dispatcher claim
-- After any statement that leaves an unpushed message, ask the `proactive` function to push it (async via pg_net,
-- sent after commit). Needs pg_net + the two Vault secrets of W4's tick; without them it does nothing and the
-- cron backstop (or the next list call) covers it. Errors never reach the caller.
create or replace function public.proactive_kick()
returns trigger
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  begin
    if not exists (select 1 from new_rows where pushed_at is null) then
      return null;
    end if;
    if not exists (select 1 from pg_extension where extname = 'pg_net')
       or not exists (select 1 from pg_namespace where nspname = 'vault') then
      return null;
    end if;
    if exists (select 1 from vault.decrypted_secrets where name = 'pukaar_functions_url')
       and exists (select 1 from vault.decrypted_secrets where name = 'pukaar_service_role_key') then
      perform net.http_post(
        url     := (select decrypted_secret from vault.decrypted_secrets where name = 'pukaar_functions_url') || '/proactive',
        headers := jsonb_build_object(
                     'Content-Type', 'application/json',
                     'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'pukaar_service_role_key')),
        body    := '{"action":"dispatch"}'::jsonb
      );
    end if;
  exception when others then
    raise warning '[proactive] kick skipped: %', sqlerrm;
  end;
  return null;
end
$$;

drop trigger if exists proactive_kick_insert on public.proactive_messages;
create trigger proactive_kick_insert
  after insert on public.proactive_messages
  referencing new table as new_rows
  for each statement execute function public.proactive_kick();

drop trigger if exists proactive_kick_update on public.proactive_messages;
create trigger proactive_kick_update
  after update on public.proactive_messages
  referencing new table as new_rows
  for each statement execute function public.proactive_kick();

/**
 * Claim up to p_limit messages to push (marks pushed_at). SOS check-ins wait 10 minutes and are skipped once
 * read or answered; anything older than 6 hours is never pushed.
 */
create or replace function public.proactive_dispatch_claim(p_limit int default 100)
returns setof public.proactive_messages
language sql
security definer
set search_path = public, extensions
as $$
  update public.proactive_messages m
     set pushed_at = now()
   where m.id in (
     select x.id from public.proactive_messages x
      where x.pushed_at is null
        and x.created_at > now() - interval '6 hours'
        and x.responded_at is null
        and (x.expires_at is null or x.expires_at > now())
        and (x.kind <> 'sos_checkin' or (x.created_at < now() - interval '10 minutes' and x.read_at is null))
      order by x.created_at
      limit greatest(1, least(coalesce(p_limit, 100), 500))
      for update skip locked
   )
  returning m.*;
$$;

-- ================================================================ client catch-up scan (service role)
/**
 * Called by the `proactive` function when the user opens the Hamdard home: hazards within 1 km of the point the
 * client sends (demo pin or GPS; falls back to profiles.last_location), and any recent follow-up / check-in /
 * food / donor message a trigger could not create (events before this migration, or a skipped trigger).
 * Catch-up messages are never pushed: the user is looking at them. Returns the number of new messages.
 */
create or replace function public.proactive_scan(p_user uuid, p_lat float8 default null, p_lng float8 default null)
returns int
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_n int := 0;
  v_lat float8 := p_lat;
  v_lng float8 := p_lng;
  r record;
begin
  if p_user is null then
    return 0;
  end if;
  if v_lat is null or v_lng is null then
    select st_y(p.last_location::geometry), st_x(p.last_location::geometry) into v_lat, v_lng
      from public.profiles p
     where p.id = p_user and p.last_location is not null and p.last_location_at > now() - interval '48 hours';
  end if;

  -- hazards within 1 km (verified / in progress, last 24 h)
  if v_lat is not null and v_lng is not null then
    for r in
      select cl.id
        from public.clusters cl
       where cl.status::text in ('verified', 'in_progress')
         and cl.category::text not in ('food', 'other')
         and not coalesce((to_jsonb(cl) ->> 'is_private')::boolean, false)
         and cl.updated_at > now() - interval '24 hours'
         and st_dwithin(cl.centroid, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography, 1000)
       order by st_distance(cl.centroid, st_setsrid(st_makepoint(v_lng, v_lat), 4326)::geography)
       limit 5
    loop
      v_n := v_n + public.proactive_gen_hazard(r.id, p_user, v_lat, v_lng, false);
    end loop;
  end if;

  -- follow-ups for my resolved reports (last 72 h)
  for r in
    select distinct cl.id
      from public.reports rp join public.clusters cl on cl.id = rp.cluster_id
     where rp.reporter_id = p_user and not rp.is_spam
       and cl.status::text = 'resolved' and cl.updated_at > now() - interval '72 hours'
     limit 5
  loop
    v_n := v_n + public.proactive_gen_followup(r.id, p_user, false);
  end loop;

  -- SOS check-in (last 24 h)
  for r in
    select ss.id from public.sos_sessions ss
     where ss.user_id = p_user and ss.status in ('safe', 'resolved', 'cancelled')
       and coalesce(ss.ended_at, ss.updated_at) > now() - interval '24 hours'
     order by coalesce(ss.ended_at, ss.updated_at) desc
     limit 2
  loop
    v_n := v_n + public.proactive_gen_sos(r.id, false);
  end loop;

  -- food updates (last 48 h; the latest assignment state per cluster wins)
  for r in
    select a.id
      from public.assignments a join public.clusters cl on cl.id = a.cluster_id
     where cl.category::text = 'food'
       and a.status::text in ('claimed', 'in_progress', 'resolved')
       and coalesce(a.resolved_at, a.in_progress_at, a.claimed_at) > now() - interval '48 hours'
       and exists (select 1 from public.reports rp where rp.cluster_id = cl.id and rp.reporter_id = p_user and not rp.is_spam)
     order by (a.status::text = 'resolved') desc, coalesce(a.resolved_at, a.in_progress_at, a.claimed_at) desc
     limit 5
  loop
    v_n := v_n + public.proactive_gen_food(r.id);
  end loop;

  -- donor asks still open (last 24 h)
  if to_regclass('public.blood_donor_responses') is not null then
    for r in
      execute 'select id from public.blood_donor_responses where donor_id = $1 and status = ''notified''
                 and notified_at > now() - interval ''24 hours'' order by notified_at desc limit 3'
        using p_user
    loop
      v_n := v_n + public.proactive_gen_blood(r.id);
    end loop;
  end if;

  return v_n;
end
$$;

-- ================================================================ grants (service role only; triggers run as owner)
revoke execute on function public.proactive_put(uuid, text, uuid, text, text, text, text, jsonb, text, timestamptz, boolean) from public, anon, authenticated;
revoke execute on function public.proactive_gen_hazard(uuid, uuid, float8, float8, boolean) from public, anon, authenticated;
revoke execute on function public.proactive_gen_followup(uuid, uuid, boolean) from public, anon, authenticated;
revoke execute on function public.proactive_gen_sos(uuid, boolean) from public, anon, authenticated;
revoke execute on function public.proactive_gen_food(uuid) from public, anon, authenticated;
revoke execute on function public.proactive_gen_blood(uuid) from public, anon, authenticated;
revoke execute on function public.proactive_dispatch_claim(int) from public, anon, authenticated;
revoke execute on function public.proactive_scan(uuid, float8, float8) from public, anon, authenticated;
grant execute on function public.proactive_put(uuid, text, uuid, text, text, text, text, jsonb, text, timestamptz, boolean) to service_role;
grant execute on function public.proactive_gen_hazard(uuid, uuid, float8, float8, boolean) to service_role;
grant execute on function public.proactive_gen_followup(uuid, uuid, boolean) to service_role;
grant execute on function public.proactive_gen_sos(uuid, boolean) to service_role;
grant execute on function public.proactive_gen_food(uuid) to service_role;
grant execute on function public.proactive_gen_blood(uuid) to service_role;
grant execute on function public.proactive_dispatch_claim(int) to service_role;
grant execute on function public.proactive_scan(uuid, float8, float8) to service_role;
grant execute on function public.proactive_cat_label(text, text) to anon, authenticated, service_role;
grant execute on function public.proactive_dist_label(float8, text) to anon, authenticated, service_role;

-- ================================================================ realtime (own rows via RLS)
do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'proactive_messages') then
    alter publication supabase_realtime add table public.proactive_messages;
  end if;
end
$$;

-- ================================================================ optional push backstop (pg_cron)
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron')
     and exists (select 1 from pg_extension where extname = 'pg_net')
     and exists (select 1 from pg_namespace where nspname = 'vault') then
    perform cron.unschedule(j.jobid) from cron.job j where j.jobname = 'pukaar-proactive-dispatch';
    perform cron.schedule(
      'pukaar-proactive-dispatch',
      '* * * * *',
      $job$
        select net.http_post(
          url     := (select decrypted_secret from vault.decrypted_secrets where name = 'pukaar_functions_url') || '/proactive',
          headers := jsonb_build_object(
                       'Content-Type', 'application/json',
                       'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'pukaar_service_role_key')),
          body    := '{"action":"dispatch"}'::jsonb
        )
        where exists (select 1 from vault.decrypted_secrets where name = 'pukaar_functions_url')
          and exists (select 1 from vault.decrypted_secrets where name = 'pukaar_service_role_key')
          and exists (select 1 from public.proactive_messages where pushed_at is null and created_at > now() - interval '6 hours')
      $job$
    );
  else
    raise notice 'pukaar-proactive-dispatch not scheduled (pg_cron / pg_net / vault missing); pg_net kick or list calls cover it';
  end if;
end
$$;

notify pgrst, 'reload schema';
