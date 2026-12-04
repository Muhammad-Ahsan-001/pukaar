// Hamdard slot logic: the §12 demo flows come out of code, not AI (docs/CONTRACT-PUKAAR.md §5.4, §11 W4).
// Pure (no DB, no network, no OpenAI). Run: deno test --allow-env supabase/functions/_shared/hamdard/flows.test.ts
import assert from 'node:assert/strict'
import { CONFIRM_PENDING, ruleIntake } from '../agents/intake.ts'
import type { ClientContext } from '../contract.ts'
import { previewAttributes } from '../reportAttributes.ts'
import {
  type ConversationState,
  describe,
  detectLang,
  isCritical,
  isGenericPlace,
  markAsked,
  newState,
  nextStep,
  normalizeSlotValue,
  parseCount,
  parseYesNo,
  rulePlaceText,
  setSlot,
} from './slots.ts'

const BASE = Date.parse('2026-12-04T16:00:00Z') // 21:00 PKT
const ctx: ClientContext = { lat: 33.6679, lng: 73.0745, accuracy_m: null, location_source: 'demo_pin', location_mode: 'islamabad', gps_lat: null, gps_lng: null, ui_language: 'ur' }

/** One turn of the deterministic engine: rules -> slots -> next step (what the orchestrator does without AI). */
function turn(s: ConversationState, text: string): ReturnType<typeof nextStep> {
  const r = ruleIntake(text, s, BASE, false)
  s.language = r.language
  if (!s.category && r.category) {
    s.category = r.category
    s.category_source = 'text'
    if (!s.first_text) s.first_text = text
  }
  for (const sl of r.slots) setSlot(s, { key: sl.key, value: sl.value, value_ur: sl.value_ur ?? null, value_num: sl.value_num ?? null, unit: sl.unit, source: 'text' }, new Date(BASE).toISOString(), { overwrite: sl.key === s.pending })
  if (s.pending && s.slots[s.pending]) s.pending = null
  const step = nextStep(s, true)
  if (step.kind === 'ask') markAsked(s, step.key)
  if (step.kind === 'confirm') s.pending = CONFIRM_PENDING
  return step
}

Deno.test('food demo: servings -> time -> confirm (one time question, pickup defaults to safe_until)', () => {
  const s = newState({ uiLanguage: 'ur', mode: 'text', context: ctx })
  assert.deepEqual(turn(s, 'Shaadi hall mein khana bach gaya hai'), { kind: 'ask', key: 'servings', critical: false })
  assert.equal(s.slots.food_type?.value, 'cooked food')
  assert.deepEqual(turn(s, '80'), { kind: 'ask', key: 'safe_for', critical: false })
  assert.equal(s.slots.servings?.value, '80')
  assert.deepEqual(turn(s, '6 ghante'), { kind: 'confirm' })
  assert.equal(s.slots.safe_for?.value, '6 ghante')
  assert.equal(s.asked.length, 2)
  assert.equal(isCritical(s), false)
  const d = describe(s, 'I-8 Markaz')
  assert.equal(d.roman, '80 logon ka khana, 6 ghante tak theek, I-8 Markaz')
  // derived: 6 ghante at 21:00 PKT -> safe_until 03:00 PKT (22:00 UTC); pickup_until = safe_until (confidence 0.6)
  const views = previewAttributes(Object.values(s.slots), BASE)
  const safe = views.find((v) => v.key === 'safe_until')
  const pickup = views.find((v) => v.key === 'pickup_until')
  assert.equal(safe?.value_ts, '2026-12-04T22:00:00.000Z')
  assert.equal(safe?.value, '03:00')
  assert.equal(pickup?.value_ts, safe?.value_ts)
  assert.equal(pickup?.confidence, 0.6)
})

Deno.test('food in Urdu script and English give the same order', () => {
  const ur = newState({ uiLanguage: 'ur', mode: 'text', context: ctx })
  assert.equal((turn(ur, 'شادی ہال میں کھانا بچ گیا ہے') as { key: string }).key, 'servings')
  assert.equal((turn(ur, 'اسی') as { key: string }).key, 'safe_for')
  assert.equal(turn(ur, 'چھ گھنٹے').kind, 'confirm')
  assert.equal(ur.language, 'ur')
  const en = newState({ uiLanguage: 'en', mode: 'text', context: ctx })
  assert.equal((turn(en, 'There is leftover food from a wedding at our hall') as { key: string }).key, 'servings')
  assert.equal((turn(en, 'about 80 people') as { key: string }).key, 'safe_for')
  assert.equal(turn(en, '6 hours').kind, 'confirm')
  assert.equal(en.language, 'en')
})

Deno.test('accident demo: critical from the first sentence, then "Kitni gaariyan hain?"', () => {
  const s = newState({ uiLanguage: 'ur', mode: 'text', context: ctx })
  const step = turn(s, 'Expressway pe accident, 2 log behosh, khoon beh raha hai')
  assert.equal(s.category, 'accident')
  assert.equal(s.slots.injured_count?.value, '2')
  assert.equal(s.slots.conscious?.value, 'no')
  assert.equal(s.slots.heavy_bleeding?.value, 'yes')
  assert.equal(isCritical(s), true) // dispatch-first before any AI call
  assert.deepEqual(step, { kind: 'ask', key: 'vehicles_count', critical: true })
  assert.deepEqual(turn(s, 'do'), { kind: 'ask', key: 'road_blocked', critical: true })
  assert.equal(s.slots.vehicles_count?.value, '2')
})

Deno.test('at most 3 questions, "pata nahi" accepted and never re-asked', () => {
  const s = newState({ uiLanguage: 'ur', mode: 'text', context: ctx })
  turn(s, 'Gali mein aag lagi hai') // fire: people_trapped, spreading, then extras
  assert.equal(s.pending, 'people_trapped')
  turn(s, 'pata nahi')
  assert.equal(s.slots.people_trapped?.value, 'unknown')
  turn(s, 'haan')
  assert.equal(s.slots.spreading?.value, 'yes')
  const last = turn(s, 'nahi')
  assert.equal(s.asked.length, 3)
  assert.equal(last.kind, 'submit') // critical, no report in this pure test: nothing more is asked
  assert.equal(new Set(s.asked).size, s.asked.length)
})

Deno.test('photo-only food (vision gave food + servings) asks only the time', () => {
  const s = newState({ uiLanguage: 'ur', mode: 'text', context: ctx })
  s.category = 'food'
  s.category_source = 'report'
  s.first_text = 'photo'
  setSlot(s, { key: 'food_type', value: 'biryani', source: 'photo' }, new Date(BASE).toISOString())
  setSlot(s, { key: 'servings', value: '40', source: 'photo' }, new Date(BASE).toISOString())
  assert.deepEqual(nextStep(s, true), { kind: 'ask', key: 'safe_for', critical: false })
})

Deno.test('generic places keep the demo pin; named places are geocoded', () => {
  for (const g of ['Shaadi hall', 'shaadi hall mein', 'mere ghar ke paas', 'gali', 'شادی ہال', 'یہاں', 'wedding hall', 'Islamabad']) {
    assert.equal(isGenericPlace(g), true, g)
  }
  for (const p of ['I-8 Markaz', 'G-9/4', 'Faisal Masjid gate 2 ke paas', 'Expressway', 'Murree Road', 'PIMS', 'آئی 8 مرکز']) {
    assert.equal(isGenericPlace(p), false, p)
  }
  assert.equal(rulePlaceText('Shaadi hall mein khana bach gaya hai'), null)
  assert.equal(rulePlaceText('Expressway pe accident, 2 log behosh'), 'Expressway')
})

Deno.test('parsers: counts, yes/no, unknown, language', () => {
  assert.equal(parseCount('assi'), 80)
  assert.equal(parseCount('taqreeban 150 log'), 150)
  assert.equal(parseCount('do sau'), 200)
  assert.equal(parseCount('۸۰'), 80)
  assert.equal(parseYesNo('pata nahi'), 'unknown')
  assert.equal(parseYesNo('ji haan'), 'yes')
  assert.equal(parseYesNo('koi nahi'), 'no')
  assert.equal(parseYesNo('نہیں'), 'no')
  assert.equal(normalizeSlotValue('people_trapped', 'haan 2 log', BASE)?.value, '2')
  assert.equal(normalizeSlotValue('safe_for', '۶ گھنٹے', BASE)?.value, '6 ghante')
  assert.equal(detectLang('Expressway pe accident hua hai', 'ur', false), 'roman')
  assert.equal(detectLang('accident', 'ur', false), 'ur') // one borrowed word never switches
  assert.equal(detectLang('There was an accident on the expressway', 'ur', false), 'en')
  assert.equal(detectLang('Expressway pe accident hua hai', 'ur', true), 'ur') // spoken Roman Urdu is Urdu
})
