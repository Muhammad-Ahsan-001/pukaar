// Attribute chips (docs/CONTRACT-PUKAAR.md §2.5, §6.3). Owner: W5. One chip renderer for report_attributes rows
// (AttrView[]) and the legacy AttributeMap (clusters.attributes / map_pins.attributes, which the DB trigger fills with
// value_ts / new_info too). Derived times (safe_until, pickup_until, needed_by_at) show the PKT clock plus a live
// countdown and replace their frozen relative source ("6 ghante") — AUDIT T4. "New info" rows get a highlight.
import clsx from 'clsx'
import { memo } from 'react'
import { attributeIcon, type AttributeMap } from '../../lib/attributes'
import type { AttrView } from '../../lib/contract'
import { useI18n } from '../../lib/i18n'
import { fmtCountdown, fmtPk } from '../../lib/time'
import { isolateLtr, useTicker } from '../food/time'

export interface ChipItem {
  key: string
  label_en: string
  label_ur: string
  value_en: string
  value_ur: string
  icon: string
  severity: 'info' | 'warn' | 'danger'
  value_ts: string | null
  isNew: boolean
  at: string | null
}

const SEV = {
  danger: 'bg-red-50 text-red-800 ring-red-200',
  warn: 'bg-amber-50 text-amber-900 ring-amber-200',
  info: 'bg-slate-50 text-slate-800 ring-slate-200',
} as const

const UNITS: Record<string, { en: string; ur: string }> = {
  persons: { en: 'people', ur: 'افراد' },
  households: { en: 'households', ur: 'گھر' },
  units: { en: 'units', ur: 'بوتلیں' },
  packs: { en: 'packs', ur: 'پیک' },
  hours: { en: 'h', ur: 'گھنٹے' },
  minutes: { en: 'min', ur: 'منٹ' },
  rs: { en: 'Rs', ur: 'روپے' },
}
const WORDS: Record<string, { en: string; ur: string }> = {
  yes: { en: 'Yes', ur: 'ہاں' },
  no: { en: 'No', ur: 'نہیں' },
  unknown: { en: 'Not known', ur: 'معلوم نہیں' },
  veg: { en: 'Veg', ur: 'سبزی' },
  non_veg: { en: 'Non-veg', ur: 'گوشت' },
}
/** derived key -> the relative / raw source it replaces */
const DERIVED_HIDES: Record<string, string> = { safe_until: 'safe_for', pickup_until: 'pickup_window', needed_by_at: 'needed_by' }
const ORDER = ['user_urgency', 'people_trapped', 'injured_count', 'conscious', 'heavy_bleeding', 'breathing', 'servings', 'safe_until', 'pickup_until', 'food_type']
const SEV_RANK = { danger: 0, warn: 1, info: 2 } as const
const isNum = (v: string) => /^\s*-?\d+(?:[.,]\d+)?\s*$/.test(v)

function fromView(a: AttrView): ChipItem {
  const word = WORDS[a.value.trim().toLowerCase()]
  const unit = a.unit ? UNITS[a.unit] : undefined
  const num = isNum(a.value)
  return {
    key: a.key,
    label_en: a.label_en,
    label_ur: a.label_ur,
    value_en: word ? word.en : num && unit ? `${a.value.trim()} ${unit.en}` : a.value,
    value_ur: a.value_ur || (word ? word.ur : num && unit ? `${a.value.trim()} ${unit.ur}` : a.value),
    icon: a.icon,
    severity: a.severity ?? 'info',
    value_ts: a.value_ts,
    isNew: Boolean(a.is_new_info),
    at: a.created_at,
  }
}

function fromMap(map: AttributeMap): ChipItem[] {
  return Object.values(map).filter((a) => a && a.key && (a.value_en || a.value_ur)).map((a) => {
    const loose = a as unknown as { value_ts?: string | null; new_info?: boolean; at?: string | null; unit?: string | null }
    const en = String(a.value_en ?? '')
    const ur = String(a.value_ur ?? en)
    const word = WORDS[en.trim().toLowerCase()]
    const unit = loose.unit ? UNITS[loose.unit] : undefined
    // the DB trigger stores value_en as '<value> <unit>' ('80 persons'): show the friendly unit ('80 people')
    const rawUnit = loose.unit ? ` ${loose.unit}` : ''
    const bare = rawUnit && en.endsWith(rawUnit) ? en.slice(0, -rawUnit.length) : en
    return {
      key: a.key,
      label_en: a.label_en,
      label_ur: a.label_ur,
      value_en: word ? word.en : isNum(bare) && unit ? `${bare.trim()} ${unit.en}` : en,
      value_ur: word && ur.trim().toLowerCase() === en.trim().toLowerCase() ? word.ur : isNum(ur) && unit ? `${ur.trim()} ${unit.ur}` : ur,
      icon: a.icon,
      severity: a.severity ?? 'info',
      value_ts: loose.value_ts ?? null,
      isNew: Boolean(loose.new_info),
      at: loose.at ?? null,
    }
  })
}

/** Normalised, de-duplicated, sorted chip list (exported for hosts that need the count). */
export function chipItems(attributes: AttrView[] | AttributeMap | null | undefined): ChipItem[] {
  if (!attributes) return []
  const list = Array.isArray(attributes) ? attributes.map(fromView) : fromMap(attributes)
  const byKey = new Map<string, ChipItem>()
  for (const c of list) {
    const cur = byKey.get(c.key)
    if (!cur || (c.at ?? '') >= (cur.at ?? '')) byKey.set(c.key, c)
  }
  for (const [derived, source] of Object.entries(DERIVED_HIDES)) {
    if (byKey.get(derived)?.value_ts) byKey.delete(source)
  }
  const rank = (k: string) => { const i = ORDER.indexOf(k); return i < 0 ? ORDER.length : i }
  return [...byKey.values()].sort((a, b) =>
    (a.key === 'user_urgency' ? -1 : 0) - (b.key === 'user_urgency' ? -1 : 0) ||
    SEV_RANK[a.severity] - SEV_RANK[b.severity] || rank(a.key) - rank(b.key) || (a.at ?? '').localeCompare(b.at ?? ''))
}

export const AttrChips = memo(function AttrChips({ attributes, compact, max, highlightNewSince, className }: {
  attributes: AttrView[] | AttributeMap | null | undefined
  compact?: boolean
  max?: number
  highlightNewSince?: string | null
  className?: string
}) {
  const list = chipItems(attributes)
  const hasTs = list.some((c) => c.value_ts)
  const now = useTicker(30_000, hasTs)
  const { lang, t } = useI18n()
  if (!list.length) return null
  const shown = typeof max === 'number' ? list.slice(0, max) : list
  return (
    <div className={clsx('flex flex-wrap gap-1.5', className)}>
      {shown.map((a) => {
        const Icon = attributeIcon(a.icon)
        const label = lang === 'ur' ? a.label_ur || a.label_en : a.label_en || a.label_ur
        let value = lang === 'ur' ? a.value_ur || a.value_en : a.value_en || a.value_ur
        let sev = a.severity
        if (a.value_ts) {
          const left = Date.parse(a.value_ts) - now
          const clock = isolateLtr(fmtPk(a.value_ts, lang))
          value = left > 0 ? `${clock} · ${fmtCountdown(left, lang)}` : `${clock} · ${t('report.expired')}`
          if (left <= 0) sev = 'warn'
        }
        const fresh = a.isNew && (!highlightNewSince || (a.at ?? '') > highlightNewSince)
        return (
          <span
            key={a.key}
            title={`${label}: ${value}`}
            className={clsx('inline-flex max-w-full items-center gap-1 rounded-full ring-1', SEV[sev] ?? SEV.info,
              compact ? 'px-2 py-0.5 text-xs' : 'px-2.5 py-1 text-sm',
              fresh && 'ring-2 ring-brand-500 motion-safe:animate-pulse')}
          >
            <Icon className={clsx('shrink-0', compact ? 'size-3.5' : 'size-4')} />
            {!compact && <span className="opacity-70">{label}:</span>}
            <span className="truncate font-semibold" dir="auto">{value}</span>
            {fresh && !compact && <span className="ms-0.5 rounded-full bg-brand-600 px-1.5 text-[11px] font-bold text-white">{t('report.newInfo')}</span>}
          </span>
        )
      })}
      {typeof max === 'number' && list.length > max && (
        <span className="inline-flex items-center rounded-full bg-slate-100 px-2 text-xs font-semibold text-slate-600">+{list.length - max}</span>
      )}
    </div>
  )
})
