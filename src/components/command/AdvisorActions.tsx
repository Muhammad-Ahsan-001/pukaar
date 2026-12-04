// Command Advisor Phase-2 next-best-action cards (P2-command; spec §8). The rules are code, not AI:
//   merge      two unresolved incidents of the same category within 300 m      -> "Merge duplicates" (reversible)
//   reassign   a unit accepted but has not started for 10 min                    -> "Reassign to another unit"
//   assign     an urgent incident has no unit left (none alerted / all declined) -> "Assign a unit"
//   broadcast  a high / critical fire, flood, hazard or water incident           -> "Warn people within N km"
// One click executes through the `command` Edge Function; every action is traced as `command_advisor` and shows in
// the "Why this?" drawer of the incident.
import clsx from 'clsx'
import { BellRing, CheckCircle2, Combine, Loader2, Megaphone, RadioTower, Shuffle, Undo2, UserPlus, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { DashAssignment } from '../dashboard/types'
import { isSos } from '../dashboard/useSosLive'
import { WhyThisButton } from '../trace'
import { CategoryIcon, Sheet, Spinner } from '../ui'
import {
  commandAction, commandUnitOptions, type CommandActionResult, type CommandInsights, type UnitOption,
} from '../../lib/api/command'
import { CATEGORY_META } from '../../lib/categories'
import type { Category } from '../../lib/types'
import { useI18n } from '../../lib/i18n'

const BROADCAST_CATS = new Set(['fire', 'flood', 'hazard', 'water'])
const LRI = String.fromCharCode(0x2066)
const PDI = String.fromCharCode(0x2069)

export type AdviceKind = 'merge' | 'reassign' | 'assign' | 'broadcast'
export interface Advice {
  key: string
  kind: AdviceKind
  clusterId: string
  category: string
  title: string
  detail: string
  /** merge */
  fromId?: string
  intoId?: string
  /** reassign */
  assignmentId?: string
  orgName?: string
}

function catLabel(c: string, lang: 'ur' | 'en'): string {
  const m = CATEGORY_META[c as Category] ?? CATEGORY_META.other
  return lang === 'ur' ? m.ur : m.en
}

/** The rules (code). Returns cards in priority order. */
export function buildAdvice(
  ins: CommandInsights | null,
  heads: DashAssignment[],
  t: (k: string, v?: Record<string, string | number>) => string,
  pick: (en: string | null | undefined, ur: string | null | undefined) => string,
  lang: 'ur' | 'en',
): Advice[] {
  const out: Advice[] = []
  if (ins) {
    for (const u of ins.uncovered) {
      out.push({
        key: `assign:${u.cluster_id}`, kind: 'assign', clusterId: u.cluster_id, category: u.category,
        title: pick(u.title_en, u.title_ur) || catLabel(u.category, lang),
        detail: u.declined_units > 0 ? t('command.adv_assignDeclined', { n: u.declined_units }) : t('command.adv_assignNone'),
      })
    }
    for (const d of ins.duplicates) {
      const keepIsA = d.keep_id === d.a_id
      out.push({
        key: `merge:${d.merge_id}:${d.keep_id}`, kind: 'merge', clusterId: d.keep_id, category: d.category,
        title: pick(keepIsA ? d.a_title_en : d.b_title_en, keepIsA ? d.a_title_ur : d.b_title_ur) || catLabel(d.category, lang),
        detail: t('command.adv_mergeDetail', { cat: catLabel(d.category, lang), m: d.distance_m }),
        fromId: d.merge_id, intoId: d.keep_id,
      })
    }
    for (const x of ins.delayed) {
      if (x.kind !== 'no_start') continue
      out.push({
        key: `reassign:${x.assignment_id}`, kind: 'reassign', clusterId: x.cluster_id, category: x.category,
        title: pick(x.title_en, x.title_ur) || catLabel(x.category, lang),
        detail: t('command.adv_reassignDetail', { unit: x.org_name, min: Math.floor(x.waited_s / 60) }),
        assignmentId: x.assignment_id, orgName: x.org_name,
      })
    }
  }
  const seen = new Set<string>()
  for (const a of heads) {
    if (seen.has(a.cluster_id)) continue
    seen.add(a.cluster_id)
    if (a.cluster_status === 'resolved' || isSos(a) || a.is_private || !BROADCAST_CATS.has(a.category)) continue
    if (!(a.urgency === 'critical' || a.urgency === 'high')) continue
    out.push({
      key: `broadcast:${a.cluster_id}`, kind: 'broadcast', clusterId: a.cluster_id, category: a.category,
      title: pick(a.title_en, a.title_ur) || catLabel(a.category, lang),
      detail: t('command.adv_broadcastDetail', { cat: catLabel(a.category, lang) }),
    })
  }
  return out
}

const KIND_META: Record<AdviceKind, { icon: typeof Combine; cta: string; tone: string }> = {
  assign: { icon: UserPlus, cta: 'command.adv_assignCta', tone: 'border-amber-300' },
  merge: { icon: Combine, cta: 'command.adv_mergeCta', tone: 'border-violet-200' },
  reassign: { icon: Shuffle, cta: 'command.adv_reassignCta', tone: 'border-orange-200' },
  broadcast: { icon: Megaphone, cta: 'command.adv_broadcastCta', tone: 'border-amber-200' },
}

type Done = { text: string; mergeId?: string; undone?: boolean }

export function AdvisorActions({ insights, heads, onChanged, onShow }: {
  insights: CommandInsights | null
  heads: DashAssignment[]
  onChanged: () => void
  onShow: (clusterId: string) => void
}) {
  const { t, pick, lang } = useI18n()
  const advice = useMemo(() => buildAdvice(insights, heads, t, pick, lang), [insights, heads, t, pick, lang])
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set())
  const [done, setDone] = useState<Record<string, Done>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<Record<string, string>>({})
  const [reassignFor, setReassignFor] = useState<Advice | null>(null)
  const [broadcastFor, setBroadcastFor] = useState<Advice | null>(null)
  // a finished card stays while its source still exists; keep finished ones that disappeared for a while too
  const [keep, setKeep] = useState<Record<string, Advice>>({})

  const finish = useCallback((a: Advice, d: Done) => {
    setDone((s) => ({ ...s, [a.key]: d }))
    setKeep((k) => ({ ...k, [a.key]: a }))
    setError((e) => { const n = { ...e }; delete n[a.key]; return n })
    onChanged()
  }, [onChanged])

  const fail = useCallback((a: Advice, e: unknown) => {
    const code = (e as { code?: string } | null)?.code
    const msg = code === 'forbidden' ? t('command.errForbidden')
      : code === 'recently_broadcast' ? t('command.adv_recent')
        : t('command.errFailed')
    setError((s) => ({ ...s, [a.key]: msg }))
  }, [t])

  const merge = useCallback(async (a: Advice) => {
    if (!a.fromId || !a.intoId) return
    setBusy(a.key)
    try {
      const r = await commandAction({ action: 'merge', from_cluster_id: a.fromId, into_cluster_id: a.intoId })
      if (r.ok) finish(a, { text: t('command.adv_merged'), mergeId: r.merge_id })
      else setError((s) => ({ ...s, [a.key]: t(`command.code_${r.code ?? 'failed'}`) }))
    } catch (e) { fail(a, e) }
    setBusy(null)
  }, [finish, fail, t])

  const undo = useCallback(async (a: Advice, mergeId: string) => {
    setBusy(a.key)
    try {
      await commandAction({ action: 'unmerge', merge_id: mergeId })
      setDone((s) => ({ ...s, [a.key]: { text: t('command.adv_unmerged'), undone: true } }))
      onChanged()
    } catch (e) { fail(a, e) }
    setBusy(null)
  }, [fail, onChanged, t])

  const keys = new Set(advice.map((a) => a.key))
  const list = [...advice, ...Object.values(keep).filter((a) => !keys.has(a.key))].filter((a) => !dismissed.has(a.key))

  // drop finished cards that vanished more than 3 minutes ago
  useEffect(() => {
    const id = window.setTimeout(() => setKeep({}), 3 * 60_000)
    return () => window.clearTimeout(id)
  }, [keep])

  if (list.length === 0) return null

  return (
    <>
      <ul className="space-y-3">
        {list.map((a) => {
          const meta = KIND_META[a.kind]
          const d = done[a.key]
          const Icon = meta.icon
          return (
            <li key={a.key}>
              <article className={clsx('overflow-hidden rounded-2xl border-2 bg-white shadow-sm', d ? 'border-green-200' : meta.tone)}>
                <div className={clsx('flex items-center gap-2 px-3 py-2 text-sm font-black', d ? 'bg-green-50 text-green-900' : 'bg-brand-50 text-brand-900')}>
                  <RadioTower className="size-4.5 shrink-0" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{t('command.nextBestAction')} · {t(`command.adv_kind_${a.kind}`)}</span>
                  {!d && (
                    <button type="button" onClick={() => setDismissed((s) => new Set(s).add(a.key))} aria-label={t('command.dismiss')} title={t('command.dismiss')}
                      className="-me-1 inline-flex size-9 items-center justify-center rounded-full text-slate-500 hover:bg-white">
                      <X className="size-4" />
                    </button>
                  )}
                </div>
                <div className="flex flex-col gap-2 p-3">
                  <button type="button" onClick={() => onShow(a.clusterId)} className="flex items-start gap-2 text-start">
                    <CategoryIcon category={(CATEGORY_META[a.category as Category] ? a.category : 'other') as Category} size={36} />
                    <span className="min-w-0 flex-1">
                      <span dir="auto" className="line-clamp-2 block text-[15px] font-bold leading-snug text-ink">{a.title}</span>
                      <span className="block text-sm text-slate-600">{a.detail}</span>
                    </span>
                  </button>
                  {d ? (
                    <div className="flex items-center gap-2 rounded-2xl bg-green-50 p-3 text-green-900 ring-1 ring-green-200" role="status">
                      <CheckCircle2 className="size-5 shrink-0" aria-hidden />
                      <p className="min-w-0 flex-1 text-[15px] font-bold">{d.text}</p>
                      {d.mergeId && !d.undone && (
                        <button type="button" onClick={() => { void undo(a, d.mergeId!) }} disabled={busy === a.key}
                          className="inline-flex min-h-10 items-center gap-1 rounded-xl bg-white px-3 text-sm font-bold text-slate-700 ring-1 ring-slate-200">
                          <Undo2 className="size-4" /> {t('command.undo')}
                        </button>
                      )}
                    </div>
                  ) : (
                    error[a.key] && <p className="rounded-xl bg-amber-50 px-2 py-1 text-sm font-semibold text-amber-900 ring-1 ring-amber-200" role="alert">{error[a.key]}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {!d && (
                      <button
                        type="button"
                        disabled={busy === a.key}
                        onClick={() => {
                          if (a.kind === 'merge') void merge(a)
                          else if (a.kind === 'broadcast') setBroadcastFor(a)
                          else setReassignFor(a)
                        }}
                        className="inline-flex min-h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-brand-600 px-4 text-base font-black text-white shadow-sm transition active:scale-[0.98] disabled:opacity-60"
                      >
                        {busy === a.key ? <Loader2 className="size-5 animate-spin" /> : <Icon className="size-5" />}
                        {t(meta.cta)}
                      </button>
                    )}
                    <WhyThisButton clusterId={a.clusterId} size="sm" />
                  </div>
                </div>
              </article>
            </li>
          )
        })}
      </ul>

      <ReassignSheet
        advice={reassignFor}
        onClose={() => setReassignFor(null)}
        onDone={(a, r) => {
          setReassignFor(null)
          finish(a, { text: r.mode === 'backup' ? t('command.adv_backupDone', { unit: r.to_org_name ?? '' }) : t('command.adv_reassignDone', { unit: r.to_org_name ?? '' }) })
        }}
        heads={heads}
      />
      <BroadcastSheet
        advice={broadcastFor}
        onClose={() => setBroadcastFor(null)}
        onDone={(a, r) => {
          setBroadcastFor(null)
          finish(a, { text: t('command.adv_broadcastDone', { n: r.notified ?? 0, km: r.radius_km ?? 0 }) })
        }}
        onError={(a, e) => { setBroadcastFor(null); fail(a, e) }}
      />
    </>
  )
}

/** Pick the unit for "Reassign" / "Assign a unit": nearest suitable units not yet on the incident. */
export function ReassignSheet({ advice, heads, onClose, onDone }: {
  advice: Advice | null
  heads: DashAssignment[]
  onClose: () => void
  onDone: (a: Advice, r: CommandActionResult) => void
}) {
  const { t } = useI18n()
  const [opts, setOpts] = useState<UnitOption[] | null>(null)
  const [state, setState] = useState<'loading' | 'idle' | 'error'>('loading')
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (!advice) return
    let alive = true
    setOpts(null); setState('loading'); setErr(null)
    commandUnitOptions(advice.clusterId).then((o) => { if (alive) { setOpts(o); setState('idle') } }, () => { if (alive) setState('error') })
    return () => { alive = false }
  }, [advice])

  // "Assign a unit" has no assignment of its own: use the incident's latest assignment as the source (declined)
  const sourceAssignment = advice?.assignmentId
    ?? heads.filter((h) => h.cluster_id === advice?.clusterId).sort((x, y) => Date.parse(y.alerted_at) - Date.parse(x.alerted_at))[0]?.assignment_id
    ?? null

  const pickUnit = async (o: UnitOption) => {
    if (!advice || !sourceAssignment) return
    setBusy(o.org_id); setErr(null)
    try {
      const r = await commandAction({ action: 'reassign', assignment_id: sourceAssignment, to_org_id: o.org_id })
      if (r.ok) onDone(advice, r)
      else setErr(t(`command.code_${r.code ?? 'failed'}`))
    } catch (e) {
      const code = (e as { code?: string } | null)?.code
      setErr(code === 'forbidden' ? t('command.errForbidden') : t('command.errFailed'))
    }
    setBusy(null)
  }

  return (
    <Sheet open={Boolean(advice)} onClose={onClose} title={advice?.kind === 'assign' ? t('command.adv_assignCta') : t('command.adv_reassignCta')}>
      {advice && (
        <div className="space-y-3">
          <p dir="auto" className="text-[15px] text-slate-700">{advice.title}</p>
          {advice.kind === 'reassign'
            ? <p className="text-sm text-slate-600">{t('command.reassignRule')}</p>
            : <p className="text-sm text-slate-600">{t('command.assignRule')}</p>}
          {!sourceAssignment && <p className="rounded-xl bg-amber-50 p-2 text-sm text-amber-900">{t('command.assignNoSource')}</p>}
          {state === 'loading' && <div className="flex justify-center p-6 text-brand-700"><Spinner className="size-7" /></div>}
          {state === 'error' && <p className="text-sm text-amber-800">{t('command.errFailed')}</p>}
          {opts && opts.length === 0 && <p className="text-sm text-slate-600">{t('command.noUnit')}</p>}
          {err && <p className="rounded-xl bg-amber-50 px-2 py-1 text-sm font-semibold text-amber-900 ring-1 ring-amber-200" role="alert">{err}</p>}
          <ul className="space-y-2">
            {opts?.map((o) => (
              <li key={o.org_id}>
                <button type="button" disabled={Boolean(busy) || !sourceAssignment} onClick={() => { void pickUnit(o) }}
                  className="flex min-h-14 w-full items-center gap-3 rounded-2xl border border-slate-200 bg-white px-3 py-2 text-start hover:border-brand-300 hover:bg-brand-50 disabled:opacity-60">
                  <span className="min-w-0 flex-1">
                    <span dir="auto" className="block truncate font-bold text-ink">{o.name}</span>
                    <span className="block text-sm text-slate-600">
                      {t(`command.ot_${o.org_type}`)} · <span className="font-latin">{LRI}{(o.distance_m / 1000).toFixed(1)} km{PDI}</span>
                      {o.eta_s != null && <> · <span className="font-latin">{LRI}~{Math.max(1, Math.round(o.eta_s / 60))} min{PDI}</span></>}
                      {o.busy && <> · <span className="font-bold text-amber-800">{t('command.unitBusy')}</span></>}
                    </span>
                  </span>
                  {busy === o.org_id ? <Loader2 className="size-5 animate-spin text-brand-700" /> : <BellRing className="size-5 text-brand-700" />}
                </button>
              </li>
            ))}
          </ul>
          <p className="text-xs text-slate-500">{t('command.etaNote')}</p>
        </div>
      )}
    </Sheet>
  )
}

const RADII = [1, 2, 5] as const

export function BroadcastSheet({ advice, onClose, onDone, onError }: {
  advice: Advice | null
  onClose: () => void
  onDone: (a: Advice, r: CommandActionResult) => void
  onError: (a: Advice, e: unknown) => void
}) {
  const { t, lang } = useI18n()
  const [km, setKm] = useState<number>(2)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (advice) { setKm(2); setBusy(false) } }, [advice])
  const send = async () => {
    if (!advice) return
    setBusy(true)
    try {
      const r = await commandAction({ action: 'broadcast', cluster_id: advice.clusterId, radius_km: km })
      onDone(advice, r)
    } catch (e) {
      onError(advice, e)
    }
    setBusy(false)
  }
  const cat = advice ? catLabel(advice.category, lang) : ''
  return (
    <Sheet open={Boolean(advice)} onClose={onClose} title={t('command.adv_broadcastCta')}>
      {advice && (
        <div className="space-y-4">
          <p className="text-sm text-slate-600">{t('command.broadcastRule')}</p>
          <div role="radiogroup" aria-label={t('command.broadcastRadius')} className="flex gap-2">
            {RADII.map((r) => (
              <button key={r} type="button" role="radio" aria-checked={km === r} onClick={() => setKm(r)}
                className={clsx('font-latin min-h-12 flex-1 rounded-2xl border text-lg font-black',
                  km === r ? 'border-brand-600 bg-brand-600 text-white' : 'border-slate-200 bg-white text-slate-700')}>
                {r} km
              </button>
            ))}
          </div>
          <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3">
            <p className="text-xs font-bold tracking-wide text-amber-900 uppercase">{t('command.broadcastPreview')}</p>
            <p className="mt-1 font-bold text-ink">{t('command.broadcastTitle', { cat })}</p>
            <p dir="auto" className="text-[15px] text-slate-700">{advice.title}. {t('command.broadcastBody', { km })}</p>
          </div>
          <button type="button" disabled={busy} onClick={() => { void send() }}
            className="inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-brand-600 px-4 text-lg font-black text-white shadow-sm disabled:opacity-60">
            {busy ? <Loader2 className="size-6 animate-spin" /> : <Megaphone className="size-6" />}
            {t('command.broadcastSend', { km })}
          </button>
          <p className="text-xs text-slate-500">{t('command.broadcastWho')}</p>
        </div>
      )}
    </Sheet>
  )
}
