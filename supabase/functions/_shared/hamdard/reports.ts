// Hamdard <-> reporting pipeline glue (docs/CONTRACT-PUKAAR.md §5.3, §5.6, §10.1). Owner: W4.
//   dispatchFirstSafe / createReportSafe  call pipeline.ts (W5); if it is unavailable or throws a server error, a
//                                         minimal no-AI fallback inserts the report and runs the Dispatch agent, so a
//                                         Hamdard report is never lost. Idempotent on (reporter_id, client_id).
//   writeAnswers                          facts -> report_attributes (+ derived), "New info" to assigned units.
//   movePoint                             spoken / confirmed place -> reports.location + cluster centroid.
//   reportStatusView                      ReportStatusView for the reporter (+ action cards).
import { actionCardsFor, dispatchCluster } from '../agents/dispatch.ts'
import type { ActionCard, AttributeInput, AttrView, Category, ReportStatus, ReportStatusView, Urgency } from '../contract.ts'
import { isDispatchFirst } from '../dispatchRules.ts'
import { pointWkt } from '../geocode.ts'
import { background, HttpError } from '../http.ts'
import { categoryLabel, notifyUsers } from '../notify.ts'
import * as pipeline from '../pipeline.ts'
import { currentAttributes, previewAttributes, writeAttributes } from '../reportAttributes.ts'
import { adminClient } from '../supabase.ts'
import { stripPhones, trace } from '../trace.ts'
import type { ProcessReportResponse } from '../types.ts'

type DispatchFirstInput = pipeline.DispatchFirstInput
type DispatchFirstResult = pipeline.DispatchFirstResult
type CreateReportInput = pipeline.CreateReportInput

const CREATE_BUDGET_MS = 12_000

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Client errors (bad input, forbidden) are real answers; anything else may use the fallback. */
function isClientError(e: unknown): boolean {
  return e instanceof HttpError && e.status >= 400 && e.status < 500
}

function isMissingColumn(e: { code?: string; message?: string } | null): boolean {
  return Boolean(e && (e.code === 'PGRST204' || e.code === '42703' || /column .* does not exist|could not find the .* column/i.test(e.message ?? '')))
}

// ===================================================================================================== fallback insert

interface FallbackInput {
  userId: string; clientId: string; channel: string; uiLanguage: string
  category: Category; urgency: Urgency; lat: number; lng: number; locationSource: string; locationMode: string | null
  titleEn: string; titleUr: string; summaryEn: string; summaryUr: string; transcript: string | null
  attributes: AttributeInput[]; conversationId: string | null; isDemo: boolean; dispatchedFirst: boolean
}

async function findByClient(userId: string, clientId: string): Promise<{ id: string; cluster_id: string | null } | null> {
  const { data } = await adminClient().from('reports').select('id, cluster_id').eq('reporter_id', userId).eq('client_id', clientId).maybeSingle()
  return (data ?? null) as { id: string; cluster_id: string | null } | null
}

async function fallbackInsert(i: FallbackInput): Promise<{ reportId: string; clusterId: string; created: boolean }> {
  const admin = adminClient()
  const prior = await findByClient(i.userId, i.clientId)
  if (prior?.cluster_id) return { reportId: prior.id, clusterId: prior.cluster_id, created: false }
  const nowIso = new Date().toISOString()
  const clusterBase = {
    category: i.category, urgency: i.urgency, centroid: pointWkt(i.lat, i.lng), status: 'unconfirmed', confidence: 0,
    title_en: i.titleEn, title_ur: i.titleUr, summary_en: i.summaryEn, summary_ur: i.summaryUr, last_report_at: nowIso,
  }
  let cl = await admin.from('clusters').insert({ ...clusterBase, dispatched_first: i.dispatchedFirst, is_demo: i.isDemo }).select('id').single()
  if (cl.error && isMissingColumn(cl.error)) cl = await admin.from('clusters').insert(clusterBase).select('id').single()
  if (cl.error) throw new Error(`cluster insert failed: ${cl.error.message}`)
  const clusterId = (cl.data as { id: string }).id
  const reportBase = {
    reporter_id: i.userId, client_id: i.clientId, cluster_id: clusterId, category: i.category, urgency: i.urgency,
    title_en: i.titleEn, title_ur: i.titleUr, summary_en: i.summaryEn, summary_ur: i.summaryUr, transcript: i.transcript,
    language: i.uiLanguage, input_modes: i.channel === 'hamdard_text' ? ['text'] : ['voice'], location: pointWkt(i.lat, i.lng),
    location_source: i.locationSource, status: 'unconfirmed', confidence: 0, is_spam: false, ai_provider: 'none',
  }
  let rep = await admin.from('reports').insert({
    ...reportBase, channel: i.channel, conversation_id: i.conversationId, location_mode: i.locationMode, is_demo: i.isDemo,
    dispatched_first_at: i.dispatchedFirst ? nowIso : null, enrichment_status: 'done',
  }).select('id').single()
  if (rep.error && isMissingColumn(rep.error)) rep = await admin.from('reports').insert(reportBase).select('id').single()
  if (rep.error) {
    await admin.from('clusters').delete().eq('id', clusterId)
    if (rep.error.code === '23505') {
      const again = await findByClient(i.userId, i.clientId)
      if (again?.cluster_id) return { reportId: again.id, clusterId: again.cluster_id, created: false }
    }
    throw new Error(`report insert failed: ${rep.error.message}`)
  }
  const reportId = (rep.data as { id: string }).id
  await admin.from('clusters').update({ primary_report_id: reportId }).eq('id', clusterId)
  if (i.attributes.length) {
    try {
      await writeAttributes(reportId, i.attributes, { createdBy: i.userId })
    } catch (e) {
      console.warn('[hamdard] fallback attributes failed', errMsg(e))
    }
  }
  const { error: rcErr } = await admin.rpc('recompute_cluster', { p_cluster_id: clusterId })
  if (rcErr) console.warn('[hamdard] recompute_cluster failed', rcErr.message)
  return { reportId, clusterId, created: true }
}

function titlesFor(category: Category, summaryEn?: string | null, summaryUr?: string | null) {
  const label = categoryLabel(category)
  const en = summaryEn ? stripPhones(summaryEn).slice(0, 300) : `${label.en} reported via Hamdard.`
  const ur = summaryUr ? stripPhones(summaryUr).slice(0, 300) : `ہمدرد کے ذریعے ${label.ur} کی اطلاع۔`
  return { titleEn: en.split(/\s+/).slice(0, 8).join(' '), titleUr: ur.split(/\s+/).slice(0, 8).join(' '), summaryEn: en, summaryUr: ur }
}

// ===================================================================================================== dispatch first

/** pipeline.dispatchFirst(), falling back to a direct insert + Dispatch agent. Null only when both failed. */
export async function dispatchFirstSafe(i: DispatchFirstInput): Promise<DispatchFirstResult | null> {
  const t0 = Date.now()
  try {
    return await pipeline.dispatchFirst(i)
  } catch (e) {
    if (isClientError(e) && (e as HttpError).status !== 501) {
      console.warn('[hamdard] dispatchFirst rejected', errMsg(e))
      return null
    }
    console.error('[hamdard] pipeline.dispatchFirst failed — fallback', errMsg(e))
  }
  try {
    const t = titlesFor(i.category, i.summaryEn, i.summaryUr)
    const ins = await fallbackInsert({
      userId: i.userId, clientId: i.clientId, channel: i.channel, uiLanguage: i.uiLanguage, category: i.category,
      urgency: i.urgency, lat: i.lat, lng: i.lng, locationSource: i.locationSource, locationMode: i.locationMode, ...t,
      transcript: i.summaryUr || i.summaryEn || null, attributes: i.attributes ?? [], conversationId: i.conversationId ?? null,
      isDemo: i.isDemo, dispatchedFirst: true,
    })
    const d = await dispatchCluster(ins.clusterId, {
      reason: 'dispatch_first', demo: i.isDemo, reportId: ins.reportId, lat: i.lat, lng: i.lng, locationMode: i.locationMode,
    })
    trace({
      agent: 'dispatch', step: 'dispatch_first', report_id: ins.reportId, cluster_id: ins.clusterId, conversation_id: i.conversationId ?? null,
      input_summary: `${i.category} / ${i.urgency} at ${i.lat.toFixed(4)},${i.lng.toFixed(4)} (${i.locationSource})`,
      output_summary: d.noResponder ? 'no responder in range' : `alerted ${d.routed.map((r) => r.org_name).join(', ')}`,
      reason: 'Critical signal (category + location): routed before any AI check. Unconfirmed.', latency_ms: Date.now() - t0,
      status: d.noResponder ? 'skipped' : 'ok', public: true,
    })
    return { reportId: ins.reportId, clusterId: ins.clusterId, attached: false, actions: d.actions, ms: Date.now() - t0 }
  } catch (e) {
    console.error('[hamdard] fallback dispatch-first failed', errMsg(e))
    return null
  }
}

// ===================================================================================================== create / finalise

function timeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const t = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  return Promise.race([p, t]).finally(() => clearTimeout(timer))
}

/**
 * pipeline.createReport() (finalises a dispatch-first report when existingReportId is set). On a server error, a direct
 * insert (or a finalise of the existing report) + Dispatch agent. 'pending' when the pipeline is still running after
 * CREATE_BUDGET_MS (it continues in the background). Null only when both paths failed.
 */
export async function createReportSafe(
  i: CreateReportInput & { category: Category; urgency: Urgency; summaryEn?: string | null; summaryUr?: string | null },
): Promise<ProcessReportResponse | 'pending' | null> {
  const run = pipeline.createReport(i)
  try {
    const r = await timeout(run, CREATE_BUDGET_MS)
    if (r === 'timeout') {
      background(run.catch((e) => console.error('[hamdard] createReport (late) failed', errMsg(e))))
      return 'pending'
    }
    if (r.report_id) return r
    console.warn('[hamdard] createReport returned no report', r.rejected?.reason)
  } catch (e) {
    if (isClientError(e) && (e as HttpError).status !== 501) {
      console.warn('[hamdard] createReport rejected', errMsg(e))
      return null
    }
    console.error('[hamdard] pipeline.createReport failed — fallback', errMsg(e))
  }
  // ---- fallback
  try {
    if (!(typeof i.lat === 'number' && typeof i.lng === 'number')) return null
    const t = titlesFor(i.category, i.summaryEn, i.summaryUr)
    let reportId: string
    let clusterId: string
    if (i.existingReportId) {
      const { data } = await adminClient().from('reports').select('id, cluster_id').eq('id', i.existingReportId).maybeSingle()
      const row = data as { id: string; cluster_id: string | null } | null
      if (!row?.cluster_id) return null
      reportId = row.id
      clusterId = row.cluster_id
      if (i.attributes?.length) await writeAttributes(reportId, i.attributes, { createdBy: i.userId, newInfo: true }).catch(() => [])
    } else {
      const df = isDispatchFirst({ category: i.category, urgency: i.urgency, attrs: Object.fromEntries((i.attributes ?? []).map((a) => [a.key, a.value])) })
      const ins = await fallbackInsert({
        userId: i.userId, clientId: i.clientId, channel: i.channel, uiLanguage: i.uiLanguage, category: i.category, urgency: i.urgency,
        lat: i.lat, lng: i.lng, locationSource: i.locationSource ?? 'gps', locationMode: i.locationMode ?? null, ...t,
        transcript: i.transcript ?? i.text ?? null, attributes: i.attributes ?? [], conversationId: i.conversationId ?? null,
        isDemo: Boolean(i.isDemo), dispatchedFirst: df.dispatchFirst,
      })
      reportId = ins.reportId
      clusterId = ins.clusterId
    }
    const df = isDispatchFirst({ category: i.category, urgency: i.urgency, attrs: Object.fromEntries((i.attributes ?? []).map((a) => [a.key, a.value])) })
    const routable = i.category === 'food' || df.dispatchFirst || i.urgency === 'high' || i.urgency === 'critical'
    const d = routable
      ? await dispatchCluster(clusterId, { reason: i.category === 'food' ? 'food' : 'dispatch_first', demo: Boolean(i.isDemo), reportId, lat: i.lat, lng: i.lng, locationMode: i.locationMode ?? null })
      : { routed: [], actions: await actionCardsFor(clusterId), noResponder: true }
    return {
      report_id: reportId, cluster_id: clusterId, is_duplicate: false, similarity: null, status: 'unconfirmed', confidence: 0,
      category: i.category, urgency: i.urgency, title_en: t.titleEn, title_ur: t.titleUr, summary_en: t.summaryEn, summary_ur: t.summaryUr,
      ai_reason: null, routed: d.routed.map((r) => ({ org_name: r.org_name, org_type: r.org_type, distance_m: r.distance_m })),
      ai_provider: 'openai', actions: d.actions, attributes: await currentAttributes(reportId),
      followup: { needed: false, missing_slots: [] }, dispatched_first: df.dispatchFirst, enrichment: 'done', ai_degraded: 'error', pipeline_ms: 0,
    }
  } catch (e) {
    console.error('[hamdard] fallback createReport failed', errMsg(e))
    return null
  }
}

// ===================================================================================================== facts + point

/**
 * Write answers to the report's facts. When the report was already dispatched they are "New info": dashboards flash
 * them and the assigned units get an in-app row (no push). Returns the written views. Never throws.
 */
export async function writeAnswers(
  reportId: string,
  attrs: AttributeInput[],
  o: { newInfo: boolean; userId: string; clusterId?: string | null; baseTime?: string | null; conversationId?: string | null },
): Promise<AttrView[]> {
  if (!attrs.length) return []
  try {
    const rows = await writeAttributes(reportId, attrs, { newInfo: o.newInfo, createdBy: o.userId, baseTime: o.baseTime ?? null })
    if (o.newInfo && o.clusterId && rows.length) background(tellAssignedUnits(o.clusterId, reportId, rows))
    return rows.map((r) => ({
      key: r.key, label_en: r.label_en, label_ur: r.label_ur, value: r.value, value_ur: r.value_ur,
      value_num: r.value_num == null ? null : Number(r.value_num), value_ts: r.value_ts, unit: r.unit, source: r.source,
      confidence: Number(r.confidence ?? 1), icon: r.icon, severity: r.severity, is_new_info: Boolean(r.is_new_info), created_at: r.created_at,
    }))
  } catch (e) {
    console.warn('[hamdard] writeAnswers failed', errMsg(e))
    return previewAttributes(attrs, Date.now()).map((v) => ({ ...v, is_new_info: o.newInfo }))
  }
}

async function tellAssignedUnits(clusterId: string, reportId: string, rows: { key: string; label_en: string; label_ur: string; value: string; value_ur: string | null; unit: string | null }[]): Promise<void> {
  try {
    const { data } = await adminClient().from('assignments').select('id, status, organizations(owner_id)').eq('cluster_id', clusterId)
    const owners = ((data ?? []) as unknown as { status: string; organizations: { owner_id: string } | null }[])
      .filter((a) => a.status !== 'resolved').map((a) => a.organizations?.owner_id).filter((x): x is string => Boolean(x))
    if (!owners.length) return
    const shown = rows.filter((r) => !['pickup_until'].includes(r.key)).slice(0, 3)
    const en = shown.map((r) => `${r.label_en}: ${r.value}${r.unit && /^\d+$/.test(r.value) ? ` ${r.unit}` : ''}`).join(' · ')
    const ur = shown.map((r) => `${r.label_ur}: ${r.value_ur ?? r.value}`).join(' · ')
    await notifyUsers(owners, 'new_info', { title_en: `New info: ${en}`, title_ur: `نئی معلومات: ${ur}`, body_en: en, body_ur: ur }, {
      cluster_id: clusterId, report_id: reportId, url: '/dashboard', push: false,
      data: { path: '/dashboard', keys: shown.map((r) => r.key).join(',') },
    })
  } catch (e) {
    console.warn('[hamdard] new_info notify failed', errMsg(e))
  }
}

/** Move a report's point (spoken place geocoded / confirmed on the card) and refresh the cluster centroid. */
export async function movePoint(reportId: string, p: { lat: number; lng: number; label?: string | null; source: 'geocoded' | 'confirmed' }): Promise<void> {
  try {
    const admin = adminClient()
    const { data, error } = await admin.from('reports')
      .update({ location: pointWkt(p.lat, p.lng), location_source: p.source, ...(p.label ? { address_text: p.label.slice(0, 200) } : {}) })
      .eq('id', reportId).select('cluster_id').maybeSingle()
    if (error) {
      console.warn('[hamdard] move point failed', error.message)
      return
    }
    const clusterId = (data as { cluster_id?: string | null } | null)?.cluster_id
    if (clusterId) {
      const { error: rc } = await admin.rpc('recompute_cluster', { p_cluster_id: clusterId })
      if (rc) console.warn('[hamdard] recompute after move failed', rc.message)
    }
  } catch (e) {
    console.warn('[hamdard] move point threw', errMsg(e))
  }
}

// ===================================================================================================== status

function lastUpdate(cards: ActionCard[], status: ReportStatus): { en: string; ur: string } {
  const latest = [...cards].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0]
  if (latest) return { en: latest.title_en + (latest.detail_en ? ` (${latest.detail_en})` : ''), ur: latest.title_ur + (latest.detail_ur ? ` (${latest.detail_ur})` : '') }
  if (status === 'resolved') return { en: 'Resolved.', ur: 'مسئلہ حل ہو گیا۔' }
  if (status === 'verified') return { en: 'Verified by other people. Waiting for a responder.', ur: 'دوسرے لوگوں نے تصدیق کر دی۔ ادارے کا انتظار ہے۔' }
  return { en: 'Your report is on the map. Waiting for confirmation or a responder.', ur: 'آپ کی رپورٹ نقشے پر ہے۔ تصدیق یا ادارے کا انتظار ہے۔' }
}

/** ReportStatusView for the reporter (or command/admin when `allowAny`). 404 / 403 as HttpError. */
export async function reportStatusView(reportId: string, userId: string, o: { allowAny?: boolean } = {}): Promise<ReportStatusView> {
  const admin = adminClient()
  const { data, error } = await admin.from('reports')
    .select('id, reporter_id, cluster_id, status, category, urgency, title_en, title_ur, updated_at').eq('id', reportId).maybeSingle()
  if (error) throw new Error(`report lookup failed: ${error.message}`)
  if (!data) throw new HttpError(404, 'Report not found', 'not_found')
  const r = data as { id: string; reporter_id: string; cluster_id: string | null; status: ReportStatus; category: Category; urgency: Urgency; title_en: string | null; title_ur: string | null; updated_at: string }
  if (r.reporter_id !== userId && !o.allowAny) throw new HttpError(403, 'Not your report', 'forbidden')
  let status = r.status
  let urgency = r.urgency
  let titleEn = r.title_en
  let titleUr = r.title_ur
  let updated = r.updated_at
  if (r.cluster_id) {
    const { data: c } = await admin.from('clusters').select('status, urgency, title_en, title_ur, updated_at').eq('id', r.cluster_id).maybeSingle()
    const cl = c as { status: ReportStatus; urgency: Urgency; title_en: string | null; title_ur: string | null; updated_at: string } | null
    if (cl) {
      status = cl.status
      urgency = cl.urgency
      titleEn = cl.title_en ?? titleEn
      titleUr = cl.title_ur ?? titleUr
      if (Date.parse(cl.updated_at) > Date.parse(updated)) updated = cl.updated_at
    }
  }
  const [actions, attributes] = await Promise.all([actionCardsFor(r.cluster_id), currentAttributes(r.id)])
  const last = lastUpdate(actions, status)
  return {
    report_id: r.id, cluster_id: r.cluster_id, status, category: r.category, urgency, title_en: titleEn, title_ur: titleUr,
    actions, attributes, last_update_en: last.en, last_update_ur: last.ur, updated_at: updated,
  }
}

/** The caller's latest report id (for "mera report kahan tak pohncha?"). */
export async function latestReportId(userId: string): Promise<string | null> {
  const { data } = await adminClient().from('reports').select('id').eq('reporter_id', userId).order('created_at', { ascending: false }).limit(1)
  return ((data ?? []) as { id: string }[])[0]?.id ?? null
}
