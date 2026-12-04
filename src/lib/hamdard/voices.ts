// Hamdard voice picker data + per-device conversation preferences (docs/CONTRACT-PUKAAR.md §5.1, §6.3). Owner: W3.
// The choice is stored in profiles.hamdard_voice (client-writable column) and mirrored to localStorage so a guest whose
// profile write failed still gets the voice it picked on this device. The browser never holds a model ID (§7.1).
import { DEFAULT_HAMDARD_VOICE, HAMDARD_VOICES, type HamdardVoice } from '../contract'

export interface VoiceOption {
  id: HamdardVoice
  /** short character of the voice, shown under the name */
  en: string
  ur: string
}

/** The 10 Realtime voices, default first. Descriptions are plain words a first-time user understands. */
export const VOICE_OPTIONS: VoiceOption[] = [
  { id: 'marin', en: 'Warm, like an elder sister', ur: 'نرم، بڑی بہن جیسی' },
  { id: 'cedar', en: 'Deep, like an elder brother', ur: 'گہری، بڑے بھائی جیسی' },
  { id: 'coral', en: 'Cheerful, female', ur: 'خوش مزاج، خاتون' },
  { id: 'sage', en: 'Calm, female', ur: 'پُرسکون، خاتون' },
  { id: 'shimmer', en: 'Bright, female', ur: 'صاف، خاتون' },
  { id: 'ash', en: 'Calm, male', ur: 'پُرسکون، مرد' },
  { id: 'ballad', en: 'Gentle, male', ur: 'دھیمی، مرد' },
  { id: 'echo', en: 'Clear, male', ur: 'صاف، مرد' },
  { id: 'verse', en: 'Lively, male', ur: 'پُرجوش، مرد' },
  { id: 'alloy', en: 'Neutral', ur: 'سادہ' },
]

const VOICE_KEY = 'pukaar.hamdard.voice'
const LOWDATA_KEY = 'pukaar.hamdard.lowdata'

export function isHamdardVoice(v: unknown): v is HamdardVoice {
  return typeof v === 'string' && (HAMDARD_VOICES as string[]).includes(v)
}

export function readLocalVoice(): HamdardVoice | null {
  try {
    const v = localStorage.getItem(VOICE_KEY)
    return isHamdardVoice(v) ? v : null
  } catch {
    return null
  }
}

export function writeLocalVoice(v: HamdardVoice): void {
  try { localStorage.setItem(VOICE_KEY, v) } catch { /* storage unavailable */ }
}

/** This device's last choice wins (it is the newest), then the profile, then the default voice. */
export function preferredVoice(profileVoice?: string | null): HamdardVoice {
  return readLocalVoice() ?? (isHamdardVoice(profileVoice) ? profileVoice : DEFAULT_HAMDARD_VOICE)
}

/** "Low-data mode": always use the turn-based engine (record → reply), never WebRTC. */
export function readLowData(): boolean {
  try { return localStorage.getItem(LOWDATA_KEY) === '1' } catch { return false }
}

export function writeLowData(on: boolean): void {
  try {
    if (on) localStorage.setItem(LOWDATA_KEY, '1')
    else localStorage.removeItem(LOWDATA_KEY)
  } catch { /* storage unavailable */ }
}

type NetInfo = { effectiveType?: string; saveData?: boolean }

/** §5.1: 2G / slow-2G or Data Saver → turn mode instead of Realtime. */
export function isWeakNetwork(): boolean {
  if (typeof navigator === 'undefined') return false
  const c = (navigator as Navigator & { connection?: NetInfo }).connection
  if (!c) return false
  return c.saveData === true || c.effectiveType === 'slow-2g' || c.effectiveType === '2g'
}

/** WebRTC + microphone available in this browser (old WebViews have neither). */
export function canUseRealtime(): boolean {
  return typeof window !== 'undefined' && typeof window.RTCPeerConnection === 'function'
    && Boolean(navigator.mediaDevices?.getUserMedia)
}
