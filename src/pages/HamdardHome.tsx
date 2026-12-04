// /app/home — citizen home: primary "Hamdard se baat karein" + quick tiles below (docs/CONTRACT-PUKAAR.md §2.1, §6.1).
// Owner: W3. Designed for first-time, low-literacy users on cheap phones: one huge voice button, icon tiles with one or
// two words, SOS and the emergency numbers always visible. Category tiles open Hamdard with that category already known.
import { ChevronRight, FileText, Keyboard, Map as MapIcon, Siren, type LucideIcon } from 'lucide-react'
import { Link } from 'react-router-dom'
import { StatusOrb } from '../components/hamdard'
import { AppHeader } from '../components/layout/AppHeader'
import { ProactiveInbox } from '../components/proactive'
import { EmergencyCallButtons } from '../components/sos/EmergencyCallButtons'
import { CategoryIcon } from '../components/ui'
import { useAuth } from '../hooks/useAuth'
import { CATEGORY_META, MODULE_META } from '../lib/categories'
import type { Category } from '../lib/contract'
import { useI18n } from '../lib/i18n'
import '../components/hamdard/hamdard.css'
import { TourLauncher } from '../components/tour'

/** Category tiles, most urgent first (labels are everyday words, not category names). */
const TILES: Category[] = ['accident', 'fire', 'food', 'health', 'water', 'safety', 'hazard', 'flood']

function firstName(name: string | null | undefined): string | null {
  const n = (name ?? '').trim().split(/\s+/)[0]
  return n && n.length <= 24 ? n : null
}

function ModuleTile({ to, icon: Icon, color, soft, title, sub }: {
  to: string; icon: LucideIcon; color: string; soft: string; title: string; sub: string
}) {
  return (
    <Link
      to={to}
      className="flex min-h-[76px] items-center gap-3 rounded-2xl bg-white px-3 py-2 shadow-sm ring-1 ring-slate-200 transition active:scale-[0.98]"
    >
      <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full" style={{ background: soft, color }} aria-hidden>
        <Icon className="size-6" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-base font-bold text-ink">{title}</span>
        <span className="block truncate text-sm text-slate-500">{sub}</span>
      </span>
    </Link>
  )
}

export default function HamdardHome() {
  const { t } = useI18n()
  const { profile } = useAuth()
  const name = firstName(profile?.display_name)

  return (
    <div className="flex min-h-full flex-col bg-[var(--color-bg,#fbf8f3)]">
      <AppHeader />
      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-5 px-4 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-5">
        <div>
          <p className="text-base text-slate-600">{name ? t('hamdard.homeHelloName', { name }) : t('hamdard.homeHello')}</p>
          <h1 className="text-2xl font-bold text-ink">{t('hamdard.homeAsk')}</h1>
        </div>

        {/* Proactive Hamdard inbox (spec §2.8, P2-proactive): renders nothing when empty */}
        <ProactiveInbox />

        {/* primary action: talk */}
        <Link
          to="/hamdard?mode=voice"
          data-tour="talk"
          className="flex items-center gap-4 rounded-[2rem] bg-white p-4 shadow-md ring-2 ring-brand-100 transition active:scale-[0.99]"
        >
          <StatusOrb status="listening" mode="realtime" size={84} />
          <span className="min-w-0 flex-1">
            <span className="hd-ur-lh block text-2xl font-bold leading-snug text-brand-700">{t('hamdard.talkCta')}</span>
            <span className="mt-0.5 block text-base text-slate-600">{t('hamdard.talkSub')}</span>
          </span>
          <ChevronRight className="size-6 shrink-0 text-brand-700 rtl:rotate-180" aria-hidden />
        </Link>
        <Link
          to="/hamdard?mode=text"
          data-tour="type"
          className="-mt-2 inline-flex min-h-12 items-center justify-center gap-2 self-center rounded-full bg-white px-5 font-semibold text-ink shadow-sm ring-1 ring-slate-200 active:bg-slate-50"
        >
          <Keyboard className="size-5" aria-hidden /> {t('hamdard.typeCta')}
        </Link>

        {/* quick tiles: Hamdard starts with the category known */}
        <section aria-labelledby="home-tiles" data-tour="tiles">
          <h2 id="home-tiles" className="mb-2 text-base font-bold text-slate-700">{t('hamdard.tilesTitle')}</h2>
          <div className="grid grid-cols-4 gap-2">
            {TILES.map((c) => (
              <Link
                key={c}
                to={`/hamdard?mode=voice&category=${c}`}
                className="flex min-h-[96px] flex-col items-center justify-center gap-1.5 rounded-2xl bg-white px-1 py-2 text-center shadow-sm ring-1 ring-slate-200 transition active:scale-95"
              >
                <CategoryIcon category={c} size={44} />
                <span className="hd-ur-lh line-clamp-2 text-sm font-semibold leading-tight text-ink">{t(`hamdard.tile_${c}`)}</span>
              </Link>
            ))}
          </div>
        </section>

        {/* SOS: red because it is an emergency action */}
        <Link
          to="/sos"
          data-tour="sos"
          className="flex min-h-[72px] items-center gap-3 rounded-2xl bg-red-600 px-4 py-3 text-white shadow-md transition active:scale-[0.99]"
        >
          <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-full bg-white/20" aria-hidden>
            <Siren className="size-7" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-lg font-bold">{t('hamdard.sosTitle')}</span>
            <span className="block text-sm text-red-50">{t('hamdard.sosSub')}</span>
          </span>
          <ChevronRight className="size-6 shrink-0 rtl:rotate-180" aria-hidden />
        </Link>

        {/* other modules */}
        <section aria-labelledby="home-modules" data-tour="modules">
          <h2 id="home-modules" className="mb-2 text-base font-bold text-slate-700">{t('hamdard.modulesTitle')}</h2>
          <div className="grid grid-cols-1 gap-2 min-[400px]:grid-cols-2">
            <ModuleTile to="/qatra" icon={MODULE_META.blood.icon} color={MODULE_META.blood.color} soft={MODULE_META.blood.soft}
              title={t('hamdard.tile_blood')} sub={t('hamdard.tile_blood_sub')} />
            <ModuleTile to="/milgayi" icon={MODULE_META.medicine.icon} color={MODULE_META.medicine.color} soft={MODULE_META.medicine.soft}
              title={t('hamdard.tile_medicine')} sub={t('hamdard.tile_medicine_sub')} />
            <ModuleTile to="/map" icon={MapIcon} color={CATEGORY_META.other.color} soft={CATEGORY_META.other.soft} title={t('hamdard.tile_map')} sub={t('hamdard.tile_map_sub')} />
            <ModuleTile to="/report" icon={FileText} color={CATEGORY_META.other.color} soft={CATEGORY_META.other.soft} title={t('hamdard.tile_form')} sub={t('hamdard.tile_form_sub')} />
          </div>
        </section>

        <section aria-labelledby="home-calls" data-tour="calls">
          <h2 id="home-calls" className="mb-2 text-base font-bold text-slate-700">{t('hamdard.callTitle')}</h2>
          <EmergencyCallButtons compact />
        </section>
      </main>
      <TourLauncher id="home" />
    </div>
  )
}
