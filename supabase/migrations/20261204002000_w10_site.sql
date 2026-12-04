-- W10 — website live counters (docs/CONTRACT-PUKAAR.md §3.3: `site_counters()` only).
-- One anon-callable RPC for the hero counters on https://pukaar.avezea.com/. Aggregates only: no identities, no
-- phone numbers, no locations. Private clusters/reports (SOS) and spam are never counted.
-- References only pre-existing / F0 objects (reports, clusters, map_pins, organizations.expires_at); no enum literals.
-- "today" is the Pakistan calendar day (Asia/Karachi), computed in SQL — never the server's UTC date.

create or replace function public.site_counters()
returns jsonb
language sql
stable
security definer
set search_path = public, extensions
as $$
  with pk_day as (
    select (date_trunc('day', now() at time zone 'Asia/Karachi') at time zone 'Asia/Karachi') as start_at
  )
  select jsonb_build_object(
    'reports_total', (
      select count(*)
      from public.reports r
      where not r.is_spam and not r.is_private
    ),
    'resolved_total', (
      select count(*)
      from public.clusters c
      where c.status::text = 'resolved' and not c.is_private
    ),
    'active_pins', (
      select count(*)
      from public.map_pins p
      where p.status::text <> 'resolved'
    ),
    'responders', (
      select count(*)
      from public.organizations o
      where o.approved and (o.expires_at is null or o.expires_at > now())
    ),
    'today', (
      select count(*)
      from public.reports r, pk_day d
      where not r.is_spam and not r.is_private and r.created_at >= d.start_at
    ),
    'at', now()
  );
$$;

comment on function public.site_counters() is
  'W10: aggregate counters for the public website hero (reports_total, resolved_total, active_pins, responders, today [PKT day], at). Anon-callable; no row data.';

revoke execute on function public.site_counters() from public, anon, authenticated;
grant execute on function public.site_counters() to anon, authenticated;
