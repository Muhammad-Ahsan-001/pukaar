// Typed wrappers for the W1 auth Edge Functions (docs/CONTRACT-PUKAAR.md §6.3). Owner: W1.
import { callFunction } from '../api'
import type { DemoLoginRequest, DemoLoginResponse, Lang, PhoneSessionRequest, PhoneSessionResponse } from '../contract'

/** Quick Access: one tap → magic-link token_hash for the demo account (verify with supabase.auth.verifyOtp). */
export function demoLogin(req: DemoLoginRequest): Promise<DemoLoginResponse> {
  return callFunction<DemoLoginResponse>('demo-login', req)
}

/** Mock OTP start / verify: the same phone always maps to the same account. */
export function phoneSession(req: PhoneSessionRequest): Promise<PhoneSessionResponse> {
  return callFunction<PhoneSessionResponse>('phone-session', req)
}

/** voice-profile `mode: 'phone'`: the mobile number said aloud → digits (+ read-back sentence and clip). */
export interface VoicePhoneResponse {
  transcript: string
  no_speech: boolean
  phone: { digits: string; e164: string | null }
  confirm: { en: string; ur: string }
  confirm_audio_url?: string
}

export function voicePhone(req: { audio_path?: string; text?: string; ui_language: Lang }): Promise<VoicePhoneResponse> {
  return callFunction<VoicePhoneResponse>('voice-profile', { ...req, mode: 'phone' })
}
