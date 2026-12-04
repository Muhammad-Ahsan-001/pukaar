// THE single place for every AI model ID (docs/CONTRACT-PUKAAR.md §7). OpenAI is the only AI provider.
// Each task has an OpenAI `primary` and an OpenAI `fallback` tried automatically when the primary fails
// (timeout / transient 429 / 5xx / bad output). Quota and billing errors are fatal: no fallback (aiCore.ts).
// The browser never contains a model ID: the Realtime model reaches it only as RealtimeSessionResponse.model.
// Scripts (scripts/gen-voice-prompts.mjs, scripts/seed.mjs) copy IDs from MODEL_ROLES — keep them in sync.

export const OPENAI_BASE = 'https://api.openai.com/v1'

export const MODEL_ROLES = {
  realtime: 'gpt-realtime-2.1',            // speech-to-speech over WebRTC (GA)
  realtime_mini: 'gpt-realtime-2.1-mini',  // mint fallback only
  transcribe: 'gpt-transcribe',            // voice notes + Realtime input transcription, languages ['ur','en']
  transcribe_fallback: 'gpt-4o-transcribe',// single language 'ur'
  fast: 'gpt-6-luna',                      // classification / extraction / intake slots, effort 'none'
  fast_fallback: 'gpt-6.1-terra',
  reason: 'gpt-6.2-sol',                   // conversation reasoning (turn/text Hamdard, advisor), effort 'low' (rejects 'none')
  reason_fallback: 'gpt-6.1-terra',
  vision: 'gpt-6.1-terra',                 // food photo, prescription, claim check; detail 'auto'
  vision_fallback: 'gpt-6-luna',
  embedding: 'text-embedding-3-large',     // dimensions 1536; never mix models in one column
  embedding_dims: 1536,
  tts: 'gpt-4o-mini-tts-2025-12-15',       // turn-mode replies; Urdu instructions
  tts_fallback: 'tts-1',
  default_voice: 'marin',
  tts_fallback_voice: 'alloy',
} as const

/** Voices offered by the Hamdard voice picker (profiles.hamdard_voice check constraint mirrors this list). */
export const REALTIME_VOICES = ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'] as const
export const REALTIME_TRANSCRIBE_LANGUAGES = ['ur', 'en'] as const

// task -> {primary, fallback}; there is deliberately NO `reason` key here (old callers must fail to compile)
export const MODELS = {
  stt:          { primary: MODEL_ROLES.transcribe, fallback: MODEL_ROLES.transcribe_fallback },
  fast:         { primary: MODEL_ROLES.fast,       fallback: MODEL_ROLES.fast_fallback },
  extract:      { primary: MODEL_ROLES.fast,       fallback: MODEL_ROLES.fast_fallback },
  verify:       { primary: MODEL_ROLES.fast,       fallback: MODEL_ROLES.fast_fallback },   // was MODELS.reason
  conversation: { primary: MODEL_ROLES.reason,     fallback: MODEL_ROLES.reason_fallback },
  vision:       { primary: MODEL_ROLES.vision,     fallback: MODEL_ROLES.vision_fallback },
  digest:       { primary: MODEL_ROLES.fast,       fallback: MODEL_ROLES.fast_fallback },
  embed:        { primary: MODEL_ROLES.embedding,  fallback: MODEL_ROLES.embedding, dimensions: MODEL_ROLES.embedding_dims },
  tts:          { primary: MODEL_ROLES.tts,        fallback: MODEL_ROLES.tts_fallback, voice: MODEL_ROLES.default_voice, fallbackVoice: MODEL_ROLES.tts_fallback_voice },
  realtime:     { primary: MODEL_ROLES.realtime,   fallback: MODEL_ROLES.realtime_mini },
} as const

/** Reasoning effort per task for GPT-6 Responses calls (never send temperature / top_p). */
export const EFFORT = { fast: 'none', extract: 'low', verify: 'low', conversation: 'low', digest: 'low', vision: 'low', realtime: 'low' } as const

/** Legacy default used by openai.ts when a caller passes no effort. */
export const REASONING_EFFORT = 'low' as const
