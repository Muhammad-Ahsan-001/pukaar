import { ATTRIBUTE_KEYS } from '../contract'
import type { Namespace } from './index'

// 'cat' namespace (owner W10, startup) — keys used as t('cat.<key>'). Keep en and ur in sync.
// Keys (docs/CONTRACT-PUKAAR.md §6.5):
//   cat.<playbook>          name           e.g. t('cat.accident')  → "Accident" / "حادثہ"
//   cat.<playbook>_tile     short tile label for the Hamdard home quick tiles (≤ 2 words, spoken style)
//   cat.<playbook>_hint     one short line under a tile / in a picker
//   cat.mod_hamdard, cat.mod_command (+ _tile, _hint)   modules that are not playbooks
//   cat.urgency_<low|medium|high|critical>
//   cat.slot_<key>          label of every slot / attribute key of §5.4 (mirrors ATTRIBUTE_KEYS in contract.ts)
// Playbooks: hazard fire flood water food health safety accident other blood medicine sos.
const baseEn = {
  fire: 'Fire',
  fire_tile: 'Fire',
  fire_hint: 'Fire, smoke or a gas leak',
  accident: 'Accident',
  accident_tile: 'Accident',
  accident_hint: 'Road accident, someone injured',
  hazard: 'Hazard',
  hazard_tile: 'Danger',
  hazard_hint: 'Open manhole, live wire, broken road',
  flood: 'Flood',
  flood_tile: 'Flood',
  flood_hint: 'Water in streets or homes',
  water: 'Water',
  water_tile: 'Water',
  water_hint: 'No water, dirty water, burst pipe',
  food: 'Food',
  food_tile: 'Extra food',
  food_hint: 'Leftover food to share with people in need',
  health: 'Health',
  health_tile: 'Health',
  health_hint: 'Someone is sick or hurt',
  safety: 'Safety',
  safety_tile: 'Crime / harassment',
  safety_hint: 'Theft, fight, harassment, feeling unsafe',
  other: 'Other',
  other_tile: 'Something else',
  other_hint: 'Any other problem in your area',
  blood: 'Qatra (blood)',
  blood_tile: 'Blood',
  blood_hint: 'Find blood donors near a hospital',
  medicine: 'Mil Gayi (medicine)',
  medicine_tile: 'Medicine',
  medicine_hint: 'Find a medicine at pharmacies near you',
  sos: 'SOS',
  sos_tile: 'SOS',
  sos_hint: 'In danger right now — alert police silently',
  mod_hamdard: 'Hamdard',
  mod_hamdard_tile: 'Talk to Hamdard',
  mod_hamdard_hint: 'Just say what happened, in your own words',
  mod_command: 'Command Centre',
  mod_command_tile: 'Command Centre',
  mod_command_hint: 'Every incident, alert and responder in one view',
  urgency_low: 'Low',
  urgency_medium: 'Medium',
  urgency_high: 'High',
  urgency_critical: 'Critical',
}

const baseUr: Record<keyof typeof baseEn, string> = {
  fire: 'آگ',
  fire_tile: 'آگ',
  fire_hint: 'آگ، دھواں یا گیس لیک',
  accident: 'حادثہ',
  accident_tile: 'حادثہ',
  accident_hint: 'سڑک کا حادثہ، کوئی زخمی',
  hazard: 'خطرہ',
  hazard_tile: 'خطرہ',
  hazard_hint: 'کھلا مین ہول، ننگی تار، ٹوٹی سڑک',
  flood: 'سیلاب',
  flood_tile: 'سیلاب',
  flood_hint: 'گلیوں یا گھروں میں پانی',
  water: 'پانی',
  water_tile: 'پانی',
  water_hint: 'پانی نہیں، گندا پانی، پائپ پھٹ گیا',
  food: 'کھانا',
  food_tile: 'بچا ہوا کھانا',
  food_hint: 'اضافی کھانا ضرورت مندوں تک پہنچائیں',
  health: 'صحت',
  health_tile: 'صحت',
  health_hint: 'کوئی بیمار یا زخمی ہے',
  safety: 'حفاظت',
  safety_tile: 'جرم / ہراسانی',
  safety_hint: 'چوری، لڑائی، ہراسانی، غیر محفوظ محسوس کرنا',
  other: 'دیگر',
  other_tile: 'کچھ اور',
  other_hint: 'علاقے کا کوئی اور مسئلہ',
  blood: 'قطرہ (خون)',
  blood_tile: 'خون',
  blood_hint: 'ہسپتال کے قریب خون دینے والے ڈھونڈیں',
  medicine: 'مل گئی (دوا)',
  medicine_tile: 'دوا',
  medicine_hint: 'قریبی فارمیسی میں دوا ڈھونڈیں',
  sos: 'ایس او ایس',
  sos_tile: 'ایس او ایس',
  sos_hint: 'ابھی خطرے میں ہیں؟ خاموشی سے پولیس کو اطلاع',
  mod_hamdard: 'ہمدرد',
  mod_hamdard_tile: 'ہمدرد سے بات کریں',
  mod_hamdard_hint: 'بس بتائیں کیا ہوا، اپنے الفاظ میں',
  mod_command: 'کمانڈ سینٹر',
  mod_command_tile: 'کمانڈ سینٹر',
  mod_command_hint: 'ہر واقعہ، الرٹ اور ادارہ ایک جگہ',
  urgency_low: 'کم',
  urgency_medium: 'درمیانہ',
  urgency_high: 'زیادہ',
  urgency_critical: 'انتہائی',
}

const en: Record<string, string> = { ...baseEn, ...slotLabels('en') }
const ur: Record<string, string> = { ...baseUr, ...slotLabels('ur') }

/** cat.slot_<key> for every standard attribute key (labels live once, in contract.ts ATTRIBUTE_KEYS). */
function slotLabels(lang: 'en' | 'ur'): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, spec] of Object.entries(ATTRIBUTE_KEYS)) out[`slot_${key}`] = lang === 'en' ? spec.label_en : spec.label_ur
  return out
}

export default { en, ur } satisfies Namespace
