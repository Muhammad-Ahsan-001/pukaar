// Short dashboard chime + audio-unlock state (docs/CONTRACT-PUKAAR.md §6.3). Owner: W6.
// chime('new'): three rising notes (new request / alert); chime('info'): two soft notes (new info, donor arrived).
// Respects the dashboard sound toggle, isDisguised() and the audio unlock; never throws. W8 / W9 call chime('new').
import { audioContext, canPlay, useAudioUnlocked, vibrate } from './audio'

const NOTES: Record<'new' | 'info', { freq: number; at: number; dur: number; gain: number }[]> = {
  new: [
    { freq: 660, at: 0, dur: 0.16, gain: 0.35 },
    { freq: 880, at: 0.17, dur: 0.16, gain: 0.38 },
    { freq: 1320, at: 0.34, dur: 0.28, gain: 0.4 },
  ],
  info: [
    { freq: 784, at: 0, dur: 0.14, gain: 0.22 },
    { freq: 1046, at: 0.16, dur: 0.22, gain: 0.24 },
  ],
}

let lastAt = 0

export function chime(kind: 'new' | 'info' = 'new'): void {
  try {
    if (!canPlay()) return
    // several realtime events in one burst make one sound, not a machine-gun
    const nowMs = Date.now()
    if (nowMs - lastAt < 700) return
    lastAt = nowMs
    const c = audioContext()
    if (!c) return
    if (c.state === 'suspended') void c.resume().catch(() => { /* still locked: silent */ })
    const t0 = c.currentTime + 0.02
    for (const n of NOTES[kind] ?? NOTES.new) {
      const osc = c.createOscillator()
      const gain = c.createGain()
      osc.type = 'sine'
      osc.frequency.value = n.freq
      const start = t0 + n.at
      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(n.gain, start + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + n.dur)
      osc.connect(gain)
      gain.connect(c.destination)
      osc.start(start)
      osc.stop(start + n.dur + 0.02)
    }
    if (kind === 'new') vibrate([180, 90, 180])
  } catch {
    /* never throws */
  }
}

/** True once the browser allows this page to play sound (after the first tap / "Start shift"). */
export function useAlarmUnlocked(): boolean {
  return useAudioUnlocked()
}
