// Polls command_insights (P2-command): every 20 s, again whenever the live assignment feed changes (`version`),
// and on demand. A paused / missing server keeps the last good data and backs off quietly.
import { useCallback, useEffect, useRef, useState } from 'react'
import { commandInsights, type CommandInsights } from '../../lib/api/command'

const POLL_MS = 20_000

export function useCommandInsights(version: number): {
  data: CommandInsights | null
  error: boolean
  loading: boolean
  refresh: () => void
} {
  const [data, setData] = useState<CommandInsights | null>(null)
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [nonce, setNonce] = useState(0)
  const fails = useRef(0)
  const refresh = useCallback(() => setNonce((n) => n + 1), [])

  useEffect(() => {
    let alive = true
    let n = 0
    const load = () => {
      n++
      if (fails.current >= 3 && n % 3 !== 1) return
      commandInsights()
        .then((d) => { if (alive) { setData(d); setError(false); fails.current = 0 } })
        .catch(() => { if (alive) { setError(true); fails.current++ } })
        .finally(() => { if (alive) setLoading(false) })
    }
    load()
    const id = window.setInterval(() => { if (document.visibilityState === 'visible') load() }, POLL_MS)
    return () => { alive = false; window.clearInterval(id) }
  }, [version, nonce])

  return { data, error, loading, refresh }
}
