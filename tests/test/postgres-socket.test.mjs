import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve, sep } from 'node:path'
import { postgresPrefix } from '../postgres-socket.mjs'

test('disposable database sockets fit the macOS byte limit even with long or multibyte temporary roots', () => {
  const root = resolve(sep)
  const temp = root + 'a'.repeat(79 - root.length)
  const prefix = postgresPrefix(temp, '')
  assert.ok(prefix.startsWith(temp + sep))
  assert.ok(Buffer.byteLength(join(prefix + 'XXXXXX', '.s.PGSQL.65535')) < 104)
  assert.equal(postgresPrefix(temp, join(root, 'db')), join(root, 'db', 'nexting-pg-'))
  assert.throws(() => postgresPrefix(temp, join(root, '盘'.repeat(32))), /NAC_TEST_SOCKET_DIR/)
  assert.throws(() => postgresPrefix(temp, 'relative'), /NAC_TEST_SOCKET_DIR/)
  if (process.platform !== 'win32') {
    assert.throws(() => postgresPrefix(temp, join(root, 'dir with spaces')), /NAC_TEST_SOCKET_DIR/)
    assert.equal(postgresPrefix(join(root, '盘'.repeat(50)), ''), '/tmp/nexting-pg-')
  }
})
