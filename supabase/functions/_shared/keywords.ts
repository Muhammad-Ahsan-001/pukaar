// Instant keyword triage (docs/CONTRACT-PUKAAR.md §4.2, §10.2). No AI, < 1 ms. Runs before / alongside the fast
// classifier so a critical report (fire, accident, crime in progress, unconscious / bleeding) is dispatched on the
// first sufficient signal. Urdu script, Roman Urdu and English, incl. common speech-to-text spellings.
//   aag -> fire · accident / hadsa / takkar -> accident · khoon -> heavy_bleeding yes · behosh -> conscious no ·
//   khana / biryani / deg -> food · pani -> water · bachao / chor / harass -> safety
// Blood / medicine requests (Qatra / Mil Gayi) are modules, not report categories: they return null here.
import type { Category, Urgency } from './contract.ts'

export interface KeywordHit { category: Category; urgency: Urgency; attrs: Record<string, string>; matched: string[] }

const URG_RANK: Record<Urgency, number> = { low: 0, medium: 1, high: 2, critical: 3 }
const maxU = (a: Urgency, b: Urgency): Urgency => (URG_RANK[b] > URG_RANK[a] ? b : a)

/** Lower-case, ASCII digits, collapsed spaces; Urdu script is kept as is. */
function norm(text: string): string {
  return String(text ?? '')
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
    .toLowerCase()
    .replace(/[ً-ٰٟ]/g, '') // Urdu diacritics
    .replace(/\s+/g, ' ')
    .trim()
}

// Latin words use (?<![a-z]) / (?![a-z]) as word edges (works next to Urdu script and digits).
const W = (s: string) => `(?<![a-z])(?:${s})(?![a-z])`

const RX = {
  // module requests -> not a report
  bloodRequest: new RegExp(
    `${W('blood|khoon|khun')}[^.!?]{0,30}${W('chahiye|chahiyen|chaiye|chahye|required|requirement|needed|need|donor|donate|units?|bottles?|bags?')}` +
      `|${W('need|urgent|required|requirement')}[^.!?]{0,20}${W('blood|donor')}` +
      `|(?:a|b|ab|o)\\s?(?:\\+|-|positive|negative|pos|neg)${W('[^.!?]{0,12}blood')}` +
      // "O positive 2 units chahiyen" (no word "blood"): a group followed by units / need words
      `|(?<![a-z])(?:a|b|ab|o)\\s?(?:\\+|-|positive|negative|pos|neg)(?![a-z])[^.!?]{0,25}${W('units?|bottles?|bags?|chahiye|chahiyen|chaiye|chahye|required|needed|need|donors?')}` +
      `|خون[^.!?]{0,25}(?:درکار|ضرورت|چاہیے|بیگ|بوتل|ڈونر)|بلڈ گروپ`,
  ),
  bloodStrong: new RegExp(`${W('units?|bottles?|bags?|blood group|donors?|positive|negative')}|(?<![a-z])(?:a|b|ab|o) ?[+-](?![a-z])|بیگ|بوتل|بلڈ گروپ|پازیٹو|نیگیٹو`),
  medicineRequest: new RegExp(
    `${W('injection|tablet|tablets|capsule|syrup|inhaler|vaccine|insulin|dawai|dawa|medicine')}[^.!?]{0,30}` +
      `${W('chahiye|chahiyen|chaiye|required|requirement|needed|need|out of stock|nahi mil|available')}` +
      `|${W('need|needed|required|requirement|urgent')}[^.!?]{0,25}${W('injection|tablets?|capsules?|syrup|inhaler|vaccine|insulin|spray|medicine|dawai')}` +
      `|${W('spray|injection|vaccine')}[^.!?]{0,15}${W('chahiye|chahiyen|chaiye')}|(?:دوا|انجکشن|ٹیکہ|انسولین|گولیاں)[^.!?]{0,60}(?:درکار|چاہیے|ضرورت)`,
  ),
  // fire ("fire kiye" = gunfire, "fire brigade" alone is a request, not the event)
  fire: new RegExp(
    `${W('aag|aagh|ag lag|ag lagi|ag lag gayi|on fire|caught fire|catch fire|blaze|flames?|burning|smoke|dhuan|dhuwan|dhoowan|short circuit')}` +
      `|${W('fire')}(?!\\s*(?:kiye|kie|kiya|kia|ki|kar|karna|karne|brigade|fighters?|station|extinguisher|hogaya|ho gaya))` +
      `|آگ|دھواں|دھوا|شعلے|جل رہ`,
  ),
  accident: new RegExp(
    `${W('accident|accidant|aksident|hadsa|haadsa|hadisa|takkar|takar|takra|takrai|takra gayi|collision|collided|crash|crashed|overturn(?:ed)?|ulat gayi|ult gayi|ulti hai|ulat gai|bike slip|slip hui|hit and run|run over')}` +
      `|حادثہ|حادثے|ایکسیڈنٹ|ٹکر|ٹکرا|الٹ گئی|الٹ گیا|کچل`,
  ),
  flood: new RegExp(
    `${W('flood|flooding|flash flood|sailab|selab|seylab|tughyani|tughiyani|waterlogg(?:ed|ing)|pani jama|paani jama|pani bhar|nala overflow|nullah overflow|overflow|doob gay|doob chuk|doob rah|drowning|ubal')}` +
      `|سیلاب|طغیانی|ڈوب|پانی جمع|پانی بھر|زیر آب`,
  ),
  safetySilent: new RegExp(
    `${W("bol nahi sakti|bol nahi sakta|bol nahin sakti|cannot speak|can'?t speak|can'?t talk|cannot talk|awaz mat|awaaz mat|chhupi hui|chupi hui|hiding")}` +
      `|بول نہیں سکتی|بول نہیں سکتا|چھپی ہوئی|چھپا ہوا`,
  ),
  weapon: new RegExp(
    `${W('pistol|gun|gunpoint|goli|golian|firing|fire kiye|fire kie|armed|weapon|chhura|churi|knife|klashnikov|kalashnikov')}` +
      `|پستول|گولی|فائرنگ|اسلحہ|چھری`,
  ),
  safety: new RegExp(
    `${W('bachao|bachaao|bachalo|madad karo|help me|chor|chori|daku|daaku|dakait|dakaiti|robbery|robbers?|snatch(?:ed|ing)?|cheen|cheena|chheen|harass(?:ed|ing|ment)?|tang kar|chhed|chher|peecha|peechay lage|peeche lage|stalk(?:ing|er)?|following me|kidnap(?:ped|ping)?|aghwa|break lock|ghus aya|ghus aye|ghus gaye|fight|larai|maar peet|threat')}` +
      `|بچاؤ|بچاو|مدد کرو|چور|چوری|ڈاکو|ڈکیتی|ہراس|چھیڑ|پیچھا|اغوا|زبردستی|گھس آئے|گھس آیا|لڑائی`,
  ),
  healthCritical: new RegExp(
    `${W('heart attack|seene mein (?:shadeed |bohat |bohot |sakht )?dard|seenay mein (?:shadeed )?dard|chest pain|saans nahi|saans nahin|sans nahi|not breathing|gasping|choking|stroke|daura|fits|seizure|labor pain|labour pain|delivery|heat stroke')}` +
      `|سانس نہیں|سینے میں درد|دل کا دورہ|دورہ پڑ`,
  ),
  health: new RegExp(
    `${W('ambulance|bimar|beemar|mareez|mariz|patient|bukhar|fever|ulti|ultiyan|vomit|zakhmi|injured|chot|dengue|cholera|diarrh(?:o)?ea|dast|ill|sick|medical emergency|faint(?:ed)?|gir gay|gir gayi')}` +
      `|ایمبولینس|بیمار|مریض|بخار|الٹی|زخمی|چوٹ|ڈینگی|ہیضہ`,
  ),
  hazard: new RegExp(
    `${W('gutter|gattar|manhole|man hole|dhakkan|dhakan|open drain|bijli ka taar|taar toot|taar gir|live wire|electric wire|wire gir|sparking|transformer|deewar|diwar|wall collapse|collapsed|landslid(?:e|ing)|rockfall|pothole|khadda|gas leak|gas ki bu|gas ki boo|gas smell|chemical spill|tree fell|darakht gir|chhajja|signal kharab|broken road|sarak toot|road toot')}` +
      `|گٹر|ڈھکن|تار|بجلی کا تار|دیوار|گیس کی|بدبو|گڑھا|کھمبا|درخت گر|لینڈ سلائیڈ`,
  ),
  water: new RegExp(
    `${W('pani nahi|paani nahi|pani nahin|pani band|paani band|pani ka|paani ka|water supply|no water|tap water|pipe|pipeline|leak(?:ing|age)?|ganda pani|gandda pani|sewage|sewerage|seweraj|tanker|nalka|wasa|pani|paani')}` +
      `|پانی|پائپ|سیوریج|ٹینکر|نلکا`,
  ),
  food: new RegExp(
    `${W('khana|khaana|khane|khaane|biryani|biriyani|deg|degh|daig|degain|degen|qorma|korma|pulao|palao|salan|roti|naan|daawat|dawat|walima|lunch box(?:es)?|food|meal|meals|leftover|bakery|sandwich(?:es)?|ration|bhook|bhooka|bhookay')}` +
      `|کھانا|کھانے|بریانی|دیگ|قورمہ|پلاؤ|سالن|روٹی|دعوت|ولیمہ|راشن|بھوک`,
  ),
  // facts
  bleeding: new RegExp(
    `${W('khoon beh|khoon bah|khoon nikal|khun beh|khun nikal|khoon hi khoon|bleeding|blood loss|lahu')}|خون بہ|خون نکل|خون بہہ|لہو`,
  ),
  unconscious: new RegExp(
    `${W('behosh|be hosh|be-hosh|beyhosh|unconscious|hosh mein nahi|hosh mein nahin|hosh nahi|not conscious|passed out|jaag nahi|jag nahi')}` +
      `|بے ہوش|بیہوش|ہوش میں نہیں|جاگ نہیں`,
  ),
  conscious: new RegExp(`${W('hosh mein hai|hosh mein hain|hosh me hai|conscious|awake')}|ہوش میں ہے|ہوش میں ہیں`),
  notBreathing: new RegExp(`${W('saans nahi|saans nahin|sans nahi|not breathing|no breathing')}|سانس نہیں`),
  trapped: new RegExp(`${W('phans|phas gay|phansa|phansay|phanse|trapped|stuck|stranded|band hain|andar hain')}|پھنس|محصور`),
  spreading: new RegExp(`${W('phail|phel|pheil|spreading|spread')}|پھیل`),
  noInjury: new RegExp(`${W('no injur(?:y|ies)|koi zakhmi nahi|no one hurt|nobody hurt')}|کوئی زخمی نہیں`),
  now: new RegExp(`${W('abhi|right now|ho rahi|ho raha|ho rahe|happening|ongoing|in progress|jari')}|ابھی|ہو رہی|ہو رہا|جاری`),
  roadBlocked: new RegExp(`${W('traffic block|road block|rasta band|raasta band|traffic jam|blocking traffic|blocked')}|راستہ بند|ٹریفک بند`),
  liveWire: new RegExp(`${W('taar|wire|bijli|11kv|high tension|current')}|تار|بجلی`),
  waterNear: new RegExp(`${W('pani|paani|water|johad')}|پانی`),
}

const NUM_WORDS: Record<string, number> = {
  ek: 1, aik: 1, one: 1, do: 2, two: 2, teen: 3, three: 3, char: 4, chaar: 4, four: 4, panch: 5, paanch: 5, five: 5,
  chhe: 6, che: 6, six: 6, saat: 7, seven: 7, aath: 8, eight: 8, nau: 9, nine: 9, das: 10, dus: 10, ten: 10,
  'ایک': 1, 'دو': 2, 'تین': 3, 'چار': 4, 'پانچ': 5, 'چھ': 6, 'سات': 7, 'آٹھ': 8, 'نو': 9, 'دس': 10,
}
// whole tokens only: 'che' inside 'bache' / 'achhe', 'one' inside 'someone' or '23' inside '123' is never a number
const NUM = `(?<![a-z\\u0600-\\u06FF\\d])(\\d{1,4}|${Object.keys(NUM_WORDS).join('|')})(?![a-z\\u0600-\\u06FF])`
const toNum = (s: string): number | null => {
  if (/^\d+$/.test(s)) return Number(s)
  return NUM_WORDS[s] ?? null
}

const PEOPLE = '(?:log|logon|logo|logoon|afraad|afrad|bande|banday|aadmi|admi|persons?|people|bachay|bachon|bache|افراد|لوگ|لوگوں|آدمی|بندے|بچے)'
const RX_INJURED = new RegExp(
  `${NUM}\\s*${PEOPLE}?\\s*(?:shadeed\\s+|bohat\\s+|bohot\\s+|seriously\\s+|badly\\s+|شدید\\s+)?(?:zakhmi|injured|behosh|be hosh|unconscious|hurt|زخمی|بے ہوش|بیہوش)`,
)
const RX_SERVINGS = new RegExp(`${NUM}\\s*(?:${PEOPLE}|servings?|plates?|lunch ?box(?:es)?|packs?|mehman|mehmaan|مہمان|پلیٹ)`)
const RX_DEGS = new RegExp(`${NUM}\\s*(?:degs?|degh|daig|degain|degen|دیگ|دیگیں)`)
const RX_DURATION = /(?<![a-z؀-ۿ\d.])(\d{1,2}(?:\.\d)?|aadha|adha|dedh|dhai|ek|aik|do|teen|char|chaar|panch|paanch|chhe|che|saat|aath|das)\s*(?:ghante|ghantay|ghanta|ghantey|gante|hours?|hrs?|گھنٹے|گھنٹہ|گھنٹوں)/
const RX_CLOCK = /(?:raat|subah|shaam|sham|dopahar|رات|صبح|شام|دوپہر)?\s*(?<!\d)\d{1,2}\s*(?:baje|bajay|bje|pm|am|بجے)(?![a-z])\s*(?:tak|تک)?/

/** Instant category / urgency / facts from words, or null when nothing reliable was said. */
export function keywordCategory(text: string): KeywordHit | null {
  const s = norm(text)
  if (s.length < 2) return null
  const matched: string[] = []
  const hit = (name: keyof typeof RX): boolean => {
    const m = RX[name].exec(s)
    if (m) matched.push(m[0].trim())
    return Boolean(m)
  }

  const fire = hit('fire')
  const accident = hit('accident')
  // a blood / medicine request is a module (Qatra / Mil Gayi), unless an emergency is happening right there
  const bloodReq = RX.bloodRequest.test(s)
  if (bloodReq && RX.bloodStrong.test(s)) return null
  if ((bloodReq || RX.medicineRequest.test(s)) && !(fire && !bloodReq) && !RX.bleeding.test(s) && !RX.unconscious.test(s)) return null

  const flood = hit('flood')
  const silent = hit('safetySilent')
  const weapon = hit('weapon')
  const safety = hit('safety')
  const healthCritical = hit('healthCritical')
  const health = hit('health')
  const hazard = hit('hazard')
  const water = hit('water')
  const food = hit('food')

  const attrs: Record<string, string> = {}
  const bleeding = RX.bleeding.test(s)
  const unconscious = RX.unconscious.test(s)
  const notBreathing = RX.notBreathing.test(s)
  const trapped = RX.trapped.test(s)
  if (bleeding) attrs.heavy_bleeding = 'yes'
  if (unconscious) attrs.conscious = 'no'
  else if (RX.conscious.test(s)) attrs.conscious = 'yes'
  if (notBreathing) attrs.breathing = 'no'

  let category: Category | null = null
  let urgency: Urgency = 'medium'
  if ((silent || weapon) && (safety || silent || !fire)) {
    category = 'safety'
    urgency = 'high'
  } else if (fire) {
    category = 'fire'
    urgency = 'high'
  } else if (accident) {
    category = 'accident'
    urgency = 'high'
  } else if (flood) {
    category = 'flood'
    urgency = 'high'
  } else if (healthCritical || ((unconscious || notBreathing || bleeding) && !food)) {
    category = 'health'
    urgency = 'high'
  } else if (safety) {
    category = 'safety'
    urgency = 'high'
  } else if (hazard) {
    category = 'hazard'
    urgency = 'medium'
  } else if (food && !water) {
    category = 'food'
    urgency = 'low'
  } else if (water) {
    category = 'water'
    urgency = 'medium'
  } else if (food) {
    category = 'food'
    urgency = 'low'
  } else if (health) {
    category = 'health'
    urgency = 'medium'
  }
  if (!category) return null

  // ---- facts per category
  const injured = RX_INJURED.exec(s)
  if (category === 'accident' || category === 'health') {
    if (injured) {
      const n = toNum(injured[1])
      if (n !== null && n > 0 && n < 500) attrs[category === 'accident' ? 'injured_count' : 'people_affected'] = String(n)
    } else if (category === 'accident' && RX.noInjury.test(s)) attrs.injured_count = '0'
    if (category === 'accident' && RX.roadBlocked.test(s)) attrs.road_blocked = 'yes'
    if (category === 'accident' && trapped) attrs.people_trapped = 'yes'
  }
  if (category === 'fire') {
    if (trapped) attrs.people_trapped = 'yes'
    if (RX.spreading.test(s)) attrs.spreading = 'yes'
    if (/cylinder|سلنڈر/.test(s)) attrs.gas_cylinders = 'yes'
  }
  if (category === 'flood' && trapped) attrs.people_stranded = 'yes'
  if (category === 'safety') {
    attrs.happening_now = RX.now.test(s) || silent || weapon ? 'yes' : attrs.happening_now ?? 'yes'
    if (/(?<![a-z])(?:ho chuki|ho gayi thi|minutes ago|ago|happened|hui thi|ho gaya tha)(?![a-z])|ہو چکی/.test(s)) attrs.happening_now = 'no'
    if (silent) attrs.safe_to_talk = 'no'
    if (weapon) attrs.weapon = 'yes'
  }
  if (category === 'hazard' && RX.liveWire.test(s) && RX.waterNear.test(s)) urgency = 'critical'
  if (category === 'food') {
    const degs = RX_DEGS.exec(s)
    const sv = RX_SERVINGS.exec(s)
    if (sv) {
      const n = toNum(sv[1])
      if (n !== null && n > 0) attrs.servings = String(n)
    } else if (degs) {
      const n = toNum(degs[1])
      if (n !== null && n > 0) attrs.servings = String(n * 50)
    }
    const dur = RX_DURATION.exec(s)
    const clock = RX_CLOCK.exec(s)
    if (dur) attrs.safe_for = dur[0].trim()
    else if (clock && /\d/.test(clock[0])) attrs.safe_for = clock[0].trim()
  }

  // ---- urgency floors (code): unconscious / not breathing / heavy bleeding / trapped / silent / weapon -> critical
  if (attrs.conscious === 'no' || attrs.breathing === 'no' || attrs.heavy_bleeding === 'yes' && category !== 'food') urgency = maxU(urgency, 'critical')
  if (attrs.people_trapped === 'yes' || attrs.people_stranded === 'yes') urgency = maxU(urgency, 'critical')
  if (category === 'safety' && (silent || weapon) && attrs.happening_now !== 'no') urgency = 'critical'
  if (category === 'safety' && attrs.happening_now === 'no') urgency = 'medium'
  if (category === 'accident' && attrs.injured_count === '0' && attrs.conscious !== 'no') urgency = 'medium'
  if (healthCritical) urgency = 'critical'

  return { category, urgency, attrs, matched: [...new Set(matched)].slice(0, 6) }
}
