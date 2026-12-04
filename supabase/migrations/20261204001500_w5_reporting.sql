-- W5 reporting pipeline (docs/CONTRACT-PUKAAR.md §3.3, §10.2).
--   attach_candidate()  insert-time cluster attach for dispatch-first / fast reports: PostGIS only, no AI, no embedding.
--                       Nearest unresolved, non-private cluster of the same category within p_radius_m whose last
--                       report is at most p_hours old. Background enrichment may later merge by embedding (>= 0.85),
--                       only when the new cluster has no assignments and one report; otherwise it sets
--                       clusters.possible_duplicate_of (pipeline.ts).
--   reports (reporter_id, captured_at desc)  offline replays / "my reports" ordered by capture time.
-- Only allowed objects (§3 ownership rule): one function, one index. Idempotent (re-runnable).

create or replace function public.attach_candidate(
  p_category public.report_category,
  p_lat      float8,
  p_lng      float8,
  p_radius_m float8 default 150,
  p_hours    int default 6
)
returns uuid
language sql stable security definer
set search_path = public, extensions
as $$
  select c.id
  from public.clusters c
  where p_lat is not null and p_lng is not null
    and p_lat between -90 and 90 and p_lng between -180 and 180
    and c.category = p_category
    and c.status <> 'resolved'
    and not c.is_private
    and c.last_report_at >= now() - make_interval(hours => greatest(coalesce(p_hours, 6), 0))
    and st_dwithin(c.centroid, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography,
                   least(greatest(coalesce(p_radius_m, 150), 0), 1000))
  order by st_distance(c.centroid, st_setsrid(st_makepoint(p_lng, p_lat), 4326)::geography) asc,
           c.last_report_at desc
  limit 1
$$;

revoke execute on function public.attach_candidate(public.report_category, float8, float8, float8, int) from public, anon, authenticated;
grant execute on function public.attach_candidate(public.report_category, float8, float8, float8, int) to service_role;

comment on function public.attach_candidate(public.report_category, float8, float8, float8, int) is
  'W5: nearest unresolved non-private same-category cluster within p_radius_m (max 1 km) and p_hours; PostGIS only (dispatch-first attach).';

create index if not exists reports_reporter_captured_idx on public.reports (reporter_id, captured_at desc);
