// Mil Gayi UI helpers (owner W9): reply status look, number formats, OSM directions, friendly error keys.
import { ArrowLeftRight, CheckCircle2, Clock, XCircle, type LucideIcon } from 'lucide-react'
import { ApiError } from '../../lib/api'
import type { CatalogItem, MedicineRequestView, PharmacyReplyView } from '../../lib/contract'
import { MediaUploadError } from '../../lib/media'

export type ReplyStatus = PharmacyReplyView['status']
export type RequestStatus = MedicineRequestView['status']

/** Reply look: green = has it (good news), amber = other brand, slate = waiting / no. Never red (not an emergency). */
export const REPLY_META: Record<ReplyStatus, { key: string; icon: LucideIcon; text: string; bg: string; ring: string; pin: string }> = {
  available: { key: 'milgayi.rAvailable', icon: CheckCircle2, text: 'text-safe', bg: 'bg-safe-soft', ring: 'ring-safe/40', pin: 'mg-pin-available' },
  alternative: { key: 'milgayi.rAlternative', icon: ArrowLeftRight, text: 'text-amber-700', bg: 'bg-amber-50', ring: 'ring-amber-300', pin: 'mg-pin-alternative' },
  pending: { key: 'milgayi.rPending', icon: Clock, text: 'text-slate-600', bg: 'bg-slate-50', ring: 'ring-slate-200', pin: 'mg-pin-pending' },
  unavailable: { key: 'milgayi.rUnavailable', icon: XCircle, text: 'text-slate-400', bg: 'bg-white', ring: 'ring-slate-200', pin: 'mg-pin-unavailable' },
}

export const STATUS_KEY: Record<RequestStatus, string> = {
  open: 'milgayi.stOpen',
  widened: 'milgayi.stWidened',
  reserved: 'milgayi.stReserved',
  fulfilled: 'milgayi.stFulfilled',
  no_stock: 'milgayi.stNoStock',
  cancelled: 'milgayi.stCancelled',
  expired: 'milgayi.stExpired',
}

export const ACTIVE_STATUSES: RequestStatus[] = ['open', 'widened', 'no_stock']

/** '1.2' (km, one decimal) */
export function kmText(m: number | null | undefined): string {
  if (m == null || !Number.isFinite(m)) return '–'
  const v = m < 10000 ? Math.round(m / 100) / 10 : Math.round(m / 1000)
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/** 'Augmentin 625 · 625 mg · tablet' style line for a catalogue item */
export function itemLine(i: CatalogItem | null | undefined): string {
  if (!i) return ''
  return [i.salt, i.strength].filter(Boolean).join(' ')
}

export function medicineTitle(r: { medicine_name: string; strength: string | null; matched?: CatalogItem | null }): string {
  const name = r.medicine_name
  if (!r.strength) return name
  // the catalogue brand often already carries the strength ("Augmentin 625", "Augmentin 1g")
  const num = /\d+(?:\.\d+)?/.exec(r.strength)?.[0]
  if (num && new RegExp(`(^|[^0-9.])${num.replace('.', '[.]')}([^0-9.]|$)`).test(name)) return name
  return `${name} ${r.strength}`
}

/** Bidi-isolate a Latin value (pharmacy name, brand) inside Urdu copy: FSI … PDI, so "(Demo)" never jumps sides. */
export function iso(s: string | null | undefined): string {
  return `⁨${s ?? ''}⁩`
}

/** 'Calamox 625' / 'Panadol 500 mg' for a catalogue item. */
export function itemName(i: CatalogItem): string {
  return medicineTitle({ medicine_name: i.brand, strength: i.strength })
}

/** OpenStreetMap directions (no Google). */
export function osmDirections(from: { lat: number; lng: number } | null, to: { lat: number; lng: number }): string {
  if (!from) return `https://www.openstreetmap.org/?mlat=${to.lat.toFixed(5)}&mlon=${to.lng.toFixed(5)}#map=17/${to.lat.toFixed(5)}/${to.lng.toFixed(5)}`
  return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${from.lat.toFixed(5)}%2C${from.lng.toFixed(5)}%3B${to.lat.toFixed(5)}%2C${to.lng.toFixed(5)}`
}

/** i18n key for a failure, in calm words. Quota and other AI failures both say "type the name" (typing needs no AI). */
export function errorKey(e: unknown): string {
  if (e instanceof MediaUploadError) return e.code === 'network' ? 'milgayi.errNetwork' : 'milgayi.errUpload'
  if (e instanceof ApiError) {
    if (e.code === 'no_medicine') return 'milgayi.errNoMedicine'
    if (e.code === 'ai_unavailable' || e.code === 'ai_quota') return 'milgayi.errAi'
    if (e.code === 'rate_limited' || e.status === 429) return 'milgayi.errRate'
    if (e.code === 'different_salt') return 'milgayi.errDifferentSalt'
    if (e.code === 'already_reserved') return 'milgayi.errAlreadyReserved'
    if (e.code === 'conflict' || e.status === 409) return 'milgayi.errChanged'
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'milgayi.errNetwork'
  return 'milgayi.errGeneric'
}

const FORM_UR: Record<string, string> = {
  tablet: 'گولی', capsule: 'کیپسول', syrup: 'شربت', injection: 'ٹیکہ', inhaler: 'انہیلر', drops: 'قطرے', cream: 'کریم', other: 'دیگر',
}
const FORM_EN: Record<string, string> = {
  tablet: 'tablet', capsule: 'capsule', syrup: 'syrup', injection: 'injection', inhaler: 'inhaler', drops: 'drops', cream: 'cream', other: 'other',
}

/** Medicine form in everyday words ('goli' in Urdu). */
export function formLabel(f: string | null | undefined, lang: 'ur' | 'en'): string {
  if (!f) return ''
  return (lang === 'ur' ? FORM_UR[f] : FORM_EN[f]) ?? f
}

/** m:ss for short countdowns (the 3-minute widen timer). */
export function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
