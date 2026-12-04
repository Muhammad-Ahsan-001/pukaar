// AI core (docs/CONTRACT-PUKAAR.md §4.2): the model-fallback runner, the typed AiError, quota detection and a
// strict-JSON `structured()` helper. OpenAI only. Task code (prompts, schemas) lives in ai.ts / agents / hamdard.
//
//   withFallback(task, {primary, fallback}, run)  primary -> fallback on timeout / transient / bad output;
//                                                 quota/billing -> AiError('ai_quota') at once (no fallback);
//                                                 missing / invalid key -> AiError('ai_unavailable') at once.
//   structured({task, role, instructions, input, schemaName, schema, timeoutMs, validate})
//                                                 Responses API strict json_schema on MODELS[role] with EFFORT[role].
//   isQuotaError(e)                               true for AiError('ai_quota') and OpenAIError quota errors.
//   QUOTA_MESSAGE                                 friendly bilingual text for the 503 'ai_quota' body.
//
// Demo-safe mode (spec §11, demoSafe.ts): when app_config 'demo_safe' is on and the input is a scripted demo input,
// structured() serves the cached response if OpenAI fails or takes > 8 s (trace status 'cached'). Off by default;
// every other input, and every input while it is off, takes the normal path below unchanged.

import { demoCacheFor, runDemoSafe } from './demoSafe.ts'
import { EFFORT, MODELS } from './models.ts'
import { OpenAIError, responsesJson, type InputContent } from './openai.ts'
import type { AiMeta } from './types.ts'

export type AiErrorCode = 'ai_quota' | 'ai_unavailable' | 'ai_timeout' | 'ai_bad_output'

/** Thrown when an AI task could not produce a result (both models failed, quota, missing key, bad input). */
export class AiError extends Error {
  task: string
  code: AiErrorCode
  constructor(task: string, message: string, code: AiErrorCode = 'ai_unavailable') {
    super(`ai ${task}: ${message}`)
    this.name = 'AiError'
    this.task = task
    this.code = code
  }
}

/** Shown (and spoken) when OpenAI credits run out. Reports still go through without AI. */
export const QUOTA_MESSAGE: { en: string; ur: string } = {
  en: "Hamdard's AI is unavailable for a short while. Your report is still saved and sent to responders. In an emergency, call 1122.",
  ur: 'ہمدرد کی اے آئی کچھ دیر کے لیے دستیاب نہیں۔ آپ کی رپورٹ پھر بھی محفوظ ہو کر متعلقہ اداروں تک جاتی ہے۔ ایمرجنسی میں 1122 پر کال کریں۔',
}

/** Quota / billing exhaustion anywhere in the chain (AiError or raw OpenAIError). */
export function isQuotaError(e: unknown): boolean {
  if (e instanceof AiError) return e.code === 'ai_quota'
  if (e instanceof OpenAIError) return e.quota
  return false
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Classify the final failure of a task into an AiError code. */
function codeFor(e: unknown): AiErrorCode {
  if (isQuotaError(e)) return 'ai_quota'
  if (e instanceof AiError) return e.code
  if (e instanceof OpenAIError) {
    if (e.code === 'timeout') return 'ai_timeout'
    if (e.code === 'bad_json' || e.code === 'refusal' || e.code === 'incomplete' || e.code === 'empty') return 'ai_bad_output'
    return 'ai_unavailable'
  }
  // plain Error thrown by a validator inside run()
  return 'ai_bad_output'
}

/**
 * Run `run(model, isFallback)` on the task's primary OpenAI model; on any non-fatal error (timeout, transient
 * 429/5xx after the low-level retry, refusal, truncated or invalid JSON, failed validation) run it again on the
 * fallback model. Quota / billing and missing / invalid key errors are fatal: thrown at once as AiError.
 */
export async function withFallback<T>(
  task: string,
  models: { primary: string; fallback: string },
  run: (model: string, isFallback: boolean) => Promise<T>,
): Promise<{ value: T; meta: AiMeta }> {
  const t0 = Date.now()
  let firstError: unknown
  try {
    const value = await run(models.primary, false)
    return { value, meta: { provider: 'openai', model: models.primary, fallback: false, ms: Date.now() - t0 } }
  } catch (e) {
    firstError = e
  }
  if (isQuotaError(firstError)) {
    throw new AiError(task, `${models.primary}: ${errText(firstError)}`, 'ai_quota')
  }
  const fatal = firstError instanceof OpenAIError && firstError.fatal
  const sameModelBadRequest = models.fallback === models.primary && firstError instanceof OpenAIError && firstError.status === 400
  if (fatal || sameModelBadRequest) {
    throw new AiError(task, `${models.primary}: ${errText(firstError)}`, codeFor(firstError))
  }
  console.warn(`[ai] ${task}: ${models.primary} failed (${errText(firstError)}) -> fallback ${models.fallback}`)
  try {
    const value = await run(models.fallback, true)
    return { value, meta: { provider: 'openai', model: models.fallback, fallback: true, ms: Date.now() - t0 } }
  } catch (e2) {
    throw new AiError(task, `${models.primary}: ${errText(firstError)} | ${models.fallback}: ${errText(e2)}`, codeFor(e2))
  }
}

export type StructuredRole = 'fast' | 'extract' | 'verify' | 'conversation' | 'vision'

export interface StructuredOptions<T> {
  task: string
  role: StructuredRole
  instructions: string
  input: string | InputContent[]
  schemaName: string
  /** strict JSON schema: every property in `required`, additionalProperties false, nullable via type arrays */
  schema: Record<string, unknown>
  /** per model attempt */
  timeoutMs: number
  /** throw to reject the output (the fallback model is tried); return the typed value */
  validate?: (v: unknown) => T
  maxOutputTokens?: number
}

/** One strict-JSON Responses call on MODELS[role] (primary -> fallback) with EFFORT[role]. */
export async function structured<T>(o: StructuredOptions<T>): Promise<{ value: T; meta: AiMeta }> {
  const hit = demoCacheFor(o.task, o.instructions, o.input)
  if (!hit) return await structuredLive(o)
  return await runDemoSafe<T>(o.task, hit, () => structuredLive(o), { timeoutMs: o.timeoutMs, validate: o.validate })
}

async function structuredLive<T>(o: StructuredOptions<T>): Promise<{ value: T; meta: AiMeta }> {
  const models = MODELS[o.role]
  const effort = EFFORT[o.role]
  const content: InputContent[] = typeof o.input === 'string' ? [{ type: 'input_text', text: o.input }] : o.input
  return await withFallback(o.task, models, async (model) => {
    const { data } = await responsesJson<unknown>(model, o.instructions, content, o.schemaName, o.schema, {
      timeoutMs: o.timeoutMs,
      label: `${o.task}:${model}`,
      maxOutputTokens: o.maxOutputTokens ?? 2000,
      effort,
    })
    if (data == null || typeof data !== 'object') throw new Error(`${o.task}: output is not an object`)
    return o.validate ? o.validate(data) : (data as T)
  })
}
