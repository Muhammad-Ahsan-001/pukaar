// Qatra safety rules (docs/CONTRACT-PUKAAR.md §8.1, §11 W8): all 64 donor/recipient pairs against the spec table,
// 89 vs 90 days eligibility, fraud flags, dedupe, request parsing (code part). Run: deno test --allow-env supabase/functions/_tests
import assert from 'node:assert/strict'
import {
  BLOOD_GROUPS,
  canDonate,
  compatibleDonorGroups,
  dedupeHash,
  DONATION_INTERVAL_DAYS,
  fraudFlags,
  isEligible,
  parseBloodGroup,
  shouldHold,
} from '../_shared/blood.ts'
import { neededByIso, normHospitalName, parseBloodCode, parseUnits } from '../_shared/bloodParse.ts'
import type { BloodGroup } from '../_shared/contract.ts'

// The spec text, verbatim (recipient <- donors). Parsed here so the test does not reuse the module's table.
const SPEC = 'O- <- O-; O+ <- O+, O-; A- <- A-, O-; A+ <- A+, A-, O+, O-; B- <- B-, O-; B+ <- B+, B-, O+, O-; ' +
  'AB- <- AB-, A-, B-, O-; AB+ <- all'
const ALL: BloodGroup[] = ['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+']
const EXPECTED = new Map<BloodGroup, Set<BloodGroup>>()
for (const part of SPEC.split(';')) {
  const [recipient, donors] = part.split('<-').map((s) => s.trim())
  EXPECTED.set(recipient as BloodGroup, new Set(donors === 'all' ? ALL : donors.split(',').map((d) => d.trim() as BloodGroup)))
}

Deno.test('blood: the spec table covers all 8 groups', () => {
  assert.equal(EXPECTED.size, 8)
  assert.deepEqual([...BLOOD_GROUPS].sort(), [...ALL].sort())
})

Deno.test('blood: all 64 donor/recipient pairs match the spec', () => {
  let checked = 0
  for (const recipient of ALL) {
    for (const donor of ALL) {
      const want = EXPECTED.get(recipient)!.has(donor)
      assert.equal(canDonate(donor, recipient), want, `${donor} -> ${recipient} should be ${want}`)
      checked++
    }
    assert.deepEqual(new Set(compatibleDonorGroups(recipient)), EXPECTED.get(recipient))
  }
  assert.equal(checked, 64)
})

Deno.test('blood: universal donor / recipient sanity', () => {
  for (const g of ALL) assert.equal(canDonate('O-', g), true, `O- gives to ${g}`)
  for (const g of ALL) assert.equal(canDonate(g, 'AB+'), true, `AB+ receives from ${g}`)
  assert.equal(canDonate('O+', 'O-'), false)
  assert.equal(canDonate('A+', 'B+'), false)
  assert.equal(canDonate('AB-', 'A-'), false)
})

Deno.test('blood: compatibleDonorGroups returns a copy', () => {
  const g = compatibleDonorGroups('O-')
  g.push('AB+')
  assert.deepEqual(compatibleDonorGroups('O-'), ['O-'])
})

Deno.test('blood: eligibility 89 days -> no, 90 days -> yes (default interval 90)', () => {
  assert.equal(DONATION_INTERVAL_DAYS, 90)
  const now = Date.parse('2026-12-04T16:00:00Z') // 21:00 PKT, Fri 4 Dec
  const day = 86_400_000
  const at89 = new Date(now - 89 * day).toISOString()
  const at90 = new Date(now - 90 * day).toISOString()
  const r89 = isEligible(at89, now)
  assert.equal(r89.eligible, false)
  assert.ok(r89.nextEligibleAt && Date.parse(r89.nextEligibleAt) > now)
  assert.equal(r89.nextEligibleAt, '2026-12-04T19:00:00.000Z') // midnight PKT starting Sat 5 Dec
  assert.deepEqual(isEligible(at90, now), { eligible: true, nextEligibleAt: null })
})

Deno.test('blood: eligibility with date-only values (Pakistan calendar days)', () => {
  const now = Date.parse('2026-12-04T16:00:00Z')        // 4 Dec PKT
  assert.equal(isEligible('2026-09-05', now).eligible, true)    // 90 days before 4 Dec
  assert.equal(isEligible('2026-09-06', now).eligible, false)   // 89 days
  assert.equal(isEligible('2026-09-06', now).nextEligibleAt, '2026-12-04T19:00:00.000Z')
  // 23:30 PKT on 4 Dec is still 4 Dec in Pakistan even though it is 18:30 UTC
  assert.equal(isEligible('2026-09-06', Date.parse('2026-12-04T18:30:00Z')).eligible, false)
  assert.equal(isEligible('2026-09-06', Date.parse('2026-12-04T19:00:00Z')).eligible, true)
})

Deno.test('blood: eligibility edge cases and configurable interval', () => {
  assert.deepEqual(isEligible(null), { eligible: true, nextEligibleAt: null })
  assert.deepEqual(isEligible('not a date'), { eligible: true, nextEligibleAt: null })
  const now = Date.parse('2026-12-04T16:00:00Z')
  assert.equal(isEligible('2026-11-20', now, 56).eligible, false)
  assert.equal(isEligible('2026-10-09', now, 56).eligible, true)
  assert.equal(isEligible('2026-12-10', now).eligible, false) // future date: never eligible yet
})

Deno.test('blood: fraud flags hold money requests and requests without a hospital', () => {
  const money = fraudFlags({ rawText: 'B+ blood urgent, send Rs 5000 via JazzCash 03001234567', hospital: 'PIMS' })
  assert.ok(money.includes('money_request'))
  assert.equal(shouldHold(money), true)

  const noHosp = fraudFlags({ rawText: 'O- blood chahiye 2 bottles', hospital: null })
  assert.ok(noHosp.includes('no_hospital'))
  assert.equal(shouldHold(noHosp), true)

  const clean = fraudFlags({ rawText: 'A+ 2 units needed at PIMS ward 5 by tonight, attendant Ali', hospital: 'PIMS' })
  assert.deepEqual(clean, [])
  assert.equal(shouldHold(clean), false)

  const chain = fraudFlags({ rawText: 'Forwarded many times. O+ needed at Shifa, please share karein', hospital: 'Shifa' })
  assert.ok(chain.includes('duplicate_forward'))
  assert.ok(chain.includes('urgency_pressure'))
  assert.equal(shouldHold(chain), false)

  assert.ok(fraudFlags({ rawText: '03001234567', hospital: 'PIMS' }).includes('phone_only'))
})

Deno.test('blood: dedupeHash merges reformatted forwards, separates different requests', () => {
  const a = dedupeHash({ bloodGroup: 'B+', hospital: 'PIMS Hospital', phone: '0300-1234567' })
  const b = dedupeHash({ bloodGroup: 'B+', hospital: 'pims', phone: '+92 300 1234567' })
  const c = dedupeHash({ bloodGroup: 'B-', hospital: 'PIMS Hospital', phone: '0300-1234567' })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.match(a, /^bh1_[0-9a-f]{16}$/)
})

Deno.test('blood: parseBloodGroup', () => {
  assert.equal(parseBloodGroup('O+ blood needed'), 'O+')
  assert.equal(parseBloodGroup('need o negative'), 'O-')
  assert.equal(parseBloodGroup('B +ve 2 bags'), 'B+')
  assert.equal(parseBloodGroup('AB-ve'), 'AB-')
  assert.equal(parseBloodGroup('A positive'), 'A+')
  assert.equal(parseBloodGroup('بلڈ گروپ اے بی پازیٹو'), 'AB+')
  assert.equal(parseBloodGroup('blood chahiye'), null)
})

// ---------------------------------------------------------------- request parsing (code part; no AI, no network)

Deno.test('qatra parse: English WhatsApp forward', () => {
  const p = parseBloodCode('Urgent B+ blood needed, 2 bottles, PIMS Hospital Islamabad. Contact 0300-1234567. Please share karein')
  assert.equal(p.blood_group, 'B+')
  assert.equal(p.units, 2)
  assert.equal(p.hospital_name, 'PIMS Hospital, Islamabad')
  assert.equal(p.contact_phone, '+923001234567')
  assert.ok(p.needed_by) // "Urgent" -> about 2 hours from now
})

Deno.test('qatra parse: Urdu and Roman Urdu', () => {
  const ur = parseBloodCode('اے پازیٹو خون کے 2 بیگز کی اشد ضرورت ہے، ہولی فیملی ہسپتال راولپنڈی')
  assert.equal(ur.blood_group, 'A+')
  assert.equal(ur.units, 2)
  assert.equal(ur.hospital_name, 'Holy Family Hospital, Rawalpindi')
  const roman = parseBloodCode('Mega unit platelets AB+ chahiye Shifa mein, do bottle')
  assert.equal(roman.blood_group, 'AB+')
  assert.equal(roman.component, 'platelets')
  assert.equal(roman.hospital_name, 'Shifa International Hospital, Islamabad')
  assert.equal(parseUnits('teen bottle chahiye'), 3)
  assert.equal(parseUnits('blood chahiye'), null)
})

Deno.test('qatra parse: needed-by in Pakistan time', () => {
  const base = Date.parse('2026-12-04T10:00:00Z') // 15:00 PKT
  assert.equal(neededByIso('aaj raat', base), '2026-12-04T17:00:00.000Z') // 22:00 PKT
  assert.equal(neededByIso('3 ghante mein', base), '2026-12-04T13:00:00.000Z')
  assert.equal(neededByIso('urgent', base), '2026-12-04T12:00:00.000Z')
  assert.equal(neededByIso('', base), null)
})

Deno.test('qatra parse: hospital names match registered orgs', () => {
  assert.equal(normHospitalName('PIMS Hospital (Demo)'), normHospitalName('pims'))
  assert.equal(normHospitalName('Islamabad Blood Bank (Demo)'), 'bloodbank')
})
