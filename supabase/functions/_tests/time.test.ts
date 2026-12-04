// Asia/Karachi time rules (docs/CONTRACT-PUKAAR.md §9, §11 W5). Store UTC, compute PKT (+05:00), display PKT.
// Run: deno test supabase/functions/_tests   (results must not depend on the machine's TZ)
import assert from 'node:assert/strict'
import {
  clampCapturedAt,
  fmtCountdown,
  fmtPk,
  fmtPkTime,
  msLeft,
  parseClockTime,
  parseDuration,
  parseSafeFor,
  pkDateKey,
  pkNow,
} from '../_shared/time.ts'

const same = (a: string | null | undefined, b: string) => assert.equal(a ? Date.parse(a) : NaN, Date.parse(b), `${a} vs ${b}`)

Deno.test('time §9: 16:00Z (21:00 PKT) + "6 ghante" -> 22:00Z, shown as 03:00 PKT', () => {
  const base = Date.parse('2026-12-04T16:00:00Z')
  const r = parseSafeFor('6 ghante', base)
  assert.equal(r?.kind, 'relative')
  same(r?.iso, '2026-12-04T22:00:00Z')
  assert.equal(fmtPkTime(r!.iso), '03:00')
  assert.equal(fmtPk(r!.iso, 'en'), '3:00 AM')
  assert.equal(fmtPk(r!.iso, 'en', { date: true }), 'Sat 5 Dec, 3:00 AM')
})

Deno.test('time §9: "raat 10 baje tak" at 21:00 PKT -> 17:00Z the same day', () => {
  const r = parseSafeFor('raat 10 baje tak', Date.parse('2026-12-04T16:00:00Z'))
  assert.equal(r?.kind, 'absolute')
  same(r?.iso, '2026-12-04T17:00:00Z')
})

Deno.test('time §9: "raat 10 baje tak" at 23:00 PKT -> next day 17:00Z', () => {
  const r = parseSafeFor('raat 10 baje tak', Date.parse('2026-12-04T18:00:00Z'))
  same(r?.iso, '2026-12-05T17:00:00Z')
})

Deno.test('time §9: offline captured 18:00 PKT, replayed 20:00 PKT, "4 ghante" -> 22:00 PKT', () => {
  const now = Date.parse('2026-12-04T15:00:00Z')        // 20:00 PKT
  const base = clampCapturedAt('2026-12-04T13:00:00Z', now) // 18:00 PKT
  const r = parseSafeFor('4 ghante', base)
  same(r?.iso, '2026-12-04T17:00:00Z')
  assert.equal(fmtPkTime(r!.iso), '22:00')
})

Deno.test('time: durations in Roman Urdu, Urdu script and English', () => {
  assert.deepEqual(parseDuration('6 hours'), { minutes: 360 })
  assert.deepEqual(parseDuration('۶ گھنٹے'), { minutes: 360 })
  assert.deepEqual(parseDuration('aadha ghanta'), { minutes: 30 })
  assert.deepEqual(parseDuration('dedh ghanta'), { minutes: 90 })
  assert.deepEqual(parseDuration('2-3 ghante'), { minutes: 120 })
  assert.deepEqual(parseDuration('2 se 3 ghante'), { minutes: 120 })
  assert.deepEqual(parseDuration('90 min'), { minutes: 90 })
  assert.deepEqual(parseDuration('half an hour'), { minutes: 30 })
  assert.deepEqual(parseDuration('6 ghante tak theek rahega.'), { minutes: 360 })
  assert.equal(parseDuration('pata nahi'), null)
  assert.equal(parseDuration('constructor ghante'), null)
})

Deno.test('time: clock words resolve to the next occurrence in PKT', () => {
  const base = Date.parse('2026-12-04T16:00:00Z') // 21:00 PKT
  same(parseClockTime('subah tak', base), '2026-12-05T02:00:00Z')   // 07:00 PKT
  same(parseClockTime('shaam tak', base), '2026-12-05T13:00:00Z')   // 18:00 PKT
  same(parseClockTime('dopahar', base), '2026-12-05T08:00:00Z')     // 13:00 PKT
  same(parseClockTime('10 pm', base), '2026-12-04T17:00:00Z')
  same(parseClockTime('22:00', base), '2026-12-04T17:00:00Z')
  same(parseClockTime('kal subah', base), '2026-12-05T02:00:00Z')
  same(parseClockTime('raat 1 baje', base), '2026-12-04T20:00:00Z') // 01:00 PKT Sat
  assert.equal(parseClockTime('6 ghante', base), null)
})

Deno.test('time: PKT calendar day, labels and countdowns', () => {
  assert.equal(pkDateKey(Date.parse('2026-12-04T18:59:00Z')), '2026-12-04') // 23:59 PKT
  assert.equal(pkDateKey(Date.parse('2026-12-04T19:00:00Z')), '2026-12-05') // 00:00 PKT
  assert.equal(pkNow(Date.parse('2026-12-04T16:00:00Z')).label, 'Fri 4 Dec, 21:00 PKT')
  assert.equal(fmtPk('2026-12-04T22:00:00Z', 'ur'), 'رات 3:00')
  assert.equal(fmtCountdown(5 * 3_600_000 + 40 * 60_000, 'en'), '5h 40m')
  assert.equal(fmtCountdown(5 * 3_600_000 + 40 * 60_000, 'ur'), '5 گھنٹے 40 منٹ')
  assert.equal(fmtCountdown(-1000, 'en'), '0m')
  assert.equal(msLeft('2026-12-04T22:00:00Z', Date.parse('2026-12-04T16:20:00Z')), 5 * 3_600_000 + 40 * 60_000)
  assert.equal(msLeft(null), null)
})

Deno.test('time: captured_at is clamped to [now - 24 h, now]', () => {
  const now = Date.parse('2026-12-04T16:00:00Z')
  assert.equal(clampCapturedAt(null, now), now)
  assert.equal(clampCapturedAt('garbage', now), now)
  assert.equal(clampCapturedAt('2026-12-05T16:00:00Z', now), now)                   // future -> now
  assert.equal(clampCapturedAt('2026-12-01T16:00:00Z', now), now - 86_400_000)      // too old -> 24 h
})
