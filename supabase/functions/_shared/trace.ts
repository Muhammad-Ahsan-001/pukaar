// agent_trace writer (docs/CONTRACT-PUKAAR.md §4.2, §5.7). Every agent step writes one row: agent, step, input
// summary, output summary, reason, latency. Feeds the "Why this?" drawer (dashboards + the citizen's compact view).
//   trace(t)              fire-and-forget (background), never throws
//   traceAwait(t)         same, awaited (use before the response when ordering matters)
//   timed(t, fn, summ?)   runs fn, writes status 'ok' (+ summ(value)) or 'error', rethrows fn's error
// Summaries are cut to 500 chars and phone-like digit runs are replaced with '[phone]'. No raw audio, ever.
import type { TraceAgent, TraceStatus } from './contract.ts'
import { background } from './http.ts'
import { adminClient } from './supabase.ts'

export interface TraceInput {
  agent: TraceAgent
  step: string
  cluster_id?: string | null
  report_id?: string | null
  conversation_id?: string | null
  sos_session_id?: string | null
  blood_request_id?: string | null
  medicine_request_id?: string | null
  input_summary?: string | null
  output_summary?: string | null
  reason?: string | null
  latency_ms?: number | null
  model?: string | null
  status?: TraceStatus
  /** safe for the citizen's compact view (§5.7 lists the steps that are public) */
  public?: boolean
  data?: Record<string, unknown> | null
}

const MAX_TEXT = 500
const MAX_DATA_CHARS = 8000
const STEP_RE = /^[a-z][a-z0-9_]{0,39}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Replace phone-like runs (10-14 digits, optional +, spaces/dashes) with '[phone]'. Dates, coordinates and UUID
 * segments survive (a run must not touch letters, digits or '-' on either side).
 */
export function stripPhones(s: string): string {
  return s.replace(/(?<![\w-])\+?\d[\d -]{8,16}\d(?![\w-])/g, (m) => {
    const digits = m.replace(/\D/g, '').length
    return digits >= 10 && digits <= 14 ? '[phone]' : m
  })
}

function clean(v: string | null | undefined): string | null {
  if (v == null) return null
  const s = stripPhones(String(v).replace(/\s+/g, ' ').trim())
  if (!s) return null
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s
}

function uuidOrNull(v: string | null | undefined): string | null {
  return typeof v === 'string' && UUID_RE.test(v) ? v : null
}

/** Strip phones from every string value (numbers, keys and structure untouched), depth-limited. */
function scrubValue(v: unknown, depth: number): unknown {
  if (typeof v === 'string') return stripPhones(v)
  if (depth > 6 || v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => scrubValue(x, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = scrubValue(x, depth + 1)
  return out
}

function cleanData(d: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!d || typeof d !== 'object') return null
  try {
    const scrubbed = scrubValue(d, 0) as Record<string, unknown>
    const size = JSON.stringify(scrubbed).length
    return size > MAX_DATA_CHARS ? { truncated: true, size } : scrubbed
  } catch {
    return null
  }
}

function toRow(t: TraceInput): Record<string, unknown> {
  const step = STEP_RE.test(t.step) ? t.step : (t.step || 'unknown').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, 's_').slice(0, 40)
  return {
    agent: t.agent,
    step,
    cluster_id: uuidOrNull(t.cluster_id),
    report_id: uuidOrNull(t.report_id),
    conversation_id: uuidOrNull(t.conversation_id),
    sos_session_id: uuidOrNull(t.sos_session_id),
    blood_request_id: uuidOrNull(t.blood_request_id),
    medicine_request_id: uuidOrNull(t.medicine_request_id),
    input_summary: clean(t.input_summary),
    output_summary: clean(t.output_summary),
    reason: clean(t.reason),
    latency_ms: typeof t.latency_ms === 'number' && Number.isFinite(t.latency_ms) ? Math.max(0, Math.round(t.latency_ms)) : null,
    model: t.model ? String(t.model).slice(0, 80) : null,
    status: t.status ?? 'ok',
    public: Boolean(t.public),
    data: cleanData(t.data),
  }
}

/** Insert one trace row and wait for it. Never throws (a missing table or a paused project only logs). */
export async function traceAwait(t: TraceInput): Promise<void> {
  try {
    const { error } = await adminClient().from('agent_trace').insert(toRow(t))
    if (error) console.warn('[trace] insert failed', t.agent, t.step, error.message)
  } catch (e) {
    console.warn('[trace] insert threw', t.agent, t.step, e instanceof Error ? e.message : e)
  }
}

/** Fire-and-forget trace row (runs after the response via EdgeRuntime.waitUntil when available). */
export function trace(t: TraceInput): void {
  try {
    background(traceAwait(t))
  } catch { /* never throws */ }
}

/** Time `fn`, trace 'ok' (merging `summarize(value)`) or 'error' (with the message), and return / rethrow. */
export async function timed<T>(
  t: Omit<TraceInput, 'latency_ms' | 'status'>,
  fn: () => Promise<T>,
  summarize?: (v: T) => Partial<TraceInput>,
): Promise<T> {
  const t0 = Date.now()
  try {
    const value = await fn()
    let extra: Partial<TraceInput> = {}
    try {
      extra = summarize ? summarize(value) : {}
    } catch { /* a broken summariser never breaks the step */ }
    trace({ ...t, ...extra, latency_ms: Date.now() - t0, status: extra.status ?? 'ok' })
    return value
  } catch (e) {
    trace({
      ...t,
      latency_ms: Date.now() - t0,
      status: 'error',
      output_summary: e instanceof Error ? e.message : String(e),
    })
    throw e
  }
}
