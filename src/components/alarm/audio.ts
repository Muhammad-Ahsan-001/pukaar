// Shared Web Audio state for every dashboard sound (docs/CONTRACT-PUKAAR.md §6.3). Owner: W6.
// One AudioContext per page, unlocked by the first tap anywhere (browsers block audio until a user gesture), a
// per-device sound toggle (localStorage) and the disguise rule (no in-app sound while disguised). Never throws.
import { useSyncExternalStore } from 'react'
import { isDisguised } from '../../lib/disguise'

const SOUND_KEY = 'awaaz.dashboard.sound'

let ctx: AudioContext | null = null
let unlocked = false
const unlockListeners = new Set<() => void>()
const soundListeners = new Set<() => void>()

function emit(set: Set<() => void>) {
  for (const l of set) {
    try { l() } catch { /* listener errors never break audio */ }
  }
}

/** The page's AudioContext (created lazily); null when Web Audio is unavailable. */
export function audioContext(): AudioContext | null {
  if (ctx) return ctx
  try {
    if (typeof window === 'undefined') return null
    const Ctor = window.AudioContext
      ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return null
    ctx = new Ctor()
    ctx.addEventListener?.('statechange', () => {
      const running = ctx?.state === 'running'
      if (running !== unlocked) {
        unlocked = running
        emit(unlockListeners)
      }
    })
    return ctx
  } catch {
    return null
  }
}

/** Call from a user gesture (tap / click). Resumes the context and plays one silent frame (iOS). */
export function unlockAudio(): void {
  const c = audioContext()
  if (!c) return
  try {
    const buf = c.createBuffer(1, 1, 22050)
    const src = c.createBufferSource()
    src.buffer = buf
    src.connect(c.destination)
    src.start(0)
  } catch { /* ignore */ }
  const mark = () => {
    const running = c.state === 'running'
    if (running !== unlocked) {
      unlocked = running
      emit(unlockListeners)
    }
  }
  if (c.state === 'suspended') {
    void c.resume().then(mark, () => { /* still locked */ })
  } else {
    mark()
  }
}

export function isAudioUnlocked(): boolean {
  return unlocked
}

function subscribeUnlock(cb: () => void): () => void {
  unlockListeners.add(cb)
  return () => { unlockListeners.delete(cb) }
}

/** True once the browser lets this page play sound (after the first tap). */
export function useAudioUnlocked(): boolean {
  return useSyncExternalStore(subscribeUnlock, isAudioUnlocked, () => false)
}

// ---------------------------------------------------------------- sound toggle (per device)
export function soundEnabled(): boolean {
  try { return localStorage.getItem(SOUND_KEY) !== '0' } catch { return true }
}

export function setSoundEnabled(on: boolean): void {
  try { localStorage.setItem(SOUND_KEY, on ? '1' : '0') } catch { /* storage unavailable */ }
  emit(soundListeners)
}

function subscribeSound(cb: () => void): () => void {
  soundListeners.add(cb)
  const onStorage = (e: StorageEvent) => { if (e.key === SOUND_KEY) cb() }
  window.addEventListener('storage', onStorage)
  return () => {
    soundListeners.delete(cb)
    window.removeEventListener('storage', onStorage)
  }
}

export function useSoundEnabled(): boolean {
  return useSyncExternalStore(subscribeSound, soundEnabled, () => true)
}

/** May the page make a sound right now? (toggle on, not disguised, Web Audio present) */
export function canPlay(): boolean {
  try {
    return soundEnabled() && !isDisguised() && audioContext() !== null
  } catch {
    return false
  }
}

/** Vibration (Android); silently ignored where unsupported or not allowed, and while disguised. */
export function vibrate(pattern: number | number[]): void {
  try {
    if (isDisguised()) return
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(pattern)
  } catch { /* not allowed (no user activation) */ }
}

export function stopVibration(): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(0)
  } catch { /* ignore */ }
}

// The first tap anywhere unlocks audio for the whole page (dashboards, Command, module panels).
if (typeof window !== 'undefined') {
  const onGesture = () => {
    unlockAudio()
    if (unlocked) {
      window.removeEventListener('pointerdown', onGesture, true)
      window.removeEventListener('keydown', onGesture, true)
    }
  }
  window.addEventListener('pointerdown', onGesture, true)
  window.addEventListener('keydown', onGesture, true)
}
