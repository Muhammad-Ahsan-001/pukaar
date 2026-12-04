// Generate the pre-recorded Pukaar voice-guide clips (Urdu + English) with OpenAI TTS. Owner: W10.
//   node scripts/gen-voice-prompts.mjs            only new/changed prompts
//   node scripts/gen-voice-prompts.mjs --force    regenerate everything
//   node scripts/gen-voice-prompts.mjs --dry-run  list what would be generated (no API calls, no key needed)
// Source text: src/lib/voice/prompts.json  ->  public/voice/<lang>/<id>.mp3 (+ public/voice/manifest.json hashes)
// The TTS model ID is read from supabase/functions/_shared/models.ts (MODEL_ROLES.tts): model IDs live in one file.
// The key is read from supabase/functions/.env (OPENAI_API_KEY) and is never printed.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const force = process.argv.includes('--force')
const dryRun = process.argv.includes('--dry-run')

const modelsSrc = readFileSync(join(ROOT, 'supabase/functions/_shared/models.ts'), 'utf8')
const MODEL = (modelsSrc.match(/^\s*tts:\s*'([^']+)'/m) || [])[1]
const FALLBACK_MODEL = (modelsSrc.match(/^\s*tts_fallback:\s*'([^']+)'/m) || [])[1]
// tts-1 only knows the classic voices (marin / cedar are gpt-4o-mini-tts voices): use models.ts's fallback voice
const FALLBACK_VOICE = (modelsSrc.match(/^\s*tts_fallback_voice:\s*'([^']+)'/m) || [])[1] || 'alloy'
if (!MODEL) { console.error('MODEL_ROLES.tts not found in supabase/functions/_shared/models.ts'); process.exit(1) }

let KEY = ''
if (!dryRun) {
  const envFile = join(ROOT, 'supabase/functions/.env')
  KEY = existsSync(envFile) ? ((readFileSync(envFile, 'utf8').match(/^OPENAI_API_KEY=(.+)$/m) || [])[1]?.trim() ?? '') : ''
  if (!KEY) { console.error('OPENAI_API_KEY missing in supabase/functions/.env'); process.exit(1) }
}

const VOICES = { ur: 'marin', en: 'cedar' }
const INSTRUCTIONS = {
  ur: 'Speak in warm, natural Pakistani Urdu (not Hindi), slowly and very clearly, like a kind elder brother or sister helping someone who cannot read. Calm, respectful, never rushed. Pause briefly between sentences. Say the brand name Pukaar as "pu-kaar" and Hamdard as "ham-dard".',
  en: 'Speak in warm, clear, friendly English with a gentle Pakistani accent, slowly and calmly, like a kind helper explaining to someone new to smartphones. Say Pukaar as "pu-kaar" and Hamdard as "ham-dard".',
}
const prompts = JSON.parse(readFileSync(join(ROOT, 'src/lib/voice/prompts.json'), 'utf8'))
const outDir = join(ROOT, 'public/voice')
const manifestPath = join(outDir, 'manifest.json')
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {}

async function speak(model, lang, text) {
  return fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      voice: model === MODEL ? VOICES[lang] : FALLBACK_VOICE,
      input: text,
      ...(model.startsWith('tts-1') ? {} : { instructions: INSTRUCTIONS[lang] }),
      response_format: 'mp3',
      speed: lang === 'ur' ? 0.95 : 1,
    }),
  })
}

let made = 0
let failed = 0
for (const [id, texts] of Object.entries(prompts)) {
  for (const lang of ['ur', 'en']) {
    const text = texts[lang]
    const hash = createHash('sha256').update(`${MODEL}|${VOICES[lang]}|${INSTRUCTIONS[lang]}|${text}`).digest('hex').slice(0, 16)
    const file = join(outDir, lang, `${id}.mp3`)
    if (!force && existsSync(file) && manifest[`${lang}/${id}`] === hash) continue
    if (dryRun) { console.log(`would generate ${lang}/${id}`); made++; continue }
    mkdirSync(dirname(file), { recursive: true })
    let r = await speak(MODEL, lang, text)
    if (!r.ok) {
      const body = (await r.text()).slice(0, 300)
      const quota = r.status === 429 && /insufficient_quota|billing/i.test(body)
      if (quota) { console.error(`stopped: OpenAI quota / billing (${lang}/${id}). Add credits, then run again.`); process.exitCode = 1; break }
      if (FALLBACK_MODEL && (r.status === 400 || r.status === 404)) r = await speak(FALLBACK_MODEL, lang, text)
      if (!r.ok) { console.error(`${lang}/${id}: HTTP ${r.status} ${body}`); failed++; process.exitCode = 1; continue }
    }
    writeFileSync(file, Buffer.from(await r.arrayBuffer()))
    manifest[`${lang}/${id}`] = hash
    made++
    console.log(`ok ${lang}/${id}`)
  }
  if (process.exitCode === 1 && failed === 0) break
}
if (!dryRun) writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
console.log(`${dryRun ? 'dry run' : 'done'}: ${made} clip(s)${dryRun ? ' to generate' : ' generated'}${failed ? `, ${failed} failed` : ''} (model ${MODEL})`)
