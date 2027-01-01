import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { isolatedEnv, privateDirectory } from '../electron/community/runtime.mjs'
import { CommunityTerminals } from '../electron/community/terminal.mjs'

test('interactive PTY holds an isolated home and rejects stale ownership', { skip:process.platform === 'win32', timeout:15000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),'shell-')))
  const workspace = await privateDirectory(join(root,'Projects'))
  const env = isolatedEnv(root)
  for (const dir of [env.HOME, env.TMPDIR]) await privateDirectory(dir)
  const chunks = []
  const exited = Promise.withResolvers()
  const host = new CommunityTerminals({env,workspace}, event => {
    if (event.kind === 'data') chunks.push(event)
    else if (event.kind === 'exit') exited.resolve(event)
  })
  t.after(async () => { host.close(); await rm(root, {force:true,recursive:true}) })
  const request = {cwd:workspace, cols:100, rows:32}
  for (const other of [{cwd:'/'},{ptyId:'other'},{engine:'cc'},{nativeSessionId:'chat'}]) {
    await assert.rejects(host.start({...request,...other}), /not_granted/)
  }
  const {id,subscriptionId} = await host.start(request)
  assert.equal(host.size,1)
  assert.throws(() => host.handle('workspace_terminal_input',{id:'other',input:'abcd'}), /owner_changed/)
  assert.throws(() => host.handle('workspace_terminal_close',{id,subscriptionId:'stale'}), /owner_changed/)
  host.handle('workspace_terminal_resize',{id,cols:115,rows:40})
  host.handle('workspace_terminal_input',{id,input:"printf 'home=%s\\nwork=%s\\n' \"$HOME\" \"$PWD\"; exit 7\r"})
  const done = await exited.promise
  assert.equal(done.exitCode,7)
  assert.equal(done.subscriptionId,subscriptionId)
  const text = chunks.map(event => event.data).join('')
  assert.ok(text.includes('home=' + env.HOME))
  assert.ok(text.includes('work=' + workspace))
  assert.equal(host.size,0)
  assert.throws(() => host.handle('workspace_terminal_input',{id,input:'abcd'}), /owner_changed/)
})
