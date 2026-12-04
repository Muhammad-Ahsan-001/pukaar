// Citizen rating of a resolved incident ("Madad pahunchi? 1-5", spec §2.8). Owner: P2-proactive.
// For responder / command / admin views (RLS on report_ratings: assigned organisations, command, admin, the rater).
// Optional mount (integrator): <RatingSummary clusterId={id} /> in a dashboard incident card or the "Why this?" drawer.
import clsx from 'clsx'
import { Star } from 'lucide-react'
import { useEffect, useState } from 'react'
import { proactiveApi, type RatingSummary as Summary } from '../../lib/api/proactive'
import { useProactiveT } from './ProactiveInbox'

export function RatingSummary({ clusterId, className, hideEmpty = true }: { clusterId: string; className?: string; hideEmpty?: boolean }) {
  const t = useProactiveT()
  const [s, setS] = useState<Summary | null>(null)

  useEffect(() => {
    let alive = true
    proactiveApi.ratings(clusterId).then((r) => { if (alive) setS(r) }).catch(() => { if (alive) setS(null) })
    return () => { alive = false }
  }, [clusterId])

  if (!s || (!s.count && hideEmpty)) return null
  const full = Math.round(s.avg ?? 0)
  return (
    <div className={clsx('inline-flex items-center gap-2 rounded-full bg-brand-50 px-3 py-1 text-sm font-semibold text-brand-800 ring-1 ring-brand-100', className)}>
      <span>{t('ratingsTitle')}</span>
      {s.count ? (
        <>
          <span className="flex text-amber-500" dir="ltr" aria-hidden>
            {[1, 2, 3, 4, 5].map((n) => <Star key={n} className={clsx('size-4', n <= full ? 'fill-current' : '')} />)}
          </span>
          <span>{t('ratingsAvg', { avg: s.avg ?? 0, n: s.count })}</span>
        </>
      ) : (
        <span className="text-slate-500">{t('ratingsNone')}</span>
      )}
    </div>
  )
}
