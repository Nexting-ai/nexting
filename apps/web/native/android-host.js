import { base64, unbase64 } from '../src/crypto-platform.js'

// No native command execution interface. The only outbound messages are
// screen updates and lifecycle events for the current top-level runtime.
let grant
let active = false
let removed = false
const sockets = new Set()
const prefix = 'community-phone:'

export function notify(name, value) {
  globalThis.PhoneEvents.postMessage(JSON.stringify({ name, value }))
}

function revoke() {
  if (removed) return
  removed = true
  // Detach both protocol clients before a close callback can report a new
  // snapshot to a screen whose local credentials are about to be removed.
  globalThis.sessionAction('close')
  active = false
  for (const socket of sockets) socket.close()
  notify('revoked', null)
}

export function configure(pairing) {
  if (grant || removed || pairing.serverUrl !== location.origin) throw Error('Unexpected mobile origin')
  const {
    serverUrl,
    accountScope,
    web: { deviceId, bridges },
  } = pairing
  grant = [serverUrl, accountScope, deviceId, Object.entries(bridges).sort(([a], [b]) => a.localeCompare(b))]
  const fetchAPI = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (input, init) => {
    const url = new URL(input)
    if (!active || url.origin !== serverUrl || url.username || url.password || !url.pathname.startsWith('/api/v1/'))
      throw Error('Unexpected relay API')
    const response = await fetchAPI(url, { ...init, redirect: 'error', credentials: 'omit', cache: 'no-store' })
    if (response.status === 401) revoke()
    return response
  }
  const target = serverUrl.replace(/^http/, 'ws') + '/selfhost/connect'
  globalThis.WebSocket = class extends WebSocket {
    constructor(url) {
      if (!active || String(url) !== target) throw Error('Unexpected relay socket')
      super(url)
      sockets.add(this)
      this.addEventListener('close', (event) => {
        sockets.delete(this)
        if (event.code === 4001) revoke()
      })
    }
  }
  active = true
}

export function invoke(name, ...args) {
  if (removed && name === 'event') return
  if (!active) throw Error('No active grant')
  switch (name) {
    case 'event':
      return notify(args[0], args[1])
    case 'base64':
      return base64(Uint8Array.from(args[0]))
    case 'bytes':
      return unbase64(args[0])
    case 'terminalText':
      return new TextDecoder()
        .decode(unbase64(args[0]))
        .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, '')
    case 'reportDigest':
      return crypto.subtle
        .digest('SHA-256', new TextEncoder().encode(args[0]))
        .then((hash) => Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join(''))
    case 'read':
    case 'write':
    case 'taskRead':
    case 'taskWrite':
    case 'outboxRead':
    case 'outboxWrite': {
      const writing = /write$/i.test(name)
      const text = writing ? args.pop() : undefined
      const key = prefix + JSON.stringify([grant, name.replace(/(read|write)$/i, ''), args])
      if (!writing) return localStorage.getItem(key)
      if (typeof text !== 'string') throw Error('Invalid record')
      if (text) localStorage.setItem(key, text)
      else localStorage.removeItem(key)
      return
    }
    default:
      throw Error('Unsupported phone operation')
  }
}
