// One human duration format for every timer, countdown and "ago" label: days, hours, minutes, seconds.
// English: "2 days 3 hrs 5 min", "4 min 12 sec"; Urdu: "2 دن 3 گھنٹے 5 منٹ", "4 منٹ 12 سیکنڈ".
export type DurLang = 'ur' | 'en'

/** The UI language from <html lang> (the i18n provider keeps it in sync). */
export function uiLang(): DurLang {
  return typeof document !== 'undefined' && document.documentElement.lang === 'ur' ? 'ur' : 'en'
}

/**
 * `ms` as the largest `maxUnits` non-zero units, e.g. 1 day 2 hrs 3 min / 5 min 9 sec / 40 sec.
 * Seconds are shown only below one day (they are noise on longer spans).
 */
export function fmtDHMS(ms: number, lang: DurLang = uiLang(), maxUnits = 3): string {
  let s = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000))
  const d = Math.floor(s / 86400); s %= 86400
  const h = Math.floor(s / 3600); s %= 3600
  const m = Math.floor(s / 60)
  const sec = s % 60
  const ur = lang === 'ur'
  const label = {
    d: (n: number) => (ur ? `${n} دن` : `${n} ${n === 1 ? 'day' : 'days'}`),
    h: (n: number) => (ur ? `${n} گھنٹے` : `${n} ${n === 1 ? 'hr' : 'hrs'}`),
    m: (n: number) => (ur ? `${n} منٹ` : `${n} min`),
    s: (n: number) => (ur ? `${n} سیکنڈ` : `${n} sec`),
  }
  const parts: string[] = []
  const add = (n: number, f: (n: number) => string) => { if (parts.length < maxUnits && (n > 0 || parts.length > 0)) parts.push(f(n)) }
  add(d, label.d)
  add(h, label.h)
  add(m, label.m)
  if (d === 0) add(sec, label.s)
  // drop trailing zero units ("2 hrs 0 min" -> "2 hrs")
  while (parts.length > 1 && /^0\s/.test(parts[parts.length - 1])) parts.pop()
  return parts.length ? parts.join(' ') : label.s(0)
}

/** "5 min 12 sec ago" / "5 منٹ 12 سیکنڈ پہلے"; "just now" under 5 s. */
export function fmtAgo(iso: string | number | null | undefined, lang: DurLang = uiLang(), nowMs = Date.now()): string {
  if (iso === null || iso === undefined || iso === '') return ''
  const t = typeof iso === 'number' ? iso : Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const ms = Math.max(0, nowMs - t)
  if (ms < 5000) return lang === 'ur' ? 'ابھی ابھی' : 'just now'
  const span = fmtDHMS(ms, lang, 2)
  return lang === 'ur' ? `${span} پہلے` : `${span} ago`
}
