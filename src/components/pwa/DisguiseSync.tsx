// Tells the service worker when disguise mode changes (docs/CONTRACT-PUKAAR.md §4.5): while on, the worker shows
// every notification silently. The state lives in src/lib/disguise.ts (W7); this only mirrors it to the worker.
// Posting twice (W7 may post too) is harmless: the message is idempotent.
import { useEffect } from 'react'
import { isDisguised, onDisguiseChange } from '../../lib/disguise'

const MSG = 'PUKAAR_DISGUISE'

function post(on: boolean): void {
  if (!('serviceWorker' in navigator)) return
  const msg = { type: MSG, on }
  try {
    navigator.serviceWorker.controller?.postMessage(msg)
  } catch { /* no controller yet */ }
  void navigator.serviceWorker.ready
    .then((reg) => { if (reg.active && reg.active !== navigator.serviceWorker.controller) reg.active.postMessage(msg) })
    .catch(() => undefined)
}

export function DisguiseSync() {
  useEffect(() => {
    // re-sync after a reload: the worker may still think disguise is on from the last session
    post(isDisguised())
    return onDisguiseChange((on) => post(on))
  }, [])
  return null
}
