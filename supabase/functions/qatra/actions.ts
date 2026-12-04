// qatra actions (docs/CONTRACT-PUKAAR.md §4.1, §4.3 QatraRequest; §8.1). Owner: W8.
// Every action authenticates the caller (index.ts) and checks its relation to the request in code:
//   org      = owner of a hospital / blood bank that handles the request (verify, confirm donation, more donors)
//   requester / merged (sent a forward merged into it) / donor (was asked) / command (sees all, acts like org)
// Phones are never returned cross-user (maskPhone); donor live locations only to hospitals / command (and the donor).
import { canDonate, compatibleDonorGroups, isBloodGroup, isEligible, shouldHold } from '../_shared/blood.ts'
import { parseBloodRequest } from '../_shared/bloodParse.ts'
import type { BloodGroup, DonorResponseView, QatraCreateInput } from '../_shared/contract.ts'
import { distanceM, isValidLatLng, parsePoint, pointWkt } from '../_shared/geocode.ts'
import { background, HttpError } from '../_shared/http.ts'
import { notifyUsers, type BilingualMessage } from '../_shared/notify.ts'
import {
  cardsFor, createBloodRequest, errMsg, etaSeconds, handlerOrgs, isUuid, loadResponses, loadRow, matchHospitalOrg,
  notifyHandlers, notifyNextBatch, notifyRequester, REQ_COLS, RESP_COLS, responseViews, rowPoint, toView, transcribeOwnAudio,
  upkeep, type BloodRequestViewX, type RequestRow, type ResponseRow,
} from '../_shared/qatraCore.ts'
import { adminClient, userClient, type User } from '../_shared/supabase.ts'
import { fmtPk } from '../_shared/time.ts'
import { trace } from '../_shared/trace.ts'
import type { AgentTraceRow } from '../_shared/contract.ts'

type Body = Record<string, unknown>
export type ViewerRole = 'org' | 'requester' | 'command' | 'donor' | 'merged'

const OPEN = new Set(['open', 'matching', 'donor_en_route'])
const FINAL = new Set(['fulfilled', 'cancelled', 'expired'])
const ACTIVE_DONOR = new Set(['accepted', 'en_route', 'arrived'])

function str(v: unknown, max = 4000): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function requestId(body: Body): string {
  const id = str(body.request_id, 64).toLowerCase()
  if (!isUuid(id)) throw new HttpError(400, 'request_id must be a uuid', 'bad_request')
  return id
}

function uiLang(body: Body): 'ur' | 'en' {
  return body.ui_language === 'en' ? 'en' : 'ur'
}

/** 'An O- donor' / 'A B+ donor' / 'A compatible donor' (English article by sound). */
function aDonor(group: string): string {
  return `${/^(A|AB|O)[+-]$/.test(group) ? 'An' : 'A'} ${group} donor`
}

function agentFor(row: RequestRow): 'qatra' | 'care_coordinator' {
  return row.source === 'care_coordinator' ? 'care_coordinator' : 'qatra'
}

async function isCommandUser(userId: string): Promise<boolean> {
  const { data } = await adminClient().from('profiles').select('role').eq('id', userId).maybeSingle()
  const role = String((data as { role?: string } | null)?.role ?? '')
  return role === 'admin' || role === 'command'
}

/** The caller's relation to a request (SQL qatra_viewer_role as the caller; TS fallback if the RPC is missing). */
async function viewerRole(req: Request, user: User, row: RequestRow): Promise<ViewerRole | null> {
  const { data, error } = await userClient(req).rpc('qatra_viewer_role', { p_request: row.id })
  if (!error) return (typeof data === 'string' ? data : null) as ViewerRole | null
  console.warn('[qatra] qatra_viewer_role failed, using fallback', error.message)
  const handlers = await handlerOrgs(row.id)
  if (handlers.some((h) => h.owner_id === user.id)) return 'org'
  if (row.requester_id === user.id) return 'requester'
  if (await isCommandUser(user.id)) return 'command'
  const resp = await loadResponses(row.id)
  if (resp.some((r) => r.donor_id === user.id)) return 'donor'
  return null
}

async function mustLoad(id: string): Promise<RequestRow> {
  const row = await loadRow(id)
  if (!row) throw new HttpError(404, 'Blood request not found', 'not_found')
  return row
}

/** Follow a merged forward to the request it was merged into. */
async function resolveMerged(row: RequestRow): Promise<RequestRow> {
  if (!row.merged_into) return row
  return (await loadRow(row.merged_into)) ?? row
}

function forbid(): never {
  throw new HttpError(403, 'You cannot do this for this request', 'forbidden')
}

async function donorCard(userId: string): Promise<{ blood_group: BloodGroup; eligible: boolean; next_eligible_at: string | null; available: boolean; last_donation_at: string | null } | null> {
  const { data } = await adminClient().from('blood_donors').select('blood_group, last_donation_at, available').eq('user_id', userId).maybeSingle()
  const d = data as { blood_group: BloodGroup; last_donation_at: string | null; available: boolean } | null
  if (!d) return null
  const e = isEligible(d.last_donation_at)
  return { blood_group: d.blood_group, eligible: e.eligible, next_eligible_at: e.nextEligibleAt, available: d.available, last_donation_at: d.last_donation_at }
}

// ---------------------------------------------------------------- create / parse

export async function actionCreate(user: User, body: Body) {
  const create = await createBloodRequest(user.id, body as unknown as QatraCreateInput)
  return { create, request: create.request, actions: create.actions, donors_notified: create.donors_notified }
}

export async function actionParse(user: User, body: Body) {
  let raw = str(body.raw_text, 4000)
  let transcript: string | null = null
  let source: QatraCreateInput['source'] = 'whatsapp_forward'
  if (!raw && body.audio_path) {
    source = 'voice'
    try {
      const r = await transcribeOwnAudio(user.id, str(body.audio_path, 400), uiLang(body))
      raw = r.text
      transcript = r.text
    } catch (e) {
      if (e instanceof HttpError && e.status < 500) throw e
      console.warn('[qatra] parse transcription failed', errMsg(e))
      return { parsed: { source, raw_text: '', fraud_flags: [], missing: ['blood_group', 'units', 'hospital', 'needed_by'], no_speech: true, ai_status: 'failed' } }
    }
    if (!raw) return { parsed: { source, raw_text: '', fraud_flags: [], missing: ['blood_group', 'units', 'hospital', 'needed_by'], no_speech: true, ai_status: 'skipped' } }
  }
  if (!raw) throw new HttpError(400, 'raw_text is required', 'bad_request')
  const p = await parseBloodRequest(raw, { useAi: true })
  const near = isValidLatLng(body.lat, body.lng) ? { lat: body.lat as number, lng: body.lng as number } : null
  const hit = p.hospital_name ? await matchHospitalOrg(p.hospital_name, near, true).catch(() => null) : null
  return {
    parsed: {
      source,
      raw_text: raw,
      transcript,
      blood_group: p.blood_group ?? undefined,
      units: p.units ?? undefined,
      component: p.component ?? undefined,
      hospital_name: hit?.name ?? p.hospital_name ?? undefined,
      hospital_org_id: hit?.id ?? undefined,
      needed_by_text: p.needed_by_text ?? undefined,
      needed_by: p.needed_by ?? undefined,
      contact_phone: p.contact_phone ?? undefined,
      fraud_flags: p.fraud_flags,
      missing: p.missing,
      held: shouldHold(p.fraud_flags),
      ai_fields: p.ai_fields,
      ai_status: p.ai_status,
      compatible_donor_groups: p.blood_group ? compatibleDonorGroups(p.blood_group) : [],
    },
  }
}

// ---------------------------------------------------------------- read

async function traceRows(req: Request, row: RequestRow, role: ViewerRole): Promise<AgentTraceRow[]> {
  if (role === 'donor') return []
  const q = userClient(req).from('agent_trace').select('*').eq('blood_request_id', row.id).order('created_at', { ascending: true }).limit(60)
  const { data, error } = await q
  if (error) return []
  const rows = (data ?? []) as AgentTraceRow[]
  return role === 'org' || role === 'command' ? rows : rows.filter((r) => r.public)
}

export async function actionGet(req: Request, user: User, body: Body) {
  const own = await mustLoad(requestId(body))
  const row = own.requester_id === user.id ? await resolveMerged(own) : own
  const role = await viewerRole(req, user, row)
  if (!role) throw new HttpError(404, 'Blood request not found', 'not_found')
  background(upkeep(row))
  const resp = await loadResponses(row.id)
  const isOrg = role === 'org' || role === 'command'
  const visible = role === 'donor' ? resp.filter((r) => r.donor_id === user.id) : resp
  const responses = await responseViews(visible, { withLocation: isOrg, ownDonorId: user.id })
  const mine = resp.find((r) => r.donor_id === user.id)
  const myView = mine ? responses.find((v) => v.id === mine.id) ?? null : null
  const handlers = await handlerOrgs(row.id)
  const isRequester = row.requester_id === user.id && row.source !== 'care_coordinator'
  const showRaw = isOrg || isRequester
  return {
    request: toView(row, user.id, { rawText: showRaw }),
    responses,
    my_response: myView,
    donor: mine || role === 'donor' ? await donorCard(user.id) : null,
    trace: await traceRows(req, row, role),
    actions: cardsFor(row, { donorsNotified: resp.length, accepted: resp.filter((r) => ACTIVE_DONOR.has(r.status)).length, handlers }),
    viewer: {
      role,
      is_requester: isRequester,
      can_verify: isOrg && row.status === 'held',
      can_confirm: isOrg && !['cancelled', 'expired'].includes(row.status),
      can_notify: (isOrg || isRequester) && OPEN.has(row.status) && row.units_fulfilled < row.units,
      can_cancel: (isRequester || isOrg) && !FINAL.has(row.status),
      handlers: handlers.slice(0, 4).map((h) => ({ org_id: h.org_id, org_name: h.org_name, org_type: h.org_type })),
      merged_from: own.id !== row.id ? own.id : null,
    },
  }
}

export async function actionListMine(user: User) {
  const admin = adminClient()
  const { data: mineData } = await admin.from('blood_requests').select(REQ_COLS)
    .eq('requester_id', user.id).neq('source', 'care_coordinator').order('created_at', { ascending: false }).limit(30)
  const mine = (mineData ?? []) as unknown as RequestRow[]
  const mergedIds = [...new Set(mine.map((r) => r.merged_into).filter((x): x is string => Boolean(x)))]
  const originals = new Map<string, RequestRow>()
  if (mergedIds.length) {
    const { data } = await admin.from('blood_requests').select(REQ_COLS).in('id', mergedIds)
    for (const r of (data ?? []) as unknown as RequestRow[]) originals.set(r.id, r)
  }
  const seen = new Set<string>()
  const requests: BloodRequestViewX[] = []
  for (const r of mine) {
    const t = r.merged_into ? originals.get(r.merged_into) ?? r : r
    if (seen.has(t.id)) continue
    seen.add(t.id)
    requests.push(toView(t, user.id, { rawText: t.requester_id === user.id }))
  }

  const { data: respData } = await admin.from('blood_donor_responses').select(RESP_COLS)
    .eq('donor_id', user.id).order('notified_at', { ascending: false }).limit(20)
  const resp = (respData ?? []) as unknown as ResponseRow[]
  const reqIds = [...new Set(resp.map((r) => r.request_id))]
  const reqRows = new Map<string, RequestRow>()
  if (reqIds.length) {
    const { data } = await admin.from('blood_requests').select(REQ_COLS).in('id', reqIds)
    for (const r of (data ?? []) as unknown as RequestRow[]) reqRows.set(r.id, r)
  }
  const views = await responseViews(resp, { withLocation: false, ownDonorId: user.id })
  const weekAgo = Date.now() - 7 * 86_400_000
  const donor_tasks = resp.map((r, i) => {
    const rr = reqRows.get(r.request_id)
    if (!rr) return null
    const recent = Date.parse(r.notified_at ?? rr.created_at) > weekAgo
    if (!recent && !ACTIVE_DONOR.has(r.status)) return null
    return { response: views[i], request: toView(rr, user.id) }
  }).filter((x): x is { response: DonorResponseView; request: BloodRequestViewX } => x !== null)

  return { requests, donor_tasks, donor: await donorCard(user.id) }
}

// ---------------------------------------------------------------- requester / hospital actions

export async function actionCancel(req: Request, user: User, body: Body) {
  const row = await resolveMerged(await mustLoad(requestId(body)))
  const role = await viewerRole(req, user, row)
  const isRequester = row.requester_id === user.id
  if (!(isRequester || role === 'org' || role === 'command')) forbid()
  if (FINAL.has(row.status)) return { request: toView(row, user.id, { rawText: true }) }
  const admin = adminClient()
  await admin.from('blood_requests').update({ status: 'cancelled' }).eq('id', row.id).not('status', 'in', '(fulfilled,cancelled,expired)')
  const { data: rel } = await admin.from('blood_donor_responses').update({ status: 'cancelled' })
    .eq('request_id', row.id).in('status', ['notified', 'accepted', 'en_route', 'arrived']).select('donor_id, status')
  const active = ((rel ?? []) as { donor_id: string }[]).map((r) => r.donor_id)
  if (active.length) {
    await notifyUsers(active, 'blood_update', {
      title_en: 'Blood request cancelled',
      title_ur: 'خون کی درخواست منسوخ',
      body_en: `The ${row.blood_group} request at ${row.hospital_name ?? 'the hospital'} is no longer needed. Thank you.`,
      body_ur: `${row.hospital_name ?? 'ہسپتال'} میں ${row.blood_group} خون کی اب ضرورت نہیں۔ شکریہ۔`,
    }, { url: `/qatra/${row.id}?as=donor`, data: { blood_request_id: row.id } })
  }
  trace({
    agent: agentFor(row), step: 'cancelled', blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true,
    output_summary: `Cancelled by the ${isRequester ? 'requester' : 'hospital'}; ${active.length} donor(s) told`,
  })
  const fresh = (await loadRow(row.id)) ?? row
  return { request: toView(fresh, user.id, { rawText: true }) }
}

export async function actionVerify(req: Request, user: User, body: Body) {
  const row = await mustLoad(requestId(body))
  const role = await viewerRole(req, user, row)
  if (role !== 'org' && role !== 'command') forbid()
  const approve = body.approve === true
  const note = str(body.note, 300) || null
  const standby = row.source === 'care_coordinator'
  if (row.status !== 'held') {
    const resp = await loadResponses(row.id)
    return { request: toView(row, user.id, { rawText: true }), donors_notified: resp.length }
  }
  const admin = adminClient()
  const handlers = await handlerOrgs(row.id)
  const myOrg = handlers.find((h) => h.owner_id === user.id)
  const orgName = myOrg?.org_name ?? row.hospital_name ?? 'The hospital'
  const now = new Date().toISOString()
  const t0 = Date.now()
  const { data: upd, error } = await admin.from('blood_requests').update(approve
    ? { status: 'open', verified_at: now, verified_by: user.id, held_reason: null }
    : { status: 'cancelled', verified_by: user.id, held_reason: standby ? 'standby_declined' : `rejected${note ? `: ${note}` : ''}`.slice(0, 300) })
    .eq('id', row.id).eq('status', 'held').select(REQ_COLS).maybeSingle()
  if (error) throw new HttpError(500, `Could not update the request: ${error.message}`, 'internal')
  if (!upd) {
    const fresh = (await loadRow(row.id)) ?? row
    return { request: toView(fresh, user.id, { rawText: true }), donors_notified: 0 }
  }
  let fresh = upd as unknown as RequestRow

  trace({
    agent: agentFor(row), step: standby ? (approve ? 'hospital_confirm' : 'hospital_decline') : 'verify',
    blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true, latency_ms: Date.now() - t0,
    input_summary: standby ? `O- standby for an accident (${row.units} units)` : `Held request (${(row.fraud_flags ?? []).join(', ') || 'check'})`,
    output_summary: approve
      ? `${orgName} ${standby ? 'confirmed the standby' : 'verified the request'}`
      : `${orgName} ${standby ? 'declined the standby' : 'rejected the request'}${note ? `: ${note}` : ''}`,
    reason: standby ? 'A Care Coordinator suggestion goes to donors only after the hospital confirms.' : 'Held requests go to donors only after a hospital or blood bank verifies them.',
  })

  let donors = 0
  if (approve) {
    const b = await notifyNextBatch(fresh, { reason: standby ? `${orgName} confirmed the standby.` : `Verified by ${orgName}.` })
    donors = b.notified
    fresh = (await loadRow(row.id)) ?? fresh
    await notifyRequester(fresh, {
      title_en: `Verified by ${orgName}`,
      title_ur: `${orgName} نے تصدیق کر دی`,
      body_en: donors ? `${donors} compatible donors have been asked.` : 'Donors will be asked as soon as one is available.',
      body_ur: donors ? `${donors} ڈونرز سے پوچھ لیا گیا ہے۔` : 'جیسے ہی کوئی ڈونر دستیاب ہو گا، پوچھا جائے گا۔',
    })
  } else {
    await notifyRequester(fresh, {
      title_en: `${orgName} could not verify your blood request`,
      title_ur: `${orgName} آپ کی درخواست کی تصدیق نہیں کر سکا`,
      body_en: note ? `Note: ${note}` : 'Please check the details with the hospital.',
      body_ur: note ? `نوٹ: ${note}` : 'براہ کرم ہسپتال سے تفصیل معلوم کریں۔',
    })
  }
  return { request: toView(fresh, user.id, { rawText: true }), donors_notified: donors, actions: cardsFor(fresh, { donorsNotified: donors, handlers }) }
}

export async function actionNotifyNextBatch(req: Request, user: User, body: Body) {
  const row = await resolveMerged(await mustLoad(requestId(body)))
  const role = await viewerRole(req, user, row)
  if (!(role === 'org' || role === 'command' || row.requester_id === user.id)) forbid()
  if (!OPEN.has(row.status) || row.units_fulfilled >= row.units) {
    return { request: toView(row, user.id, { rawText: true }), donors_notified: 0 }
  }
  const b = await notifyNextBatch(row, { reason: role === 'org' || role === 'command' ? 'The hospital asked for more donors.' : 'The requester asked for more donors.' })
  const fresh = (await loadRow(row.id)) ?? row
  return { request: toView(fresh, user.id, { rawText: true }), donors_notified: b.notified }
}

// ---------------------------------------------------------------- donor actions

async function myResponse(row: RequestRow, userId: string): Promise<ResponseRow> {
  const { data } = await adminClient().from('blood_donor_responses').select(RESP_COLS)
    .eq('request_id', row.id).eq('donor_id', userId).maybeSingle()
  const r = data as unknown as ResponseRow | null
  if (!r) throw new HttpError(403, 'You were not asked for this request', 'forbidden')
  return r
}

async function ownView(row: RequestRow, userId: string): Promise<DonorResponseView | null> {
  const r = await myResponse(row, userId).catch(() => null)
  if (!r) return null
  const all = await loadResponses(row.id)
  const views = await responseViews(all, { withLocation: false, ownDonorId: userId })
  return views.find((v) => v.id === r.id) ?? null
}

export async function actionRespond(user: User, body: Body) {
  const row = await mustLoad(requestId(body))
  const resp = await myResponse(row, user.id)
  const admin = adminClient()
  const answer = body.response === 'accept' ? 'accept' : body.response === 'decline' ? 'decline' : null
  if (!answer) throw new HttpError(400, "response must be 'accept' or 'decline'", 'bad_request')

  if (answer === 'decline') {
    if (ACTIVE_DONOR.has(resp.status) || resp.status === 'notified') {
      await admin.from('blood_donor_responses').update({ status: 'declined', responded_at: new Date().toISOString(), eta_s: null })
        .eq('id', resp.id).in('status', ['notified', 'accepted', 'en_route', 'arrived'])
      if (ACTIVE_DONOR.has(resp.status)) {
        // nobody else on the way any more -> back to matching
        const others = (await loadResponses(row.id)).filter((r) => r.id !== resp.id && ACTIVE_DONOR.has(r.status))
        if (!others.length) await admin.from('blood_requests').update({ status: 'matching' }).eq('id', row.id).eq('status', 'donor_en_route')
      }
      background(loadRow(row.id).then((r) => (r ? upkeep(r) : false)))
    }
    return { request: toView((await loadRow(row.id)) ?? row, user.id), my_response: await ownView(row, user.id) }
  }

  // accept: safety checks in code (compatibility + 90-day eligibility), never AI
  if (resp.status === 'donated') return { request: toView(row, user.id), my_response: await ownView(row, user.id) }
  if (!OPEN.has(row.status) || row.units_fulfilled >= row.units) {
    throw new HttpError(409, 'This request no longer needs donors', 'conflict', {
      message_en: 'This request no longer needs donors. Thank you!', message_ur: 'اس درخواست کو اب ڈونرز کی ضرورت نہیں۔ شکریہ!',
    })
  }
  const { data: d } = await admin.from('blood_donors').select('blood_group, last_donation_at, location').eq('user_id', user.id).maybeSingle()
  const donor = d as { blood_group: BloodGroup; last_donation_at: string | null; location: unknown } | null
  if (!donor || !isBloodGroup(donor.blood_group) || !canDonate(donor.blood_group, row.blood_group)) {
    throw new HttpError(409, 'Your blood group cannot be given to this patient', 'incompatible', {
      message_en: 'Your blood group cannot be given to this patient.', message_ur: 'آپ کا بلڈ گروپ اس مریض کو نہیں دیا جا سکتا۔',
    })
  }
  const e = isEligible(donor.last_donation_at)
  if (!e.eligible) {
    throw new HttpError(409, 'Less than 90 days since your last donation', 'not_eligible', {
      next_eligible_at: e.nextEligibleAt,
      message_en: `You can donate again from ${e.nextEligibleAt ? fmtPk(e.nextEligibleAt, 'en', { date: true }) : 'later'}.`,
      message_ur: `آپ ${e.nextEligibleAt ? fmtPk(e.nextEligibleAt, 'ur', { date: true }) : 'بعد میں'} سے دوبارہ خون دے سکتے ہیں۔`,
    })
  }
  // committed to another active request?
  const { data: busy } = await admin.from('blood_donor_responses').select('id, request_id')
    .eq('donor_id', user.id).in('status', ['accepted', 'en_route', 'arrived']).neq('request_id', row.id).limit(5)
  for (const b of (busy ?? []) as { request_id: string }[]) {
    const other = await loadRow(b.request_id)
    if (other && OPEN.has(other.status)) {
      throw new HttpError(409, 'You are already on the way for another request', 'busy', {
        message_en: 'You are already on the way for another blood request.', message_ur: 'آپ پہلے ہی خون کی ایک اور درخواست کے لیے جا رہے ہیں۔',
      })
    }
  }
  const dest = rowPoint(row)
  const from = parsePoint(donor.location)
  const eta = dest && from ? etaSeconds(distanceM(from, dest)) : null
  const now = new Date().toISOString()
  await admin.from('blood_donor_responses').update({ status: 'accepted', responded_at: now, eta_s: eta })
    .eq('id', resp.id).in('status', ['notified', 'declined', 'released'])
  await admin.from('blood_requests').update({ status: 'donor_en_route' }).eq('id', row.id).in('status', ['open', 'matching'])
  const fresh = (await loadRow(row.id)) ?? row
  const etaMin = eta != null ? Math.max(1, Math.round(eta / 60)) : null
  trace({
    agent: agentFor(row), step: 'donor_accept', blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true,
    output_summary: `${aDonor(donor.blood_group)} accepted${etaMin ? ` (about ${etaMin} min away)` : ''}`,
    reason: `Checked in code: ${donor.blood_group} can give to ${row.blood_group}; last donation 90+ days ago.`,
  })
  const etaEn = etaMin ? ` · about ${etaMin} min` : ''
  const etaUr = etaMin ? ` · تقریباً ${etaMin} منٹ` : ''
  await Promise.all([
    notifyRequester(fresh, {
      title_en: `${aDonor(donor.blood_group)} is coming`,
      title_ur: `ایک ${donor.blood_group} ڈونر آ رہا ہے`,
      body_en: `On the way to ${row.hospital_name ?? 'the hospital'}${etaEn}.`,
      body_ur: `${row.hospital_name ?? 'ہسپتال'} کی طرف روانہ${etaUr}۔`,
    }),
    notifyHandlers(fresh, 'blood_update', {
      title_en: `Donor coming: ${donor.blood_group} for ${row.blood_group} x${row.units}`,
      title_ur: `ڈونر آ رہا ہے: ${row.blood_group} × ${row.units} کے لیے ${donor.blood_group}`,
      body_en: `Accepted${etaEn}. You can follow the donor on the map.`,
      body_ur: `قبول کر لیا${etaUr}۔ نقشے پر ڈونر کو دیکھ سکتے ہیں۔`,
    }),
  ])
  return { request: toView(fresh, user.id), my_response: await ownView(fresh, user.id) }
}

export async function actionDonorLocation(user: User, body: Body) {
  const row = await mustLoad(requestId(body))
  const resp = await myResponse(row, user.id)
  if (!isValidLatLng(body.lat, body.lng)) throw new HttpError(400, 'lat / lng required', 'bad_request')
  if (!['accepted', 'en_route'].includes(resp.status)) return { my_response: await ownView(row, user.id) }
  if (resp.last_location_at && Date.now() - Date.parse(resp.last_location_at) < 8000) return { my_response: await ownView(row, user.id) }
  const lat = body.lat as number
  const lng = body.lng as number
  const dest = rowPoint(row)
  const eta = dest ? etaSeconds(distanceM({ lat, lng }, dest)) : resp.eta_s
  await adminClient().from('blood_donor_responses').update({
    last_location: pointWkt(lat, lng), last_location_at: new Date().toISOString(), eta_s: eta, status: 'en_route',
  }).eq('id', resp.id).in('status', ['accepted', 'en_route'])
  return { my_response: await ownView(row, user.id) }
}

export async function actionArrived(user: User, body: Body) {
  const row = await mustLoad(requestId(body))
  const resp = await myResponse(row, user.id)
  if (!['accepted', 'en_route', 'notified'].includes(resp.status)) return { my_response: await ownView(row, user.id) }
  await adminClient().from('blood_donor_responses').update({ status: 'arrived', eta_s: 0, responded_at: resp.responded_at ?? new Date().toISOString() })
    .eq('id', resp.id).in('status', ['accepted', 'en_route', 'notified'])
  await adminClient().from('blood_requests').update({ status: 'donor_en_route' }).eq('id', row.id).in('status', ['open', 'matching'])
  const groups = await adminClient().from('blood_donors').select('blood_group').eq('user_id', user.id).maybeSingle()
  const g = String((groups.data as { blood_group?: string } | null)?.blood_group ?? '')
  trace({
    agent: agentFor(row), step: 'donor_arrived', blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true,
    output_summary: `${aDonor(g || 'compatible')} reached ${row.hospital_name ?? 'the hospital'}`,
  })
  const fresh = (await loadRow(row.id)) ?? row
  await Promise.all([
    notifyHandlers(fresh, 'blood_update', {
      title_en: `Donor arrived: ${g} for ${row.blood_group}`,
      title_ur: `ڈونر پہنچ گیا: ${row.blood_group} کے لیے ${g}`,
      body_en: 'Please receive the donor and confirm the donation in Pukaar.',
      body_ur: 'براہ کرم ڈونر سے ملیں اور پکار میں عطیہ کی تصدیق کریں۔',
    }),
    notifyRequester(fresh, {
      title_en: 'A donor reached the hospital',
      title_ur: 'ڈونر ہسپتال پہنچ گیا',
      body_en: `${row.hospital_name ?? 'The hospital'} will confirm the donation.`,
      body_ur: `${row.hospital_name ?? 'ہسپتال'} عطیہ کی تصدیق کرے گا۔`,
    }),
  ])
  return { request: toView(fresh, user.id), my_response: await ownView(fresh, user.id) }
}

export async function actionConfirmDonation(req: Request, user: User, body: Body) {
  const row = await mustLoad(requestId(body))
  const role = await viewerRole(req, user, row)
  if (role !== 'org' && role !== 'command') forbid()
  const rid = str(body.donor_response_id, 64).toLowerCase()
  if (!isUuid(rid)) throw new HttpError(400, 'donor_response_id must be a uuid', 'bad_request')
  const { data: rr } = await adminClient().from('blood_donor_responses').select(RESP_COLS).eq('id', rid).maybeSingle()
  const resp = rr as unknown as ResponseRow | null
  if (!resp || resp.request_id !== row.id) throw new HttpError(404, 'Donor not found for this request', 'not_found')
  const units = Number.isFinite(Number(body.units)) ? Math.min(20, Math.max(1, Math.round(Number(body.units)))) : 1
  const { data, error } = await adminClient().rpc('qatra_record_donation', { p_response: rid, p_units: units, p_by: user.id })
  if (error) {
    if (/bad_state|request_closed/.test(error.message)) throw new HttpError(409, 'This donor cannot be confirmed now', 'conflict')
    throw new HttpError(500, `Could not confirm the donation: ${error.message}`, 'internal')
  }
  const res = data as { already: boolean; units: number; units_fulfilled: number; status: string; released: string[]; donor_id: string }
  const fresh = (await loadRow(row.id)) ?? row
  if (!res.already) {
    const agent = agentFor(row)
    trace({
      agent, step: 'donated', blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true,
      output_summary: `Donation confirmed by the hospital (${res.units_fulfilled}/${res.units} units)`,
      reason: "The donor's next donation is allowed after 90 days (code).",
    })
    const next = isEligible(new Date().toISOString().slice(0, 10)).nextEligibleAt
    const msgs: Promise<unknown>[] = [
      notifyUsers([res.donor_id], 'blood_update', {
        title_en: 'Thank you for donating blood',
        title_ur: 'خون دینے کا بہت شکریہ',
        body_en: `You helped a patient at ${row.hospital_name ?? 'the hospital'}.${next ? ` You can donate again from ${fmtPk(next, 'en', { date: true })}.` : ''}`,
        body_ur: `آپ نے ${row.hospital_name ?? 'ہسپتال'} میں ایک مریض کی مدد کی۔${next ? ` آپ ${fmtPk(next, 'ur', { date: true })} سے دوبارہ خون دے سکتے ہیں۔` : ''}`,
      }, { url: `/qatra/${row.id}?as=donor`, data: { blood_request_id: row.id } }),
    ]
    if (res.status === 'fulfilled') {
      trace({
        agent, step: 'fulfilled', blood_request_id: row.id, cluster_id: row.related_cluster_id, public: true,
        output_summary: `Fulfilled; ${res.released.length} other donor(s) told they are no longer needed`,
      })
      if (res.released.length) {
        const thanks: BilingualMessage = {
          title_en: 'No longer needed — thank you!',
          title_ur: 'اب ضرورت نہیں رہی — بہت شکریہ!',
          body_en: `The ${row.blood_group} request at ${row.hospital_name ?? 'the hospital'} is fulfilled. Thank you for being ready to help.`,
          body_ur: `${row.hospital_name ?? 'ہسپتال'} میں ${row.blood_group} خون کی ضرورت پوری ہو گئی۔ مدد کے لیے تیار رہنے کا شکریہ۔`,
        }
        msgs.push(notifyUsers(res.released, 'blood_update', thanks, { url: `/qatra/${row.id}?as=donor`, data: { blood_request_id: row.id } }))
      }
      msgs.push(notifyRequester(fresh, {
        title_en: 'Blood request fulfilled',
        title_ur: 'خون کی ضرورت پوری ہو گئی',
        body_en: `${res.units_fulfilled} of ${res.units} units donated at ${row.hospital_name ?? 'the hospital'}.`,
        body_ur: `${row.hospital_name ?? 'ہسپتال'} میں ${res.units} میں سے ${res.units_fulfilled} بوتلیں عطیہ ہو گئیں۔`,
      }))
    } else {
      msgs.push(notifyRequester(fresh, {
        title_en: `1 donation confirmed (${res.units_fulfilled}/${res.units})`,
        title_ur: `ایک عطیہ کی تصدیق (${res.units_fulfilled}/${res.units})`,
        body_en: 'More donors are being asked for the rest.',
        body_ur: 'باقی کے لیے مزید ڈونرز سے پوچھا جا رہا ہے۔',
      }))
    }
    await Promise.all(msgs)
    if (res.status !== 'fulfilled') background(upkeep(fresh))
  }
  const all = await loadResponses(row.id)
  return { request: toView(fresh, user.id, { rawText: true }), responses: await responseViews(all, { withLocation: true }) }
}

// ---------------------------------------------------------------- donor card

export async function actionRegisterDonor(req: Request, user: User, body: Body) {
  const group = str(body.blood_group, 4).toUpperCase()
  if (!isBloodGroup(group)) throw new HttpError(400, 'Choose a valid blood group', 'bad_request')
  // explicit null / '' = "never" or "more than 90 days ago" (clears a stored date); missing = keep the stored date
  const clearLast = body.last_donation_at === null || body.last_donation_at === ''
  const last = typeof body.last_donation_at === 'string' && body.last_donation_at ? str(body.last_donation_at, 10) : null
  if (last !== null && !/^\d{4}-\d{2}-\d{2}$/.test(last)) throw new HttpError(400, 'last_donation_at must be YYYY-MM-DD', 'bad_request')
  const lat = isValidLatLng(body.lat, body.lng) ? body.lat as number : null
  const lng = lat !== null ? body.lng as number : null
  const { data, error } = await userClient(req).rpc('qatra_register_donor', {
    p_blood_group: group,
    p_last_donation_at: last,
    p_available: body.available === false ? false : true,
    p_lat: lat,
    p_lng: lng,
    p_area_label: str(body.area_label, 120) || null,
    p_clear_last: clearLast,
  })
  if (error) {
    if (/invalid_last_donation/.test(error.message)) throw new HttpError(400, 'The last donation date cannot be in the future', 'bad_request')
    if (/invalid_blood_group/.test(error.message)) throw new HttpError(400, 'Choose a valid blood group', 'bad_request')
    throw new HttpError(500, `Could not save the donor card: ${error.message}`, 'internal')
  }
  const d = data as { blood_group: BloodGroup; last_donation_at: string | null; available: boolean }
  // eligibility recomputed in code (§8.1) so the client shows exactly what matching uses
  const e = isEligible(d.last_donation_at)
  return { donor: { blood_group: d.blood_group, eligible: e.eligible, next_eligible_at: e.nextEligibleAt, available: d.available, last_donation_at: d.last_donation_at } }
}

// ---------------------------------------------------------------- hospital / blood bank queue

let lastScanAt = 0

export async function actionHospitalQueue(req: Request, user: User) {
  const admin = adminClient()
  const { data: orgData } = await admin.from('organizations').select('id, name, org_type, approved')
    .eq('owner_id', user.id).in('org_type', ['hospital', 'blood_bank'])
  const orgs = ((orgData ?? []) as { id: string; name: string; org_type: string; approved: boolean }[])
  const command = orgs.some((o) => o.approved) ? false : await isCommandUser(user.id)
  if (!orgs.some((o) => o.approved) && !command) {
    throw new HttpError(403, 'Only hospitals, blood banks and the Command Centre see the blood queue', 'forbidden')
  }

  // Care Coordinator safety net: dispatched accident clusters with severe-trauma facts get their O- standby
  if (Date.now() - lastScanAt > 15_000) {
    lastScanAt = Date.now()
    const { error } = await admin.rpc('qatra_care_coordinator_scan', { p_hours: 6 })
    if (error) console.warn('[qatra] care coordinator scan failed', error.message)
  }

  const { data: q, error } = await userClient(req).from('hospital_blood_queue_v').select('id, status, updated_at')
    .order('created_at', { ascending: false }).limit(80)
  if (error) throw new HttpError(503, `The blood queue is not available: ${error.message}`, 'internal')
  const recent = Date.now() - 12 * 3600_000
  const ids = ((q ?? []) as { id: string; status: string; updated_at: string }[])
    .filter((r) => !FINAL.has(r.status) || Date.parse(r.updated_at) > recent)
    .map((r) => r.id)
  if (!ids.length) return { requests: [], responses: [], orgs: orgs.filter((o) => o.approved).map(({ id, name, org_type }) => ({ id, name, org_type })) }

  const { data: rows } = await admin.from('blood_requests').select(REQ_COLS).in('id', ids)
  const list = ((rows ?? []) as unknown as RequestRow[]).sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
  // keep requests moving (next batch after 3 min without a yes, expiry) — after the response
  background(Promise.all(list.filter((r) => OPEN.has(r.status) || r.status === 'held').slice(0, 10).map((r) => upkeep(r))))

  const { data: respData } = await admin.from('blood_donor_responses').select(RESP_COLS).in('request_id', ids).order('notified_at', { ascending: true }).order('id', { ascending: true })
  const resp = (respData ?? []) as unknown as ResponseRow[]
  const responses = await responseViews(resp, { withLocation: true })
  const counts = new Map<string, Record<string, number>>()
  for (const r of resp) {
    const c = counts.get(r.request_id) ?? {}
    c[r.status] = (c[r.status] ?? 0) + 1
    counts.set(r.request_id, c)
  }
  const requests = list.map((r) => {
    const c = counts.get(r.id) ?? {}
    return {
      ...toView(r, user.id, { rawText: true }),
      notified_count: Object.values(c).reduce((a, b) => a + b, 0),
      accepted_count: c.accepted ?? 0,
      en_route_count: c.en_route ?? 0,
      arrived_count: c.arrived ?? 0,
      donated_count: c.donated ?? 0,
    }
  })
  return { requests, responses, orgs: orgs.filter((o) => o.approved).map(({ id, name, org_type }) => ({ id, name, org_type })) }
}
