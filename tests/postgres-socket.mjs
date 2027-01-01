import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'

// PostgreSQL binds a Unix-domain socket below this directory. Leave one
// byte for the terminator in the 104-byte sockaddr_un used on macOS.
export function postgresPrefix(temp = tmpdir(), configured = process.env.NAC_TEST_SOCKET_DIR) {
  for (const base of configured ? [configured] : [temp, ...(process.platform === 'win32' ? [] : ['/tmp'])]) {
    if (!isAbsolute(base)) continue
    // pg_ctl forwards its -o options through the shell. Never interpolate
    // whitespace or metacharacters from the environment in those options.
    if (process.platform !== 'win32' && !/^\/[\p{L}\p{N}_./-]+$/u.test(base)) continue
    const root = resolve(base)
    for (const name of ['nexting-pg-', 'p', '']) {
      const prefix = name ? join(root, name) : root + sep
      if (Buffer.byteLength(join(prefix + 'XXXXXX', '.s.PGSQL.65535')) < 104) return prefix
    }
  }
  throw new Error('Set NAC_TEST_SOCKET_DIR to an existing short absolute directory without spaces')
}
