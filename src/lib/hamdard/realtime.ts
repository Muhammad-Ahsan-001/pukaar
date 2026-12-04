// OpenAI Realtime (GA) over WebRTC for Hamdard (docs/CONTRACT-PUKAAR.md §5.2). Owner: W3.
// The Edge Function `realtime-session` mints a short-lived client secret; this module does the SDP exchange with
// `calls_url`, plays the remote audio and turns data-channel events into a small set of callbacks. No API key and no
// model ID ever live in the browser (§7.1): the model comes with the secret.
//
// Status mapping (§5.2): listening = speech_started → committed; thinking = response.created → output audio started;
// speaking = output_audio_buffer.started → stopped/cleared; idle otherwise.

export type RealtimeStatus = 'listening' | 'thinking' | 'speaking' | 'idle'

export interface RealtimeFunctionCall { call_id: string; name: string; arguments: string; response_id: string | null }

export interface RealtimeErrorInfo {
  /** the session cannot continue (expired, transport gone): fall back to turn mode */
  fatal: boolean
  /** OpenAI quota / billing exhausted (§7.3) */
  quota: boolean
  type?: string
  code?: string
  message?: string
}

export interface RealtimeHandlers {
  onStatus(s: RealtimeStatus): void
  /** a user audio turn was committed (placeholder bubble, so bubbles keep the spoken order) */
  onUserItem(itemId: string): void
  onUserTranscript(itemId: string, text: string, done: boolean): void
  onAssistantTranscript(itemId: string, text: string, done: boolean): void
  onFunctionCall(c: RealtimeFunctionCall): void
  onResponseDone(r: { id: string | null; status: string; quota: boolean }): void
  onError(e: RealtimeErrorInfo): void
  /** transport closed without close() being called */
  onClosed(reason: string): void
}

export class RealtimeConnectError extends Error {
  code: string
  constructor(code: string) {
    super(code)
    this.name = 'RealtimeConnectError'
    this.code = code
  }
}

const QUOTA_CODES = new Set([
  'insufficient_quota', 'billing_hard_limit_reached', 'credit_balance_exhausted', 'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded', 'organization_usage_limit_exceeded',
])

type Json = Record<string, unknown>

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function isQuota(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { type?: unknown; code?: unknown }
  return e.type === 'insufficient_quota' || (typeof e.code === 'string' && QUOTA_CODES.has(e.code))
}

/** Hamdard's live voice connection. Create with RealtimeConnection.connect(). */
export class RealtimeConnection {
  private pc: RTCPeerConnection
  private dc: RTCDataChannel
  private audio: HTMLAudioElement
  private stream: MediaStream
  private h: RealtimeHandlers
  private closed = false
  private listening = false
  private thinking = false
  private speaking = false
  private responseActive = false
  private pendingCreate = false
  private lastStatus: RealtimeStatus = 'idle'
  private userText = new Map<string, string>()
  private asstText = new Map<string, string>()
  private seenCalls = new Set<string>()
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null
  private outputMuted = false
  private silent = false

  private constructor(pc: RTCPeerConnection, dc: RTCDataChannel, audio: HTMLAudioElement, stream: MediaStream, h: RealtimeHandlers) {
    this.pc = pc
    this.dc = dc
    this.audio = audio
    this.stream = stream
    this.h = h
  }

  /**
   * Open the WebRTC session: data channel before the offer, SDP POST to `callsUrl` with the client secret, wait until
   * the data channel is open. Rejects (and releases everything) after `timeoutMs` (§5.1: 8 s → turn mode).
   * The caller owns `stream` until this resolves; afterwards close() stops its tracks.
   */
  static async connect(o: {
    secret: string
    callsUrl: string
    stream: MediaStream
    handlers: RealtimeHandlers
    timeoutMs?: number
    muted?: boolean
  }): Promise<RealtimeConnection> {
    const deadline = Date.now() + (o.timeoutMs ?? 8000)
    const pc = new RTCPeerConnection()
    const audio = document.createElement('audio')
    audio.autoplay = true
    audio.setAttribute('playsinline', '')
    audio.muted = Boolean(o.muted)
    pc.ontrack = (e) => {
      audio.srcObject = e.streams[0] ?? new MediaStream([e.track])
      void audio.play().catch(() => undefined)
    }
    for (const track of o.stream.getAudioTracks()) pc.addTrack(track, o.stream)
    // §5.2: the events channel must exist before createOffer()
    const dc = pc.createDataChannel('oai-events')
    const conn = new RealtimeConnection(pc, dc, audio, o.stream, o.handlers)
    conn.outputMuted = Boolean(o.muted)
    dc.onmessage = (m) => conn.onMessage(m.data)

    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new RealtimeConnectError('timeout')) }, Math.max(1000, deadline - Date.now()))
    })
    timeout.catch(() => undefined) // raced below; never an unhandled rejection
    const opened = new Promise<void>((resolve, reject) => {
      if (dc.readyState === 'open') { resolve(); return }
      dc.onopen = () => resolve()
      dc.onclose = () => reject(new RealtimeConnectError('channel_closed'))
    })
    opened.catch(() => undefined)

    try {
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      const res = await Promise.race([
        fetch(o.callsUrl, {
          method: 'POST',
          body: offer.sdp ?? '',
          headers: { Authorization: `Bearer ${o.secret}`, 'Content-Type': 'application/sdp' },
          signal: abort.signal,
        }),
        timeout,
      ])
      if (!res.ok) throw new RealtimeConnectError(`sdp_${res.status}`)
      const sdp = await Promise.race([res.text(), timeout])
      await pc.setRemoteDescription({ type: 'answer', sdp })
      await Promise.race([opened, timeout])
    } catch (e) {
      if (timer) clearTimeout(timer)
      conn.closed = true
      conn.teardown()
      throw e instanceof RealtimeConnectError ? e : new RealtimeConnectError(e instanceof Error ? e.message : 'connect_failed')
    }
    if (timer) clearTimeout(timer)
    conn.wireLifecycle()
    return conn
  }

  get isOpen(): boolean {
    return !this.closed && this.dc.readyState === 'open'
  }

  /** Send one client event (ignored once closed). */
  send(event: Json): boolean {
    if (!this.isOpen) return false
    try {
      this.dc.send(JSON.stringify(event))
      return true
    } catch {
      return false
    }
  }

  /** Ask the model to speak now (after a tool result, a typed message or a status update). Queued while one is running. */
  requestResponse(): void {
    if (this.responseActive) { this.pendingCreate = true; return }
    if (this.send({ type: 'response.create' })) this.responseActive = true
  }

  /** §5.2: tool result = function_call_output item, then response.create (by the caller, once per batch). */
  sendFunctionOutput(callId: string, output: unknown): void {
    this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(output ?? {}) } })
  }

  /** A typed message or quick reply from the user; interrupts Hamdard if it is talking. */
  sendUserText(text: string): void {
    if (this.speaking) this.send({ type: 'output_audio_buffer.clear' })
    if (this.responseActive) {
      this.send({ type: 'response.cancel' })
      this.responseActive = false
    }
    this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
    this.requestResponse()
  }

  /** A system note for the model (status update), then let it speak. */
  sendSystemText(text: string): void {
    this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'system', content: [{ type: 'input_text', text }] } })
    this.requestResponse()
  }

  /** §5.2 silent mode: text-only output, remote audio muted, microphone off (the user types). */
  setSilent(on: boolean): void {
    this.silent = on
    this.send({ type: 'session.update', session: { type: 'realtime', output_modalities: [on ? 'text' : 'audio'] } })
    this.applyMute()
    this.setMicEnabled(!on)
    if (on && this.speaking) this.send({ type: 'output_audio_buffer.clear' })
  }

  /** Mute Hamdard's voice locally (disguise mode) without changing the session. */
  setOutputMuted(on: boolean): void {
    this.outputMuted = on
    this.applyMute()
  }

  setMicEnabled(on: boolean): void {
    for (const t of this.stream.getAudioTracks()) t.enabled = on
  }

  get micEnabled(): boolean {
    return this.stream.getAudioTracks().some((t) => t.enabled)
  }

  /** Hang up. Never fires onClosed. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.teardown()
  }

  // ------------------------------------------------------------------ internals

  private applyMute(): void {
    this.audio.muted = this.outputMuted || this.silent
  }

  private teardown(): void {
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer)
    this.disconnectTimer = null
    try { this.dc.close() } catch { /* already closed */ }
    try { this.pc.getSenders().forEach((s) => s.track?.stop()) } catch { /* ignore */ }
    this.stream.getTracks().forEach((t) => t.stop())
    try { this.pc.close() } catch { /* ignore */ }
    try {
      this.audio.pause()
      this.audio.srcObject = null
    } catch { /* ignore */ }
  }

  private lost(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.teardown()
    this.h.onClosed(reason)
  }

  private wireLifecycle(): void {
    this.dc.onclose = () => this.lost('channel_closed')
    this.dc.onerror = () => this.lost('channel_error')
    this.pc.onconnectionstatechange = () => {
      const s = this.pc.connectionState
      if (s === 'failed' || s === 'closed') { this.lost(`pc_${s}`); return }
      if (s === 'disconnected') {
        // a short Wi-Fi ↔ mobile handover recovers by itself; give it a few seconds
        if (!this.disconnectTimer) this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = null
          if (this.pc.connectionState !== 'connected') this.lost('pc_disconnected')
        }, 6000)
      } else if (s === 'connected' && this.disconnectTimer) {
        clearTimeout(this.disconnectTimer)
        this.disconnectTimer = null
      }
    }
  }

  private emitStatus(): void {
    const s: RealtimeStatus = this.listening ? 'listening' : this.speaking ? 'speaking' : this.thinking ? 'thinking' : 'idle'
    if (s === this.lastStatus) return
    this.lastStatus = s
    this.h.onStatus(s)
  }

  private functionCall(item: Json, responseId: string | null): void {
    if (item.type !== 'function_call') return
    const callId = str(item.call_id)
    if (!callId || this.seenCalls.has(callId)) return
    this.seenCalls.add(callId)
    this.h.onFunctionCall({ call_id: callId, name: str(item.name), arguments: str(item.arguments) || '{}', response_id: responseId })
  }

  private onMessage(raw: unknown): void {
    let ev: Json
    try {
      ev = JSON.parse(typeof raw === 'string' ? raw : '') as Json
    } catch {
      return
    }
    const type = str(ev.type)
    switch (type) {
      case 'input_audio_buffer.speech_started':
        this.listening = true
        this.emitStatus()
        break
      case 'input_audio_buffer.committed': {
        this.listening = false
        const id = str(ev.item_id)
        if (id) this.h.onUserItem(id)
        this.emitStatus()
        break
      }
      case 'input_audio_buffer.cleared':
      case 'input_audio_buffer.timeout_triggered':
        this.listening = false
        this.emitStatus()
        break
      case 'conversation.item.input_audio_transcription.delta': {
        const id = str(ev.item_id)
        if (!id) break
        const text = (this.userText.get(id) ?? '') + str(ev.delta)
        this.userText.set(id, text)
        this.h.onUserTranscript(id, text, false)
        break
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const id = str(ev.item_id)
        if (!id) break
        const text = str(ev.transcript) || this.userText.get(id) || ''
        this.userText.delete(id)
        this.h.onUserTranscript(id, text.trim(), true)
        break
      }
      case 'conversation.item.input_audio_transcription.failed': {
        const id = str(ev.item_id)
        if (!id) break
        const text = this.userText.get(id) ?? ''
        this.userText.delete(id)
        this.h.onUserTranscript(id, text.trim(), true)
        break
      }
      case 'response.created':
        this.responseActive = true
        this.thinking = true
        this.emitStatus()
        break
      case 'response.output_audio_transcript.delta':
      case 'response.output_text.delta': {
        const id = str(ev.item_id)
        if (!id) break
        const text = (this.asstText.get(id) ?? '') + str(ev.delta)
        this.asstText.set(id, text)
        this.h.onAssistantTranscript(id, text, false)
        break
      }
      case 'response.output_audio_transcript.done':
      case 'response.output_text.done': {
        const id = str(ev.item_id)
        if (!id) break
        const text = str(ev.transcript) || str(ev.text) || this.asstText.get(id) || ''
        this.asstText.delete(id)
        this.h.onAssistantTranscript(id, text.trim(), true)
        break
      }
      case 'output_audio_buffer.started':
        this.speaking = true
        this.thinking = false
        this.emitStatus()
        break
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        this.speaking = false
        this.emitStatus()
        break
      case 'response.output_item.done': {
        const item = ev.item as Json | undefined
        if (item) this.functionCall(item, str(ev.response_id) || null)
        break
      }
      case 'response.done': {
        const r = (ev.response ?? {}) as Json
        const id = str(r.id) || null
        for (const item of Array.isArray(r.output) ? (r.output as Json[]) : []) this.functionCall(item, id)
        const status = str(r.status) || 'completed'
        const details = (r.status_details ?? {}) as Json
        const quota = isQuota(details.error)
        this.responseActive = false
        this.thinking = false
        this.emitStatus()
        this.h.onResponseDone({ id, status, quota })
        if (this.pendingCreate && !quota) {
          this.pendingCreate = false
          this.requestResponse()
        }
        break
      }
      case 'error': {
        const err = (ev.error ?? {}) as Json
        const code = str(err.code)
        const etype = str(err.type)
        if (code === 'conversation_already_has_active_response') {
          this.responseActive = true
          this.pendingCreate = true
          break
        }
        if (code === 'response_cancel_not_active') { this.responseActive = false; break }
        const quota = isQuota(err)
        const fatal = quota || code === 'session_expired' || etype === 'session_expired' || /session.*(expired|closed)/i.test(str(err.message))
        this.h.onError({ fatal, quota, type: etype || undefined, code: code || undefined, message: str(err.message) || undefined })
        break
      }
      default:
        break
    }
  }
}

/** Microphone for the Realtime session: echo cancellation matters because Hamdard talks through the speaker. */
export async function openMic(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  })
}

/** True when getUserMedia failed because the user (or policy) refused the microphone. */
export function isMicDenied(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name
  return name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError'
}
