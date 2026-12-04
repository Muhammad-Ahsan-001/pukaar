// Demo accounts + demo organisations for Judge Quick Access (docs/CONTRACT-PUKAAR.md §8.3, §4.2). Owner: W1.
// Used by demo-login (one tap → magic-link token_hash; `ensure_all` seeds everything), phone-session (magic links
// for phone accounts) and W2 (demoOwnerEmailFor: owner of temporary demo units). scripts/seed.mjs keeps the same
// accounts, org keys and coordinates ("keep in sync").
//
// Every demo account: profiles.is_demo, onboarded, receives_all_demo_alerts (non-citizens); every demo org: approved,
// is_demo, receives_all_demo_alerts, source 'seed', phone null (never a real helpline number). Org ids are stable
// (sid('org:<key>'), the same derivation as scripts/seed.mjs) so re-seeding updates rows instead of duplicating them.
import type { Category, DemoKey, OrgType, Role } from './contract.ts'
import { HttpError } from './http.ts'
import { adminClient } from './supabase.ts'

export interface DemoOrgSeed {
  key: string
  name: string
  org_type: OrgType
  categories: Category[]
  capabilities: string[]
  lat: number
  lng: number
  radius_m: number
}

export interface DemoAccountSeed {
  key: DemoKey | string
  email: string
  role: Role
  display_name: string
  orgs: DemoOrgSeed[]
  language?: 'ur' | 'en'
  home_area?: string | null
  trust?: number
}

export const DEMO_EMAIL_DOMAIN = 'awaaz.demo'

/** Default categories / capabilities by org type (§8.3). */
const CAT: Record<OrgType, Category[]> = {
  rescue_1122: ['fire', 'accident', 'flood', 'health', 'hazard'],
  fire: ['fire', 'hazard'],
  police: ['safety', 'accident'],
  water: ['water', 'flood'],
  hospital: ['health', 'accident'],
  blood_bank: [],
  pharmacy: [],
  food_bank: ['food'],
  shelter: ['flood', 'food'],
  health_ngo: ['health', 'food'],
}

function org(key: string, name: string, org_type: OrgType, lat: number, lng: number, radius_m: number, capabilities: string[] = []): DemoOrgSeed {
  return { key, name, org_type, categories: CAT[org_type], capabilities, lat, lng, radius_m }
}

/** Seeded demo accounts (§8.3). The per-device judge citizen is created on demand (judgeAccount()). */
export const DEMO_ACCOUNTS: DemoAccountSeed[] = [
  { key: 'citizen1', email: 'citizen1@awaaz.demo', role: 'citizen', display_name: 'Ayesha', orgs: [], language: 'ur', home_area: 'G-9/4, Islamabad', trust: 0.6 },
  { key: 'citizen2', email: 'citizen2@awaaz.demo', role: 'citizen', display_name: 'Bilal', orgs: [], language: 'ur', home_area: 'G-9/3, Islamabad', trust: 0.6 },
  { key: 'citizen3', email: 'citizen3@awaaz.demo', role: 'citizen', display_name: 'Hina', orgs: [], language: 'ur', home_area: 'F-7, Islamabad', trust: 0.8 },
  { key: 'citizen4', email: 'citizen4@awaaz.demo', role: 'citizen', display_name: 'Usman', orgs: [], language: 'en', home_area: 'I-8, Islamabad', trust: 0.7 },
  { key: 'citizen5', email: 'citizen5@awaaz.demo', role: 'citizen', display_name: 'Zainab', orgs: [], language: 'ur', home_area: 'Satellite Town, Rawalpindi', trust: 0.5 },
  { key: 'rescue1122', email: 'rescue1122@awaaz.demo', role: 'responder', display_name: 'Rescue 1122', orgs: [
    org('rescue1122', 'Rescue 1122 Islamabad (Demo)', 'rescue_1122', 33.6600, 73.0600, 25000, ['als_ambulance']),
  ] },
  { key: 'fire', email: 'fire@awaaz.demo', role: 'responder', display_name: 'Fire Brigade', orgs: [
    org('fire', 'Fire Brigade Islamabad (Demo)', 'fire', 33.6900, 73.0500, 20000, ['ladder_truck']),
  ] },
  { key: 'police', email: 'police@awaaz.demo', role: 'responder', display_name: 'Police', orgs: [
    org('police', 'Police Helpline (Demo)', 'police', 33.6700, 73.0600, 25000),
  ] },
  { key: 'water', email: 'water@awaaz.demo', role: 'responder', display_name: 'Water Authority (WASA)', orgs: [
    org('water', 'Water & Sanitation Authority (Demo)', 'water', 33.6500, 73.0600, 25000),
  ] },
  { key: 'shelter', email: 'shelter@awaaz.demo', role: 'ngo', display_name: 'Shelter NGO', orgs: [
    org('shelter', 'Saya Shelter Home (Demo)', 'shelter', 33.6880, 73.0300, 8000),
  ] },
  { key: 'ngo', email: 'foodbank@awaaz.demo', role: 'ngo', display_name: 'Food Bank NGO', orgs: [
    org('foodbank', 'Rizq Food Bank (Demo)', 'food_bank', 33.6680, 73.0760, 10000, ['food_transport']),
  ] },
  { key: 'health', email: 'health@awaaz.demo', role: 'ngo', display_name: 'Health NGO', orgs: [
    org('health', 'Sehat Sathi Health NGO (Demo)', 'health_ngo', 33.6000, 73.0500, 10000),
  ] },
  { key: 'hospital', email: 'hospital@awaaz.demo', role: 'responder', display_name: 'PIMS Hospital', orgs: [
    org('hospital', 'PIMS Hospital (Demo)', 'hospital', 33.7023, 73.0525, 25000, ['burn_unit', 'icu', 'trauma', 'blood_bank']),
  ] },
  { key: 'bloodbank', email: 'bloodbank@awaaz.demo', role: 'responder', display_name: 'Islamabad Blood Bank', orgs: [
    org('bloodbank', 'Islamabad Blood Bank (Demo)', 'blood_bank', 33.7010, 73.0500, 25000, ['blood_bank']),
  ] },
  { key: 'pharmacy', email: 'pharmacy@awaaz.demo', role: 'responder', display_name: 'Pharmacy', orgs: [
    org('pharmacy_f7', 'F-7 Markaz Pharmacy (Demo)', 'pharmacy', 33.7215, 73.0561, 10000, ['pharmacy_24h']),
    org('pharmacy_bluearea', 'Blue Area Pharmacy (Demo)', 'pharmacy', 33.7118, 73.0630, 10000),
    org('pharmacy_i8', 'I-8 Markaz Pharmacy (Demo)', 'pharmacy', 33.6679, 73.0745, 10000),
  ] },
  { key: 'command', email: 'command@awaaz.demo', role: 'command', display_name: 'Command Centre', orgs: [] },
  { key: 'admin', email: 'admin@awaaz.demo', role: 'admin', display_name: 'Admin', orgs: [] },
]

/** Quick Access tile → seeded account (null = the per-device judge citizen) + app home (§8.3 table). */
export const QUICK_ACCESS: Record<DemoKey, { email: string | null; home: string }> = {
  citizen: { email: null, home: '/home' },
  rescue1122: { email: 'rescue1122@awaaz.demo', home: '/dashboard' },
  fire: { email: 'fire@awaaz.demo', home: '/dashboard' },
  police: { email: 'police@awaaz.demo', home: '/dashboard' },
  hospital: { email: 'hospital@awaaz.demo', home: '/dashboard' },
  bloodbank: { email: 'bloodbank@awaaz.demo', home: '/dashboard' },
  pharmacy: { email: 'pharmacy@awaaz.demo', home: '/dashboard' },
  ngo: { email: 'foodbank@awaaz.demo', home: '/dashboard' },
  command: { email: 'command@awaaz.demo', home: '/command' },
}

export const DEMO_KEYS = Object.keys(QUICK_ACCESS) as DemoKey[]

export function isDemoKey(v: unknown): v is DemoKey {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(QUICK_ACCESS, v)
}

const OWNER_BY_TYPE: Record<OrgType, string> = {
  rescue_1122: 'rescue1122@awaaz.demo',
  fire: 'fire@awaaz.demo',
  police: 'police@awaaz.demo',
  hospital: 'hospital@awaaz.demo',
  pharmacy: 'pharmacy@awaaz.demo',
  food_bank: 'foodbank@awaaz.demo',
  blood_bank: 'bloodbank@awaaz.demo',
  water: 'water@awaaz.demo',
  shelter: 'shelter@awaaz.demo',
  health_ngo: 'health@awaaz.demo',
}

/** Seeded demo account that owns (and is rung for) temporary demo units of this org type (used by W2). */
export function demoOwnerEmailFor(orgType: OrgType): string {
  return OWNER_BY_TYPE[orgType]
}

export function demoAccountByEmail(email: string): DemoAccountSeed | undefined {
  const e = email.toLowerCase()
  return DEMO_ACCOUNTS.find((a) => a.email === e)
}

// ---------------------------------------------------------------- ids + hashing

async function digest(alg: 'SHA-1' | 'SHA-256', s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(alg, new TextEncoder().encode(s)))
}

export async function sha256Hex(s: string): Promise<string> {
  return [...await digest('SHA-256', s)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Stable UUID from a seed key; identical to sid() in scripts/seed.mjs (sha1 of 'awaaz-seed:<key>', v5-style bits). */
export async function sid(key: string): Promise<string> {
  const h = (await digest('SHA-1', `awaaz-seed:${key}`)).slice(0, 16)
  h[6] = (h[6] & 0x0f) | 0x50
  h[8] = (h[8] & 0x3f) | 0x80
  const x = [...h].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`
}

export const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/

/** Per-device judge citizen: judge-<sha256(device_id)[0:8]>@awaaz.demo, named "Judge NNNN". */
export async function judgeAccount(deviceId: string): Promise<DemoAccountSeed> {
  const h = await sha256Hex(deviceId)
  const n = 1000 + (parseInt(h.slice(0, 8), 16) % 9000)
  return {
    key: 'citizen', email: `judge-${h.slice(0, 8)}@${DEMO_EMAIL_DOMAIN}`, role: 'citizen',
    display_name: `Judge ${n}`, orgs: [], language: 'ur', home_area: 'Islamabad', trust: 0.6,
  }
}

// ---------------------------------------------------------------- auth users + magic links

function isEmailExists(e: unknown): boolean {
  const err = e as { code?: string; status?: number; message?: string } | null
  if (!err) return false
  return err.code === 'email_exists' || err.code === 'user_already_exists' || err.status === 422 ||
    /already (been )?registered|already exists/i.test(err.message ?? '')
}

/** Signup metadata never carries admin/command (the signup trigger ignores them anyway); the profile row sets the role. */
function signupRole(role: Role): 'citizen' | 'ngo' | 'responder' {
  return role === 'ngo' || role === 'responder' ? role : 'citizen'
}

/**
 * Create a confirmed, password-less auth user if the email is new. Returns the id when it was created here,
 * null when the user already existed. Never throws for "already exists".
 */
export async function ensureAuthUser(email: string, meta: { role: Role; display_name: string; language?: string }): Promise<string | null> {
  const { data, error } = await adminClient().auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { role: signupRole(meta.role), display_name: meta.display_name, language: meta.language ?? 'ur' },
  })
  if (data?.user?.id) return data.user.id
  if (isEmailExists(error)) return null
  console.error('[demoSeed] createUser failed:', error?.message)
  throw new HttpError(503, 'Could not prepare the account right now. Please try again.', 'auth_unavailable')
}

/**
 * Magic-link token_hash for an existing, confirmed user (no email is sent). The browser signs in with
 * supabase.auth.verifyOtp({ token_hash, type: 'magiclink' }). A newer link for the same user replaces this one.
 */
export async function issueMagicLink(email: string): Promise<{ tokenHash: string; userId: string; type: 'magiclink' }> {
  const { data, error } = await adminClient().auth.admin.generateLink({ type: 'magiclink', email })
  const tokenHash = data?.properties?.hashed_token
  const userId = data?.user?.id
  if (error || !tokenHash || !userId) {
    console.error('[demoSeed] generateLink failed:', error?.message)
    throw new HttpError(503, 'Could not sign you in right now. Please try again.', 'auth_unavailable')
  }
  return { tokenHash, userId, type: 'magiclink' }
}

// ---------------------------------------------------------------- profile + org rows

const ewkt = (lat: number, lng: number) => `SRID=4326;POINT(${lng} ${lat})`

/** Per-isolate memo: accounts whose rows were (re)asserted recently, so repeated taps cost no writes. */
const ensuredAt = new Map<string, number>()
const ENSURE_TTL_MS = 10 * 60_000

/**
 * Upsert the demo profile (is_demo, onboarded, role, receives_all_demo_alerts) and the account's orgs (approved,
 * is_demo, receives_all_demo_alerts, §8.3 categories / capabilities). `available` (on shift) is never touched.
 * Org errors (e.g. an org_type the database does not know yet) are logged and reported, never thrown.
 */
export async function ensureDemoRows(seed: DemoAccountSeed, userId: string, o: { created?: boolean; force?: boolean } = {}): Promise<{ orgs: number; orgError: string | null }> {
  const memoKey = `${userId}:${seed.email}`
  const last = ensuredAt.get(memoKey)
  if (!o.force && !o.created && last && Date.now() - last < ENSURE_TTL_MS) return { orgs: seed.orgs.length, orgError: null }
  const db = adminClient()
  const now = new Date().toISOString()
  const profile: Record<string, unknown> = {
    id: userId,
    role: seed.role,
    display_name: seed.display_name,
    is_demo: true,
    onboarded_at: now,
    receives_all_demo_alerts: seed.role !== 'citizen',
    trust_score: seed.trust ?? 0.8,
  }
  // language / home area only on first creation (a judge may switch language in the app)
  if (o.created || seed.key !== 'citizen') {
    profile.language = seed.language ?? 'ur'
    if (seed.home_area !== undefined) profile.home_area = seed.home_area
  }
  const p = await db.from('profiles').upsert(profile, { onConflict: 'id' })
  if (p.error) {
    console.error('[demoSeed] profile upsert failed:', seed.email, p.error.message)
    throw new HttpError(503, 'Could not prepare the demo account right now. Please try again.', 'demo_seed_failed')
  }
  let orgError: string | null = null
  if (seed.orgs.length) {
    const rows = await Promise.all(seed.orgs.map(async (g) => ({
      id: await sid(`org:${g.key}`),
      owner_id: userId,
      name: g.name,
      org_type: g.org_type,
      categories: g.categories,
      capabilities: g.capabilities,
      center: ewkt(g.lat, g.lng),
      radius_m: g.radius_m,
      phone: null,
      approved: true,
      is_demo: true,
      receives_all_demo_alerts: true,
      source: 'seed',
      expires_at: null,
    })))
    const r = await db.from('organizations').upsert(rows, { onConflict: 'id' })
    if (r.error) {
      orgError = r.error.message
      console.error('[demoSeed] org upsert failed:', seed.email, r.error.message)
    }
  }
  if (!orgError) ensuredAt.set(memoKey, Date.now())
  return { orgs: orgError ? 0 : seed.orgs.length, orgError }
}

/** Best effort: the judge citizen is an O- donor in Qatra (W8 RPC). Missing RPC or any error is ignored. */
export async function ensureJudgeDonor(userId: string): Promise<void> {
  try {
    const { error } = await adminClient().rpc('qatra_ensure_demo_donor', { p_user: userId, p_group: 'O-' })
    if (error && error.code !== 'PGRST202') console.warn('[demoSeed] qatra_ensure_demo_donor:', error.message)
  } catch (e) {
    console.warn('[demoSeed] qatra_ensure_demo_donor failed:', e instanceof Error ? e.message : e)
  }
}

/** All auth users by lowercase email (admin listing, paged). Only for the rare service-role `ensure_all`. */
async function usersByEmail(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (let page = 1; page < 50; page++) {
    const { data, error } = await adminClient().auth.admin.listUsers({ page, perPage: 1000 })
    if (error) throw new HttpError(503, `listUsers: ${error.message}`, 'auth_unavailable')
    for (const u of data.users) if (u.email) out.set(u.email.toLowerCase(), u.id)
    if (data.users.length < 1000) break
  }
  return out
}

/** Long random password nobody knows (demo accounts sign in with Quick Access magic links only). Never logged. */
function randomPassword(): string {
  const b = crypto.getRandomValues(new Uint8Array(24))
  return `${btoa(String.fromCharCode(...b)).replace(/[^A-Za-z0-9]/g, '')}aA1!`
}

/**
 * Seed / repair every demo account and org of §8.3 (idempotent). `rotatePasswords` (default true) replaces each seeded
 * account's password with a random one: the old shared demo password was public (client bundle + git history), and
 * Quick Access never needs a password.
 */
export async function ensureAllDemo(o: { rotatePasswords?: boolean } = {}): Promise<{
  accounts: number; created: number; orgs: number; rotated: number; errors: string[]
}> {
  const existing = await usersByEmail()
  let created = 0
  let orgs = 0
  let rotated = 0
  const errors: string[] = []
  for (const seed of DEMO_ACCOUNTS) {
    try {
      let id = existing.get(seed.email) ?? null
      let isNew = false
      if (!id) {
        id = await ensureAuthUser(seed.email, seed)
        isNew = Boolean(id)
        if (!id) id = (await issueMagicLink(seed.email)).userId // raced with another creator
      }
      if (isNew) created++
      if (!isNew && o.rotatePasswords !== false) {
        const r = await adminClient().auth.admin.updateUserById(id, { password: randomPassword() })
        if (r.error) errors.push(`${seed.email}: password rotation failed: ${r.error.message}`)
        else rotated++
      }
      const r = await ensureDemoRows(seed, id, { created: isNew, force: true })
      orgs += r.orgs
      if (r.orgError) errors.push(`${seed.email}: ${r.orgError}`)
    } catch (e) {
      errors.push(`${seed.email}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { accounts: DEMO_ACCOUNTS.length, created, orgs, rotated, errors }
}
