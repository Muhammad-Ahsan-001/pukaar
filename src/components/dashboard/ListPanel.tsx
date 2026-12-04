// Incident queue (spec §7): search, status tabs, urgency + category filters, pinned SOS alerts, 3-line cards.
// Owner: W6.
import clsx from 'clsx'
import { Bell, CheckCheck, Inbox, LayoutGrid, Search, Siren, Wrench, X, type LucideIcon } from 'lucide-react'
import { CATEGORY_META, URGENCY_META } from '../../lib/categories'
import { useI18n } from '../../lib/i18n'
import type { Category, Urgency } from '../../lib/types'
import { EmptyState, Spinner } from '../ui'
import { AssignmentCard } from './AssignmentCard'
import type { CategoryFilter, DashAssignment, DashTab, UrgencyFilter } from './types'

const TABS: { tab: DashTab; key: string; icon: LucideIcon }[] = [
  { tab: 'new', key: 'dashboard.tabNew', icon: Bell },
  { tab: 'active', key: 'dashboard.tabActive', icon: Wrench },
  { tab: 'done', key: 'dashboard.tabDone', icon: CheckCheck },
]

const EMPTY: Record<DashTab, { title: string; body: string }> = {
  new: { title: 'dashboard.emptyNew', body: 'dashboard.emptyNewBody' },
  active: { title: 'dashboard.emptyActive', body: 'dashboard.emptyActiveBody' },
  done: { title: 'dashboard.emptyDone', body: 'dashboard.emptyDoneBody' },
}

const URGENCIES: Urgency[] = ['critical', 'high', 'medium', 'low']

export interface ListPanelProps {
  tab: DashTab
  onTab: (tab: DashTab) => void
  counts: Record<DashTab, number>
  /** tabs with an unseen new alert pulse */
  attention: ReadonlySet<DashTab>
  search: string
  onSearch: (q: string) => void
  urgency: UrgencyFilter
  onUrgency: (u: UrgencyFilter) => void
  category: CategoryFilter
  onCategory: (c: CategoryFilter) => void
  /** categories present in the data, with counts for the current tab */
  categoryCounts: Partial<Record<Category, number>>
  items: DashAssignment[]
  loading: boolean
  error: string | null
  onRetry: () => void
  selectedId: string | null
  highlightIds: ReadonlySet<string>
  newInfoIds: ReadonlySet<string>
  showOrg: boolean
  onSelect: (a: DashAssignment) => void
  /** active SOS alerts: pinned above the list whatever tab / filter is chosen */
  pinned: DashAssignment[]
}

export function ListPanel(p: ListPanelProps) {
  const { t, lang } = useI18n()
  const presentCats = (Object.keys(p.categoryCounts) as Category[])
    .sort((a, b) => Object.keys(CATEGORY_META).indexOf(a) - Object.keys(CATEGORY_META).indexOf(b))
  const filtered = p.search.trim() !== '' || p.urgency !== 'all' || p.category !== 'all'

  const card = (a: DashAssignment) => (
    <AssignmentCard
      a={a}
      selected={p.selectedId === a.assignment_id}
      highlighted={p.highlightIds.has(a.assignment_id)}
      newInfo={p.newInfoIds.has(a.assignment_id)}
      showOrg={p.showOrg}
      onSelect={p.onSelect}
    />
  )

  return (
    <div className="flex h-full min-h-0 flex-col bg-white">
      {/* search */}
      <div className="border-b border-slate-200 px-3 pt-3 pb-2">
        <label className="relative block">
          <span className="sr-only">{t('dashboard.search')}</span>
          <Search className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-slate-400" aria-hidden />
          <input
            type="search"
            value={p.search}
            onChange={(e) => p.onSearch(e.target.value)}
            placeholder={t('dashboard.searchPlaceholder')}
            className="min-h-12 w-full rounded-2xl border border-slate-200 bg-slate-50 ps-10 pe-10 text-[15px] text-ink outline-none focus:border-brand-600 focus:bg-white"
          />
          {p.search && (
            <button
              type="button"
              onClick={() => p.onSearch('')}
              aria-label={t('dashboard.clearSearch')}
              className="absolute end-1 top-1/2 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-full text-slate-500 hover:bg-slate-100"
            >
              <X className="size-5" />
            </button>
          )}
        </label>
      </div>

      {/* status tabs */}
      <div role="tablist" className="@container grid grid-cols-3 gap-1.5 border-b border-slate-200 px-3 py-2">
        {TABS.map(({ tab, key, icon: Icon }) => {
          const active = p.tab === tab
          return (
            <button
              key={tab}
              role="tab"
              type="button"
              aria-selected={active}
              onClick={() => p.onTab(tab)}
              className={clsx(
                'relative inline-flex min-h-12 min-w-0 items-center justify-center gap-1 rounded-2xl px-1.5 text-sm font-bold transition @sm:gap-1.5 @sm:text-[15px]',
                active ? 'bg-brand-700 text-white shadow-sm' : 'bg-slate-100 text-slate-700 hover:bg-slate-200',
              )}
            >
              <Icon className="hidden size-5 shrink-0 @sm:block" aria-hidden />
              <span className="truncate">{t(key)}</span>
              <span className={clsx(
                'font-latin inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1 text-xs font-extrabold',
                active ? 'bg-white/25 text-white' : 'bg-white text-slate-700',
              )}>
                {p.counts[tab]}
              </span>
              {p.attention.has(tab) && !active && (
                <span aria-hidden className="awaaz-dash-blink absolute -top-1 -end-1 size-3.5 rounded-full border-2 border-white bg-brand-600" />
              )}
            </button>
          )
        })}
      </div>

      {/* urgency + category filters (one scrollable row) */}
      <div className="awaaz-dash-scroll flex gap-1.5 overflow-x-auto border-b border-slate-200 px-3 py-2">
        <Chip active={p.urgency === 'all' && p.category === 'all'} onClick={() => { p.onUrgency('all'); p.onCategory('all') }}
          label={t('dashboard.allCategories')} icon={LayoutGrid} color="#334155" />
        {URGENCIES.map((u) => {
          const m = URGENCY_META[u]
          return (
            <Chip key={u} active={p.urgency === u} onClick={() => p.onUrgency(p.urgency === u ? 'all' : u)}
              label={lang === 'ur' ? m.ur : m.en} dot={m.color} color={m.color} />
          )
        })}
        {presentCats.length > 1 && <span aria-hidden className="mx-1 w-px shrink-0 self-stretch bg-slate-200" />}
        {presentCats.length > 1 && presentCats.map((c) => {
          const m = CATEGORY_META[c]
          return (
            <Chip key={c} active={p.category === c} onClick={() => p.onCategory(p.category === c ? 'all' : c)}
              label={lang === 'ur' ? m.ur : m.en} icon={m.icon} color={m.color} count={p.categoryCounts[c]} />
          )
        })}
      </div>

      {/* cards */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-slate-50 p-3">
        {p.pinned.length > 0 && (
          <section aria-label={t('dashboard.sosPinned', { n: p.pinned.length })} className="mb-4 space-y-3">
            <h3 className="flex items-center gap-1.5 text-sm font-black tracking-wide text-red-700 uppercase">
              <Siren className="size-5" /> {t('dashboard.sosPinned', { n: p.pinned.length })}
            </h3>
            <ul className="space-y-3">
              {p.pinned.map((a) => <li key={a.assignment_id}>{card(a)}</li>)}
            </ul>
          </section>
        )}
        {p.loading ? (
          <div className="flex justify-center p-10 text-brand-700"><Spinner className="size-9" /></div>
        ) : p.error ? (
          <EmptyState icon={Inbox} title={t('dashboard.loadError')}>
            <p className="text-sm">{t('dashboard.loadErrorBody')}</p>
            <button type="button" onClick={p.onRetry}
              className="mt-2 min-h-12 rounded-2xl bg-brand-700 px-5 font-bold text-white hover:bg-brand-600">
              {t('common.retry')}
            </button>
          </EmptyState>
        ) : p.items.length === 0 ? (
          p.pinned.length ? null : filtered ? (
            <EmptyState icon={Search} title={t('dashboard.noMatch')}>
              <button type="button" onClick={() => { p.onSearch(''); p.onUrgency('all'); p.onCategory('all') }}
                className="mt-1 min-h-12 rounded-2xl border border-slate-200 bg-white px-4 font-bold text-ink">
                {t('dashboard.clearFilters')}
              </button>
            </EmptyState>
          ) : (
            <EmptyState icon={TABS.find((x) => x.tab === p.tab)?.icon ?? Inbox} title={t(EMPTY[p.tab].title)}>
              <p className="text-sm">{t(EMPTY[p.tab].body)}</p>
            </EmptyState>
          )
        ) : (
          <ul className="space-y-3">
            {p.items.map((a) => <li key={a.assignment_id}>{card(a)}</li>)}
          </ul>
        )}
      </div>
    </div>
  )
}

function Chip({ active, onClick, label, icon: Icon, dot, color, count }: {
  active: boolean; onClick: () => void; label: string; icon?: LucideIcon; dot?: string; color: string; count?: number
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      title={label}
      className={clsx(
        'inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border-2 px-3 text-sm font-bold transition',
        active ? 'text-white' : 'bg-white text-slate-700 hover:bg-slate-50',
      )}
      style={active ? { background: color, borderColor: color } : { borderColor: `${color}40` }}
    >
      {Icon && <Icon className="size-4" style={active ? undefined : { color }} aria-hidden />}
      {dot && !Icon && <span aria-hidden className="size-2.5 rounded-full" style={{ background: active ? '#fff' : dot }} />}
      <span>{label}</span>
      {typeof count === 'number' && count > 0 && (
        <span className={clsx('font-latin rounded-full px-1.5 text-xs', active ? 'bg-white/25' : 'bg-slate-100')}>{count}</span>
      )}
    </button>
  )
}
