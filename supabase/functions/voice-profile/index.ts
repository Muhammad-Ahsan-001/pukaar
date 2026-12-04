// POST /voice-profile — onboarding by voice (docs/CONTRACT-1B.md "voice-profile", docs/CONTRACT-PUKAAR.md §4.1). Owner: W1.
// { audio_path?: string; text?: string; ui_language: 'ur'|'en'; mode?: 'profile' | 'phone' }
//   mode 'profile' (default): "tell us your name and your area"
//     -> { transcript, no_speech, profile: { display_name, home_area, language }, confirm: { en, ur }, confirm_audio_url? }
//   mode 'phone': the mobile number said aloud (digits, Urdu / Roman-Urdu / English number words, "double zero", "teen sau")
//     -> { transcript, no_speech, profile: {all null}, phone: { digits, e164 }, confirm: { en, ur }, confirm_audio_url? }
//     Digits are parsed in code first; only when that fails is the fast model asked (OpenAI, strict JSON).
// Nothing is saved here: the client shows the read-back card, then saves with complete_onboarding / phone-session.
import { detectNoSpeech, extractProfile, type ProfileExtraction, transcribe } from '../_shared/ai.ts'
import { structured } from '../_shared/aiCore.ts'
import { corsHeaders, HttpError, readJson, serve } from '../_shared/http.ts'
import { normalizePkPhone } from '../_shared/phone.ts'
import { adminClient, requireUser } from '../_shared/supabase.ts'
import { ttsUrlSafe } from '../_shared/ttsCache.ts'
import type { Lang } from '../_shared/types.ts'

const MAX_AUDIO_BYTES = 10 * 1024 * 1024

const NOT_HEARD = {
  en: 'Sorry, we could not hear you. Please press the mic and tell us your name and your area again.',
  ur: 'معاف کیجیے، ہمیں آپ کی آواز سنائی نہیں دی۔ مائیک دبائیں اور اپنا نام اور علاقہ دوبارہ بتائیں۔',
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const safePath = (p: string) => p.length > 2 && p.length < 400 && !p.includes('..') && !p.startsWith('/') && !p.includes('\\')

function audioMime(path: string, blobType: string): string {
  if (blobType && /^(audio|video)\//.test(blobType)) return blobType.split(';')[0]
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  const map: Record<string, string> = {
    webm: 'audio/webm', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', mp4: 'audio/mp4',
    aac: 'audio/aac', mp3: 'audio/mpeg', mpeg: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac',
  }
  return map[ext] ?? 'audio/webm'
}

/** Read-back sentence. Urdu avoids gendered verbs ("آپ کا علاقہ … ہے" instead of رہتے / رہتی ہیں). */
function confirmText(p: ProfileExtraction): { en: string; ur: string } {
  const name = p.display_name
  const area = p.home_area
  const nameUr = p.display_name_ur ?? name
  const areaUr = p.home_area_ur ?? area
  if (name && area) {
    return {
      en: `Your name is ${name} and you live in ${area}. Is that right?`,
      ur: `آپ کا نام ${nameUr} ہے اور آپ کا علاقہ ${areaUr} ہے۔ کیا یہ درست ہے؟`,
    }
  }
  if (name) {
    return {
      en: `Your name is ${name}. We did not catch your area. Please tell us your area too.`,
      ur: `آپ کا نام ${nameUr} ہے۔ ہمیں آپ کا علاقہ سمجھ نہیں آیا، براہِ کرم اپنا علاقہ بھی بتائیں۔`,
    }
  }
  if (area) {
    return {
      en: `You live in ${area}. We did not catch your name. Please tell us your name too.`,
      ur: `آپ کا علاقہ ${areaUr} ہے۔ ہمیں آپ کا نام سمجھ نہیں آیا، براہِ کرم اپنا نام بھی بتائیں۔`,
    }
  }
  return {
    en: 'Sorry, we could not catch your name and area. Please say them again, for example: My name is Ayesha and I live in G-9.',
    ur: 'معاف کیجیے، ہمیں آپ کا نام اور علاقہ سمجھ نہیں آیا۔ دوبارہ بتائیں، مثلاً: میرا نام عائشہ ہے اور میں جی نائن میں رہتی ہوں۔',
  }
}

// ---------------------------------------------------------------- phone number by voice

const NOT_HEARD_PHONE = {
  en: 'Sorry, we could not catch your number. Press the mic and say it again slowly, or type it on the keys.',
  ur: 'معاف کیجیے، نمبر سمجھ نہیں آیا۔ مائیک دبا کر آہستہ آہستہ دوبارہ بولیں، یا بٹنوں سے لکھیں۔',
}

/** Single-digit words (Urdu script, Roman Urdu, English) -> digit. */
const DIGIT_WORDS: Record<string, string> = {
  'صفر': '0', 'زیرو': '0', 'ایک': '1', 'دو': '2', 'تین': '3', 'چار': '4', 'پانچ': '5', 'چھ': '6', 'چھے': '6', 'چھہ': '6',
  'سات': '7', 'آٹھ': '8', 'نو': '9', 'نَو': '9',
  sifar: '0', sifr: '0', zero: '0', oh: '0', o: '0', aik: '1', ek: '1', one: '1', do: '2', two: '2', teen: '3', tin: '3',
  three: '3', char: '4', chaar: '4', chār: '4', four: '4', paanch: '5', panch: '5', panj: '5', five: '5', chay: '6',
  chhe: '6', che: '6', chhay: '6', six: '6', saat: '7', sat: '7', seven: '7', aath: '8', ath: '8', eight: '8', nau: '9',
  no: '9', nine: '9',
}
const REPEAT_WORDS: Record<string, number> = { 'ڈبل': 2, 'ٹرپل': 3, double: 2, triple: 3, dabal: 2, tripal: 3 }
// no bare 'so': it is an everyday English filler ("so, zero three...") and would add two phantom zeros
const HUNDRED_WORDS = new Set(['سو', 'sau', 'hundred'])
const URDU_DIGIT_NAMES = ['صفر', 'ایک', 'دو', 'تین', 'چار', 'پانچ', 'چھ', 'سات', 'آٹھ', 'نو']
const EN_DIGIT_NAMES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']

/** Deterministic: digits and single-digit words in spoken order ("double zero" = 00, "teen sau" = 300). */
function spokenDigits(text: string): string {
  const ascii = text
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
    .toLowerCase()
  const tokens = ascii.replace(/[^\p{L}\p{M}\p{N}+]+/gu, ' ').split(' ').filter(Boolean)
  let out = ''
  let repeat = 1
  for (const tok of tokens) {
    if (/^\+?\d+$/.test(tok)) {
      const d = tok.replace('+', '')
      out += repeat > 1 && d.length === 1 ? d.repeat(repeat) : d
      repeat = 1
      continue
    }
    if (REPEAT_WORDS[tok]) { repeat = REPEAT_WORDS[tok]; continue }
    if (HUNDRED_WORDS.has(tok) && out.length) { out += '00'; continue }
    const d = DIGIT_WORDS[tok]
    if (d) { out += d.repeat(repeat); repeat = 1 }
  }
  return out
}

/** Fallback for two-digit words ("بارہ", "pachpan") and messy speech: the fast model returns digits only. */
async function aiDigits(transcript: string): Promise<string> {
  const { value } = await structured<{ digits: string }>({
    task: 'phone_digits',
    role: 'fast',
    instructions: 'The user said their Pakistani mobile phone number aloud (Urdu, Roman Urdu or English). ' +
      'Write the digits they said, in the order said, as one string of ASCII digits with no spaces. Convert number ' +
      'words to digits, including two-digit words (بارہ = 12, پینتالیس = 45, "pachpan" = 55), "double zero" = 00, ' +
      '"teen sau" = 300. Ignore every other word. If no number was said, return an empty string. Never invent digits.',
    input: transcript.slice(0, 500),
    schemaName: 'phone_digits',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: { digits: { type: 'string', description: 'ASCII digits only, e.g. 03001234567' } },
      required: ['digits'],
    },
    timeoutMs: 8000,
    maxOutputTokens: 200,
    validate: (v) => {
      const d = (v as { digits?: unknown }).digits
      if (typeof d !== 'string') throw new Error('digits missing')
      return { digits: d.replace(/\D/g, '').slice(0, 15) }
    },
  })
  return value.digits
}

/** '0300 123 4567' groups read digit by digit (Urdu / English words) so TTS never says "three hundred". */
function phoneConfirm(e164: string): { en: string; ur: string } {
  const national = '0' + e164.slice(3)
  const groups = [national.slice(0, 4), national.slice(4, 7), national.slice(7)]
  const say = (names: string[], sep: string) => groups.map((g) => g.split('').map((c) => names[Number(c)]).join(' ')).join(sep)
  return {
    en: `Your number is ${say(EN_DIGIT_NAMES, ', ')}. Is that right?`,
    ur: `آپ کا نمبر ہے: ${say(URDU_DIGIT_NAMES, '، ')}۔ کیا یہ درست ہے؟`,
  }
}

function respond(data: unknown, timings: Record<string, number>): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Server-Timing': Object.entries(timings).map(([k, v]) => `${k};dur=${Math.round(v)}`).join(', '),
      'Access-Control-Expose-Headers': 'Server-Timing',
    },
  })
}

serve(async (req) => {
  const t0 = Date.now()
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const user = await requireUser(req) // anonymous users are fine (onboarding signs in anonymously first)
  const raw = await readJson<Record<string, unknown>>(req)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'Body must be a JSON object', 'bad_request')
  const lang: Lang = raw.ui_language === 'en' ? 'en' : 'ur'
  const audio_path = str(raw.audio_path, 400)
  const text = str(raw.text, 1000)
  const mode: 'profile' | 'phone' = raw.mode === 'phone' ? 'phone' : 'profile'
  if (!audio_path && !text && raw.text === undefined) throw new HttpError(400, 'Send audio_path or text', 'bad_request')
  const timings: Record<string, number> = {}

  // ---- 1. what was said
  let said = text
  if (audio_path) {
    if (!safePath(audio_path)) throw new HttpError(400, 'Invalid audio_path', 'bad_request')
    if (!audio_path.startsWith(`${user.id}/`)) throw new HttpError(403, 'audio_path must be inside your own folder', 'forbidden')
    const ts = Date.now()
    const { data: blob, error } = await adminClient().storage.from('report-audio').download(audio_path)
    if (error || !blob) throw new HttpError(404, 'Recording not found', 'audio_not_found')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    if (bytes.byteLength > MAX_AUDIO_BYTES) throw new HttpError(413, 'Recording is too long', 'audio_too_large')
    said = ''
    if (bytes.byteLength) {
      try {
        said = (await transcribe(bytes, audioMime(audio_path, blob.type), lang)).text
      } catch (e) {
        console.error('[voice-profile] transcribe failed:', e instanceof Error ? e.message : e)
        throw new HttpError(502, 'Could not process the recording right now. Please try again.', 'stt_failed')
      }
    }
    timings.stt = Date.now() - ts
  }
  const transcript = said.replace(/\s+/g, ' ').trim()

  // ---- phone number by voice: digits in code, the fast model only as a fallback
  if (mode === 'phone') {
    const emptyProfile = { display_name: null, home_area: null, language: null }
    let digits = spokenDigits(transcript)
    let e164 = normalizePkPhone(digits)
    if (!e164 && transcript && !detectNoSpeech(transcript, { minWords: 1 }).no_speech) {
      const ta = Date.now()
      try {
        const ai = await aiDigits(transcript)
        if (ai) { digits = ai; e164 = normalizePkPhone(ai) }
      } catch (e) {
        console.warn('[voice-profile] phone digits AI failed:', e instanceof Error ? e.message : e)
      }
      timings.ai = Date.now() - ta
    }
    const confirm = e164 ? phoneConfirm(e164) : NOT_HEARD_PHONE
    const tt = Date.now()
    const confirm_audio_url = await ttsUrlSafe(confirm[lang], lang)
    timings.tts = Date.now() - tt
    timings.total = Date.now() - t0
    console.log('[voice-profile] phone', JSON.stringify(timings), `valid=${e164 ? 'yes' : 'no'}`)
    return respond({
      transcript,
      no_speech: !digits,
      profile: emptyProfile,
      phone: { digits: digits.slice(0, 15), e164 },
      confirm,
      ...(confirm_audio_url ? { confirm_audio_url } : {}),
    }, timings)
  }

  // ---- 2. silence -> ask again (no AI extraction)
  if (detectNoSpeech(transcript, { minWords: 1 }).no_speech) {
    const tt = Date.now()
    const confirm_audio_url = await ttsUrlSafe(NOT_HEARD[lang], lang)
    timings.tts = Date.now() - tt
    timings.total = Date.now() - t0
    return respond({
      transcript,
      no_speech: true,
      profile: { display_name: null, home_area: null, language: null },
      confirm: NOT_HEARD,
      ...(confirm_audio_url ? { confirm_audio_url } : {}),
    }, timings)
  }

  // ---- 3. extract + read-back clip
  const ta = Date.now()
  let profile: ProfileExtraction
  try {
    profile = (await extractProfile(transcript, { uiLanguage: lang })).data
  } catch (e) {
    console.error('[voice-profile] extract failed:', e instanceof Error ? e.message : e)
    throw new HttpError(502, 'Could not understand that right now. Please try again or type instead.', 'ai_failed')
  }
  timings.ai = Date.now() - ta
  const confirm = confirmText(profile)
  const tt = Date.now()
  const confirm_audio_url = await ttsUrlSafe(confirm[lang], lang)
  timings.tts = Date.now() - tt
  timings.total = Date.now() - t0
  console.log('[voice-profile]', JSON.stringify(timings), `name=${profile.display_name ? 'yes' : 'no'} area=${profile.home_area ? 'yes' : 'no'}`)

  return respond({
    transcript,
    no_speech: false,
    profile: { display_name: profile.display_name, home_area: profile.home_area, language: profile.language },
    confirm,
    ...(confirm_audio_url ? { confirm_audio_url } : {}),
  }, timings)
})
