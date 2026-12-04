// Verification agent (docs/CONTRACT-PUKAAR.md §5.6). Owner: W4.
//   verifyReport()  duplicate clustering for one report: same category, within DUP_RADIUS_M (300 m) and
//                   DUP_WINDOW_HOURS (6 h), unresolved, non-private (match_cluster, PostGIS + pgvector) ranked by
//                   embedding similarity: >= 0.85 attach; gray zone [0.72, 0.85) -> sameIncident LLM (fast model) on the
//                   top 2; no embedding -> PostGIS-only nearest same-category cluster (attach_candidate, 150 m).
//                   Returns the target + bilingual reason. It never moves anything itself: the caller (pipeline, W5)
//                   merges only when the new cluster has not been dispatched, else sets clusters.possible_duplicate_of.
//   scoreCluster()  confidence + bilingual reason (heuristic guard rails around the AI score, verify.ts).
// Traces: match_candidates, gray_zone (the caller traces cluster_attach / cluster_new / possible_duplicate).
import { sameIncident } from '../ai.ts'
import { DUP_GRAY_ZONE_MIN, DUP_RADIUS_M, DUP_SIM_THRESHOLD, DUP_WINDOW_HOURS } from '../config.ts'
import type { Category } from '../contract.ts'
import { adminClient } from '../supabase.ts'
import { trace } from '../trace.ts'
import { verifyCluster, type VerifyResult } from '../verify.ts'

export interface VerifyReportInput {
  reportId: string
  category: Category
  lat: number
  lng: number
  canonicalEn: string
  embedding: number[] | null
  embeddingModel: string | null
  createdAt: string
  excludeClusterId?: string | null
}

export interface VerifyReportResult {
  attachTo: string | null
  similarity: number | null
  method: 'embedding' | 'gray_zone_llm' | 'postgis_only' | 'none'
  reasonEn: string
  reasonUr: string
}

/** Gray-zone LLM checks per report (cost / latency cap). */
const GRAY_ZONE_CANDIDATES = 2
const GRAY_ZONE_BUDGET_MS = 9000

interface MatchRow { cluster_id: string; report_id: string; similarity: number; distance_m: number }

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
  })
  return Promise.race([p, t]).finally(() => clearTimeout(timer))
}

const NONE: VerifyReportResult = {
  attachTo: null,
  similarity: null,
  method: 'none',
  reasonEn: 'No matching report of the same kind nearby in the last 6 hours.',
  reasonUr: 'پچھلے 6 گھنٹوں میں قریب اس طرح کی کوئی اور رپورٹ نہیں ملی۔',
}

/** PostGIS-only attach (no embedding): nearest unresolved same-category cluster within 150 m / 6 h (W5 RPC). */
async function postgisOnly(i: VerifyReportInput): Promise<VerifyReportResult> {
  try {
    const { data, error } = await adminClient().rpc('attach_candidate', {
      p_category: i.category, p_lat: i.lat, p_lng: i.lng, p_radius_m: 150, p_hours: DUP_WINDOW_HOURS,
    })
    if (error) return NONE
    const id = typeof data === 'string' ? data : null
    if (!id || id === i.excludeClusterId) return NONE
    return {
      attachTo: id,
      similarity: null,
      method: 'postgis_only',
      reasonEn: 'Same kind of report within 150 m in the last 6 hours (location match; text not compared yet).',
      reasonUr: 'پچھلے 6 گھنٹوں میں 150 میٹر کے اندر اسی طرح کی رپورٹ (جگہ کی بنیاد پر)۔',
    }
  } catch {
    return NONE
  }
}

/** Duplicate clustering for one report. Never throws (returns `none` on any failure). */
export async function verifyReport(i: VerifyReportInput): Promise<VerifyReportResult> {
  const t0 = Date.now()
  if (!i.embedding?.length) return await postgisOnly(i)
  const admin = adminClient()
  let rows: MatchRow[] = []
  try {
    const { data, error } = await admin.rpc('match_cluster', {
      p_category: i.category,
      p_lat: i.lat,
      p_lng: i.lng,
      p_embedding: `[${i.embedding.join(',')}]`,
      p_embedding_model: i.embeddingModel,
      p_radius_m: DUP_RADIUS_M,
      p_hours: DUP_WINDOW_HOURS,
      p_limit: 6,
    })
    if (error) {
      console.warn('[verification] match_cluster failed', error.message)
      return await postgisOnly(i)
    }
    rows = (data ?? []) as MatchRow[]
  } catch (e) {
    console.warn('[verification] match_cluster threw', errMsg(e))
    return await postgisOnly(i)
  }

  // best similarity per cluster, excluding the report's own cluster and its own row
  const best = new Map<string, MatchRow>()
  for (const r of rows) {
    const s = Number(r.similarity)
    if (!r.cluster_id || !Number.isFinite(s) || r.cluster_id === i.excludeClusterId || r.report_id === i.reportId) continue
    const cur = best.get(r.cluster_id)
    if (!cur || s > cur.similarity) best.set(r.cluster_id, { ...r, similarity: s })
  }
  const ranked = [...best.values()].sort((a, b) => b.similarity - a.similarity)
  trace({
    agent: 'verification', step: 'match_candidates', report_id: i.reportId, cluster_id: i.excludeClusterId ?? null,
    input_summary: `${i.category} within ${DUP_RADIUS_M} m / ${DUP_WINDOW_HOURS} h: ${i.canonicalEn.slice(0, 160)}`,
    output_summary: ranked.length
      ? ranked.slice(0, 3).map((r) => `${r.cluster_id.slice(0, 8)} sim ${r.similarity.toFixed(2)} at ${Math.round(r.distance_m)} m`).join('; ')
      : 'no candidates',
    reason: `attach >= ${DUP_SIM_THRESHOLD}; gray zone ${DUP_GRAY_ZONE_MIN}-${DUP_SIM_THRESHOLD} checked by the model`,
    latency_ms: Date.now() - t0,
    data: { candidates: ranked.slice(0, 5).map((r) => ({ cluster_id: r.cluster_id, similarity: round3(r.similarity), distance_m: Math.round(r.distance_m) })) },
  })
  if (!ranked.length) return NONE

  const top = ranked[0]
  if (top.similarity >= DUP_SIM_THRESHOLD) {
    return {
      attachTo: top.cluster_id,
      similarity: round3(top.similarity),
      method: 'embedding',
      reasonEn: `Same incident: ${Math.round(top.similarity * 100)}% similar report ${Math.round(top.distance_m)} m away within 6 hours.`,
      reasonUr: `ایک ہی واقعہ: ${Math.round(top.distance_m)} میٹر کے فاصلے پر ${Math.round(top.similarity * 100)}% ملتی جلتی رپورٹ۔`,
    }
  }

  const gray = ranked.filter((r) => r.similarity >= DUP_GRAY_ZONE_MIN && r.similarity < DUP_SIM_THRESHOLD).slice(0, GRAY_ZONE_CANDIDATES)
  if (!gray.length) {
    return { ...NONE, similarity: round3(top.similarity), reasonEn: `Nearby reports differ (best match ${Math.round(top.similarity * 100)}%).`, reasonUr: `قریب کی رپورٹس مختلف ہیں (زیادہ سے زیادہ ${Math.round(top.similarity * 100)}% مماثلت)۔` }
  }
  const tg = Date.now()
  try {
    const { data: cand } = await admin.from('reports').select('id, canonical_en, summary_en').in('id', gray.map((g) => g.report_id))
    const textOf = new Map(((cand ?? []) as { id: string; canonical_en: string | null; summary_en: string | null }[])
      .map((c) => [c.id, [c.summary_en, c.canonical_en ? `(${c.canonical_en})` : ''].filter(Boolean).join(' ')]))
    const verdicts = await withTimeout(Promise.all(gray.map(async (g) => {
      const other = textOf.get(g.report_id)
      if (!other) return { g, same: false, reason: 'candidate text missing', model: null as string | null }
      try {
        const v = await sameIncident(i.canonicalEn, other)
        return { g, same: v.same, reason: v.reason, model: v.meta.model }
      } catch (e) {
        return { g, same: false, reason: `check unavailable (${errMsg(e).slice(0, 60)})`, model: null }
      }
    })), GRAY_ZONE_BUDGET_MS)
    const hit = verdicts.find((v) => v.same) ?? null
    trace({
      agent: 'verification', step: 'gray_zone', report_id: i.reportId, cluster_id: i.excludeClusterId ?? null,
      input_summary: `${gray.length} candidate(s) between ${DUP_GRAY_ZONE_MIN} and ${DUP_SIM_THRESHOLD}`,
      output_summary: hit ? `same incident as ${hit.g.cluster_id.slice(0, 8)}` : 'different incidents',
      reason: (hit ?? verdicts[0])?.reason ?? null,
      model: verdicts.find((v) => v.model)?.model ?? null,
      latency_ms: Date.now() - tg,
    })
    if (hit) {
      return {
        attachTo: hit.g.cluster_id,
        similarity: round3(hit.g.similarity),
        method: 'gray_zone_llm',
        reasonEn: `AI-assessed same incident (${Math.round(hit.g.similarity * 100)}% similar, ${Math.round(hit.g.distance_m)} m away): ${hit.reason}`,
        reasonUr: `اے آئی کے اندازے سے ایک ہی واقعہ (${Math.round(hit.g.distance_m)} میٹر دور، ${Math.round(hit.g.similarity * 100)}% مماثلت)۔`,
      }
    }
  } catch (e) {
    console.warn('[verification] gray zone failed', errMsg(e))
  }
  return { ...NONE, similarity: round3(top.similarity), reasonEn: 'Nearby reports look like different incidents.', reasonUr: 'قریب کی رپورٹس الگ واقعات لگتی ہیں۔' }
}

/** Confidence + bilingual reason for a cluster (heuristic guard rails around the AI score). Throws 404 if missing. */
export async function scoreCluster(clusterId: string): Promise<VerifyResult> {
  return await verifyCluster(clusterId)
}
