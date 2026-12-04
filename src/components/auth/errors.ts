// Turns Supabase Auth / PostgREST / Edge Function errors into a friendly i18n key (+ the raw detail for debugging).
// Owner: W1. Server error bodies that carry their own bilingual text ({message_en, message_ur}) win over the key.

export interface FriendlyError {
  key: string
  detail: string
  /** bilingual text sent by an Edge Function (phone-session, demo-login, ai_quota) */
  message?: { en: string; ur: string }
}

function readField(e: unknown, field: string): string {
  if (e && typeof e === 'object' && field in e) {
    const v = (e as Record<string, unknown>)[field]
    if (typeof v === 'string' || typeof v === 'number') return String(v)
  }
  return ''
}

function serverMessage(e: unknown): { en: string; ur: string } | undefined {
  const body = e && typeof e === 'object' ? (e as { body?: unknown }).body : undefined
  const en = readField(body, 'message_en')
  const ur = readField(body, 'message_ur')
  return en || ur ? { en: en || ur, ur: ur || en } : undefined
}

/** RPC / Edge Function codes (raise exception '<code>' or {code}) → i18n key. */
const CODE_KEYS: [needle: string, key: string][] = [
  ['demo_admin_readonly', 'auth.err_demoReadonly'],
  ['demo_locked', 'auth.err_demoLocked'],
  ['org_type_role_mismatch', 'auth.err_orgTypeRole'],
  ['invalid_phone', 'auth.err_invalidPhone'],
  ['phone_in_use', 'auth.err_phoneInUse'],
  ['phone_reserved', 'auth.err_phoneReserved'],
  ['phone_email_account', 'auth.err_phoneReserved'],
  ['invalid_code', 'auth.err_code'],
  ['code_expired', 'auth.err_codeExpired'],
  ['code_used', 'auth.err_codeExpired'],
  ['too_many_attempts', 'auth.err_codeExpired'],
  ['anonymous_not_allowed', 'auth.err_anonRole'],
  ['not_a_guest', 'auth.err_generic'],
  ['otp_expired', 'auth.err_linkExpired'],
  ['token has expired', 'auth.err_linkExpired'],
  ['not_available', 'auth.err_unavailable'],
  ['auth_unavailable', 'auth.err_unavailable'],
  ['demo_seed_failed', 'auth.err_unavailable'],
  ['ai_quota', 'auth.err_aiBusy'],
]

export function friendlyError(e: unknown): FriendlyError {
  const message = e instanceof Error ? e.message : readField(e, 'message') || String(e ?? '')
  const code = readField(e, 'code').toLowerCase()
  const name = readField(e, 'name')
  const status = Number(readField(e, 'status')) || 0
  const m = message.toLowerCase()
  const has = (...needles: string[]) => needles.some((n) => code === n || m.includes(n))
  const online = typeof navigator === 'undefined' || navigator.onLine !== false
  const fetchFailed = name === 'AuthRetryableFetchError' || name === 'FunctionsFetchError' ||
    m.includes('failed to fetch') || m.includes('networkerror') || m.includes('network request failed') ||
    m.includes('load failed') || m.includes('failed to send a request')

  let key = 'auth.err_generic'
  const coded = CODE_KEYS.find(([needle]) => has(needle))
  if (coded) key = coded[1]
  else if (has('invalid_credentials', 'invalid login credentials')) key = 'auth.err_invalidCredentials'
  else if (has('email_not_confirmed', 'email not confirmed')) key = 'auth.err_emailNotConfirmed'
  else if (has('user_already_exists', 'email_exists', 'already registered', 'already been registered')) key = 'auth.err_userExists'
  else if (has('weak_password', 'password should be', 'password is too')) key = 'auth.err_weakPassword'
  else if (has('anonymous_provider_disabled', 'anonymous sign-ins are disabled')) key = 'auth.err_anonDisabled'
  else if (has('signup_disabled', 'signups not allowed')) key = 'auth.err_signupDisabled'
  else if (has('over_request_rate_limit', 'over_email_send_rate_limit', 'rate limit', 'rate_limited') || status === 429) key = 'auth.err_rateLimit'
  else if (has('email_address_invalid', 'invalid email', 'unable to validate email')) key = 'auth.needEmail'
  // offline = "No internet"; online but the server does not answer (paused project, outage) = "service unavailable"
  else if (fetchFailed) key = online ? 'auth.err_unavailable' : 'auth.err_network'
  else if (!online) key = 'auth.err_network'
  else if (status >= 500 || (status === 0 && name === 'FunctionsRelayError')) key = 'auth.err_unavailable'
  else if (code === '42501' || status === 403 || has('not allowed', 'forbidden', 'permission denied', 'not_admin')) key = 'auth.err_notAllowed'

  return { key, detail: message, message: serverMessage(e) }
}
