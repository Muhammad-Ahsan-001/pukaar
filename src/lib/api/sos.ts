// Typed wrapper for the new SOS actions (docs/CONTRACT-PUKAAR.md §4.3, §6.3). Owner: W7.
import { callFunction } from '../api'
import type { SosExtraRequest, SosExtraResponse } from '../contract'
import type { SosResponse } from '../sos'

/** panic / cancel_pending / track_link / tick (the older actions go through api.sos, whose SosRequest union covers all). */
export function sosExtra(req: SosExtraRequest): Promise<SosResponse & SosExtraResponse> {
  return callFunction<SosResponse & SosExtraResponse>('sos', req)
}
