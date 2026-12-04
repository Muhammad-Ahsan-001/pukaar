// Category + module colours and icons (docs/CONTRACT-PUKAAR.md §6.3, §6.6). Owner: W10.
// The single source of truth: pins, chips, cards, tiles and dashboards take colour/icon from here, never raw hex.
// Palette rules (spec §10): red only for emergencies (fire, accident, SOS); green is reserved for "resolved / safe"
// (STATUS_META), so food uses lime; the brand accent (#D9622B) belongs to Hamdard only; every colour keeps white
// icons readable (≥ 3:1) and every `soft` tint is a light background for chips.
import {
  CarFront, CircleHelp, Droplet, Droplets, Flame, HeartPulse, MessageCircleHeart, Pill, RadioTower, ShieldAlert, Siren,
  TriangleAlert, Utensils, Waves, type LucideIcon,
} from 'lucide-react'
import type { Category, PlaybookKey, Urgency } from './types'

export interface CategoryMeta {
  color: string      // pin fill / icon tile
  soft: string       // light background (chips, tiles)
  icon: LucideIcon
  en: string
  ur: string
}

/** Single source of truth for category colour + icon. Never hard-code these elsewhere. */
export const CATEGORY_META: Record<Category, CategoryMeta> = {
  fire:     { color: '#DC2626', soft: '#FEE2E2', icon: Flame,         en: 'Fire',     ur: 'آگ' },
  accident: { color: '#B91C1C', soft: '#FEE2E2', icon: CarFront,      en: 'Accident', ur: 'حادثہ' },
  hazard:   { color: '#D97706', soft: '#FEF3C7', icon: TriangleAlert, en: 'Hazard',   ur: 'خطرہ' },
  flood:    { color: '#2563EB', soft: '#DBEAFE', icon: Waves,         en: 'Flood',    ur: 'سیلاب' },
  water:    { color: '#0891B2', soft: '#CFFAFE', icon: Droplets,      en: 'Water',    ur: 'پانی' },
  food:     { color: '#65A30D', soft: '#ECFCCB', icon: Utensils,      en: 'Food',     ur: 'کھانا' },
  health:   { color: '#DB2777', soft: '#FCE7F3', icon: HeartPulse,    en: 'Health',   ur: 'صحت' },
  safety:   { color: '#7C3AED', soft: '#EDE9FE', icon: ShieldAlert,   en: 'Safety',   ur: 'حفاظت' },
  other:    { color: '#64748B', soft: '#F1F5F9', icon: CircleHelp,    en: 'Other',    ur: 'دیگر' },
}

export type ModuleKey = 'sos' | 'blood' | 'medicine' | 'hamdard' | 'command'

/** Modules that are not report categories. */
export const MODULE_META: Record<ModuleKey, CategoryMeta> = {
  sos:      { color: '#DC2626', soft: '#FEE2E2', icon: Siren,              en: 'SOS',                 ur: 'ایس او ایس' },
  blood:    { color: '#BE123C', soft: '#FFE4E6', icon: Droplet,            en: 'Qatra (blood)',       ur: 'قطرہ (خون)' },
  medicine: { color: '#0D9488', soft: '#CCFBF1', icon: Pill,               en: 'Mil Gayi (medicine)', ur: 'مل گئی (دوا)' },
  hamdard:  { color: '#D9622B', soft: '#FDEBDD', icon: MessageCircleHeart, en: 'Hamdard',             ur: 'ہمدرد' },
  command:  { color: '#4F46E5', soft: '#E0E7FF', icon: RadioTower,         en: 'Command Centre',      ur: 'کمانڈ سینٹر' },
}

/** Colour + icon for any Hamdard playbook key (the 9 categories plus blood, medicine, sos). */
export const PLAYBOOK_META: Record<PlaybookKey, CategoryMeta> = {
  ...CATEGORY_META,
  blood: MODULE_META.blood,
  medicine: MODULE_META.medicine,
  sos: MODULE_META.sos,
}

/** Safe lookup: unknown / legacy values fall back to "other". */
export function categoryMeta(key: string | null | undefined): CategoryMeta {
  // own keys only: a stray value such as "constructor" must not resolve to an Object.prototype member
  return key && Object.prototype.hasOwnProperty.call(PLAYBOOK_META, key)
    ? (PLAYBOOK_META as Record<string, CategoryMeta>)[key]
    : CATEGORY_META.other
}

/** Emergencies (dispatch-first families): the only categories that may use red. */
export const EMERGENCY_CATEGORIES: ReadonlySet<PlaybookKey> = new Set<PlaybookKey>(['fire', 'accident', 'sos'])

export const URGENCY_META: Record<Urgency, { color: string; en: string; ur: string; rank: number }> = {
  low:      { color: '#64748B', en: 'Low',      ur: 'کم',       rank: 0 },
  medium:   { color: '#CA8A04', en: 'Medium',   ur: 'درمیانہ',  rank: 1 },
  high:     { color: '#EA580C', en: 'High',     ur: 'زیادہ',    rank: 2 },
  critical: { color: '#DC2626', en: 'Critical', ur: 'انتہائی',  rank: 3 },
}
