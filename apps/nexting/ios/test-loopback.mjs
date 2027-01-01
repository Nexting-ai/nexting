// Optional simulator integration fixture. Run on a development Mac with the
// self-built Community bundle, a throwaway TLS identity and a test simulator.
// Only the loopback URL is printed. The bridge has no execution engines.
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const [app, certificate, key] = process.argv.slice(2)
assert(app && certificate && key, 'Pass the Community .app, certificate and key file paths')
const contents = resolve(app, 'Contents')
const runtime = join(contents, 'Resources/runtime')
const source = (part) => import(pathToFileURL(join(runtime, 'packages', part)).href)
const { initializeState } = await source('relay/dist/state.js')
const { createAgentControlService } = await source('relay/dist/server.js')
const { build } = createRequire(new URL('../../web/package.json', import.meta.url))('esbuild')
const tls = { cert: await readFile(certificate), key: await readFile(key) }
const address = '127.0.0.1'
const available = net.createServer()
available.listen(0, address)
await once(available, 'listening')
const port = available.address().port
const localUrl = 'http://' + address + ':' + port
await new Promise((done) => available.close(done))
process.umask(0o077)
const scratch = await mkdtemp(join(tmpdir(), 'community-simulator-'))
let child, service, owner, authority, stopping, timer
const sockets = new Set()
const admin = async (path, method = 'GET', data) => {
  const response = await fetch(localUrl + '/selfhost/' + path, {
    method,
    redirect: 'error',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + owner.adminToken },
    ...(data ? { body: JSON.stringify(data) } : {}),
  })
  if (!response.ok) throw Error('Fixture HTTP ' + response.status)
  return response.json()
}
const server = https.createServer(tls, (req, res) => {
  async function handle() {
    if (!owner || req.headers.host !== authority) return res.writeHead(403).end()
    if (req.url.startsWith('/fixture/')) {
      if (req.headers.origin || req.headers['sec-fetch-site']) return res.writeHead(403).end()
      if (req.url === '/fixture/invite' && req.method === 'GET') {
        const { url } = await admin('invitations', 'POST', { engines: ['scheduler'], label: 'Test simulator' })
        return res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(url)
      }
      if (req.url === '/fixture/revoke' && req.method === 'POST') {
        const { devices } = await admin('devices')
        const phones = devices.filter(
          (d) => d.label === 'Test simulator' && d.role === 'web' && d.deviceId !== owner.web.deviceId && !d.revokedAt
        )
        assert.equal(phones.length, 1)
        await admin('devices/' + encodeURIComponent(phones[0].deviceId), 'DELETE')
        return res.writeHead(200).end()
      }
    }
    if (!req.url.startsWith('/api/v1/') && req.url !== '/selfhost/invitations/redeem') return res.writeHead(404).end()
    const upstream = http.request(
      { hostname: address, port, path: req.url, method: req.method, headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers)
        reply.pipe(res)
      }
    )
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  }
  void handle().catch(() => res.writeHead(500).end())
})
server.on('upgrade', (req, client, head) => {
  if (req.headers.host !== authority || req.method !== 'GET') return client.destroy()
  const remote = net.connect(port, address, () => {
    remote.write(
      [
        'GET ' + req.url + ' HTTP/1.1',
        ...Object.entries(req.headers).map(([name, value]) => name + ': ' + value),
        '',
        '',
      ].join('\r\n')
    )
    if (head.length) remote.write(head)
    remote.pipe(client)
    client.pipe(remote)
  })
  sockets.add(client)
  client.on('error', () => remote.destroy())
  remote.on('error', () => client.destroy())
  client.on('close', () => {
    sockets.delete(client)
    remote.destroy()
  })
  remote.on('close', () => client.destroy())
})

async function stop() {
  if (stopping) return
  stopping = true
  clearTimeout(timer)
  server.close()
  server.closeAllConnections()
  for (const socket of sockets) socket.destroy()
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const done = once(child, 'exit')
    child.kill('SIGTERM')
    await Promise.race([done, delay(15000, undefined, { ref: false })])
    assert(child.exitCode !== null || child.signalCode !== null, 'Test bridge did not stop')
  }
  if (service) await service.close()
  await rm(scratch, { recursive: true, force: true })
}

try {
  const helper = join(scratch, 'helper.mjs')
  await build({
    entryPoints: [
      resolve(import.meta.dirname, '../../../packages/bridge/cc-bridge/test/helpers/controlled-security.ts'),
    ],
    outfile: helper,
    format: 'esm',
    platform: 'node',
  })
  const { controlledSecurity } = await import(pathToFileURL(helper))
  controlledSecurity(scratch)
  await writeFile(join(scratch, 'security'), '#!/bin/sh\nexec "$QA_NODE" "$QA_STORE/controlled-security.mjs" "$@"\n', {
    mode: 0o700,
  })
  const home = join(scratch, 'home')
  for (const dir of [home, join(scratch, 'project'), join(scratch, 'temp')]) await mkdir(dir)
  server.listen(0, address)
  await once(server, 'listening')
  authority = address + ':' + server.address().port
  const publicUrl = 'https://' + authority
  const dataDirectory = join(scratch, 'relay')
  owner = await initializeState(dataDirectory, localUrl, ['scheduler'])
  service = await createAgentControlService({ publicUrl, localUrl, dataDirectory })
  await service.listen(port, address)
  const config = join(scratch, 'bridge.json')
  await writeFile(
    config,
    JSON.stringify({
      version: 1,
      serverUrl: localUrl,
      accountScope: owner.accountScope,
      schedulerScope: 'configured',
      bridges: { scheduler: owner.bridges.scheduler },
    }),
    { mode: 0o600 }
  )
  child = spawn(
    join(contents, 'MacOS/Nexting Community'),
    [
      join(runtime, 'packages/bridge/desktop-bridge/dist/selfhost-cli.js'),
      '--config',
      config,
      '--engines',
      'scheduler',
      '--state-dir',
      join(scratch, 'state'),
    ],
    {
      cwd: join(scratch, 'project'),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        HOME: home,
        USERPROFILE: home,
        CFFIXED_USER_HOME: home,
        NEXTING_SCHEDULER_HOME: join(home, '.nexting-harness'),
        PATH: scratch + ':/usr/bin:/bin',
        QA_NODE: process.execPath,
        QA_STORE: scratch,
        LANG: 'en_US.UTF-8',
        ELECTRON_RUN_AS_NODE: '1',
        TMPDIR: join(scratch, 'temp'),
      },
    }
  )
  await once(child, 'spawn')
  let published = false
  for (let i = 0; i < 120 && !published && child.exitCode === null; i++) {
    published = !!(await admin('bridge-keys')).keys.scheduler
    if (!published) await delay(150)
  }
  assert(published, 'Scheduler unavailable')
  process.once('SIGTERM', () => void stop())
  process.once('SIGINT', () => void stop())
  timer = setTimeout(() => void stop(), 5 * 60 * 1000)
  child.once('exit', () => {
    if (!stopping) {
      process.exitCode = 1
      void stop()
    }
  })
  console.log('COMMUNITY_TEST_ORIGIN=' + publicUrl)
} catch (error) {
  await stop()
  throw error
}
