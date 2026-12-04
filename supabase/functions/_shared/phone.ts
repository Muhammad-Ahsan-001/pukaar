// Pakistani mobile numbers (docs/CONTRACT-PUKAAR.md §8.4). Server copy: supabase/functions/_shared/phone.ts;
// client copy: src/lib/phone.ts (byte-identical); SQL mirrors: normalize_pk_phone() (W1) and mask_phone() (F0).
// Never map a phone to a demo, responder, admin or command account (enforced by the phone-session function).

/** Arabic-Indic (٠-٩) and Urdu (۰-۹) digits -> ASCII. */
function asciiDigits(s: string): string {
  return s
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06F0))
}

/**
 * '+923XXXXXXXXX' or null. Accepts 03…, 3…, 923…, +923…, 00923…, with spaces / dashes / dots / brackets and
 * Urdu or Arabic digits. Mobile numbers only (national part 3 + 9 digits).
 */
export function normalizePkPhone(input: string): string | null {
  if (typeof input !== 'string') return null
  const raw = asciiDigits(input).trim()
  if (!raw) return null
  const plus = raw.startsWith('+')
  let d = raw.replace(/\D/g, '')
  if (plus) {
    if (!d.startsWith('92')) return null
    d = d.slice(2)
  } else if (d.startsWith('0092')) {
    d = d.slice(4)
  } else if (d.startsWith('92') && d.length === 12) {
    d = d.slice(2)
  } else if (d.startsWith('0') && d.length === 11) {
    d = d.slice(1)
  }
  return /^3\d{9}$/.test(d) ? `+92${d}` : null
}

/** '+92 3•• ••• •567' (last 3 digits only) for every public / cross-user view; null stays null. */
export function maskPhone(e164: string | null): string | null {
  if (e164 == null) return null
  const d = String(e164).replace(/\D/g, '')
  if (!d) return null
  return `+92 3•• ••• •${d.slice(-3)}`
}
