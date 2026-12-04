// Friendly AI error messages (docs/CONTRACT-PUKAAR.md §5.1, §6.3). Owner: W5.
// Detects the server's 503 {code: 'ai_quota', message_en, message_ur} (and a report saved with ai_degraded 'quota'),
// and turns any AI failure into calm, short copy: the report still works without AI, and 1122 is one tap away.
import { ApiError } from './api'
import type { Lang } from './contract'
import { translate } from './i18n'

function codeOf(e: unknown): string | undefined {
  if (e instanceof ApiError) return e.code
  if (e && typeof e === 'object') {
    const o = e as { code?: unknown; ai_degraded?: unknown }
    if (o.ai_degraded === 'quota') return 'ai_quota'
    if (typeof o.code === 'string') return o.code
  }
  if (e === 'quota' || e === 'ai_quota') return 'ai_quota'
  return undefined
}

/** True for the quota / billing error (HTTP 503 ai_quota) or a report response with ai_degraded = 'quota'. */
export function isAiQuota(e: unknown): boolean {
  return codeOf(e) === 'ai_quota'
}

export function friendlyAiError(e: unknown, lang: Lang): { title: string; body: string; isQuota: boolean } {
  const isQuota = isAiQuota(e)
  if (isQuota) {
    // the server sends the same message in both languages; the i18n copy is used when it is missing
    const body = e instanceof ApiError ? (e.body as { message_en?: string; message_ur?: string } | undefined) : undefined
    const server = lang === 'ur' ? body?.message_ur : body?.message_en
    return { isQuota, title: translate(lang, 'report.quotaTitle'), body: server || translate(lang, 'report.quotaBody') }
  }
  const unavailable = codeOf(e) === 'ai_unavailable' || codeOf(e) === 'realtime_unavailable'
  return {
    isQuota,
    title: translate(lang, unavailable ? 'report.aiDownTitle' : 'report.serverTitle'),
    body: translate(lang, unavailable ? 'report.aiDownBody' : 'report.serverBody'),
  }
}
