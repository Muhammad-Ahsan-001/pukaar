// Typed wrapper for process-report (docs/CONTRACT-PUKAAR.md §6.3, §10.2). Owner: W5.
// Retries network failures and 5xx only (1 s, 3 s, 9 s) with the SAME client_id: the server is idempotent on
// (reporter, client_id), so a retry after a lost response replays the stored report instead of creating a second one.
// 4xx (validation, needs_location, auth) are never retried. Offline → throws at once (the caller queues it).
import { ApiError, callFunction } from '../api'
import type { ProcessReportRequest, ProcessReportResponse } from '../types'

const BACKOFF_MS = [1000, 3000, 9000]

/** Network / relay failure or a 5xx (incl. 503 from a paused project): worth another try with the same client_id. */
export function isRetryable(e: unknown): boolean {
  if (e instanceof ApiError) {
    if (e.status >= 500) return true
    // FunctionsFetchError / RelayError: no HTTP response reached us
    return e.body === undefined && /send a request|fetch|network|relay|load failed|timeout/i.test(e.message)
  }
  return e instanceof TypeError
}

const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export async function submitReport(req: ProcessReportRequest, o?: { retries?: number }): Promise<ProcessReportResponse> {
  const retries = Math.max(0, Math.min(o?.retries ?? 3, BACKOFF_MS.length))
  for (let attempt = 0; ; attempt++) {
    try {
      return await callFunction<ProcessReportResponse>('process-report', req)
    } catch (e) {
      // an ai_quota 503 is not transient within seconds (process-report normally answers 200 with ai_degraded)
      const quota = e instanceof ApiError && e.code === 'ai_quota'
      if (attempt >= retries || !isRetryable(e) || quota || isOffline()) throw e
      await sleep(BACKOFF_MS[attempt])
      if (isOffline()) throw e
    }
  }
}
