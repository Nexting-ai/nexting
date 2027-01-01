import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

export const uiOrigin = 'https://workspace.invalid'
export const agentOrigin = 'https://agent.invalid'
export const channels = ['cc', 'codex', 'cursor', 'grok', 'opencode', 'kimi', 'hermes', 'openclaw', 'dsh', 'pi', 'antigravity', 'scheduler']
const native = process.platform !== 'win32'

export async function privateDirectory(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const st = await lstat(dir)
  if (!st.isDirectory() || st.isSymbolicLink() || (native && (st.uid !== process.getuid() || (st.mode & 0o077)))) {
    throw new Error('unsafe_community_directory')
  }
  return dir
}

async function readPrivate(file) {
  let info
  try { info = await lstat(file) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (!info.isFile() || info.nlink !== 1 || (native && (info.uid !== process.getuid() || info.mode & 0o077))) {
    throw new Error('unsafe_community_file')
  }
  return JSON.parse(await readFile(file, 'utf8'))
}

async function replacePrivate(file, data) {
  const tmp = file + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
  try { await rename(tmp, file) }
  catch (e) { await unlink(tmp); throw e }
}

export function selectedEngines(value) {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length ||
      !value.every(name => channels.includes(name))) throw new Error('invalid_channel_selection')
  return [...value]
}

export function isolatedEnv(profile, source = process.env) {
  const home = join(profile, 'Home')
  const env = {
    HOME: home, USERPROFILE: home, CFFIXED_USER_HOME: home, ZDOTDIR: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'), TMPDIR: join(profile, 'Temporary'),
    NEXTING_SCHEDULER_HOME: join(home, '.nexting-harness'),
    CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PATH: native ? [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':') : source.PATH,
    LANG: source.LANG || 'en_US.UTF-8', TERM: 'xterm-256color'
  }
  for (const key of ['USER', 'LOGNAME', 'SHELL', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'windir']) if (source[key]) env[key] = source[key]
  return env
}

async function vacantPort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((ok, fail) => server.close(err => err ? fail(err) : ok()))
  return port
}

export function checkedOrigin(raw) {
  const url = new URL(raw)
  if (url.origin !== raw || url.hostname !== '127.0.0.1' || url.protocol !== 'http:' ||
      !url.port || Number(url.port) < 1024) throw new Error('invalid_loopback_origin')
  return url
}

// This setting only names an existing, user-managed HTTPS reverse proxy.
// It must never change where we listen or where a desktop credential is sent.
function phoneAddress(raw, local) {
  if (raw === '') return local
  if (typeof raw !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(raw)) throw new Error('invalid_phone_origin')
  const url = new URL(raw)
  const host = url.hostname.replace(/\.$/, '')
  if (!host || url.port === '0' || !host.includes('.') ||
      /^(?:0|127)\.|(^|\.)(?:localhost|invalid)$/i.test(host)) throw new Error('invalid_phone_origin')
  return url.origin
}

export class CommunityRuntime {
  #owner
  #service
  #child
  #pending = Promise.resolve()
  #status = {}
  #closed = false
  #active = false
  #enabled = []
  #privateConfig
  #addressFile
  #phoneOrigin
  #nextPhoneOrigin
  #invitation
  constructor(profile, root, notify = () => {}, spawnGuardian = spawn) {
    this.profile = resolve(profile)
    this.root = resolve(root)
    this.notify = notify
    this.spawnGuardian = spawnGuardian
    this.env = isolatedEnv(this.profile)
    this.workspace = join(this.profile, 'Projects')
  }

  get origin() { return this.#owner?.serverUrl }
  get enabled() { return [...this.#enabled] }
  get active() { return this.#active }

  async start() {
    if (this.#service || this.#closed) throw new Error('runtime_already_used')
    const load = path => import(pathToFileURL(join(this.root, 'packages', path)).href)
    const { initializeState } = await load('relay/dist/state.js')
    const { createAgentControlService } = await load('relay/dist/server.js')
    await privateDirectory(this.profile)
    for (const dir of [this.env.HOME, this.env.TMPDIR, this.workspace, join(this.profile, 'admin'), join(this.profile, 'browser')]) {
      await privateDirectory(dir)
    }
    const storage = join(this.profile, 'relay')
    const ownerOutput = join(this.profile, 'admin', 'owner.json')
    const webOutput = join(this.profile, 'browser', 'desktop.json')
    this.#privateConfig = join(this.profile, 'admin', 'enabled.json')
    let owner = await readPrivate(ownerOutput)
    if (!owner) {
      const url = 'http://127.0.0.1:' + await vacantPort()
      await initializeState(storage, url, channels, { ownerOutput, webOutput })
      owner = await readPrivate(ownerOutput)
    }
    const url = checkedOrigin(owner.serverUrl)
    const web = await readPrivate(webOutput)
    if (!web || web.accountScope !== owner.accountScope || web.serverUrl !== url.origin ||
        web.deviceId !== owner.web?.deviceId || web.token !== owner.web.token) throw new Error('desktop_grant_mismatch')
    this.#owner = owner
    this.#addressFile = join(this.profile, 'admin', 'phone.json')
    const address = await readPrivate(this.#addressFile)
    this.#nextPhoneOrigin = this.#phoneOrigin = phoneAddress(address?.origin ?? '', url.origin)
    const enabled = selectedEngines((await readPrivate(this.#privateConfig)) ?? ['scheduler'])
    const service = await createAgentControlService({
      dataDirectory: storage, publicUrl: this.#phoneOrigin,
      ...(this.#phoneOrigin !== url.origin && { localUrl: url.origin }),
      webOrigins: [agentOrigin], staticDirectory: join(this.root, 'apps', 'web', 'dist')
    })
    this.#service = service
    try {
      // Never trust a process answering health checks on a recorded port.
      await service.listen(Number(url.port), '127.0.0.1')
      this.#active = true
      await this.#launch(enabled)
      return this.summary()
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  summary() {
    return { origin: this.origin, workspace: this.workspace, engines: this.enabled,
      phoneOrigin: this.#phoneOrigin, nextPhoneOrigin: this.#nextPhoneOrigin,
      guardian: this.#child?.pid, status: { ...this.#status }, active: this.#active }
  }

  // Only the local renderer receives the browser grant. Never give it a service
  // admin token or the credentials for a bridge.
  pairing() {
    if (!this.#active) throw new Error('service_offline')
    const { version, serverUrl, accountScope, deviceId, token, bridges } = this.#owner.web
    return { version, serverUrl, accountScope, deviceId, token,
      bridges: Object.fromEntries(this.#enabled.map(e => [e, bridges[e]])) }
  }

  async #launch(enabled) {
    if (this.#closed) throw new Error('service_offline')
    this.#status = Object.fromEntries(enabled.map(e => [e, 'starting']))
    const bridges = Object.fromEntries(enabled.map(e => [e, this.#owner.bridges[e]]))
    const config = join(this.profile, 'admin', 'bridge.json')
    await replacePrivate(config, { version: 1, serverUrl: this.origin, accountScope: this.#owner.accountScope,
      schedulerScope: 'configured', bridges })
    const entry = join(this.root, 'packages', 'bridge', 'desktop-bridge', 'dist', 'selfhost-cli.js')
    const env = { ...this.env }
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
    const child = this.spawnGuardian(process.execPath, [entry, '--config', config, '--engines', enabled.join(','),
      '--state-dir', join(this.profile, 'bridge-state')], {
      env, cwd: this.workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    })
    this.#child = child
    const changed = () => {
      if (child !== this.#child) return
      this.#child = undefined
      for (const name of enabled) this.#status[name] = 'stopped'
      this.notify(this.summary())
    }
    child.on('error', changed)
    child.once('exit', changed)
    child.stderr.resume()
    let pending = ''
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const lines = (pending + chunk).split('\n')
      pending = lines.pop().slice(-256)
      for (const line of lines) {
        const result = /^\[agent-guardian\] ([a-z]+) ([a-z_-]+)/.exec(line)
        if (result && child === this.#child && enabled.includes(result[1])) {
          this.#status[result[1]] = result[2]
          this.notify(this.summary())
        }
      }
    })
    await once(child, 'spawn')
    this.#enabled = enabled
    this.notify(this.summary())
  }

  async #halt() {
    const child = this.#child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exit = once(child, 'exit')
    child.kill('SIGTERM')
    const timedOut = await Promise.race([exit.then(() => false), delay(12000, true, { ref: false })])
    if (timedOut && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exit
    }
  }

  #update(action) {
    const update = this.#pending.then(async () => {
      if (this.#closed || !this.#active) throw new Error('service_offline')
      return action()
    })
    this.#pending = update.catch(() => {})
    return update
  }

  setPhoneOrigin(raw) {
    return this.#update(async () => {
      const origin = phoneAddress(raw, this.origin)
      await this.#cancelCurrent()
      await replacePrivate(this.#addressFile, { origin: origin === this.origin ? '' : origin })
      this.#nextPhoneOrigin = origin
      this.notify(this.summary())
      return origin
    })
  }

  configure(value) {
    const engines = selectedEngines(value)
    return this.#update(async () => {
      await this.#cancelCurrent()
      const previous = this.enabled
      await this.#halt()
      try {
        await this.#launch(engines)
        await replacePrivate(this.#privateConfig, engines)
      } catch (error) {
        if (!this.#closed) {
          await this.#halt()
          await this.#launch(previous)
        }
        throw error
      }
      return this.summary()
    })
  }

  async #admin(path, method = 'GET', data) {
    if (!this.#active || this.#closed) throw new Error('service_offline')
    const reply = await fetch(this.origin + '/selfhost/' + path, {
      method, signal: AbortSignal.timeout(6000), redirect: 'error', cache: 'no-store',
      headers: { authorization: 'Bearer ' + this.#owner.adminToken, 'content-type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {})
    })
    if (!reply.ok) throw new Error('service_' + reply.status)
    return reply.json()
  }

  async #cancelCurrent() {
    if (!this.#invitation) return
    await this.#admin('invitations/cancel', 'POST', {code:this.#invitation.code})
    this.#invitation = undefined
  }

  cancelInvite(id) {
    return this.#update(async () => {
      if (this.#invitation && this.#invitation.id === id) await this.#cancelCurrent()
    })
  }

  // Main process only. A lost renderer may never receive the ID of an
  // invitation it requested. Serialize teardown behind the pending issue.
  abandonInvitation() {
    return this.#update(() => this.#cancelCurrent())
  }

  async invite(engines) {
    const selected = selectedEngines(engines)
    return this.#update(async () => {
      if (selected.some(e => !this.#enabled.includes(e))) throw new Error('channel_not_enabled')
      if (this.#phoneOrigin !== this.#nextPhoneOrigin) throw new Error('restart_for_phone_address')
      await this.#cancelCurrent()
      const grant = await this.#admin('invitations', 'POST', { label: 'Mobile', engines: selected })
      const prefix = this.#phoneOrigin + '/#invite='
      if (!grant.url.startsWith(prefix) || !/^[A-Za-z0-9_-]{43}$/.test(grant.url.slice(prefix.length))) {
        throw new Error('invalid_invitation')
      }
      this.#invitation = { id: randomUUID(), code: grant.url.slice(prefix.length) }
      return { ...grant, id: this.#invitation.id }
    })
  }

  async phones() {
    const { devices } = await this.#admin('devices')
    return devices.filter(x => x.role === 'web' && x.deviceId !== this.#owner.web.deviceId && !x.revokedAt)
  }

  async revoke(id) {
    if (typeof id !== 'string' || !/^[a-f0-9-]+$/i.test(id) || !(await this.phones()).some(d => d.deviceId === id)) {
      throw new Error('unknown_mobile_grant')
    }
    return this.#admin('devices/' + id, 'DELETE')
  }

  async stop() {
    this.#closed = true
    this.#active = false
    await this.#pending
    try { await this.#halt() }
    finally { await this.#service?.close(); this.#service = undefined }
  }
}
