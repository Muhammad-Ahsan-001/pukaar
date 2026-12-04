// Disguise mode (docs/CONTRACT-PUKAAR.md §4.5, §6.3, §8.5). Owner: W7.
// - isDisguised() / onDisguiseChange(): read by W3 / W5 / W6 / W10 to mute every in-app sound while on.
// - setDisguised(on): the SOS page turns it on (black screen) and off (long-press 3 s + PIN). Kept in sessionStorage so
//   a reload of the SOS page comes back black. The service worker is told ({type:'PUKAAR_DISGUISE', on}) so pushes
//   arrive silently (DisguiseSync, W10, mirrors the same message; posting twice is harmless).
// - The 4-digit exit PIN lives only on this device: PBKDF2-SHA256 hash + random salt in localStorage (DECISIONS).
import { useSyncExternalStore } from 'react'

const STATE_KEY = 'pukaar.disguise'
const PIN_KEY = 'pukaar.disguise.pin'
const PBKDF2_ITERATIONS = 120_000
const SW_MSG = 'PUKAAR_DISGUISE'

const listeners = new Set<(on: boolean) => void>()

function readState(): boolean {
  try { return sessionStorage.getItem(STATE_KEY) === '1' } catch { return false }
}

let disguised = readState()

export function isDisguised(): boolean {
  return disguised
}

/** Subscribe to disguise on/off; returns the unsubscribe function. */
export function onDisguiseChange(cb: (on: boolean) => void): () => void {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

function postToWorker(on: boolean): void {
  try {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    navigator.serviceWorker.controller?.postMessage({ type: SW_MSG, on })
  } catch { /* no controller yet */ }
}

/** Turn disguise mode on or off (idempotent). */
export function setDisguised(on: boolean): void {
  if (disguised === on) return
  disguised = on
  try {
    if (on) sessionStorage.setItem(STATE_KEY, '1')
    else sessionStorage.removeItem(STATE_KEY)
  } catch { /* storage unavailable: in-memory only */ }
  postToWorker(on)
  for (const cb of Array.from(listeners)) {
    try { cb(on) } catch { /* a listener must not break the others */ }
  }
}

/** React hook: live disguise state. */
export function useDisguised(): boolean {
  return useSyncExternalStore((cb) => onDisguiseChange(() => cb()), isDisguised, () => false)
}

// ---------------------------------------------------------------- exit PIN (device only)

interface StoredPin { v: 1; alg: 'pbkdf2' | 'fnv'; salt: string; hash: string; iter: number }

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2))
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Fallback when WebCrypto is unavailable (non-secure context): salted FNV-1a, local only. */
function fnv(salt: string, pin: string): string {
  let h = 0x811c9dc5
  const s = `${salt}:${pin}`
  for (let r = 0; r < 2000; r++) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
  }
  return h.toString(16).padStart(8, '0')
}

async function pbkdf2(pin: string, salt: Uint8Array<ArrayBuffer>, iter: number): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('no_subtle')
  const key = await subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits'])
  const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256)
  return toHex(new Uint8Array(bits))
}

function readPin(): StoredPin | null {
  try {
    const raw = localStorage.getItem(PIN_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as StoredPin
    return p && p.v === 1 && typeof p.hash === 'string' && typeof p.salt === 'string' ? p : null
  } catch {
    return null
  }
}

export function isValidPin(pin: string): boolean {
  return /^\d{4}$/.test(pin)
}

export function hasDisguisePin(): boolean {
  return readPin() !== null
}

/** Save a new 4-digit exit PIN (hash only). */
export async function setDisguisePin(pin: string): Promise<void> {
  if (!isValidPin(pin)) throw new Error('invalid_pin')
  const saltBytes = globalThis.crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)))
  const salt = toHex(saltBytes)
  let stored: StoredPin
  try {
    stored = { v: 1, alg: 'pbkdf2', salt, hash: await pbkdf2(pin, saltBytes, PBKDF2_ITERATIONS), iter: PBKDF2_ITERATIONS }
  } catch {
    stored = { v: 1, alg: 'fnv', salt, hash: fnv(salt, pin), iter: 0 }
  }
  localStorage.setItem(PIN_KEY, JSON.stringify(stored))
}

/** Does this PIN open disguise mode? With no PIN saved, any long-press exits (returns true). */
export async function verifyDisguisePin(pin: string): Promise<boolean> {
  const p = readPin()
  if (!p) return true
  if (!isValidPin(pin)) return false
  try {
    const h = p.alg === 'pbkdf2' ? await pbkdf2(pin, fromHex(p.salt), p.iter) : fnv(p.salt, pin)
    // constant-time-ish compare
    let diff = h.length ^ p.hash.length
    for (let i = 0; i < Math.min(h.length, p.hash.length); i++) diff |= h.charCodeAt(i) ^ p.hash.charCodeAt(i)
    return diff === 0
  } catch {
    return false
  }
}

export function clearDisguisePin(): void {
  try { localStorage.removeItem(PIN_KEY) } catch { /* storage unavailable */ }
}
