// POST /phone-session — mock OTP sign-in by Pakistani mobile number (docs/CONTRACT-PUKAAR.md §4.1, §8.4). Owner: W1.
// verify_jwt = false; no auth required (an anonymous caller may ask to merge its guest data).
//   { action: 'start', phone }  -> { action: 'start', challenge_id, phone_e164, code, expires_in_s }
//        DEMO ONLY: no SMS provider. The 4-digit code is returned so the app can "auto-paste" it; it is stored hashed.
//   { action: 'verify', challenge_id, code, display_name?, merge_anonymous? }
//        -> { action: 'verify', token_hash, type: 'magiclink', user_id, is_new, merged }
//        The same normalised phone always maps to the same account (profiles.phone, +923XXXXXXXXX). A phone is never
//        mapped to a demo, responder, NGO, admin or command account, nor to an account with a real email address
//        (the mock code proves nothing, so it only ever opens phone-only accounts). New phone accounts are confirmed, password-less
//        auth users with an internal address p<digits>@phone.awaaz.demo; the browser signs in with verifyOtp.
// Limits: start 5 / 10 min per phone and 30 / 10 min per hashed IP; 5 code attempts per challenge; codes live 5 min.
import type { PhoneSessionResponse } from '../_shared/contract.ts'
import { ensureAuthUser, issueMagicLink, sha256Hex } from '../_shared/demoSeed.ts'
import { corsHeaders, HttpError, readJson, serve } from '../_shared/http.ts'
import { normalizePkPhone } from '../_shared/phone.ts'
import { adminClient, type User } from '../_shared/supabase.ts'

const CODE_TTL_S = 300
const WINDOW_MS = 10 * 60_000
const PER_PHONE = 5
const PER_IP = 30
const MAX_ATTEMPTS = 5
const PHONE_EMAIL_DOMAIN = 'phone.awaaz.demo'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const MSG = {
  invalid_phone: { en: 'Please enter a Pakistani mobile number, e.g. 0300 1234567.', ur: 'پاکستانی موبائل نمبر لکھیں، مثلاً 0300 1234567۔' },
  rate_limited: { en: 'Too many codes. Wait a few minutes and try again.', ur: 'بہت زیادہ کوڈ مانگے گئے۔ چند منٹ بعد دوبارہ کوشش کریں۔' },
  phone_reserved: { en: 'This number cannot be used here. Please use another number.', ur: 'یہ نمبر یہاں استعمال نہیں ہو سکتا۔ کوئی اور نمبر لکھیں۔' },
  invalid_code: { en: 'That code is not right. Try again.', ur: 'یہ کوڈ درست نہیں۔ دوبارہ کوشش کریں۔' },
  code_expired: { en: 'The code has expired. Ask for a new code.', ur: 'کوڈ کی مدت ختم ہو گئی۔ نیا کوڈ منگوائیں۔' },
  too_many_attempts: { en: 'Too many wrong codes. Ask for a new code.', ur: 'بہت زیادہ غلط کوڈ۔ نیا کوڈ منگوائیں۔' },
  code_used: { en: 'This code was already used. Ask for a new code.', ur: 'یہ کوڈ استعمال ہو چکا ہے۔ نیا کوڈ منگوائیں۔' },
  phone_email_account: {
    en: 'This number belongs to an account that signs in with email. Please sign in with your email instead.',
    ur: 'یہ نمبر ایسے اکاؤنٹ کا ہے جو ای میل سے کھلتا ہے۔ براہِ کرم اپنی ای میل سے سائن ان کریں۔',
  },
} as const

function fail(status: number, code: keyof typeof MSG, extra: Record<string, unknown> = {}): never {
  throw new HttpError(status, MSG[code].en, code, { message_en: MSG[code].en, message_ur: MSG[code].ur, ...extra })
}

function respond(data: PhoneSessionResponse): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function clientIp(req: Request): string {
  const xff = req.headers.get('x-forwarded-for')
  return (xff ? xff.split(',')[0] : null)?.trim() || req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || 'unknown'
}

/** Missing table = the W1 migration is not applied yet: a clear 503 instead of a generic 500. */
function dbError(e: { code?: string; message?: string } | null, label: string): never {
  console.error(`[phone-session] ${label}:`, e?.message)
  if (e?.code === '42P01' || e?.code === 'PGRST205') {
    throw new HttpError(503, 'Phone sign-in is not available yet. Use Quick Access or try again later.', 'not_available')
  }
  throw new HttpError(503, 'Phone sign-in is busy right now. Please try again.', 'internal')
}

function randomCode(): string {
  const b = crypto.getRandomValues(new Uint16Array(1))[0]
  return String(1000 + (b % 9000))
}

/** Constant-time comparison of two hex strings of equal length. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

interface PhoneOwner { id: string; role: string; is_demo: boolean; display_name: string | null }

/**
 * Profiles holding this phone. `reserved` when any of them is a demo / non-citizen account (never mapped);
 * otherwise the most recently onboarded citizen is the account for this phone.
 */
async function phoneOwner(e164: string): Promise<{ owner: PhoneOwner | null; reserved: boolean }> {
  const { data, error } = await adminClient().from('profiles')
    .select('id, role, is_demo, display_name, onboarded_at')
    .eq('phone', e164)
    .order('onboarded_at', { ascending: false, nullsFirst: false })
    .limit(10)
  if (error) dbError(error, 'phone lookup')
  const rows = (data ?? []) as PhoneOwner[]
  if (rows.some((r) => r.is_demo || r.role !== 'citizen')) return { owner: null, reserved: true }
  return { owner: rows[0] ?? null, reserved: false }
}

/**
 * Email of the phone's account (null when it has none, e.g. an old anonymous onboarding account). Throws 503 when Auth
 * cannot answer: guessing "no email" would let verify overwrite a real address with the internal one.
 */
async function ownerEmail(id: string): Promise<string | null> {
  const { data, error } = await adminClient().auth.admin.getUserById(id)
  if (error || !data?.user) {
    console.error('[phone-session] owner lookup failed:', error?.message)
    throw new HttpError(503, 'Could not sign you in right now. Please try again.', 'auth_unavailable')
  }
  return data.user.email ?? null
}

/**
 * The mock OTP proves nothing about the number, so it may only open phone-only accounts. An account with a real email
 * (email + password sign-up that once saved this number) is refused: otherwise anyone typing the number would get it.
 */
function assertPhoneOnly(email: string | null): void {
  if (email && !email.toLowerCase().endsWith(`@${PHONE_EMAIL_DOMAIN}`)) fail(409, 'phone_email_account')
}

/** The caller, when it sent a user JWT (anonymous guests included); null otherwise. Never throws. */
async function optionalUser(req: Request): Promise<User | null> {
  const h = req.headers.get('Authorization') ?? ''
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : ''
  if (!token || token.split('.').length !== 3) return null
  try {
    const { data } = await adminClient().auth.getUser(token)
    return data.user ?? null
  } catch {
    return null
  }
}

/** Move a guest's rows to the phone account (best effort per table; a table that is missing is skipped). */
async function mergeAnonymous(from: string, to: string): Promise<number> {
  const db = adminClient()
  const moves: [string, string][] = [
    ['reports', 'reporter_id'], ['sos_sessions', 'user_id'], ['notifications', 'user_id'], ['conversations', 'user_id'],
    ['report_votes', 'user_id'], ['blood_requests', 'requester_id'], ['medicine_requests', 'requester_id'],
    ['medicine_reservations', 'user_id'],
  ]
  let merged = 0
  for (const [table, col] of moves) {
    try {
      const { data, error } = await db.from(table).update({ [col]: to }).eq(col, from).select('id')
      if (error) {
        if (error.code !== '42P01' && error.code !== 'PGRST205') console.warn(`[phone-session] merge ${table}:`, error.message)
        continue
      }
      merged += data?.length ?? 0
    } catch (e) {
      console.warn(`[phone-session] merge ${table} failed:`, e instanceof Error ? e.message : e)
    }
  }
  // the guest's push token belongs to this device; the app re-registers it for the phone account
  await db.from('device_tokens').delete().eq('user_id', from).then(() => undefined, () => undefined)
  return merged
}

async function start(req: Request, body: Record<string, unknown>): Promise<Response> {
  const e164 = normalizePkPhone(typeof body.phone === 'string' ? body.phone : '')
  if (!e164) fail(400, 'invalid_phone')
  const db = adminClient()
  const ipHash = await sha256Hex(`pukaar-ip:${clientIp(req)}`)
  const since = new Date(Date.now() - WINDOW_MS).toISOString()
  const [byPhone, byIp] = await Promise.all([
    db.from('phone_challenges').select('id', { count: 'exact', head: true }).eq('phone_e164', e164).gte('created_at', since),
    db.from('phone_challenges').select('id', { count: 'exact', head: true }).eq('ip_hash', ipHash).gte('created_at', since),
  ])
  if (byPhone.error) dbError(byPhone.error, 'count by phone')
  if (byIp.error) dbError(byIp.error, 'count by ip')
  if ((byPhone.count ?? 0) >= PER_PHONE || (byIp.count ?? 0) >= PER_IP) fail(429, 'rate_limited')

  const { owner: holder, reserved } = await phoneOwner(e164)
  if (reserved) fail(409, 'phone_reserved')
  if (holder) assertPhoneOnly(await ownerEmail(holder.id))

  const id = crypto.randomUUID()
  const code = randomCode()
  const ins = await db.from('phone_challenges').insert({
    id,
    phone_e164: e164,
    code_hash: await sha256Hex(`${id}:${code}`),
    ip_hash: ipHash,
    expires_at: new Date(Date.now() + CODE_TTL_S * 1000).toISOString(),
  })
  if (ins.error) dbError(ins.error, 'insert challenge')
  return respond({ action: 'start', challenge_id: id, phone_e164: e164, code, expires_in_s: CODE_TTL_S })
}

async function verify(req: Request, body: Record<string, unknown>): Promise<Response> {
  const id = typeof body.challenge_id === 'string' ? body.challenge_id.trim() : ''
  const code = typeof body.code === 'string' ? body.code.replace(/\D/g, '') : typeof body.code === 'number' ? String(body.code) : ''
  if (!UUID_RE.test(id) || !/^\d{4}$/.test(code)) throw new HttpError(400, 'challenge_id and a 4-digit code are required', 'bad_request')
  const name = typeof body.display_name === 'string' ? body.display_name.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
  const db = adminClient()

  const { data: ch, error } = await db.from('phone_challenges')
    .select('id, phone_e164, code_hash, attempts, expires_at, consumed_at').eq('id', id).maybeSingle()
  if (error) dbError(error, 'read challenge')
  if (!ch) throw new HttpError(404, 'Code not found. Ask for a new code.', 'not_found', { message_en: MSG.code_expired.en, message_ur: MSG.code_expired.ur })
  if (ch.consumed_at) fail(409, 'code_used')
  if (Date.parse(ch.expires_at) < Date.now()) fail(400, 'code_expired')
  if (ch.attempts >= MAX_ATTEMPTS) fail(429, 'too_many_attempts')
  if (!sameHex(await sha256Hex(`${id}:${code}`), ch.code_hash)) {
    await db.from('phone_challenges').update({ attempts: ch.attempts + 1 }).eq('id', id)
    fail(400, 'invalid_code', { attempts_left: Math.max(0, MAX_ATTEMPTS - ch.attempts - 1) })
  }
  // consume once (a second verify with the same code loses the race)
  const used = await db.from('phone_challenges').update({ consumed_at: new Date().toISOString() })
    .eq('id', id).is('consumed_at', null).select('id')
  if (used.error) dbError(used.error, 'consume challenge')
  if (!used.data?.length) fail(409, 'code_used')

  const e164: string = ch.phone_e164
  const { owner, reserved } = await phoneOwner(e164)
  if (reserved) fail(409, 'phone_reserved')

  const internalEmail = `p${e164.replace(/\D/g, '')}@${PHONE_EMAIL_DOMAIN}`
  let linkEmail = internalEmail
  let isNew = false
  if (owner) {
    // accounts from the old onboarding (anonymous user + phone on the profile) have no email: give them the internal one
    const existingEmail = await ownerEmail(owner.id)
    assertPhoneOnly(existingEmail)
    if (existingEmail) {
      linkEmail = existingEmail
    } else {
      const upd = await db.auth.admin.updateUserById(owner.id, { email: internalEmail, email_confirm: true })
      if (upd.error) {
        console.error('[phone-session] attach email failed:', upd.error.message)
        throw new HttpError(503, 'Could not sign you in right now. Please try again.', 'auth_unavailable')
      }
    }
  } else {
    isNew = Boolean(await ensureAuthUser(internalEmail, { role: 'citizen', display_name: name, language: 'ur' }))
  }

  const link = await issueMagicLink(linkEmail)
  const userId = link.userId
  const patch: Record<string, unknown> = { phone: e164, phone_verified_at: new Date().toISOString() }
  if (name && (isNew || !owner?.display_name)) patch.display_name = name
  const upd = await db.from('profiles').update(patch).eq('id', userId)
  if (upd.error) console.error('[phone-session] profile update failed:', upd.error.message)

  let merged = 0
  if (body.merge_anonymous === true) {
    const caller = await optionalUser(req)
    if (caller?.is_anonymous && caller.id !== userId) merged = await mergeAnonymous(caller.id, userId)
  }

  return respond({ action: 'verify', token_hash: link.tokenHash, type: link.type, user_id: userId, is_new: isNew, merged })
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const body = await readJson<Record<string, unknown>>(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object', 'bad_request')
  if (body.action === 'start') return await start(req, body)
  if (body.action === 'verify') return await verify(req, body)
  throw new HttpError(400, "action must be 'start' or 'verify'", 'bad_request')
})
