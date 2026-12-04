// Local voice-activity gate for Guardian Listening (docs/CONTRACT-PUKAAR.md §8.5). Owner: W7.
// Runs on the phone before any upload: the recorder samples its AnalyserNode ~10x per second; each frame counts as
// speech when it is clearly louder than the running noise floor (RMS) and most of its energy sits in the speech band
// (250-4000 Hz). A 10 s clip with under 15 % speech frames is not uploaded (no transcription, no AI, no data cost).
// Fails open: too few frames (throttled background tab) or no analyser means "upload".

/** Clips below this share of speech frames are skipped (§8.5). */
export const VAD_MIN_SPEECH_RATIO = 0.15
/** Below this many frames the meter knows too little: upload anyway. */
export const VAD_MIN_FRAMES = 12
/** Absolute RMS floor (float samples, 0..1): quieter frames are never speech. */
const ABS_MIN_RMS = 0.01
/** A speech frame is at least this many times louder than the noise floor. */
const FLOOR_FACTOR = 2.2
/** Share of spectral energy that must fall in the speech band. */
const MIN_BAND_SHARE = 0.45
const BAND_LO_HZ = 250
const BAND_HI_HZ = 4000

export interface VadStats {
  frames: number
  speechFrames: number
  /** speechFrames / frames (0..1) */
  ratio: number
  /** loudest frame RMS in the clip (0..1) */
  peakRms: number
  noiseFloor: number
}

/** Root-mean-square of float PCM samples. */
export function frameRms(buf: Float32Array): number {
  let sum = 0
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
  return buf.length ? Math.sqrt(sum / buf.length) : 0
}

/** Share of spectral power (from dB bins) between lo and hi Hz. */
export function bandShare(db: Float32Array, sampleRate: number, fftSize: number, lo = BAND_LO_HZ, hi = BAND_HI_HZ): number {
  const binHz = sampleRate / fftSize
  let band = 0
  let total = 0
  for (let i = 1; i < db.length; i++) {
    const v = db[i]
    if (!Number.isFinite(v)) continue
    const p = 10 ** (v / 10)
    total += p
    const f = i * binHz
    if (f >= lo && f <= hi) band += p
  }
  return total > 0 ? band / total : 0
}

/** Is this frame speech-like, given the current noise floor? */
export function isSpeechFrame(rms: number, share: number, noiseFloor: number): boolean {
  return rms >= Math.max(ABS_MIN_RMS, noiseFloor * FLOOR_FACTOR) && share >= MIN_BAND_SHARE
}

/** Upload decision for one clip: fail open without enough evidence. */
export function shouldUpload(stats: VadStats | null | undefined): boolean {
  if (!stats || stats.frames < VAD_MIN_FRAMES) return true
  return stats.ratio >= VAD_MIN_SPEECH_RATIO
}

/**
 * Per-clip speech meter over a live AnalyserNode. Call `sample()` on a timer while recording and `take()` when a clip
 * ends (returns the clip's stats and starts the next clip; the noise floor carries over).
 */
export class VadMeter {
  private readonly analyser: AnalyserNode
  private readonly time: Float32Array<ArrayBuffer>
  private readonly freq: Float32Array<ArrayBuffer>
  private frames = 0
  private speech = 0
  private peak = 0
  private floor = 0

  constructor(analyser: AnalyserNode) {
    this.analyser = analyser
    this.time = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))
    this.freq = new Float32Array(new ArrayBuffer(analyser.frequencyBinCount * 4))
  }

  sample(): void {
    // a suspended / closed AudioContext (no user gesture yet: Guardian re-opened after a reload, a backgrounded iOS tab)
    // reads silence: those frames are not counted, so the gate fails open instead of dropping every clip as "quiet"
    if (this.analyser.context.state !== 'running') return
    try {
      this.analyser.getFloatTimeDomainData(this.time)
      this.analyser.getFloatFrequencyData(this.freq)
    } catch {
      return
    }
    const rms = frameRms(this.time)
    // noise floor: follows quiet frames down quickly, creeps up slowly (a long loud stretch cannot become "silence")
    if (this.floor === 0) this.floor = Math.max(rms, 0.002)
    else if (rms < this.floor) this.floor = this.floor * 0.8 + rms * 0.2
    else this.floor = Math.min(this.floor * 1.004, 0.2)
    const share = bandShare(this.freq, this.analyser.context.sampleRate, this.analyser.fftSize)
    this.frames += 1
    if (isSpeechFrame(rms, share, this.floor)) this.speech += 1
    if (rms > this.peak) this.peak = rms
  }

  take(): VadStats {
    const s: VadStats = {
      frames: this.frames,
      speechFrames: this.speech,
      ratio: this.frames ? this.speech / this.frames : 0,
      peakRms: Math.round(this.peak * 1000) / 1000,
      noiseFloor: Math.round(this.floor * 10000) / 10000,
    }
    this.frames = 0
    this.speech = 0
    this.peak = 0
    return s
  }
}
