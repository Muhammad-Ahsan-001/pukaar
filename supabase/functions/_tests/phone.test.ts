// Phone normalisation + masking (docs/CONTRACT-PUKAAR.md §8.4, §11 W1). Owner: W1. Run: deno test supabase/functions/_tests
// The SQL mirror normalize_pk_phone() (20261204001100_w1_auth.sql) follows the same rules; src/lib/phone.ts is a
// byte-identical copy of _shared/phone.ts (same code, checked below; no file-read permission needed).
import assert from 'node:assert/strict'
import { maskPhone, normalizePkPhone } from '../_shared/phone.ts'
import { maskPhone as clientMask, normalizePkPhone as clientNormalize } from '../../../src/lib/phone.ts'

Deno.test('phone: every accepted form normalises to +923XXXXXXXXX', () => {
  for (const v of ['03001234567', '3001234567', '923001234567', '+923001234567', '00923001234567',
    '0300-1234567', '+92 300 1234567', '(0300) 123 4567', '۰۳۰۰۱۲۳۴۵۶۷', '٠٣٠٠١٢٣٤٥٦٧',
    '0092 300 1234567', '+92-300-1234567', '0300.123.4567', ' 0300 1234567 ', '۰۳۰۰-۱۲۳۴۵۶۷', '+۹۲ ۳۰۰ ۱۲۳۴۵۶۷']) {
    assert.equal(normalizePkPhone(v), '+923001234567', v)
  }
})

Deno.test('phone: other mobile networks keep their own prefix', () => {
  assert.equal(normalizePkPhone('0333 9876543'), '+923339876543')
  assert.equal(normalizePkPhone('0345-1112223'), '+923451112223')
})

Deno.test('phone: landlines, foreign and junk are rejected', () => {
  for (const v of ['0512345678', '+15551234567', '12345', '', 'abc', '030012345678', '+9230012345',
    '051 1234567', '+44 7700 900123', '0400 1234567', '92 51 1234567', '00923001234']) {
    assert.equal(normalizePkPhone(v), null, v)
  }
})

Deno.test('phone: non-string input never throws', () => {
  assert.equal(normalizePkPhone(undefined as unknown as string), null)
  assert.equal(normalizePkPhone(3001234567 as unknown as string), null)
})

Deno.test('phone: mask keeps only the last 3 digits', () => {
  assert.equal(maskPhone('+923001234567'), '+92 3•• ••• •567')
  assert.equal(maskPhone(null), null)
  assert.equal(maskPhone(''), null)
  assert.ok(!maskPhone('+923001234567')!.includes('1234'))
})

Deno.test('phone: the client copy is the same code as the server copy', () => {
  assert.equal(clientNormalize.toString(), normalizePkPhone.toString())
  assert.equal(clientMask.toString(), maskPhone.toString())
})
