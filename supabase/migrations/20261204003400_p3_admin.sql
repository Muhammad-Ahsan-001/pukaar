-- Phase 3 admin + analytics + demo-safe mode (builder P3-admin).
--   tables     app_config (key/value tunables + 'demo_safe'), org_reviews, moderation_decisions, admin_user_flags,
--              admin_audit — all RLS on, admin-read only; writes only through the security-definer RPCs below.
--   RPCs       admin_p3_status, admin_get_config, admin_set_config, admin_org_queue, admin_review_org, admin_people,
--              admin_user_detail, admin_set_user_disabled, admin_moderation_queue, admin_moderate_report,
--              admin_record_decision, admin_analytics, app_config_get (service role only).
-- Rules: every RPC checks admin in code (admin_guard / admin_write_guard); the shared demo admin is read-only except
-- for the demo-safe switch. W8 / W9 tables (blood_requests, medicine_requests) are read only through EXECUTE behind a
-- to_regclass() guard, so this file applies even when those migrations are absent. Days are Asia/Karachi days.
-- Idempotent: IF NOT EXISTS / OR REPLACE / DROP ... IF EXISTS / ON CONFLICT DO NOTHING everywhere.

-- ================================================================ tables
create table if not exists public.app_config (
  key        text primary key constraint app_config_key_chk check (key ~ '^[a-z][a-z0-9_]{1,63}$'),
  value      jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles (id) on delete set null
);

create table if not exists public.org_reviews (
  org_id      uuid primary key references public.organizations (id) on delete cascade,
  decision    text not null constraint org_reviews_decision_chk check (decision in ('approved', 'rejected', 'revoked')),
  note        text constraint org_reviews_note_len_chk check (note is null or length(note) <= 500),
  reviewed_by uuid references public.profiles (id) on delete set null,
  reviewed_at timestamptz not null default now()
);

create table if not exists public.moderation_decisions (
  target_type text not null constraint moderation_decisions_type_chk check (target_type in ('report', 'blood')),
  target_id   uuid not null,
  decision    text not null constraint moderation_decisions_decision_chk check (decision in ('approve', 'reject', 'release')),
  note        text constraint moderation_decisions_note_len_chk check (note is null or length(note) <= 500),
  decided_by  uuid references public.profiles (id) on delete set null,
  decided_at  timestamptz not null default now(),
  primary key (target_type, target_id)
);

create table if not exists public.admin_user_flags (
  user_id     uuid primary key references public.profiles (id) on delete cascade,
  disabled    boolean not null default false,
  reason      text constraint admin_user_flags_reason_len_chk check (reason is null or length(reason) <= 300),
  changed_by  uuid references public.profiles (id) on delete set null,
  changed_at  timestamptz not null default now()
);

create table if not exists public.admin_audit (
  id          uuid primary key default gen_random_uuid(),
  admin_id    uuid references public.profiles (id) on delete set null,
  action      text not null,
  target_type text,
  target_id   text,
  detail      jsonb,
  created_at  timestamptz not null default now()
);
create index if not exists admin_audit_created_idx on public.admin_audit (created_at desc);

-- demo-safe is OFF by default (spec §11)
insert into public.app_config (key, value) values ('demo_safe', 'false'::jsonb) on conflict (key) do nothing;

-- ================================================================ RLS (admins read; nobody writes directly)
alter table public.app_config           enable row level security;
alter table public.org_reviews          enable row level security;
alter table public.moderation_decisions enable row level security;
alter table public.admin_user_flags     enable row level security;
alter table public.admin_audit          enable row level security;

drop policy if exists app_config_admin_select on public.app_config;
create policy app_config_admin_select on public.app_config for select to authenticated using ((select public.is_admin()));
drop policy if exists org_reviews_admin_select on public.org_reviews;
create policy org_reviews_admin_select on public.org_reviews for select to authenticated using ((select public.is_admin()));
drop policy if exists moderation_decisions_admin_select on public.moderation_decisions;
create policy moderation_decisions_admin_select on public.moderation_decisions for select to authenticated using ((select public.is_admin()));
drop policy if exists admin_user_flags_admin_select on public.admin_user_flags;
create policy admin_user_flags_admin_select on public.admin_user_flags for select to authenticated using ((select public.is_admin()));
drop policy if exists admin_audit_admin_select on public.admin_audit;
create policy admin_audit_admin_select on public.admin_audit for select to authenticated using ((select public.is_admin()));

revoke all on table public.app_config, public.org_reviews, public.moderation_decisions, public.admin_user_flags, public.admin_audit
  from anon;
grant select on table public.app_config, public.org_reviews, public.moderation_decisions, public.admin_user_flags, public.admin_audit
  to authenticated;
grant all on table public.app_config, public.org_reviews, public.moderation_decisions, public.admin_user_flags, public.admin_audit
  to service_role;

-- ================================================================ helpers
create or replace function public.admin_log(p_action text, p_type text, p_id text, p_detail jsonb default null)
returns void
language sql security definer
set search_path = public, extensions
as $$
  insert into public.admin_audit (admin_id, action, target_type, target_id, detail)
  values (auth.uid(), left(p_action, 60), left(p_type, 40), left(p_id, 80), p_detail);
$$;

-- digits that look like a phone number are hidden in moderation text previews
create or replace function public.admin_redact(p text, p_len int default 300)
returns text
language sql immutable
set search_path = ''
as $$
  select left(regexp_replace(coalesce(p, ''), '\+?[0-9][0-9 \-]{7,}[0-9]', '•••', 'g'), p_len);
$$;

-- ================================================================ status (sidebar badges + demo-safe badge)
create or replace function public.admin_p3_status()
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_mod int := 0;
  v_blood int := 0;
begin
  perform public.admin_guard();
  select count(*) into v_mod from public.reports r
  where (r.is_spam or r.spam_reason is not null) and r.created_at > now() - interval '30 days'
    and not exists (select 1 from public.moderation_decisions d where d.target_type = 'report' and d.target_id = r.id);
  if to_regclass('public.blood_requests') is not null then
    execute 'select count(*) from public.blood_requests where status = ''held'' and merged_into is null' into v_blood;
  end if;
  return jsonb_build_object(
    'demo_safe', coalesce((select (value #>> '{}')::boolean from public.app_config where key = 'demo_safe'), false),
    'moderation', v_mod + v_blood,
    'pending_orgs', (select count(*) from public.organizations o
                     where not o.approved and o.source not in ('overpass', 'offset')
                       and not exists (select 1 from public.org_reviews rv where rv.org_id = o.id and rv.decision = 'rejected')),
    'disabled_users', (select count(*) from public.admin_user_flags f where f.disabled)
  );
exception when invalid_text_representation then
  return jsonb_build_object('demo_safe', false, 'moderation', v_mod + v_blood, 'pending_orgs', 0, 'disabled_users', 0);
end
$$;

-- ================================================================ config
create or replace function public.admin_get_config()
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
begin
  perform public.admin_guard();
  return coalesce((
    select jsonb_agg(jsonb_build_object('key', c.key, 'value', c.value, 'updated_at', c.updated_at,
                                        'updated_by_name', p.display_name) order by c.key)
    from public.app_config c left join public.profiles p on p.id = c.updated_by), '[]'::jsonb);
end
$$;

-- p_value null = remove the override (edge code falls back to config.ts defaults).
-- 'demo_safe' needs only admin_guard (the demo admin may flip it during a live demo); everything else is a real write.
create or replace function public.admin_set_config(p_key text, p_value jsonb)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_key text := lower(btrim(coalesce(p_key, '')));
begin
  if v_key = 'demo_safe' then
    perform public.admin_guard();
    if p_value is null or jsonb_typeof(p_value) <> 'boolean' then
      raise exception 'invalid_value' using hint = 'demo_safe is true or false';
    end if;
  else
    perform public.admin_write_guard();
  end if;
  if v_key !~ '^[a-z][a-z0-9_]{1,63}$' then
    raise exception 'invalid_key';
  end if;
  if p_value is not null and length(p_value::text) > 8000 then
    raise exception 'value_too_large';
  end if;
  if p_value is null then
    delete from public.app_config where key = v_key;
  else
    insert into public.app_config (key, value, updated_at, updated_by) values (v_key, p_value, now(), auth.uid())
    on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = auth.uid();
  end if;
  perform public.admin_log('set_config', 'config', v_key, jsonb_build_object('value', p_value));
  return jsonb_build_object('key', v_key, 'value', p_value);
end
$$;

-- server read (Edge Functions use the service role; this is a convenience RPC for them)
create or replace function public.app_config_get(p_key text)
returns jsonb
language sql stable security definer
set search_path = public, extensions
as $$
  select value from public.app_config where key = p_key;
$$;

-- ================================================================ organisations
create or replace function public.admin_org_queue()
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
begin
  perform public.admin_guard();
  return jsonb_build_object(
    'temp_demo_units', (select count(*) from public.organizations o where o.source in ('overpass', 'offset')),
    'rows', coalesce((
      select jsonb_agg(row_to_json(x)::jsonb order by x.pending desc, x.created_at desc)
      from (
        select o.id, o.name, o.org_type::text as org_type, o.categories::text[] as categories, o.capabilities,
               o.radius_m, o.approved, o.is_demo, o.source, o.available, o.created_at,
               st_y(o.center::geometry) as lat, st_x(o.center::geometry) as lng,
               o.owner_id, p.display_name as owner_name, u.email::text as owner_email,
               public.mask_phone(coalesce(o.phone, p.phone)) as phone_masked,
               rv.decision as review_decision, rv.note as review_note, rv.reviewed_at,
               (not o.approved and coalesce(rv.decision, '') <> 'rejected') as pending
        from public.organizations o
        left join public.profiles p on p.id = o.owner_id
        left join auth.users u on u.id = o.owner_id
        left join public.org_reviews rv on rv.org_id = o.id
        where o.source not in ('overpass', 'offset')
        order by o.created_at desc
        limit 500
      ) x), '[]'::jsonb)
  );
end
$$;

create or replace function public.admin_review_org(
  p_org uuid, p_decision text, p_note text default null, p_capabilities text[] default null
)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_caps text[];
  v_o public.organizations;
begin
  perform public.admin_write_guard();
  if p_decision not in ('approve', 'reject', 'revoke') then
    raise exception 'invalid_decision';
  end if;
  if p_capabilities is not null then
    select coalesce(array_agg(distinct lower(btrim(c))), '{}') into v_caps
    from unnest(p_capabilities) c where lower(btrim(c)) ~ '^[a-z0-9_]{2,40}$';
  end if;
  update public.organizations set
    approved = (p_decision = 'approve'),
    capabilities = coalesce(v_caps, capabilities)
  where id = p_org
  returning * into v_o;
  if not found then
    raise exception 'org_not_found';
  end if;
  insert into public.org_reviews (org_id, decision, note, reviewed_by, reviewed_at)
  values (p_org, case p_decision when 'approve' then 'approved' when 'reject' then 'rejected' else 'revoked' end,
          left(nullif(btrim(coalesce(p_note, '')), ''), 500), auth.uid(), now())
  on conflict (org_id) do update set decision = excluded.decision, note = excluded.note,
    reviewed_by = excluded.reviewed_by, reviewed_at = excluded.reviewed_at;
  perform public.admin_log('review_org', 'org', p_org::text, jsonb_build_object('decision', p_decision, 'capabilities', v_caps));
  return jsonb_build_object('id', v_o.id, 'approved', v_o.approved, 'capabilities', v_o.capabilities);
end
$$;

-- ================================================================ people
create or replace function public.admin_people(
  p_search text default null, p_role text default null, p_limit int default 30, p_offset int default 0
)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_q text := nullif(btrim(coalesce(p_search, '')), '');
  v jsonb;
begin
  perform public.admin_guard();
  with base as (
    select p.id, p.role::text as role, p.display_name, public.mask_phone(coalesce(p.phone, u.phone::text)) as phone_masked,
           p.language, p.trust_score, p.is_demo, p.home_area, p.onboarded_at, p.created_at,
           u.email::text as email, u.last_sign_in_at, coalesce(u.is_anonymous, false) as is_anonymous,
           coalesce(f.disabled, false) as disabled, f.reason as disabled_reason,
           (select count(*) from public.reports r where r.reporter_id = p.id)::int as report_count,
           (select count(*) from public.reports r where r.reporter_id = p.id and r.is_spam)::int as spam_count,
           (select count(*) from public.organizations o where o.owner_id = p.id)::int as org_count
    from public.profiles p
    join auth.users u on u.id = p.id
    left join public.admin_user_flags f on f.user_id = p.id
    where (p_role is null or p_role in ('', 'all')
           or (p_role = 'anonymous' and coalesce(u.is_anonymous, false))
           or (p_role = 'disabled' and coalesce(f.disabled, false))
           or p.role::text = p_role)
      and (v_q is null
           or p.display_name ilike '%' || v_q || '%'
           or u.email ilike '%' || v_q || '%'
           or p.phone ilike '%' || v_q || '%'
           or p.home_area ilike '%' || v_q || '%'
           or p.id::text ilike v_q || '%')
  ),
  page as (
    select * from base
    order by coalesce(last_sign_in_at, created_at) desc nulls last, id
    limit least(greatest(coalesce(p_limit, 30), 1), 200) offset greatest(coalesce(p_offset, 0), 0)
  )
  select jsonb_build_object(
    'total', (select count(*) from base),
    'rows', coalesce((select jsonb_agg(to_jsonb(pg) order by coalesce(pg.last_sign_in_at, pg.created_at) desc nulls last, pg.id)
                      from page pg), '[]'::jsonb))
  into v;
  return v;
end
$$;

-- admin detail view: the only place a full phone number is shown (and the view is audited)
create or replace function public.admin_user_detail(p_user uuid)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v jsonb;
begin
  perform public.admin_guard();
  select jsonb_build_object(
    'id', p.id, 'role', p.role::text, 'display_name', p.display_name, 'phone', coalesce(p.phone, u.phone::text),
    'email', u.email::text, 'language', p.language, 'trust_score', p.trust_score, 'is_demo', p.is_demo,
    'home_area', p.home_area, 'created_at', p.created_at, 'last_sign_in_at', u.last_sign_in_at,
    'is_anonymous', coalesce(u.is_anonymous, false), 'location_mode', p.location_mode,
    'disabled', coalesce(f.disabled, false), 'disabled_reason', f.reason, 'disabled_at', f.changed_at,
    'orgs', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'name', o.name, 'org_type', o.org_type::text,
                                                          'approved', o.approved) order by o.created_at desc)
                      from public.organizations o where o.owner_id = p.id), '[]'::jsonb),
    'reports', coalesce((select jsonb_agg(x order by x.created_at desc) from (
                         select r.id, r.created_at, r.category::text as category, r.status::text as status, r.is_spam,
                                coalesce(r.title_en, left(r.transcript, 80)) as title_en, r.title_ur
                         from public.reports r where r.reporter_id = p.id order by r.created_at desc limit 8) x), '[]'::jsonb),
    'conversations', (select count(*) from public.conversations c where c.user_id = p.id)
  ) into v
  from public.profiles p
  join auth.users u on u.id = p.id
  left join public.admin_user_flags f on f.user_id = p.id
  where p.id = p_user;
  if v is null then
    raise exception 'user_not_found';
  end if;
  perform public.admin_log('view_user', 'user', p_user::text, null);
  return v;
end
$$;

-- Disable = Supabase Auth ban (banned_until) + flag row. Demo accounts and yourself cannot be disabled.
create or replace function public.admin_set_user_disabled(p_user uuid, p_disabled boolean, p_reason text default null)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v_banned boolean := false;
begin
  perform public.admin_write_guard();
  if p_user = auth.uid() then
    raise exception 'cannot_change_self';
  end if;
  if not exists (select 1 from public.profiles where id = p_user) then
    raise exception 'user_not_found';
  end if;
  if exists (select 1 from public.profiles where id = p_user and is_demo) then
    raise exception 'demo_locked' using hint = 'Demo accounts power Quick Access and cannot be disabled';
  end if;
  insert into public.admin_user_flags (user_id, disabled, reason, changed_by, changed_at)
  values (p_user, coalesce(p_disabled, false), left(nullif(btrim(coalesce(p_reason, '')), ''), 300), auth.uid(), now())
  on conflict (user_id) do update set disabled = excluded.disabled, reason = excluded.reason,
    changed_by = excluded.changed_by, changed_at = excluded.changed_at;
  begin
    update auth.users set banned_until = case when coalesce(p_disabled, false) then 'infinity'::timestamptz else null end
    where id = p_user;
    v_banned := true;
  exception when others then
    raise notice 'auth ban not applied (%): flag row kept', sqlerrm;
  end;
  perform public.admin_log(case when coalesce(p_disabled, false) then 'disable_user' else 'enable_user' end, 'user', p_user::text,
                           jsonb_build_object('auth_ban', v_banned));
  return jsonb_build_object('id', p_user, 'disabled', coalesce(p_disabled, false), 'auth_ban', v_banned);
end
$$;

-- ================================================================ moderation
create or replace function public.admin_moderation_queue()
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_reports jsonb;
  v_blood jsonb := '[]'::jsonb;
begin
  perform public.admin_guard();
  select coalesce(jsonb_agg(row_to_json(x)::jsonb order by x.created_at desc), '[]'::jsonb) into v_reports
  from (
    select r.id, r.created_at, r.category::text as category, r.urgency::text as urgency, r.status::text as status,
           r.title_en, r.title_ur, public.admin_redact(coalesce(r.summary_en, r.transcript)) as text_preview,
           r.summary_ur, r.is_spam, r.spam_reason, r.confidence, public.admin_redact(r.ai_reason, 200) as ai_reason,
           r.address_text, r.cluster_id, r.input_modes, r.is_demo,
           p.display_name as reporter_name, p.trust_score as reporter_trust,
           public.mask_phone(p.phone) as reporter_phone_masked,
           (select count(*) from public.reports r2 where r2.reporter_id = r.reporter_id and r2.is_spam)::int as reporter_spam_count
    from public.reports r
    left join public.profiles p on p.id = r.reporter_id
    where (r.is_spam or r.spam_reason is not null) and r.created_at > now() - interval '30 days'
      and not exists (select 1 from public.moderation_decisions d where d.target_type = 'report' and d.target_id = r.id)
    order by r.created_at desc
    limit 100
  ) x;

  if to_regclass('public.blood_requests') is not null then
    execute $q$
      select coalesce(jsonb_agg(row_to_json(x)::jsonb order by x.created_at desc), '[]'::jsonb)
      from (
        select b.id, b.created_at, b.blood_group, b.component, b.units, b.hospital_name, b.fraud_flags, b.held_reason,
               b.source, b.duplicate_count, b.is_demo, b.needed_by,
               public.admin_redact(b.raw_text) as text_preview,
               public.mask_phone(b.contact_phone) as contact_masked,
               p.display_name as requester_name, p.trust_score as requester_trust
        from public.blood_requests b
        left join public.profiles p on p.id = b.requester_id
        where b.status = 'held' and b.merged_into is null
        order by b.created_at desc
        limit 100
      ) x $q$ into v_blood;
  end if;

  return jsonb_build_object('reports', v_reports, 'blood', v_blood, 'generated_at', now());
end
$$;

-- approve = not spam (back on the map); reject = spam (hidden). Reuses admin_mark_spam (demo-admin guard inside).
create or replace function public.admin_moderate_report(p_report uuid, p_decision text, p_note text default null)
returns jsonb
language plpgsql security definer
set search_path = public, extensions
as $$
declare
  v jsonb;
begin
  perform public.admin_write_guard();
  if p_decision not in ('approve', 'reject') then
    raise exception 'invalid_decision';
  end if;
  v := public.admin_mark_spam(p_report, p_decision = 'reject');
  insert into public.moderation_decisions (target_type, target_id, decision, note, decided_by, decided_at)
  values ('report', p_report, p_decision, left(nullif(btrim(coalesce(p_note, '')), ''), 500), auth.uid(), now())
  on conflict (target_type, target_id) do update set decision = excluded.decision, note = excluded.note,
    decided_by = excluded.decided_by, decided_at = excluded.decided_at;
  perform public.admin_log('moderate_report', 'report', p_report::text, jsonb_build_object('decision', p_decision));
  return v || jsonb_build_object('decision', p_decision);
end
$$;

-- Records a decision taken through an Edge Function (Qatra held requests are released / rejected by the qatra
-- function's `verify` action so donors are notified by code; this only keeps the audit trail).
create or replace function public.admin_record_decision(p_type text, p_id uuid, p_decision text, p_note text default null)
returns void
language plpgsql security definer
set search_path = public, extensions
as $$
begin
  perform public.admin_guard();
  if p_type not in ('report', 'blood') or p_decision not in ('approve', 'reject', 'release') then
    raise exception 'invalid_decision';
  end if;
  insert into public.moderation_decisions (target_type, target_id, decision, note, decided_by, decided_at)
  values (p_type, p_id, p_decision, left(nullif(btrim(coalesce(p_note, '')), ''), 500), auth.uid(), now())
  on conflict (target_type, target_id) do update set decision = excluded.decision, note = excluded.note,
    decided_by = excluded.decided_by, decided_at = excluded.decided_at;
  perform public.admin_log('moderate_' || p_type, p_type, p_id::text, jsonb_build_object('decision', p_decision));
end
$$;

-- ================================================================ analytics
create or replace function public.admin_analytics(p_days int default 14)
returns jsonb
language plpgsql stable security definer
set search_path = public, extensions
as $$
declare
  v_days int := least(greatest(coalesce(p_days, 14), 1), 90);
  v_from timestamptz;
  v_by_day jsonb;
  v_by_cat jsonb;
  v_resp jsonb;
  v_resp_cat jsonb;
  v_conv jsonb;
  v_med jsonb := jsonb_build_object('available', false);
  v_blood jsonb := jsonb_build_object('available', false);
begin
  perform public.admin_guard();
  -- start of the PKT day (v_days - 1) days ago
  v_from := ((now() at time zone 'Asia/Karachi')::date - (v_days - 1)) :: timestamp at time zone 'Asia/Karachi';

  select coalesce(jsonb_agg(jsonb_build_object('day', d.day, 'category', d.category, 'n', d.n) order by d.day, d.category), '[]'::jsonb)
  into v_by_day
  from (
    select (r.created_at at time zone 'Asia/Karachi')::date as day, r.category::text as category, count(*)::int as n
    from public.reports r
    where r.created_at >= v_from and not r.is_spam
    group by 1, 2
  ) d;

  select coalesce(jsonb_object_agg(c.category, c.n), '{}'::jsonb) into v_by_cat
  from (select r.category::text as category, count(*)::int as n from public.reports r
        where r.created_at >= v_from and not r.is_spam group by 1) c;

  -- response times per incident (cluster): first acknowledgement / start / resolution after the incident began
  with per_cluster as (
    select c.id, c.category::text as category, c.created_at,
           min(coalesce(a.acknowledged_at, a.claimed_at)) as ack_at,
           min(a.in_progress_at) as start_at,
           min(a.resolved_at) as resolve_at
    from public.clusters c
    join public.assignments a on a.cluster_id = c.id
    where c.created_at >= v_from
    group by c.id, c.category, c.created_at
  ), secs as (
    select category,
           extract(epoch from (ack_at - created_at)) as ack_s,
           extract(epoch from (start_at - created_at)) as start_s,
           extract(epoch from (resolve_at - created_at)) as resolve_s
    from per_cluster
  )
  select jsonb_build_object(
           'incidents', count(*),
           'median_ack_s', percentile_cont(0.5) within group (order by ack_s) filter (where ack_s >= 0),
           'median_start_s', percentile_cont(0.5) within group (order by start_s) filter (where start_s >= 0),
           'median_resolve_s', percentile_cont(0.5) within group (order by resolve_s) filter (where resolve_s >= 0),
           'acked', count(*) filter (where ack_s is not null),
           'resolved', count(*) filter (where resolve_s is not null)),
         null
  into v_resp, v_resp_cat
  from secs;

  with per_cluster as (
    select c.category::text as category,
           extract(epoch from (min(coalesce(a.acknowledged_at, a.claimed_at)) - c.created_at)) as ack_s,
           extract(epoch from (min(a.resolved_at) - c.created_at)) as resolve_s
    from public.clusters c
    join public.assignments a on a.cluster_id = c.id
    where c.created_at >= v_from
    group by c.id, c.category, c.created_at
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'category', x.category, 'n', x.n, 'median_ack_s', x.m_ack, 'median_resolve_s', x.m_res) order by x.n desc), '[]'::jsonb)
  into v_resp_cat
  from (
    select category, count(*)::int as n,
           percentile_cont(0.5) within group (order by ack_s) filter (where ack_s >= 0) as m_ack,
           percentile_cont(0.5) within group (order by resolve_s) filter (where resolve_s >= 0) as m_res
    from per_cluster group by category
  ) x;

  select jsonb_build_object(
    'total', (select count(*) from public.conversations c where c.started_at >= v_from),
    'all_time', (select count(*) from public.conversations),
    'submitted', (select count(*) from public.conversations c where c.started_at >= v_from and c.report_id is not null),
    'by_mode', coalesce((select jsonb_object_agg(m.mode, m.n) from (
                 select c.mode::text as mode, count(*)::int as n from public.conversations c
                 where c.started_at >= v_from group by 1) m), '{}'::jsonb),
    'by_day', coalesce((select jsonb_agg(jsonb_build_object('day', d.day, 'n', d.n) order by d.day) from (
                 select (c.started_at at time zone 'Asia/Karachi')::date as day, count(*)::int as n
                 from public.conversations c where c.started_at >= v_from group by 1) d), '[]'::jsonb)
  ) into v_conv;

  if to_regclass('public.medicine_requests') is not null then
    execute $q$
      select jsonb_build_object(
        'available', true,
        'requests', (select count(*) from public.medicine_requests m where m.created_at >= $1),
        'no_stock', (select count(*) from public.medicine_requests m where m.created_at >= $1 and m.status = 'no_stock'),
        'reserved', (select count(*) from public.medicine_requests m where m.created_at >= $1 and m.status in ('reserved', 'fulfilled')),
        'top_shortages', coalesce((select jsonb_agg(jsonb_build_object('name', s.name, 'n', s.n) order by s.n desc, s.name) from (
            select initcap(lower(btrim(m.medicine_name))) as name, count(*)::int as n
            from public.medicine_requests m
            where m.created_at >= $1 and m.status = 'no_stock'
            group by 1 order by 2 desc, 1 limit 8) s), '[]'::jsonb))
    $q$ into v_med using v_from;
  end if;

  if to_regclass('public.blood_requests') is not null then
    execute $q$
      select jsonb_build_object(
        'available', true,
        'requests', (select count(*) from public.blood_requests b where b.created_at >= $1 and b.merged_into is null),
        'held', (select count(*) from public.blood_requests b where b.status = 'held' and b.merged_into is null),
        'fulfilled', (select count(*) from public.blood_requests b where b.created_at >= $1 and b.status = 'fulfilled'),
        'by_group', coalesce((select jsonb_agg(jsonb_build_object('group', g.blood_group, 'requests', g.n, 'units', g.units,
                                                                  'fulfilled_units', g.done) order by g.n desc, g.blood_group) from (
            select b.blood_group, count(*)::int as n, sum(b.units)::int as units, sum(least(b.units_fulfilled, b.units))::int as done
            from public.blood_requests b
            where b.created_at >= $1 and b.merged_into is null
            group by 1) g), '[]'::jsonb))
    $q$ into v_blood using v_from;
  end if;

  return jsonb_build_object(
    'generated_at', now(), 'days', v_days, 'from', v_from,
    'incidents_by_day', v_by_day, 'incidents_by_category', v_by_cat,
    'response', v_resp, 'response_by_category', v_resp_cat,
    'conversations', v_conv, 'medicine', v_med, 'blood', v_blood
  );
end
$$;

-- ================================================================ grants
revoke execute on function
  public.admin_log(text, text, text, jsonb),
  public.admin_redact(text, int),
  public.admin_p3_status(),
  public.admin_get_config(),
  public.admin_set_config(text, jsonb),
  public.app_config_get(text),
  public.admin_org_queue(),
  public.admin_review_org(uuid, text, text, text[]),
  public.admin_people(text, text, int, int),
  public.admin_user_detail(uuid),
  public.admin_set_user_disabled(uuid, boolean, text),
  public.admin_moderation_queue(),
  public.admin_moderate_report(uuid, text, text),
  public.admin_record_decision(text, uuid, text, text),
  public.admin_analytics(int)
from public, anon, authenticated;

grant execute on function
  public.admin_p3_status(),
  public.admin_get_config(),
  public.admin_set_config(text, jsonb),
  public.admin_org_queue(),
  public.admin_review_org(uuid, text, text, text[]),
  public.admin_people(text, text, int, int),
  public.admin_user_detail(uuid),
  public.admin_set_user_disabled(uuid, boolean, text),
  public.admin_moderation_queue(),
  public.admin_moderate_report(uuid, text, text),
  public.admin_record_decision(text, uuid, text, text),
  public.admin_analytics(int)
to authenticated;

grant execute on function public.app_config_get(text), public.admin_redact(text, int) to service_role;
