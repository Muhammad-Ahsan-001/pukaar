// Live countdown to a UTC timestamp (docs/CONTRACT-PUKAAR.md §6.3, §9). Owner: W5. 1 s tick, PKT-safe (epoch maths).
import { useEffect, useState } from 'react'
import { useI18n } from '../lib/i18n'
import { fmtCountdown, msLeft as msLeftOf } from '../lib/time'

export function useCountdown(iso: string | null): { msLeft: number | null; label: string; expired: boolean } {
  const { lang } = useI18n()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!iso) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [iso])
  const left = msLeftOf(iso, now)
  return { msLeft: left, label: left == null ? '' : fmtCountdown(left, lang), expired: left != null && left <= 0 }
}
