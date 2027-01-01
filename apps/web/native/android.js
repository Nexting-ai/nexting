import { configure, notify } from './android-host.js'
import { validatePairing } from '../src/client.js'
import './session.js'

let started = false
globalThis.startPhone = async (input) => {
  if (started) return
  started = true
  let issue = 'pairing'
  try {
    const pairing = validatePairing(input)
    if (pairing.serverUrl !== location.origin) return notify('unavailable', 'origin')
    if (!globalThis.isSecureContext) return notify('unavailable', 'context')
    issue = 'crypto'
    // No downgrade for WebViews without the required key agreement API.
    await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])
    issue = 'transport'
    configure(pairing)
    globalThis.sessionAction('start', pairing)
    notify('started', null)
  } catch {
    notify('unavailable', issue)
  }
}
