// POST /demo-login — Judge Quick Access (docs/CONTRACT-PUKAAR.md §4.1, §8.3). Owner: W1. verify_jwt = false.
//   { key: DemoKey, device_id }  -> DemoLoginResponse { token_hash, type: 'magiclink', email, role, home, display_name }
//     The browser signs in with supabase.auth.verifyOtp({ token_hash, type }). No password ever reaches the client.
//     key 'citizen' = a fresh judge citizen per device (judge-<sha256(device_id)[0:8]>@awaaz.demo, "Judge NNNN");
//     every other key = the shared seeded demo account of §8.3 (seeded / repaired on the fly when missing).
//   { action: 'ensure_all', rotate_passwords?: boolean }  (service role only) -> seeds / repairs every demo account and
//     org, and (default) gives every seeded account a fresh random password nobody knows (never returned or logged).
// Auth: none (anon key is fine). Rate limit: 20 requests / minute per hashed client IP (per isolate, best effort).
import type { DemoLoginResponse } from '../_shared/contract.ts'
import {
  DEVICE_ID_RE, demoAccountByEmail, ensureAllDemo, ensureAuthUser, ensureDemoRows, ensureJudgeDonor, isDemoKey,
  issueMagicLink, judgeAccount, QUICK_ACCESS, sha256Hex,
} from '../_shared/demoSeed.ts'
import { background, corsHeaders, HttpError, json, readJson, serve } from '../_shared/http.ts'
import { isServiceRequest } from '../_shared/supabase.ts'

const RATE_LIMIT = 20
const RATE_WINDOW_MS = 60_000
const hits = new Map<string, number[]>()

function clientIp(req: Request): string {
  const xff = req.headers.get('x-forwarded-for')
  return (xff ? xff.split(',')[0] : null)?.trim() || req.headers.get('cf-connecting-ip') || req.headers.get('x-real-ip') || 'unknown'
}

/** Sliding window per hashed IP (the raw IP is never stored or logged). */
async function rateLimit(req: Request): Promise<void> {
  const key = await sha256Hex(`pukaar-ip:${clientIp(req)}`)
  const now = Date.now()
  const list = (hits.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS)
  if (list.length >= RATE_LIMIT) {
    throw new HttpError(429, 'Too many sign-ins from this network. Wait a minute and try again.', 'rate_limited', {
      message_en: 'Too many tries. Wait a minute and try again.',
      message_ur: 'بہت زیادہ کوششیں۔ ایک منٹ بعد دوبارہ کوشش کریں۔',
    })
  }
  list.push(now)
  hits.set(key, list)
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(k)
}

serve(async (req) => {
  if (req.method !== 'POST') throw new HttpError(405, 'Use POST', 'method_not_allowed')
  const body = await readJson<Record<string, unknown>>(req)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object', 'bad_request')

  if (body.action === 'ensure_all') {
    if (!isServiceRequest(req)) throw new HttpError(403, 'Service role only', 'forbidden')
    // also rotates the seeded accounts' passwords (the old shared one is public) unless rotate_passwords: false
    return json(await ensureAllDemo({ rotatePasswords: body.rotate_passwords !== false }))
  }

  await rateLimit(req)
  const key = body.key
  if (!isDemoKey(key)) throw new HttpError(400, 'Unknown Quick Access key', 'bad_request')
  const deviceId = typeof body.device_id === 'string' ? body.device_id.trim() : ''

  const tile = QUICK_ACCESS[key]
  let seed
  if (tile.email === null) {
    if (!DEVICE_ID_RE.test(deviceId)) throw new HttpError(400, 'device_id is required for the citizen tile', 'bad_request')
    seed = await judgeAccount(deviceId)
  } else {
    seed = demoAccountByEmail(tile.email)
    if (!seed) throw new HttpError(500, 'Demo account missing from the seed list', 'internal')
  }

  const createdId = await ensureAuthUser(seed.email, seed)
  const link = await issueMagicLink(seed.email)
  await ensureDemoRows(seed, link.userId, { created: Boolean(createdId) })
  if (key === 'citizen') background(ensureJudgeDonor(link.userId))

  const res: DemoLoginResponse = {
    token_hash: link.tokenHash,
    type: link.type,
    email: seed.email,
    role: seed.role,
    home: tile.home,
    display_name: seed.display_name,
  }
  return new Response(JSON.stringify(res), {
    status: 200,
    headers: { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
})

