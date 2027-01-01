import { extname, join } from 'node:path'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { agentOrigin, uiOrigin } from './runtime.mjs'

export function speechOrigin(raw) {
  if (!raw) return null
  const url = new URL(raw)
  if (url.username || url.password || /[?#]/.test(url.href) ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) ||
      [uiOrigin,agentOrigin].includes(url.origin)) throw new Error('invalid_speech_server')
  return url.href.replace(/\/+$/,'')
}
const allowedSpeech = new Set(['/api/v1/stt/transcribe','/api/v1/dictation/polish','/api/v1/voice-clips'])
export function permittedSpeech(url, base) {
  if (!base || url.origin !== new URL(base).origin || url.username || url.password) return false
  const root = new URL(base).pathname.replace(/\/+$/,'')
  return url.pathname.startsWith(root + '/') && allowedSpeech.has(url.pathname.slice(root.length))
}
export const frameDocument = raw => {
  try { return raw === uiOrigin + '/' || raw === agentOrigin + '/' } catch { return false }
}
const types = {'.js':'text/javascript', '.css':'text/css', '.html':'text/html', '.svg':'image/svg+xml',
  '.woff2':'font/woff2', '.woff':'font/woff', '.webp':'image/webp', '.png':'image/png', '.jpg':'image/jpeg'}
export async function localAsset(base,pathname) {
  const name = pathname === '/' ? 'index.html' : pathname.slice(1)
  if (!/^[a-zA-Z0-9_@+./-]+$/.test(name) || name.split('/').some(segment => !segment || segment.startsWith('.')))
    throw new Error('invalid_asset')
  const type = types[extname(name)]
  if (!type) throw new Error('invalid_asset')
  const file = join(base,name)
  if (await realpath(file) !== file || !(await lstat(file)).isFile()) throw new Error('invalid_asset')
  return { data: await readFile(file), type }
}

export function assetHeaders(agent,origin,type) {
  const ws = origin.replace(/^http:/,'ws:')
  const csp = [
    "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob:",
    "base-uri 'none'", "object-src 'none'", "form-action 'none'",
    agent ? 'frame-ancestors ' + uiOrigin : "frame-ancestors 'none'",
    agent ? "frame-src 'none'" : 'frame-src ' + agentOrigin,
    agent ? "connect-src 'self' " + origin + ' ' + ws : "connect-src 'self' https: http://127.0.0.1:* http://localhost:*"
  ]
  return {
    'Content-Type': type, 'Content-Security-Policy': csp.join('; '),
    'X-Content-Type-Options':'nosniff', 'Referrer-Policy':'no-referrer',
    'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': agent ? 'cross-origin' : 'same-origin',
    'Permissions-Policy': agent ? 'camera=(), microphone=(), geolocation=()' : 'camera=(), microphone=(self), geolocation=()'
  }
}
