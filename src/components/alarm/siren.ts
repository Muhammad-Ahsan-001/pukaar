// Looping emergency siren (Web Audio, no files, works offline). Owner: W6.
// Two-tone hi-lo (988 / 740 Hz) square wave through a low-pass filter: piercing on cheap phone speakers without
// clipping. startSiren() returns a stop function; stopping twice is safe. Silent while disguised / sound off.
import { audioContext, canPlay } from './audio'

export function startSiren(o: { volume?: number } = {}): () => void {
  let stopped = false
  try {
    if (!canPlay()) return () => { /* nothing playing */ }
    const c = audioContext()
    if (!c) return () => { /* nothing playing */ }
    if (c.state === 'suspended') void c.resume().catch(() => { /* still locked */ })
    const t0 = c.currentTime + 0.03
    const volume = Math.min(0.8, Math.max(0.05, o.volume ?? 0.5))

    const osc = c.createOscillator()
    osc.type = 'square'
    osc.frequency.value = 864
    // LFO: a square wave at 1.45 Hz moves the pitch between 740 and 988 Hz
    const lfo = c.createOscillator()
    lfo.type = 'square'
    lfo.frequency.value = 1.45
    const depth = c.createGain()
    depth.gain.value = 124
    lfo.connect(depth)
    depth.connect(osc.frequency)

    const lowpass = c.createBiquadFilter()
    lowpass.type = 'lowpass'
    lowpass.frequency.value = 2600
    const gain = c.createGain()
    gain.gain.setValueAtTime(0.0001, t0)
    gain.gain.exponentialRampToValueAtTime(volume, t0 + 0.08)

    osc.connect(lowpass)
    lowpass.connect(gain)
    gain.connect(c.destination)
    osc.start(t0)
    lfo.start(t0)

    return () => {
      if (stopped) return
      stopped = true
      try {
        const t = c.currentTime
        gain.gain.cancelScheduledValues(t)
        gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), t)
        gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.12)
        osc.stop(t + 0.15)
        lfo.stop(t + 0.15)
      } catch { /* already stopped */ }
    }
  } catch {
    return () => { /* nothing playing */ }
  }
}
