// Guardian / SOS recorder (docs/CONTRACT-PUKAAR.md §8.5). Owner: W7.
// ONE microphone stream cut into self-contained ~10 s audio files by restarting MediaRecorder for every chunk (each
// file has its own header, so the server can transcribe it alone). Each chunk carries the local voice-activity stats
// (src/lib/vad.ts) so the caller can skip uploading quiet clips. Never plays a sound (the meter runs through a muted
// node). `SosRecorder` is plain JS so the SOS engine keeps recording across React re-mounts; `useSosRecorder` wraps it.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { SOS_CHUNK_SECONDS } from '../lib/sos'
import { VadMeter, type VadStats } from '../lib/vad'

export type SosMicState = 'idle' | 'starting' | 'recording' | 'stopped' | 'denied' | 'unsupported' | 'error'
export interface SosChunk { blob: Blob; mime: string; seq: number; durationMs: number; vad: VadStats | null }

const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
/** Shorter fragments (e.g. the tail when stopping) are dropped: nothing to transcribe in them. */
const MIN_CHUNK_MS = 700
const MIN_CHUNK_BYTES = 200
/** Tracks are released after the recorder's final `stop`; this is the safety net if it never comes. */
const RELEASE_FALLBACK_MS = 2000
/** Recorder errors in a row before giving up on the stream. */
const MAX_SEGMENT_ERRORS = 3
/** Voice-activity sampling period. */
const VAD_SAMPLE_MS = 100

function pickMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return ''
  return MIME_CANDIDATES.find((m) => { try { return MediaRecorder.isTypeSupported(m) } catch { return false } }) ?? ''
}

function getAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
}

export function isSosRecordingSupported(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== 'undefined'
}

interface Segment {
  rec: MediaRecorder
  parts: Blob[]
  startedAt: number
  /** drop this segment's audio when it stops */
  discard: boolean
  /** the next recorder could not start while this one was flushing: start it from this one's onstop */
  restartAfter: boolean
  finished: boolean
}

interface Run {
  stream: MediaStream
  mime: string
  seg: Segment | null
  timer: ReturnType<typeof setTimeout> | null
  vadTimer: ReturnType<typeof setInterval> | null
  stopping: boolean
  released: boolean
  errors: number
  ctx: AudioContext | null
  analyser: AnalyserNode | null
  buf: Uint8Array<ArrayBuffer> | null
  vad: VadMeter | null
  waiters: (() => void)[]
}

export class SosRecorder {
  state: SosMicState = isSosRecordingSupported() ? 'idle' : 'unsupported'
  onChunk: (chunk: SosChunk) => void
  private readonly chunkMs: number
  private run: Run | null = null
  private seq = 0
  private startToken = 0
  private starting = 0
  private listeners = new Set<() => void>()

  constructor(opts: { onChunk: (chunk: SosChunk) => void; chunkSeconds?: number; seqStart?: number }) {
    this.onChunk = opts.onChunk
    this.chunkMs = Math.max(2, opts.chunkSeconds ?? SOS_CHUNK_SECONDS) * 1000
    this.seq = Math.max(0, opts.seqStart ?? 0)
  }

  /** next chunk's sequence number (persist it to continue numbering after a reload) */
  get nextSeq(): number { return this.seq }

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb)
    return () => { this.listeners.delete(cb) }
  }

  getState = (): SosMicState => this.state

  private set(s: SosMicState) {
    if (this.state === s) return
    this.state = s
    this.listeners.forEach((l) => { try { l() } catch { /* listener */ } })
  }

  // ---------------------------------------------------------------- segments
  private releaseRun(run: Run) {
    if (run.released) return
    run.released = true
    if (run.timer) clearTimeout(run.timer)
    if (run.vadTimer) clearInterval(run.vadTimer)
    run.timer = null
    run.vadTimer = null
    run.stream.getTracks().forEach((tr) => tr.stop())
    if (run.ctx && run.ctx.state !== 'closed') void run.ctx.close().catch(() => undefined)
    run.ctx = null
    run.analyser = null
    run.buf = null
    run.vad = null
    run.waiters.splice(0).forEach((w) => w())
  }

  private emit(run: Run, seg: Segment) {
    const vad = run.vad ? run.vad.take() : null
    const dur = performance.now() - seg.startedAt
    if (seg.discard || seg.parts.length === 0 || dur < MIN_CHUNK_MS) return
    const type = seg.rec.mimeType || run.mime || 'audio/webm'
    const blob = new Blob(seg.parts, { type })
    if (blob.size < MIN_CHUNK_BYTES) return
    const seq = this.seq++
    try { this.onChunk({ blob, mime: type, seq, durationMs: Math.round(dur), vad }) } catch { /* consumer error must not kill recording */ }
  }

  private stopSegment(run: Run, seg: Segment) {
    if (seg.rec.state === 'inactive') return // a stop is already in flight: onstop will finish it
    try { seg.rec.stop() } catch { this.finishSegment(run, seg, false) }
  }

  private startSegment(run: Run): boolean {
    let rec: MediaRecorder
    try {
      rec = run.mime ? new MediaRecorder(run.stream, { mimeType: run.mime, audioBitsPerSecond: 32_000 }) : new MediaRecorder(run.stream)
    } catch {
      try { rec = new MediaRecorder(run.stream) } catch { return false }
    }
    const seg: Segment = { rec, parts: [], startedAt: performance.now(), discard: false, restartAfter: false, finished: false }
    rec.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) seg.parts.push(ev.data) }
    rec.onstop = () => this.finishSegment(run, seg, false)
    rec.onerror = () => this.finishSegment(run, seg, true)
    try {
      rec.start(1000) // 1 s slices: the final blob is still one self-contained file per recorder
    } catch {
      return false
    }
    run.seg = seg
    if (run.timer) clearTimeout(run.timer)
    run.timer = setTimeout(() => this.rotate(run), this.chunkMs)
    return true
  }

  /** End the current chunk and immediately begin the next one on the same stream (gap of a few ms). */
  private rotate(run: Run) {
    run.timer = null
    if (run.stopping || run.released) return
    const old = run.seg
    if (!old) return
    run.seg = null // detach first: the old segment's onstop is then a normal rotation, not an unexpected stop
    this.stopSegment(run, old)
    if (run.stopping || run.released || run.seg) return
    if (!this.startSegment(run)) {
      if (old.finished) this.fatal(run)
      else old.restartAfter = true // some browsers refuse a second recorder while the first flushes: retry from its onstop
    }
  }

  private finishSegment(run: Run, seg: Segment, errored: boolean) {
    if (seg.finished) return
    seg.finished = true
    this.emit(run, seg)
    seg.parts = []
    const wasCurrent = run.seg === seg
    if (wasCurrent) run.seg = null
    if (!run.stopping && !run.released && run.seg === null) {
      if (wasCurrent || seg.restartAfter) {
        if (wasCurrent) run.errors += 1
        const live = run.stream.getAudioTracks().some((tr) => tr.readyState === 'live')
        if (!live || run.errors > MAX_SEGMENT_ERRORS || !this.startSegment(run)) this.fatal(run)
      }
    } else if (!errored && !wasCurrent) {
      run.errors = 0 // a normal rotation finished cleanly
    }
    if (run.stopping && !run.seg) this.releaseRun(run)
  }

  private fatal(run: Run) {
    run.stopping = true
    if (run.seg) {
      this.stopSegment(run, run.seg)
      setTimeout(() => this.releaseRun(run), RELEASE_FALLBACK_MS)
    } else {
      this.releaseRun(run)
    }
    if (this.run === run) {
      this.run = null
      this.set('error')
    }
  }

  // ---------------------------------------------------------------- public
  async start(): Promise<void> {
    if (this.run || (this.starting !== 0 && this.starting === this.startToken)) return
    if (!isSosRecordingSupported()) { this.set('unsupported'); return }
    const token = ++this.startToken
    this.starting = token
    this.set('starting')
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        // no noise suppression: we want distant / muffled voices too (phone in a bag or pocket)
        audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
      })
    } catch (e) {
      if (this.starting === token) this.starting = 0
      if (token !== this.startToken) return
      const name = (e as { name?: string })?.name
      this.set(name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError'
        ? 'denied'
        : name === 'NotFoundError' || name === 'NotSupportedError' || name === 'OverconstrainedError' ? 'unsupported' : 'error')
      return
    }
    if (token !== this.startToken) {
      stream.getTracks().forEach((tr) => tr.stop())
      if (this.starting === token) this.starting = 0
      return
    }

    const run: Run = {
      stream, mime: pickMime(), seg: null, timer: null, vadTimer: null, stopping: false, released: false, errors: 0,
      ctx: null, analyser: null, buf: null, vad: null, waiters: [],
    }

    // level meter + voice-activity meter (read on demand). Failure is not fatal: chunks then upload ungated.
    const Ctor = getAudioContextCtor()
    if (Ctor) {
      try {
        const ctx = new Ctor()
        run.ctx = ctx
        if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined)
        const src = ctx.createMediaStreamSource(stream)
        const analyser = ctx.createAnalyser()
        analyser.fftSize = 512
        analyser.smoothingTimeConstant = 0.2
        // Safari only pulls audio through nodes that reach the destination: route via a muted gain (silent).
        const mute = ctx.createGain()
        mute.gain.value = 0
        src.connect(analyser)
        analyser.connect(mute)
        mute.connect(ctx.destination)
        run.analyser = analyser
        run.buf = new Uint8Array(new ArrayBuffer(analyser.fftSize))
        run.vad = new VadMeter(analyser)
        run.vadTimer = setInterval(() => run.vad?.sample(), VAD_SAMPLE_MS)
      } catch {
        if (run.ctx) void run.ctx.close().catch(() => undefined)
        run.ctx = null
        run.analyser = null
        run.vad = null
      }
    }

    // mic taken away (phone call, unplugged headset, permission revoked): keep the audio we have, report error
    stream.getAudioTracks().forEach((tr) => tr.addEventListener('ended', () => {
      if (!run.stopping && !run.released) this.fatal(run)
    }))

    if (!this.startSegment(run)) {
      this.releaseRun(run)
      this.starting = 0
      this.set('error')
      return
    }
    this.run = run
    this.starting = 0
    this.set('recording')
  }

  /** Stop listening. `flush` (default true) emits the partial last chunk; false drops it. Resolves once the mic is released. */
  stop(o: { flush?: boolean } = {}): Promise<void> {
    const flush = o.flush ?? true
    const run = this.run
    if (!run) {
      if (this.starting !== 0) this.startToken++
      if (this.state === 'recording' || this.state === 'starting') this.set('stopped')
      return Promise.resolve()
    }
    this.run = null
    this.set('stopped')
    return new Promise<void>((resolve) => {
      run.waiters.push(resolve)
      run.stopping = true
      if (run.timer) clearTimeout(run.timer)
      run.timer = null
      const seg = run.seg
      if (!seg) { this.releaseRun(run); return }
      seg.discard = !flush
      this.stopSegment(run, seg)
      if (seg.finished && !run.seg) this.releaseRun(run)
      setTimeout(() => this.releaseRun(run), RELEASE_FALLBACK_MS)
    })
  }

  /** Current input level 0..1 (cheap; call from an animation loop only while it is on screen). */
  readLevel = (): number => {
    const run = this.run
    if (!run?.analyser || !run.buf) return 0
    try {
      run.analyser.getByteTimeDomainData(run.buf)
    } catch {
      return 0
    }
    const buf = run.buf
    let sum = 0
    for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v }
    return Math.min(1, Math.sqrt(Math.sqrt(sum / buf.length)) * 1.6)
  }
}

/** React wrapper (one recorder per component; released on unmount). */
export function useSosRecorder(opts: { onChunk: (chunk: SosChunk) => void; chunkSeconds?: number }) {
  const onChunkRef = useRef(opts.onChunk)
  useEffect(() => { onChunkRef.current = opts.onChunk })
  const [rec] = useState(() => new SosRecorder({ onChunk: (c) => onChunkRef.current(c), chunkSeconds: opts.chunkSeconds }))
  const state = useSyncExternalStore(rec.subscribe, rec.getState, rec.getState)
  useEffect(() => () => { void rec.stop({ flush: false }) }, [rec])
  return {
    state,
    start: () => rec.start(),
    stop: (o?: { flush?: boolean }) => rec.stop(o),
    readLevel: rec.readLevel,
  }
}
