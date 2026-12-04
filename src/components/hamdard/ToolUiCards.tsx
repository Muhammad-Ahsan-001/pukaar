// Cards Hamdard shows while talking (ToolUi of docs/CONTRACT-PUKAAR.md §4.3 / §5.3), except the location card, which
// the page renders with the session's resolveLocation. Owner: W3. Order = what matters most first: SOS, call buttons,
// the confirm-once summary, what was understood (AI-assessed chips), who has been told (action cards), module links.
import { ChevronRight, Droplet, ExternalLink, ListChecks, Pill, Share2, Siren, Users } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { AttrChips } from '../attributes'
import { EmergencyCallButtons } from '../sos/EmergencyCallButtons'
import { WhyThisButton } from '../trace'
import { AiLabel } from '../ui'
import { CATEGORY_META, MODULE_META } from '../../lib/categories'
import type { ToolUi } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { ActionCards } from './ActionCards'
import './hamdard.css'

type Of<T extends ToolUi['type']> = Extract<ToolUi, { type: T }>

function find<T extends ToolUi['type']>(ui: ToolUi[], type: T): Of<T> | undefined {
  return ui.find((u) => u.type === type) as Of<T> | undefined
}

function Card({ title, icon: Icon, ai, children }: { title: string; icon: typeof Users; ai?: boolean; children: ReactNode }) {
  return (
    <section className="hd-pop rounded-3xl bg-white p-3 shadow-sm ring-1 ring-slate-200">
      <div className="mb-2 flex items-center gap-2">
        <Icon className="size-5 shrink-0 text-brand-700" aria-hidden />
        <h3 className="flex-1 text-base font-bold text-ink">{title}</h3>
        {ai && <AiLabel />}
      </div>
      {children}
    </section>
  )
}

function LinkRow({ to, icon: Icon, color, label }: { to: string; icon: typeof Users; color: string; label: string }) {
  return (
    <Link to={to} className="hd-pop flex min-h-14 items-center gap-3 rounded-2xl bg-white px-3 shadow-sm ring-1 ring-slate-200 active:bg-slate-50">
      <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-white" style={{ background: color }} aria-hidden>
        <Icon className="size-5" />
      </span>
      <span className="flex-1 font-semibold text-ink">{label}</span>
      <ChevronRight className="size-5 text-slate-400 rtl:rotate-180" aria-hidden />
    </Link>
  )
}

async function shareLink(url: string, title: string) {
  try {
    if (navigator.share) { await navigator.share({ title, url }); return }
    await navigator.clipboard?.writeText(url)
  } catch { /* user cancelled */ }
}

export function ToolUiCards({ ui, reportId, clusterId, links = [] }: {
  ui: ToolUi[]
  reportId?: string | null
  clusterId?: string | null
  links?: string[]
}) {
  const { t, pick } = useI18n()
  const sos = find(ui, 'sos_started')
  const calls = find(ui, 'emergency_calls')
  const summary = find(ui, 'confirm_summary')
  const attrs = find(ui, 'attributes')
  const cards = find(ui, 'action_cards')
  const blood = ui.filter((u): u is Of<'blood_request'> => u.type === 'blood_request')
  const meds = ui.filter((u): u is Of<'medicine_request'> => u.type === 'medicine_request')
  const extraLinks = links.filter((p) => !blood.some((b) => p.includes(b.request_id)) && !meds.some((m) => p.includes(m.request_id)))
  const showWhy = Boolean(clusterId || reportId) && Boolean(cards?.cards.length || attrs?.attributes.length)

  if (!sos && !calls && !summary && !attrs?.attributes.length && !cards?.cards.length && !blood.length && !meds.length && !extraLinks.length) return null

  return (
    <div className="flex flex-col gap-3">
      {sos && (
        <section className="hd-pop flex flex-col gap-2 rounded-3xl bg-red-50 p-3 ring-1 ring-red-200" role="status">
          <div className="flex items-center gap-2 font-bold text-red-800">
            <Siren className="size-6 shrink-0" aria-hidden /> {t('hamdard.sosStarted')}
          </div>
          {sos.track_url && (
            <button
              type="button"
              onClick={() => { void shareLink(sos.track_url as string, t('hamdard.sosTrack')) }}
              className="inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl bg-white font-semibold text-red-800 ring-1 ring-red-200"
            >
              <Share2 className="size-5" aria-hidden /> {t('hamdard.sosTrack')}
            </button>
          )}
        </section>
      )}

      {calls && (
        <section className="hd-pop rounded-3xl bg-white p-3 shadow-sm ring-1 ring-red-200">
          <h3 className="mb-2 text-base font-bold text-red-800">{t('hamdard.emergencyNow')}</h3>
          <EmergencyCallButtons keys={calls.numbers.length ? calls.numbers : undefined} />
        </section>
      )}

      {summary && (
        <Card title={t('hamdard.confirmTitle')} icon={ListChecks} ai>
          <p className="text-[17px] leading-relaxed text-ink" dir="auto">{pick(summary.summary_en, summary.summary_ur)}</p>
        </Card>
      )}

      {attrs && attrs.attributes.length > 0 && (
        <Card title={t('hamdard.whatWeKnow')} icon={ListChecks} ai>
          <AttrChips attributes={attrs.attributes} />
        </Card>
      )}

      {cards && cards.cards.length > 0 && (
        <Card title={t('hamdard.whoIsComing')} icon={Users}>
          <ActionCards cards={cards.cards} />
        </Card>
      )}

      {blood.map((b) => (
        <LinkRow key={b.request_id} to={`/qatra/${b.request_id}`} icon={Droplet} color={MODULE_META.blood.color} label={t('hamdard.bloodOpen')} />
      ))}
      {meds.map((m) => (
        <LinkRow key={m.request_id} to={`/milgayi/${m.request_id}`} icon={Pill} color={MODULE_META.medicine.color} label={t('hamdard.medicineOpen')} />
      ))}
      {extraLinks.map((p) => (
        <LinkRow key={p} to={p} icon={ExternalLink} color={CATEGORY_META.other.color} label={t('hamdard.openLink')} />
      ))}

      {showWhy && (
        <div className="flex justify-center">
          <WhyThisButton clusterId={clusterId ?? null} reportId={reportId ?? null} compact />
        </div>
      )}
    </div>
  )
}
