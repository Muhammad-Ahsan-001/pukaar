// Hamdard playbook questions + quick replies (docs/CONTRACT-PUKAAR.md §2.4, §5.4). Owner: W4.
// The slot ORDER and the required / extras split live in contract.ts PLAYBOOKS (shared with the client); this file
// adds what Hamdard says: one short question per slot in Urdu script, English and Roman Urdu, plus tap-able answers.
// Rules (code, not AI): at most 3 questions, one at a time, only missing required slots (critical: then extras).
import {
  ATTRIBUTE_KEYS,
  PLAYBOOKS,
  type PlaybookKey,
  type QuickReplyChip,
  type SlotSpec,
  UNKNOWN_VALUE,
} from '../contract.ts'

export interface Question { ur: string; en: string; roman: string }

/** Per-slot question. A playbook-specific override wins over the generic one (e.g. `health.conscious`). */
const QUESTIONS: Record<string, Question> = {
  location: { ur: 'یہ کہاں ہے؟ جگہ کا نام بتائیں۔', en: 'Where is it? Please tell me the place.', roman: 'Yeh kahan hai? Jagah ka naam batayein.' },
  // food
  food_type: { ur: 'کون سا کھانا ہے؟', en: 'What kind of food is it?', roman: 'Kaunsa khana hai?' },
  servings: { ur: 'کتنے لوگوں کا ہو گا؟', en: 'About how many people can it feed?', roman: 'Kitne logon ka hoga?' },
  safe_for: { ur: 'یہ کب تک ٹھیک رہے گا؟', en: 'How long will it stay fresh?', roman: 'Kab tak theek rahega?' },
  pickup_window: { ur: 'کب تک اٹھایا جا سکتا ہے؟', en: 'Until when can it be picked up?', roman: 'Kab tak utha sakte hain?' },
  needs_refrigeration: { ur: 'کیا اسے فریج میں رکھنا ضروری ہے؟', en: 'Does it need a fridge?', roman: 'Kya isay fridge mein rakhna zaroori hai?' },
  veg: { ur: 'کیا اس میں گوشت ہے؟', en: 'Does it contain meat?', roman: 'Kya is mein gosht hai?' },
  // fire
  people_trapped: { ur: 'کیا کوئی اندر پھنسا ہوا ہے؟', en: 'Is anyone trapped inside?', roman: 'Kya koi andar phansa hua hai?' },
  spreading: { ur: 'کیا آگ پھیل رہی ہے؟', en: 'Is the fire spreading?', roman: 'Kya aag phail rahi hai?' },
  building_type: { ur: 'یہ کیسی عمارت ہے؟ گھر، دکان یا فیکٹری؟', en: 'What kind of building — house, shop or factory?', roman: 'Yeh kaisi imarat hai? Ghar, dukaan ya factory?' },
  floor: { ur: 'آگ کس منزل پر ہے؟', en: 'Which floor is the fire on?', roman: 'Aag kis manzil par hai?' },
  gas_cylinders: { ur: 'کیا قریب گیس سلنڈر ہیں؟', en: 'Are there gas cylinders nearby?', roman: 'Kya qareeb gas cylinder hain?' },
  // accident
  injured_count: { ur: 'کتنے لوگ زخمی ہیں؟', en: 'How many people are hurt?', roman: 'Kitne log zakhmi hain?' },
  conscious: { ur: 'کیا زخمی ہوش میں ہیں؟', en: 'Are the injured conscious?', roman: 'Kya zakhmi hosh mein hain?' },
  heavy_bleeding: { ur: 'کیا کسی کا زیادہ خون بہہ رہا ہے؟', en: 'Is anyone bleeding heavily?', roman: 'Kya kisi ka zyada khoon beh raha hai?' },
  vehicles_count: { ur: 'کتنی گاڑیاں ہیں؟', en: 'How many vehicles are involved?', roman: 'Kitni gaariyan hain?' },
  road_blocked: { ur: 'کیا راستہ بند ہے؟', en: 'Is the road blocked?', roman: 'Kya rasta band hai?' },
  // hazard
  hazard_type: { ur: 'کس قسم کا خطرہ ہے؟', en: 'What kind of hazard is it?', roman: 'Kis qisam ka khatra hai?' },
  risk_children: { ur: 'کیا بچوں کو خطرہ ہے؟', en: 'Is it a risk to children?', roman: 'Kya bachon ko khatra hai?' },
  risk_traffic: { ur: 'کیا ٹریفک کو خطرہ ہے؟', en: 'Is it a risk to traffic?', roman: 'Kya traffic ko khatra hai?' },
  // safety
  happening_now: { ur: 'کیا یہ ابھی ہو رہا ہے؟', en: 'Is it happening right now?', roman: 'Kya yeh abhi ho raha hai?' },
  safe_to_talk: { ur: 'کیا آپ محفوظ طریقے سے بات کر سکتے ہیں؟', en: 'Can you talk safely?', roman: 'Kya aap mehfooz tareeqay se baat kar sakte hain?' },
  weapon: { ur: 'کیا کسی کے پاس ہتھیار ہے؟', en: 'Does anyone have a weapon?', roman: 'Kya kisi ke paas hathiyar hai?' },
  suspect_present: { ur: 'کیا وہ شخص ابھی وہیں ہے؟', en: 'Is the person still there?', roman: 'Kya woh shakhs abhi wahin hai?' },
  // water
  issue_type: { ur: 'پانی کا کیا مسئلہ ہے؟ بند ہے، گندا ہے یا پائپ پھٹا ہے؟', en: 'What is the water problem — no supply, dirty water or a burst pipe?', roman: 'Pani ka kya masla hai? Band hai, ganda hai ya pipe phata hai?' },
  households_affected: { ur: 'کتنے گھر متاثر ہیں؟', en: 'How many households are affected?', roman: 'Kitne ghar mutasir hain?' },
  since_when: { ur: 'یہ کب سے ہے؟', en: 'Since when?', roman: 'Yeh kab se hai?' },
  // health
  what_happening: { ur: 'کیا ہوا ہے؟ مختصر بتائیں۔', en: 'What is happening? Tell me briefly.', roman: 'Kya hua hai? Mukhtasar batayein.' },
  people_affected: { ur: 'کتنے لوگ متاثر ہیں؟', en: 'How many people are affected?', roman: 'Kitne log mutasir hain?' },
  breathing: { ur: 'کیا وہ سانس لے رہے ہیں؟', en: 'Are they breathing?', roman: 'Kya woh saans le rahe hain?' },
  symptoms_pattern: { ur: 'کیا علامات ہیں؟', en: 'What are the symptoms?', roman: 'Kya alamaat hain?' },
  // flood
  water_depth: { ur: 'پانی کتنا گہرا ہے؟ گھٹنوں تک یا کمر تک؟', en: 'How deep is the water — knee or waist deep?', roman: 'Pani kitna gehra hai? Ghutnon tak ya kamar tak?' },
  people_stranded: { ur: 'کیا کوئی پانی میں پھنسا ہوا ہے؟', en: 'Is anyone stranded in the water?', roman: 'Kya koi pani mein phansa hua hai?' },
  water_rising: { ur: 'کیا پانی بڑھ رہا ہے؟', en: 'Is the water rising?', roman: 'Kya pani barh raha hai?' },
  houses_flooded: { ur: 'کتنے گھروں میں پانی ہے؟', en: 'How many houses are flooded?', roman: 'Kitne gharon mein pani hai?' },
  // blood (Qatra)
  blood_group: { ur: 'کون سا بلڈ گروپ چاہیے؟', en: 'Which blood group is needed?', roman: 'Kaunsa blood group chahiye?' },
  units: { ur: 'کتنی بوتلیں چاہییں؟', en: 'How many units (bottles)?', roman: 'Kitni botlein chahiye?' },
  hospital: { ur: 'کس ہسپتال میں؟', en: 'Which hospital?', roman: 'Kis hospital mein?' },
  needed_by: { ur: 'کب تک چاہیے؟', en: 'By when is it needed?', roman: 'Kab tak chahiye?' },
  // medicine (Mil Gayi)
  medicine_name: { ur: 'کون سی دوا چاہیے؟', en: 'Which medicine do you need?', roman: 'Kaunsi dawa chahiye?' },
  strength: { ur: 'کتنی طاقت کی؟ مثلاً 500 ملی گرام۔', en: 'What strength, for example 500 mg?', roman: 'Kitni taqat ki? Maslan 500 mg.' },
  quantity: { ur: 'کتنے پیکٹ چاہییں؟', en: 'How many packs?', roman: 'Kitne packet chahiye?' },
}

const OVERRIDES: Record<string, Question> = {
  'health.conscious': { ur: 'کیا مریض ہوش میں ہے؟', en: 'Is the patient conscious?', roman: 'Kya mareez hosh mein hai?' },
  'health.heavy_bleeding': { ur: 'کیا زیادہ خون بہہ رہا ہے؟', en: 'Is there heavy bleeding?', roman: 'Kya zyada khoon beh raha hai?' },
  'food.location': { ur: 'کھانا کہاں ہے؟ جگہ کا نام بتائیں۔', en: 'Where is the food? Please tell me the place.', roman: 'Khana kahan hai? Jagah ka naam batayein.' },
}

/** "What happened?" when no category is known yet. */
export const ASK_CATEGORY: Question = {
  ur: 'بتائیں، کیا ہوا ہے؟',
  en: 'Please tell me, what has happened?',
  roman: 'Batayein, kya hua hai?',
}

export function questionFor(key: string, category: PlaybookKey | null): Question {
  return (category && OVERRIDES[`${category}.${key}`]) || QUESTIONS[key] || {
    ur: `${ATTRIBUTE_KEYS[key]?.label_ur ?? key} بتائیں؟`,
    en: `Could you tell me the ${(ATTRIBUTE_KEYS[key]?.label_en ?? key).toLowerCase()}?`,
    roman: `${ATTRIBUTE_KEYS[key]?.label_en ?? key} batayein?`,
  }
}

// ---------------------------------------------------------------- quick replies

const chip = (key: string, value: string, label_en: string, label_ur: string, icon?: string): QuickReplyChip =>
  icon ? { key, value, label_en, label_ur, icon } : { key, value, label_en, label_ur }

function yesNo(key: string): QuickReplyChip[] {
  return [
    chip(key, 'yes', 'Yes', 'ہاں', 'check'),
    chip(key, 'no', 'No', 'نہیں', 'x'),
    chip(key, UNKNOWN_VALUE, "Don't know", 'پتا نہیں', 'help-circle'),
  ]
}

function numbers(key: string, values: number[], unitEn: string, unitUr: string): QuickReplyChip[] {
  return [
    ...values.map((n) => chip(key, String(n), `${n} ${unitEn}`.trim(), `${n} ${unitUr}`.trim())),
    chip(key, UNKNOWN_VALUE, "Don't know", 'پتا نہیں', 'help-circle'),
  ]
}

const SPECIAL_CHIPS: Record<string, QuickReplyChip[]> = {
  servings: numbers('servings', [20, 50, 100], 'people', 'لوگ'),
  safe_for: [
    chip('safe_for', '2 ghante', '2 hours', '2 گھنٹے', 'clock'),
    chip('safe_for', '4 ghante', '4 hours', '4 گھنٹے', 'clock'),
    chip('safe_for', '6 ghante', '6 hours', '6 گھنٹے', 'clock'),
    chip('safe_for', UNKNOWN_VALUE, "Don't know", 'پتا نہیں', 'help-circle'),
  ],
  food_type: [
    chip('food_type', 'cooked food', 'Cooked food', 'پکا ہوا کھانا', 'utensils'),
    chip('food_type', 'biryani', 'Biryani', 'بریانی', 'utensils'),
    chip('food_type', 'bread and curry', 'Roti & curry', 'روٹی سالن', 'utensils'),
    chip('food_type', 'packed food', 'Packed food', 'پیک کھانا', 'utensils'),
  ],
  people_trapped: [
    chip('people_trapped', 'yes', 'Yes', 'ہاں', 'users'),
    chip('people_trapped', 'no', 'No one', 'کوئی نہیں', 'x'),
    chip('people_trapped', UNKNOWN_VALUE, "Don't know", 'پتا نہیں', 'help-circle'),
  ],
  injured_count: numbers('injured_count', [1, 2, 3], '', ''),
  vehicles_count: numbers('vehicles_count', [1, 2, 3], '', ''),
  people_affected: numbers('people_affected', [1, 2, 5], '', ''),
  households_affected: numbers('households_affected', [1, 5, 20], '', ''),
  units: numbers('units', [1, 2, 3], '', ''),
  quantity: numbers('quantity', [1, 2, 3], '', ''),
  building_type: [
    chip('building_type', 'house', 'House', 'گھر'),
    chip('building_type', 'shop', 'Shop', 'دکان'),
    chip('building_type', 'factory', 'Factory', 'فیکٹری'),
    chip('building_type', UNKNOWN_VALUE, "Don't know", 'پتا نہیں', 'help-circle'),
  ],
  issue_type: [
    chip('issue_type', 'no supply', 'No water', 'پانی بند', 'droplets'),
    chip('issue_type', 'dirty water', 'Dirty water', 'گندا پانی', 'droplets'),
    chip('issue_type', 'burst pipe', 'Burst pipe', 'پائپ پھٹا', 'droplets'),
  ],
  hazard_type: [
    chip('hazard_type', 'open manhole', 'Open manhole', 'کھلا گٹر', 'alert-triangle'),
    chip('hazard_type', 'live wire', 'Live wire', 'بجلی کی تار', 'zap'),
    chip('hazard_type', 'fallen tree', 'Fallen tree', 'گرا ہوا درخت', 'alert-triangle'),
    chip('hazard_type', 'broken road', 'Broken road', 'ٹوٹی سڑک', 'construction'),
  ],
  water_depth: [
    chip('water_depth', 'ankle deep', 'Ankle deep', 'ٹخنوں تک', 'waves'),
    chip('water_depth', 'knee deep', 'Knee deep', 'گھٹنوں تک', 'waves'),
    chip('water_depth', 'waist deep', 'Waist deep', 'کمر تک', 'waves'),
  ],
  blood_group: (['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+'] as const).map((g) => chip('blood_group', g, g, g, 'droplets')),
  needed_by: [
    chip('needed_by', '2 ghante', 'Within 2 hours', '2 گھنٹے میں', 'clock'),
    chip('needed_by', 'aaj raat tak', 'By tonight', 'آج رات تک', 'clock'),
    chip('needed_by', 'kal subah tak', 'By tomorrow morning', 'کل صبح تک', 'clock'),
  ],
}

/** Tiles offered when Hamdard does not know yet what happened. */
export const CATEGORY_CHIPS: QuickReplyChip[] = [
  chip('category', 'accident', 'Accident', 'حادثہ', 'car'),
  chip('category', 'fire', 'Fire', 'آگ', 'flame'),
  chip('category', 'health', 'Health', 'صحت', 'heart-pulse'),
  chip('category', 'safety', 'Safety', 'حفاظت', 'shield-alert'),
  chip('category', 'food', 'Extra food', 'بچا ہوا کھانا', 'utensils'),
  chip('category', 'water', 'Water', 'پانی', 'droplets'),
  chip('category', 'hazard', 'Hazard', 'خطرہ', 'alert-triangle'),
  chip('category', 'blood', 'Blood needed', 'خون چاہیے', 'droplets'),
  chip('category', 'medicine', 'Medicine', 'دوا', 'heart-pulse'),
]

/** Confirm-once answers (non-critical summary). */
export const CONFIRM_CHIPS: QuickReplyChip[] = [
  chip('confirm', 'yes', 'Yes, send it', 'ہاں، بھیج دیں', 'check'),
  chip('confirm', 'no', 'No, change it', 'نہیں، بدلیں', 'pencil'),
]

export function quickRepliesFor(key: string): QuickReplyChip[] {
  if (SPECIAL_CHIPS[key]) return SPECIAL_CHIPS[key]
  const spec = ATTRIBUTE_KEYS[key]
  if (spec?.kind === 'yesno') return yesNo(key)
  if (spec?.kind === 'number') return numbers(key, [1, 2, 3], '', '')
  return []
}

export function slotSpec(key: string, category: PlaybookKey | null, required = true): SlotSpec {
  const spec = ATTRIBUTE_KEYS[key]
  const q = questionFor(key, category)
  return {
    key,
    label_en: spec?.label_en ?? key,
    label_ur: spec?.label_ur ?? key,
    required,
    question_ur: q.ur,
    question_en: q.en,
    question_roman: q.roman,
    quick_replies: quickRepliesFor(key),
  }
}

/**
 * Extras Hamdard keeps asking AFTER dispatch for critical reports (within the same 3-question cap), in order (§5.4).
 * Non-critical playbooks never ask extras.
 */
export const CRITICAL_EXTRAS: Partial<Record<PlaybookKey, string[]>> = {
  accident: ['vehicles_count', 'road_blocked'],
  fire: ['gas_cylinders', 'building_type', 'floor'],
  safety: ['weapon', 'suspect_present'],
  health: ['conscious', 'breathing', 'heavy_bleeding'],
  flood: ['water_rising'],
}

/** Required slots of a playbook in order (contract PLAYBOOKS). */
export function requiredSlots(category: PlaybookKey | null): string[] {
  return category ? PLAYBOOKS[category]?.required ?? [] : []
}

export function extraSlots(category: PlaybookKey | null): string[] {
  return category ? PLAYBOOKS[category]?.extras ?? [] : []
}

/** Every key a playbook knows (required + extras + after-dispatch). */
export function playbookKeys(category: PlaybookKey | null): string[] {
  if (!category) return []
  const p = PLAYBOOKS[category]
  return p ? [...p.required, ...p.extras, ...p.after_dispatch] : []
}

// ---------------------------------------------------------------- labels used in spoken replies

/** Short spoken names of responder types (used instead of long org names in Hamdard's voice). */
export const ORG_TYPE_SPOKEN: Record<string, { ur: string; en: string; roman: string }> = {
  rescue_1122: { ur: 'ریسکیو 1122', en: 'Rescue 1122', roman: 'Rescue 1122' },
  fire: { ur: 'فائر بریگیڈ', en: 'the fire brigade', roman: 'fire brigade' },
  police: { ur: 'پولیس', en: 'the police', roman: 'police' },
  hospital: { ur: 'ہسپتال', en: 'the hospital', roman: 'hospital' },
  blood_bank: { ur: 'بلڈ بینک', en: 'the blood bank', roman: 'blood bank' },
  pharmacy: { ur: 'فارمیسی', en: 'the pharmacy', roman: 'pharmacy' },
  food_bank: { ur: 'فوڈ بینک', en: 'the food bank', roman: 'food bank' },
  shelter: { ur: 'شیلٹر', en: 'the shelter', roman: 'shelter' },
  health_ngo: { ur: 'صحت کی تنظیم', en: 'the health NGO', roman: 'sehat ki tanzeem' },
  water: { ur: 'واٹر اتھارٹی', en: 'the water authority', roman: 'water authority' },
}

export const CATEGORY_SPOKEN: Record<string, { ur: string; en: string; roman: string }> = {
  food: { ur: 'کھانا', en: 'food', roman: 'khana' },
  fire: { ur: 'آگ', en: 'fire', roman: 'aag' },
  accident: { ur: 'حادثہ', en: 'accident', roman: 'hadsa' },
  hazard: { ur: 'خطرہ', en: 'hazard', roman: 'khatra' },
  safety: { ur: 'حفاظت کا مسئلہ', en: 'safety problem', roman: 'hifazat ka masla' },
  water: { ur: 'پانی کا مسئلہ', en: 'water problem', roman: 'pani ka masla' },
  health: { ur: 'صحت کا مسئلہ', en: 'health emergency', roman: 'sehat ka masla' },
  flood: { ur: 'سیلاب', en: 'flooding', roman: 'selab' },
  other: { ur: 'مسئلہ', en: 'problem', roman: 'masla' },
  blood: { ur: 'خون کی درخواست', en: 'blood request', roman: 'khoon ki darkhwast' },
  medicine: { ur: 'دوا کی تلاش', en: 'medicine search', roman: 'dawa ki talaash' },
  sos: { ur: 'ایمرجنسی', en: 'emergency', roman: 'emergency' },
}
