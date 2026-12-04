// Typed wrapper for the W2 demo-responders Edge Function (docs/CONTRACT-PUKAAR.md §6.3). Owner: W2.
import { callFunction } from '../api'
import type { DemoRespondersRequest, DemoRespondersResponse } from '../contract'

/** My-location mode: make sure temporary demo units exist around the point. */
export function ensureDemoResponders(req: DemoRespondersRequest): Promise<DemoRespondersResponse> {
  return callFunction<DemoRespondersResponse>('demo-responders', req)
}
