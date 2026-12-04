// report_attributes writer (docs/CONTRACT-PUKAAR.md §4.2, §5.4). Owner: W4.
// writeAttributes(): inserts the facts, then the DERIVED rows computed on the server with _shared/time.ts
//   safe_for      -> safe_until    (parseSafeFor, base = min(now, captured_at); also reports.safe_until)
//   pickup_window -> pickup_until  (end of the window); no pickup time said -> pickup_until = safe_until (conf 0.6)
//   needed_by     -> needed_by_at  (blood)
// value_ts is UTC; value is the PKT clock label ('03:00'); derived_from points at the source row.
// servings / food_type / safe_until are mirrored into reports.* and recompute_cluster() refreshes the cluster.
// The DB trigger report_attributes_sync mirrors each row into reports.attributes + clusters.attributes (map pins).
import { ATTRIBUTE_KEYS, type AttributeInput, type AttrView, type ReportAttributeRow, UNKNOWN_VALUE } from './contract.ts'
import { adminClient } from './supabase.ts'
import { fmtPk, fmtPkTime, parseSafeFor } from './time.ts'

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/
const DERIVED_KEYS = new Set(['safe_until', 'pickup_until', 'needed_by_at'])
/** Never stored as a fact: the point lives on reports.location. */
const SKIP_KEYS = new Set(['location'])
const PICKUP_DEFAULT_CONFIDENCE = 0.6

/** snake_case key, or null when nothing usable is left. */
export function normalizeAttributeKey(k: string): string | null {
  const key = String(k ?? '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^[^a-z]+/, '').replace(/_+$/, '').slice(0, 40)
  return KEY_RE.test(key) ? key : null
}

function humanize(key: string): string {
  const s = key.replace(/_/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function numberFrom(v: string): number | null {
  const m = /^\s*(-?\d+(?:[.,]\d+)?)\s*$/.exec(v)
  return m ? Number(m[1].replace(',', '.')) : null
}

function severityFor(key: string, value: string): 'info' | 'warn' | 'danger' {
  const spec = ATTRIBUTE_KEYS[key]
  if (!spec?.alarm) return 'info'
  const v = value.trim().toLowerCase()
  if (v === spec.alarm.when) return spec.alarm.severity
  // counts: '2 trapped' is as bad as 'yes'
  if (spec.alarm.when === 'yes' && spec.kind === 'number') {
    const n = numberFrom(v)
    if (n !== null && n > 0) return spec.alarm.severity
  }
  return 'info'
}

function clamp01(n: number | null | undefined, dflt: number): number {
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : dflt
}

/** Base view of one input (no derived time). */
function viewOf(a: AttributeInput): AttrView | null {
  const key = normalizeAttributeKey(a.key)
  if (!key || SKIP_KEYS.has(key)) return null
  const value = String(a.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || UNKNOWN_VALUE
  const spec = ATTRIBUTE_KEYS[key]
  return {
    key,
    label_en: (a.label_en || spec?.label_en || humanize(key)).slice(0, 60),
    label_ur: (a.label_ur || spec?.label_ur || a.label_en || humanize(key)).slice(0, 60),
    value,
    value_ur: a.value_ur ? String(a.value_ur).slice(0, 200) : null,
    value_num: typeof a.value_num === 'number' && Number.isFinite(a.value_num) ? a.value_num : numberFrom(value),
    value_ts: null,
    unit: a.unit ?? spec?.unit ?? null,
    source: a.source,
    confidence: clamp01(a.confidence, 1),
    icon: spec?.icon ?? 'info',
    severity: severityFor(key, value),
    is_new_info: false,
    created_at: null,
  }
}

/** The end of a pickup window: "8 se 11 baje tak" -> "11 baje tak". */
function windowEnd(text: string): string {
  const parts = text.split(/\s+(?:se|to|till|until|سے)\s+|\s*[-–]\s*/i).map((p) => p.trim()).filter(Boolean)
  return parts.length > 1 ? parts[parts.length - 1] : text
}

/** Derived time for a source view, or null. */
function deriveFrom(v: AttrView, baseMs: number): { key: string; iso: string } | null {
  if (v.value === UNKNOWN_VALUE) return null
  const text = v.value_ur && !/\d/.test(v.value) ? v.value_ur : v.value
  if (v.key === 'safe_for' || v.key === 'safe_until') {
    const r = parseSafeFor(text, baseMs) ?? (v.value_ur ? parseSafeFor(v.value_ur, baseMs) : null)
    return r ? { key: 'safe_until', iso: r.iso } : null
  }
  if (v.key === 'pickup_window' || v.key === 'pickup_until') {
    const r = parseSafeFor(windowEnd(text), baseMs) ?? parseSafeFor(text, baseMs)
    return r ? { key: 'pickup_until', iso: r.iso } : null
  }
  if (v.key === 'needed_by' || v.key === 'needed_by_at') {
    const r = parseSafeFor(text, baseMs) ?? (v.value_ur ? parseSafeFor(v.value_ur, baseMs) : null)
    return r ? { key: 'needed_by_at', iso: r.iso } : null
  }
  return null
}

function derivedView(src: AttrView, key: string, iso: string, confidence?: number): AttrView {
  const spec = ATTRIBUTE_KEYS[key]
  return {
    key,
    label_en: spec?.label_en ?? humanize(key),
    label_ur: spec?.label_ur ?? humanize(key),
    value: fmtPkTime(iso),
    value_ur: fmtPk(iso, 'ur'),
    value_num: null,
    value_ts: iso,
    unit: null,
    source: src.source,
    confidence: confidence ?? src.confidence,
    icon: spec?.icon ?? 'clock',
    severity: 'info',
    is_new_info: false,
    created_at: null,
  }
}

interface Plan {
  base: AttrView[]
  /** derived rows: index of the source in `base` (or -1 = from another derived row, see fromDerived) */
  derived: { view: AttrView; srcIndex: number; fromDerivedKey?: string }[]
}

function plan(attrs: AttributeInput[], baseMs: number, hasPickupAlready: boolean): Plan {
  const base: AttrView[] = []
  for (const a of attrs ?? []) {
    const v = viewOf(a)
    if (!v) continue
    // a derived key given directly ('safe_until: raat 10 baje') is treated as its source text
    if (DERIVED_KEYS.has(v.key)) {
      const d = deriveFrom(v, baseMs)
      if (!d) continue
      base.push({ ...derivedView(v, d.key, d.iso), source: v.source, confidence: v.confidence })
      continue
    }
    base.push(v)
  }
  const derived: Plan['derived'] = []
  base.forEach((v, i) => {
    if (DERIVED_KEYS.has(v.key)) return
    const d = deriveFrom(v, baseMs)
    if (d) derived.push({ view: derivedView(v, d.key, d.iso), srcIndex: i })
  })
  const safe = derived.find((d) => d.view.key === 'safe_until') ?? null
  const safeDirect = base.find((v) => v.key === 'safe_until') ?? null
  const pickupSaid = hasPickupAlready || base.some((v) => v.key === 'pickup_window' || v.key === 'pickup_until') ||
    derived.some((d) => d.view.key === 'pickup_until')
  const safeIso = safe?.view.value_ts ?? safeDirect?.value_ts ?? null
  if (safeIso && !pickupSaid) {
    derived.push({
      view: { ...derivedView(safe?.view ?? safeDirect!, 'pickup_until', safeIso, PICKUP_DEFAULT_CONFIDENCE) },
      srcIndex: -1,
      fromDerivedKey: 'safe_until',
    })
  }
  return { base, derived }
}

/** Draft view of attribute inputs including derived times (no DB). Used for chips before a report exists. */
export function previewAttributes(attrs: AttributeInput[], baseMs: number): AttrView[] {
  const p = plan(attrs, Number.isFinite(baseMs) ? baseMs : Date.now(), false)
  return [...p.base, ...p.derived.map((d) => d.view)]
}

function rowOf(reportId: string, v: AttrView, o: { newInfo: boolean; createdBy: string | null; derivedFrom?: string | null }) {
  return {
    report_id: reportId,
    key: v.key,
    label_en: v.label_en,
    label_ur: v.label_ur,
    value: v.value,
    value_ur: v.value_ur,
    value_num: v.value_num,
    value_ts: v.value_ts,
    unit: v.unit,
    source: v.source,
    confidence: v.confidence,
    icon: v.icon,
    severity: v.severity,
    is_new_info: o.newInfo,
    created_by: o.createdBy,
    derived_from: o.derivedFrom ?? null,
  }
}

async function hasPickup(reportId: string): Promise<boolean> {
  try {
    const { data } = await adminClient().from('report_attributes').select('id').eq('report_id', reportId)
      .in('key', ['pickup_window']).limit(1)
    return Boolean(data?.length)
  } catch {
    return false
  }
}

/** Mirror servings / food_type / safe_until into reports.* and refresh the cluster aggregates. Never throws. */
async function mirrorIntoReport(reportId: string, rows: ReportAttributeRow[]): Promise<void> {
  const patch: Record<string, unknown> = {}
  for (const r of rows) {
    if (r.key === 'servings' && typeof r.value_num === 'number' && r.value_num > 0) patch.food_servings = Math.round(r.value_num)
    if (r.key === 'food_type' && r.value && r.value !== UNKNOWN_VALUE) patch.food_type = r.value.slice(0, 80)
    if (r.key === 'safe_until' && r.value_ts) patch.safe_until = r.value_ts
  }
  if (!Object.keys(patch).length) return
  try {
    const admin = adminClient()
    const { data, error } = await admin.from('reports').update(patch).eq('id', reportId).select('cluster_id').maybeSingle()
    if (error) {
      console.warn('[attrs] report mirror failed', error.message)
      return
    }
    const clusterId = (data as { cluster_id?: string | null } | null)?.cluster_id
    if (clusterId) {
      const { error: rcErr } = await admin.rpc('recompute_cluster', { p_cluster_id: clusterId })
      if (rcErr) console.warn('[attrs] recompute_cluster failed', rcErr.message)
    }
  } catch (e) {
    console.warn('[attrs] mirror threw', e instanceof Error ? e.message : e)
  }
}

/**
 * Insert attribute rows (+ derived rows) for a report and return every inserted row.
 * `newInfo`: the report was already dispatched -> dashboards flash "New info". `baseTime`: capture time of the facts
 * (clamped by the caller); default now. Throws on DB error (callers decide whether to swallow).
 */
export async function writeAttributes(
  reportId: string,
  attrs: AttributeInput[],
  opts: { newInfo?: boolean; createdBy?: string | null; baseTime?: string | null } = {},
): Promise<ReportAttributeRow[]> {
  const baseParsed = opts.baseTime ? Date.parse(opts.baseTime) : NaN
  const baseMs = Number.isFinite(baseParsed) ? Math.min(baseParsed, Date.now()) : Date.now()
  const needPickupCheck = (attrs ?? []).some((a) => a?.key === 'safe_for' || a?.key === 'safe_until') &&
    !(attrs ?? []).some((a) => a?.key === 'pickup_window' || a?.key === 'pickup_until')
  const p = plan(attrs, baseMs, needPickupCheck ? await hasPickup(reportId) : false)
  if (!p.base.length) return []
  const newInfo = Boolean(opts.newInfo)
  const createdBy = opts.createdBy ?? null
  const admin = adminClient()

  const { data, error } = await admin.from('report_attributes')
    .insert(p.base.map((v) => rowOf(reportId, v, { newInfo, createdBy }))).select('*')
  if (error) throw new Error(`report_attributes insert failed: ${error.message}`)
  const inserted = (data ?? []) as ReportAttributeRow[]

  let derivedRows: ReportAttributeRow[] = []
  if (p.derived.length) {
    // match inserted rows back to their views by key (one row per key per batch)
    const idByKey = new Map(inserted.map((r) => [r.key, r.id]))
    const first = p.derived.filter((d) => d.srcIndex >= 0)
    const second = p.derived.filter((d) => d.srcIndex < 0)
    const firstRows = first.map((d) => rowOf(reportId, d.view, { newInfo, createdBy, derivedFrom: idByKey.get(p.base[d.srcIndex].key) ?? null }))
    if (firstRows.length) {
      const r1 = await admin.from('report_attributes').insert(firstRows).select('*')
      if (r1.error) console.warn('[attrs] derived insert failed', r1.error.message)
      derivedRows = (r1.data ?? []) as ReportAttributeRow[]
    }
    if (second.length) {
      const fromId = new Map([...inserted, ...derivedRows].map((r) => [r.key, r.id]))
      const r2 = await admin.from('report_attributes')
        .insert(second.map((d) => rowOf(reportId, d.view, { newInfo, createdBy, derivedFrom: fromId.get(d.fromDerivedKey ?? '') ?? null })))
        .select('*')
      if (r2.error) console.warn('[attrs] default pickup insert failed', r2.error.message)
      derivedRows = [...derivedRows, ...((r2.data ?? []) as ReportAttributeRow[])]
    }
  }
  const all = [...inserted, ...derivedRows]
  await mirrorIntoReport(reportId, all)
  return all
}

/** Current attributes of a report (latest per key) as views. Never throws. */
export async function currentAttributes(reportId: string): Promise<AttrView[]> {
  try {
    const { data, error } = await adminClient().from('report_attributes_current').select('*').eq('report_id', reportId)
    if (error) return []
    return ((data ?? []) as ReportAttributeRow[]).map((r) => ({
      key: r.key, label_en: r.label_en, label_ur: r.label_ur, value: r.value, value_ur: r.value_ur,
      value_num: r.value_num == null ? null : Number(r.value_num), value_ts: r.value_ts, unit: r.unit, source: r.source,
      confidence: Number(r.confidence ?? 1), icon: r.icon, severity: r.severity, is_new_info: Boolean(r.is_new_info),
      created_at: r.created_at,
    }))
  } catch {
    return []
  }
}
