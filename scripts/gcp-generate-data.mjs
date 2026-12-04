// Generates Pukaar seed/test data with Gemini on Google Cloud Agent Platform (billed to the
// Buildathon project gdp-event-3ngmun, i.e. the GDP event credit). Writes to D:/pukaar-antigravity.
import fs from 'node:fs'

const KEY = fs.readFileSync(process.env.GCP_KEY_FILE ?? 'gcp_gemini.key', 'utf8').trim()
const PROJECT = 'gdp-event-3ngmun'
const OUT = 'D:/pukaar-antigravity'
const MODELS = ['gemini-4-neon', 'gemini-3.8-flash']

async function gen(prompt, model) {
  const url = `https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/global/publishers/google/models/${model}:generateContent`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'x-goog-api-key': KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.4, maxOutputTokens: 60000 },
    }),
  })
  const j = await res.json()
  if (!res.ok) throw new Error(`${model} ${res.status} ${JSON.stringify(j).slice(0, 300)}`)
  const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? ''
  return { data: JSON.parse(text), usage: j.usageMetadata, model }
}

async function genRetry(prompt) {
  let last
  for (const m of MODELS) {
    for (let i = 0; i < 3; i++) {
      try { return await gen(prompt, m) } catch (e) { last = e; console.error('retry', m, i, e.message.slice(0, 160)); await new Promise((r) => setTimeout(r, 3000 * (i + 1))) }
    }
  }
  throw last
}

const JOBS = [
  {
    file: 'medicine_catalogue_pk.json', min: 70,
    prompt: `Return a JSON array of 80 commonly sold medicines in Pakistani pharmacies. Each object: {"brand": string, "generic": string (salt), "strength": string, "form": "tablet"|"syrup"|"capsule"|"injection"|"inhaler"|"drops"|"sachet", "therapeutic_class": string, "rx_required": boolean, "typical_price_pkr": {"min": number, "max": number} for a standard pack, "same_salt_alternatives": [Pakistani brand names], "urdu_name": string in Urdu script or ""}. Cover painkillers/antipyretics (e.g. Panadol, Calpol, Brufen), antibiotics (Augmentin, Velosef, Flagyl, Ciproxin), antidiabetics (Glucophage, Getryl, insulin Mixtard), antihypertensives (Norvasc, Tenormin, Loprin), asthma (Ventolin inhaler), antacids/GI (Risek, Gaviscon, Motilium), ORS, vitamins, paediatric syrups, antihistamines. Use realistic Pakistani brands and plausible 2026 price ranges.`,
  },
  {
    file: 'hamdard_test_utterances.json', min: 60,
    prompt: `Return a JSON array of 70 realistic things people in Pakistan would say to an emergency assistant called Hamdard, mixing Urdu script, Roman Urdu and English (about a third each). Categories: food (leftover food donation), fire, accident, hazard, crime_harassment, water, health, blood, medicine, sos. Each object: {"text": string, "language": "ur"|"roman_ur"|"en", "expected_category": string, "expected_urgency": "low"|"medium"|"high"|"critical", "expected_slots": object with any of location_text, people_injured, conscious, heavy_bleeding, people_trapped, spreading, food_type, servings, safe_for_hours, blood_group, units, hospital, medicine_name, strength, quantity, happening_now, safe_to_talk, "notes": string}. Include tricky ones: "pata nahi" answers, relative times like "6 ghante tak theek rahega", landmarks like "Faisal Masjid gate 2 ke paas", "Shaadi hall mein khana bach gaya hai", "Expressway pe accident, 2 log behosh, khoon beh raha hai", and silent / not-safe-to-talk harassment cases.`,
  },
  {
    file: 'islamabad_rawalpindi_places.json', min: 60,
    prompt: `Return a JSON array of 80 well-known landmarks, markets, sectors, hospitals and roads in Islamabad and Rawalpindi, Pakistan. Each object: {"name": string, "aliases": [spellings people use in Roman Urdu and in Urdu script], "type": "landmark"|"market"|"sector"|"hospital"|"road"|"university"|"park"|"transport"|"government", "approx_lat": number, "approx_lon": number, "note": "approximate, verify with OpenStreetMap"}. Include Faisal Masjid, F-6 Markaz/Supermarket, F-7 Jinnah Super, I-8 Markaz, Blue Area, PIMS, Polyclinic, Shifa International, Holy Family Hospital, Benazir Bhutto Hospital, Saddar Rawalpindi, Raja Bazaar, Committee Chowk, Faizabad, Islamabad Expressway, Kashmir Highway, Murree Road, Zero Point, Centaurus Mall, Daman-e-Koh, Lake View Park, Comsats University Islamabad, NUST, Islamabad International Airport.`,
  },
]

const results = await Promise.all(JOBS.map(async (job) => {
  const r = await genRetry(job.prompt)
  const arr = Array.isArray(r.data) ? r.data : (Object.values(r.data).find(Array.isArray) ?? [])
  fs.writeFileSync(`${OUT}/${job.file}`, JSON.stringify(arr, null, 2), 'utf8')
  return { file: job.file, count: arr.length, ok: arr.length >= job.min, model: r.model, tokens: r.usage?.totalTokenCount }
}))
const manifest = {
  generated_at: new Date().toISOString(),
  google_cloud_project: PROJECT,
  api: 'Google Cloud Agent Platform (aiplatform.googleapis.com) generateContent',
  billing: 'GDP Event Credit: Devfest buildathon',
  files: results,
}
fs.writeFileSync(`${OUT}/MANIFEST.json`, JSON.stringify(manifest, null, 2))
console.log(JSON.stringify(manifest, null, 2))
