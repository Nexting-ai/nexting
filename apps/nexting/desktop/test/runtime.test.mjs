import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CommunityRuntime, checkedOrigin, isolatedEnv, privateDirectory, selectedEngines, agentOrigin, uiOrigin } from '../electron/community/runtime.mjs'

const source = resolve(import.meta.dirname, '../../../..')
const running = new WeakMap()
const temporary = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'community-'))
  const services = []
  running.set(t, services)
  t.after(async () => {
    for (const service of services) await service.stop()
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

// Exercise the real relay, files, grants, changes and subprocess lifecycle.
// Never create keys in the user's macOS Keychain during a unit test.
function fixture(t, dir, notify = () => {}) {
  const runtime = new CommunityRuntime(dir, source, notify, (exe, args, options) => {
    assert.equal(options.env.HOME, join(dir, 'Home'))
    assert.equal(options.cwd, join(dir, 'Projects'))
    assert.ok(args[0].endsWith('selfhost-cli.js'))
    assert.equal(args[2], join(dir, 'admin/bridge.json'))
    assert.equal(args[6], join(dir, 'bridge-state'))
    return spawn(exe, ['-e', "process.on('disconnect', () => process.exit());setInterval(()=>{},5000)"], options)
  })
  running.get(t).push(runtime)
  return runtime
}

test('host credentials, sockets, config and runtime flags stay outside the child environment', () => {
  const env = isolatedEnv('/test', {
    PATH: '/private/bin', CODEX_HOME: '/personal', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: 'invalid',
    NEXTING_ACCESS_TOKEN: 'secret', CLAUDE_CONFIG_DIR: '/private', SSH_AUTH_SOCK: '/sock', OPENAI_API_KEY: 'secret'
  })
  assert.equal(env.CODEX_HOME, '/test/Home/.codex')
  assert.equal(env.CLAUDE_CONFIG_DIR, '/test/Home/.claude')
  assert.doesNotMatch(JSON.stringify(env), /secret|personal|invalid|private|sock/)
  for (const bad of ['http://localhost:8800', 'https://example.org', 'http://127.0.0.1:1000', 'http://127.0.0.1:2000/']) {
    assert.throws(() => checkedOrigin(bad))
  }
  for (const bad of [['a'], ['cc','cc'], [], null, 'cc']) assert.throws(() => selectedEngines(bad))
})

test('profile refuses unsafe permissions and symlinks', { skip: process.platform === 'win32' }, async t => {
  const root = await temporary(t)
  const target = await privateDirectory(join(root, 'safe'))
  await symlink(target, join(root, 'link'))
  await assert.rejects(privateDirectory(join(root, 'link')), /unsafe_community/)
  await chmod(target, 0o755)
  await assert.rejects(privateDirectory(target), /unsafe_community/)
})

test('real invitation can be redeemed once, scoped to an enabled engine and revoked without affecting the desktop', async t => {
  const dir = await temporary(t)
  const events = []
  const app = fixture(t, dir, summary => events.push(summary))
  const state = await app.start()
  assert.equal(state.active, true)
  const config = JSON.parse(await readFile(join(dir,'admin/bridge.json'),'utf8'))
  assert.equal(config.schedulerScope,'configured')
  assert.deepEqual(Object.keys(config.bridges),['scheduler'])
  assert.deepEqual(state.engines, ['scheduler'])
  const owner = JSON.parse(await readFile(join(dir, 'admin/owner.json'), 'utf8'))
  const pairing = app.pairing()
  assert.deepEqual(Object.keys(pairing.bridges), ['scheduler'])
  for (const value of [owner.adminToken, owner.bridges.scheduler.token]) {
    assert.doesNotMatch(JSON.stringify([pairing,state]), new RegExp(value))
  }
  assert.deepEqual(await app.phones(), [])
  await assert.rejects(app.revoke(pairing.deviceId), /unknown_mobile/)
  await assert.rejects(app.invite([]), /invalid_channel_selection/)
  await assert.rejects(app.invite(['cc']), /channel_not_enabled/)
  const url = new URL((await app.invite(['scheduler'])).url)
  assert.equal(url.origin, app.origin)
  const code = new URLSearchParams(url.hash.slice(1)).get('invite')
  const redeem = () => fetch(app.origin + '/selfhost/invitations/redeem', {
    method: 'POST', headers: { authorization: 'Bearer ' + code }
  })
  const results = await Promise.all([redeem(), redeem()])
  assert.deepEqual(results.map(x => x.status).sort(), [201,410])
  const mobile = await results.find(x => x.status === 201).json()
  assert.deepEqual(mobile.bridges, pairing.bridges)
  assert.notEqual(mobile.token, pairing.token)
  assert.deepEqual((await app.phones()).map(p => p.deviceId), [mobile.deviceId])
  await app.revoke(mobile.deviceId)
  assert.deepEqual(await app.phones(), [])
  const devices = async (token, origin) => (await fetch(app.origin + '/selfhost/devices', {
    headers: { authorization: 'Bearer ' + token, origin }
  })).status
  assert.equal(await devices(mobile.token, agentOrigin), 401)
  assert.equal(await devices(pairing.token, agentOrigin), 403)
  assert.equal(await devices(owner.adminToken, uiOrigin), 403)
  const updated = await app.configure(['cc','scheduler'])
  assert.notEqual(updated.guardian, state.guardian)
  assert.deepEqual(Object.keys(app.pairing().bridges), ['cc','scheduler'])
  for (const secret of [owner.adminToken, mobile.token, code, pairing.token]) assert.ok(!JSON.stringify(events).includes(secret))
  await app.stop()
  assert.throws(() => app.pairing(), /offline/)
})

test('new codes supersede old ones, and leaving pairing or changing engines revokes unused codes', async t => {
  const app = fixture(t, await temporary(t))
  await app.start()
  const issue = () => app.invite(['scheduler'])
  const attempt = async grant => (await fetch(app.origin + '/selfhost/invitations/redeem', {
    method:'POST', headers:{ authorization:'Bearer ' + new URL(grant.url).hash.slice(8) }
  })).status
  const [first,second] = await Promise.all([issue(),issue()])
  await app.cancelInvite(first.id)
  assert.equal(await attempt(first),410)
  assert.equal(await attempt(second),201)
  const third = await issue()
  await app.cancelInvite(third.id)
  assert.equal(await attempt(third),410)
  // Renderer teardown can race an in-flight request, before the UI knows its ID.
  const [orphan] = await Promise.all([issue(), app.abandonInvitation()])
  assert.equal(await attempt(orphan),410)
  const fresh = await issue()
  await app.cancelInvite(orphan.id)
  assert.equal(await attempt(fresh),201)
  const last = await issue()
  await app.configure(['cc'])
  assert.equal(await attempt(last),410)
  assert.equal((await app.phones()).length,2)
})

test('phone HTTPS is opt-in, persists on restart and never changes local bridge or desktop origin', async t => {
  const dir = await temporary(t)
  const first = fixture(t, dir)
  const { origin } = await first.start()
  assert.equal(first.summary().phoneOrigin,origin)
  for(const invalid of ['http://example.org', 'https://example.org/abc', 'https://me@example.org',
    'https://example.org/?x', 'https://example.org#', 'https://127.0.0.1', 'https://agent.invalid',
    'https://localhost','https://[::1]', 'https://0x7f000001', 'https://localhost.', 'https://0.0.0.0', 10]) {
    await assert.rejects(first.setPhoneOrigin(invalid))
  }
  const phone = 'https://mobile.example.org:9443'
  assert.equal(await first.setPhoneOrigin(phone+'/'),phone)
  assert.equal(first.summary().phoneOrigin,origin)
  assert.equal(first.summary().nextPhoneOrigin,phone)
  await first.stop()
  const second = fixture(t,dir)
  const info = await second.start()
  assert.equal(info.phoneOrigin,phone)
  assert.equal(second.pairing().serverUrl,origin)
  assert.equal(JSON.parse(await readFile(join(dir,'admin/bridge.json'),'utf8')).serverUrl,origin)
  assert.equal(new URL((await second.invite(['scheduler'])).url).origin,phone)
  assert.equal(await second.setPhoneOrigin(''),origin)
  await second.stop()
  const third = fixture(t,dir)
  assert.equal((await third.start()).phoneOrigin,origin)
})

test('a port occupied on restart never receives credentials, and later recovery retains the profile', async t => {
  const dir = await temporary(t)
  const first = fixture(t, dir)
  const { origin } = await first.start()
  const grant = first.pairing()
  await first.stop()
  let contacts = 0
  const occupied = createServer(socket => { contacts++; socket.destroy() })
  occupied.listen(Number(new URL(origin).port), '127.0.0.1')
  await once(occupied, 'listening')
  try {
    const restarted = fixture(t, dir)
    await assert.rejects(restarted.start(), {code:'EADDRINUSE'})
    assert.equal(restarted.active, false)
    assert.equal(contacts, 0)
  } finally { await new Promise(done => occupied.close(done)) }
  const recovered = fixture(t, dir)
  assert.equal((await recovered.start()).origin, origin)
  assert.deepEqual(recovered.pairing(), grant)
})
