import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { generateDeviceKeyPair } from '../../../../packages/bridge/cc-bridge/src/e2e/crypto.js'
import {
  memorySessionKeyPersistence,
  SessionKeyStore,
} from '../../../../packages/bridge/cc-bridge/src/e2e/key-store.js'
import { configureSelfHostedEnvironment } from '../../../../packages/bridge/cc-bridge/src/selfhost/config.js'
import { startSchedulerBridge } from '../../../../packages/bridge/cc-bridge/src/selfhost/scheduler-bridge.js'
import { createAgentControlService } from '../../../../packages/relay/src/server.js'
import { initializeState } from '../../../../packages/relay/src/state.js'

// Exercise the real relay, scheduler, permissions and file effects without
// reading an installed agent's profile or running a remote model.
export async function phoneWorkspace() {
  const env = { ...process.env }
  const root = await mkdtemp(path.join(tmpdir(), 'phone-workspace-'))
  const profile = path.join(root, 'profile'),
    project = path.join(root, 'project')
  const dataDirectory = path.join(root, 'relay')
  let service: Awaited<ReturnType<typeof createAgentControlService>> | undefined
  let bridge: ReturnType<typeof startSchedulerBridge> | undefined
  const stop = async () => {
    await bridge?.stop()
    await service?.close()
    for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name]
    Object.assign(process.env, env)
    await rm(root, { recursive: true, force: true })
  }
  try {
    await mkdir(profile, { mode: 0o700 })
    await mkdir(project, { mode: 0o700 })
    const owner = await initializeState(dataDirectory, 'http://127.0.0.1:0', ['scheduler'])
    const staticDirectory = path.join(root, 'blank')
    await mkdir(staticDirectory)
    service = await createAgentControlService({ dataDirectory, publicUrl: owner.serverUrl, staticDirectory })
    const origin = await service.listen(0)
    const policy = "default-src 'none'; connect-src " + origin + ' ' + origin.replace(/^http/, 'ws')
    await writeFile(
      path.join(staticDirectory, 'index.html'),
      '<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="' + policy + '">'
    )
    const connection = {
      ...owner.bridges.scheduler,
      engine: 'scheduler' as const,
      serverUrl: origin,
      accountScope: owner.accountScope,
    }
    configureSelfHostedEnvironment(connection, profile, process.env)
    const identity = generateDeviceKeyPair()
    const keys = new SessionKeyStore(
      { load: () => identity, save() {} },
      { accountScope: null, engine: 'scheduler', persistence: memorySessionKeyPersistence() }
    )
    const quota = (engine: 'cc' | 'codex') => async () => ({
      engine,
      plan: engine === 'cc' ? 'Max' : 'Plus',
      sourceAt: Date.now(),
      observedAt: Date.now(),
      windows: [
        {
          id: 'five_hour',
          label: '5 hours',
          usedPercent: engine === 'cc' ? 20 : 25,
          resetsAt: Date.now() + 3600000,
          lengthMinutes: 300,
        },
      ],
    })
    const operations: string[] = []
    bridge = startSchedulerBridge(connection, profile, keys, {
      allowedRoots: [project],
      allowedEngines: ['cc', 'codex'],
      debounceMs: 5,
      quotaSources: { cc: quota('cc'), codex: quota('codex') },
      runnerFactory: (deps) => (options) => {
        const controller = new AbortController()
        const done = (async () => {
          const success = (text: string) => ({
            kind: 'done' as const,
            text,
            usage: { input: 15, cacheRead: 0, cacheWrite: 0, output: 10 },
            costUsd: null,
          })
          const prompt = options.prompt
          if (prompt.startsWith('你是规划员。'))
            return success(
              JSON.stringify({
                title: 'Prepare the test note',
                order: {
                  goal: 'Produce one local note',
                  deliverable: 'notes.txt',
                  done: ['Local note exists'],
                  scope: ['notes.txt'],
                  askWhen: ['Confirm writes'],
                },
                steps: [
                  {
                    act: 'Write notes.txt',
                    kind: 'code',
                    size: 'S',
                    brief: 'Write one local note',
                    inputs: [],
                    acceptance: 'File present',
                  },
                ],
              })
            )
          if (prompt.includes('动手之前先立一个承诺'))
            return success(
              JSON.stringify({ make: 'Write the requested note', minutes: 5, touch: ['notes.txt'], given: [] })
            )
          if (prompt.startsWith('你是检查员')) {
            operations.push('review')
            return success('结论：通过\n交回：Checked the test note.')
          }
          if (!options.readOnly && prompt.includes('这一步：Write notes.txt')) {
            assert.equal(options.cwd, project)
            const content = 'Approved on the phone\n'
            for (const file of ['declined.txt', 'notes.txt']) {
              const allowed = await deps.requestToolApproval?.(
                {
                  engine: options.engine,
                  cwd: options.cwd,
                  tool: 'Write',
                  input: JSON.stringify({ path: file, content }),
                },
                controller.signal
              )
              operations.push((allowed ? 'allowed:' : 'refused:') + file)
              if (allowed) await writeFile(path.join(project, file), content, { flag: 'wx' })
            }
            return success('交回：Saved approved note.')
          }
          return success('Done')
        })()
        return {
          done,
          stop() {
            controller.abort()
          },
        }
      },
    })
    await bridge.tide.refreshAll(true)
    bridge.kernel.setMode('confirm')
    const admin = async (path: string, method: string, body?: unknown) => {
      const response = await fetch(origin + '/selfhost/' + path, {
        method,
        redirect: 'error',
        headers: { authorization: 'Bearer ' + owner.adminToken, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      assert.ok(response.ok, 'Test relay returned ' + response.status)
      return response.json() as Promise<{ url: string }>
    }
    const invite = async () =>
      (await admin('invitations', 'POST', { label: 'Community emulator', engines: ['scheduler'] })).url
    const revoke = async (id: string) => {
      await admin('devices/' + encodeURIComponent(id), 'DELETE')
    }
    return { origin, root, project, operations, invite, revoke, bridge, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
