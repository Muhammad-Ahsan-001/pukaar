// "Why this?" button that opens the TraceDrawer (docs/CONTRACT-PUKAAR.md §2.9, §6.3). Owner: W6.
// compact = citizen version (public steps only, small pill). `size` (optional W6 addition) only changes the button:
// dashboards use size="sm" for the full responder view in a small pill. Renders nothing without an incident / report
// id, and waits for the lazy `trace` strings so a raw key never flashes on pages that did not preload them.
import clsx from 'clsx'
import { Sparkles } from 'lucide-react'
import { useEffect, useState } from 'react'
import { loadNamespaces, useI18n } from '../../lib/i18n'
import { TraceDrawer } from './TraceDrawer'

export function WhyThisButton(p: {
  clusterId?: string | null
  reportId?: string | null
  compact?: boolean
  className?: string
  /** button size only (default: small when compact) */
  size?: 'sm' | 'md'
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [ready, setReady] = useState(() => t('trace.whyThis') !== 'trace.whyThis')

  useEffect(() => {
    if (ready) return
    let alive = true
    loadNamespaces('trace').then(() => { if (alive) setReady(true) }, () => undefined)
    return () => { alive = false }
  }, [ready])

  if (!p.clusterId && !p.reportId) return null
  if (!ready) return null
  const small = p.size ? p.size === 'sm' : Boolean(p.compact)
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className={clsx(
          'inline-flex shrink-0 items-center gap-1.5 border font-bold text-violet-800 transition active:scale-[0.98]',
          'border-violet-200 bg-violet-50 hover:bg-violet-100',
          small ? 'min-h-11 rounded-full px-3 text-sm' : 'min-h-12 rounded-2xl px-4 text-base',
          p.className,
        )}
      >
        <Sparkles className={small ? 'size-4' : 'size-5'} aria-hidden />
        {t('trace.whyThis')}
      </button>
      <TraceDrawer open={open} onClose={() => setOpen(false)} clusterId={p.clusterId} reportId={p.reportId} compact={p.compact} />
    </>
  )
}
