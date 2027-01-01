import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import type { ClientEvents, Pairing } from '../src/client.js'
import type { Frame } from '../src/crypto.js'
import { PhoneTasks, type PhoneTaskState } from '../src/mobile-tasks.js'

const pairing: Pairing = {
  version: 1,
  serverUrl: 'https://relay.example',
  accountScope: 'sample',
  web: { token: 'a'.repeat(40), deviceId: 'phone-a', bridges: { scheduler: 'desk-a' } },
}
const storeOf = (data = new Map<string, string>()) => ({
  data,
  read: (key: string) => data.get(key),
  write: (key: string, text: string) => {
    data.set(key, text)
  },
  digest: async (text: string) => createHash('sha256').update(text).digest('hex'),
})
const gate = {
  id: 'tool-1',
  i: 1,
  act: 'Write',
  brief: JSON.stringify({ tool: 'write', engine: 'codex', cwd: '/demo', arguments: { file: 'readme.md' } }),
  status: 'you',
  outside: ['readme.md'],
  reason: 'scope',
  matterRevision: 2,
  acceptanceDigest: 'review',
}
const work = {
  id: 'first',
  text: 'Test',
  title: 'A task',
  cwd: '/demo',
  status: 'waiting_you',
  order: { scope: ['src/**'] },
  steps: [gate],
  card: {
    workId: 'first',
    status: 'waiting_you',
    cancel: { type: 'cancel', workId: 'first' },
    followUp: { type: 'follow_up', workId: 'first', matterId: 'matter', matterRevision: 2 },
  },
}
const snapshot = (revision = 1, props: { [key: string]: unknown } = {}) => ({
  type: 'scheduler_snapshot',
  revision,
  snapshot: { version: 1, mode: 'confirm', picked: ['codex'], works: [work], tide: [], ...props },
})
function phone(store = storeOf(), grant = pairing) {
  let events!: ClientEvents
  const states: PhoneTaskState[] = []
  const sent: Frame[] = []
  let reconnects = 0
  const tasks = new PhoneTasks(
    grant,
    store,
    (value) => states.push(value),
    (listeners) => {
      events = listeners
      return {
        stop() {},
        pause() {},
        resume() {
          return false
        },
        reconnect() {
          reconnects++
        },
        canSend: true,
        canExecute: true,
        async start() {
          events.state('ready', 'test')
        },
        async send(frame) {
          sent.push(frame)
          return String(frame.requestId)
        },
      }
    }
  )
  return { tasks, events, sent, states, view: () => states[states.length - 1], reconnects: () => reconnects }
}

test('task commands are bound to the current authenticated card and exact displayed evidence', async (t) => {
  const p = phone()
  t.after(() => p.tasks.close())
  await p.tasks.start()
  assert.equal(p.view().editable, false)
  p.events.frame(snapshot())
  const stale = { action: 'approve', view: p.view().view, workId: 'first', stepId: gate.id } as const
  p.events.frame(snapshot(2))
  await p.tasks.act(stale)
  assert.equal(p.sent.length, 0)
  assert.equal(p.view().notice, 'stale')
  const answer = { ...stale, view: p.view().view }
  await p.tasks.act(answer)
  await p.tasks.act(answer)
  assert.equal(p.sent.length, 1)
  const requestId = p.sent[0].requestId
  assert.ok(requestId)
  assert.deepEqual(p.sent[0], {
    type: 'scheduler_work_approve',
    workId: 'first',
    stepId: 'tool-1',
    decision: 'allow',
    requestId,
    expectedRevision: 2,
    expectedScope: ['src/**'],
    expectedReason: 'scope',
    expectedOutside: ['readme.md'],
    expectedAcceptanceDigest: 'review',
    expectedMatterRevision: 2,
    expectedToolBrief: gate.brief,
  })
  p.events.frame({ type: 'scheduler_event', revision: 2, requestId: 'unrelated', ok: true })
  assert.equal(p.view().pending, true)
  p.events.frame({ type: 'scheduler_event', revision: 2, requestId, ok: false })
  assert.equal(p.view().notice, 'rejected')
  await p.tasks.act({ action: 'followup', view: p.view().view, workId: 'first', text: 'Details?' })
  assert.equal(p.sent[1].type, 'scheduler_work_followup')
  assert.equal(p.sent[1].matterRevision, 2)
  assert.equal(p.sent[1].matterId, 'matter')
  p.events.frame({ type: 'scheduler_event', revision: 3, requestId: 'other', ok: true })
  assert.equal(p.view().followed, undefined)
  p.events.frame({ type: 'scheduler_event', revision: 3, requestId: p.sent[1].requestId, ok: true })
  assert.deepEqual(p.view().followed, { id: p.sent[1].requestId, workId: 'first', text: 'Details?' })
})

test('recipient can read a scoped snapshot without acquiring execution or planning permission', async (t) => {
  const p = phone()
  t.after(() => p.tasks.close())
  await p.tasks.start()
  p.events.frame(snapshot(5, { scope: { engines: [], canPlan: false } }))
  assert.equal(p.view().connected, true)
  assert.equal(p.view().editable, false)
  assert.equal(p.view().canCreate, false)
  p.events.frame(snapshot(4))
  await p.tasks.act({ action: 'create', view: p.view().view, text: 'Must not run' })
  await p.tasks.act({ action: 'cancel', view: p.view().view, workId: 'first' })
  assert.equal(p.sent.length, 0)
  p.events.frame(snapshot(6, { scope: { engines: ['cc'], canPlan: false } }))
  assert.equal(p.view().canCreate, false)
  p.events.frame(snapshot(7, { mode: 'dryrun' }))
  assert.equal(p.view().editable, false)
  await p.tasks.act({ action: 'refresh' })
  assert.equal(p.sent.at(-1)?.type, 'scheduler_get_snapshot')
})

test('unsupported gates, partial evidence and cross-task commands fail closed', async (t) => {
  const p = phone()
  t.after(() => p.tasks.close())
  await p.tasks.start()
  for (const patch of [{ truncated: true }, { id: 'attest-1' }, { reason: 'budget' }, { brief: '' }]) {
    const step = { ...gate, ...patch }
    p.events.frame(
      snapshot(8, {
        works: [{ ...work, steps: [step], card: { ...work.card, cancel: { type: 'cancel', workId: 'other' } } }],
      })
    )
    assert.equal(p.view().works[0].gates[0].actionable, false)
    await p.tasks.act({ action: 'approve', view: p.view().view, workId: 'first', stepId: step.id })
    await p.tasks.act({ action: 'cancel', view: p.view().view, workId: 'first' })
  }
  assert.equal(p.sent.length, 0)
})

test('background and lost acknowledgements never replay, an explicit retry uses the original creation id only on this grant', async (t) => {
  const store = storeOf()
  const a = phone(store)
  t.after(() => a.tasks.close())
  await a.tasks.start()
  a.events.frame(snapshot())
  const create = { action: 'create', text: 'Test the change', cwd: ' /demo ' } as const
  await a.tasks.act({ ...create, view: a.view().view })
  const first = a.sent[0]
  assert.equal(first.cwd, '/demo')
  a.tasks.pause()
  assert.equal(a.view().notice, 'unknown')
  assert.equal(a.view().editable, false)
  a.tasks.resume()
  a.tasks.resume()
  assert.equal(a.reconnects(), 1)
  assert.equal(a.sent.length, 1)
  a.tasks.close()
  const b = phone(store)
  t.after(() => b.tasks.close())
  await b.tasks.start()
  b.events.frame(snapshot())
  assert.equal(b.sent.length, 0)
  assert.equal(b.view().notice, 'unknown')
  await b.tasks.act({ ...create, view: b.view().view })
  assert.equal(b.sent[0].requestId, first.requestId)
  assert.equal(b.sent[0].originSessionKey, first.originSessionKey)
  b.events.frame({ type: 'scheduler_event', revision: 1, requestId: first.requestId, ok: true })
  assert.equal(b.view().created, first.requestId)
  await b.tasks.act({ ...create, view: b.view().view })
  assert.notEqual(b.sent[1].requestId, first.requestId)
  const c = phone(store, { ...pairing, web: { ...pairing.web, deviceId: 'phone-b' } })
  t.after(() => c.tasks.close())
  await c.tasks.start()
  c.events.frame(snapshot())
  await c.tasks.act({ ...create, view: c.view().view })
  assert.notEqual(c.sent[0].originSessionKey, first.originSessionKey)
  assert.notEqual(c.sent[0].requestId, b.sent[1].requestId)
  c.events.unknown()
  assert.equal(c.view().connected, false)
  assert.deepEqual(c.view().works, [])
})

test('missing durable state prevents submission, absent permission prevents opening a channel', async () => {
  const store = storeOf()
  assert.throws(() => phone({ ...store, write() {} }), /storage/)
  assert.throws(() => phone(store, { ...pairing, web: { ...pairing.web, bridges: { cc: 'desk-a' } } }), /not_paired/)
})

test('starting a plan requires the current task, its planned scope and unabridged steps', async (t) => {
  const p = phone()
  t.after(() => p.tasks.close())
  await p.tasks.start()
  const card = { ...work.card, status: 'planned', go: { type: 'go', workId: 'first' } }
  const plan = { ...work, status: 'planned', steps: [{ ...gate, status: 'wait' }], card }
  for (const patch of [
    { card: { ...card, workId: 'other' } },
    { card: work.card },
    { order: undefined },
    { steps: [{ ...plan.steps[0], truncated: true }] },
    { order: { scope: null } },
  ]) {
    p.events.frame(snapshot(1, { works: [{ ...plan, ...patch }] }))
    await p.tasks.act({ action: 'go', view: p.view().view, workId: 'first' })
    assert.equal(p.sent.length, 0)
  }
  p.events.frame(snapshot(2, { works: [plan] }))
  const planned = p.view().works[0]
  assert.deepEqual(planned.planned, ['src/**'])
  assert.equal(planned.canStart, true)
  await p.tasks.act({ action: 'go', view: p.view().view, workId: 'first' })
  assert.equal(p.sent[0].type, 'scheduler_work_go')
})

test('native reports require the originating grant, verified text and a durable commit before acknowledgement', async (t) => {
  const store = storeOf()
  const a = phone(store)
  t.after(() => a.tasks.close())
  await a.tasks.start()
  a.events.frame(snapshot())
  await a.tasks.act({ action: 'create', text: 'Write a report', view: a.view().view })
  const text = '报告📎'
  const digest = await store.digest(text)
  const origin = {
    originSessionKey: a.sent[0].originSessionKey,
    reportId: 'report',
    transferId: 'transfer',
    matterId: 'matter',
    matterRevision: 1,
    chunkIndex: 0,
    chunkCount: 1,
    totalLength: text.length,
    digest,
  }
  const send = async (recipient: ReturnType<typeof phone>, patch: Record<string, unknown>) => {
    recipient.events.frame({
      type: 'scheduler_event',
      revision: 2,
      kind: 'origin_report',
      requestId: 'check',
      origin: { ...origin, ...patch },
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const other = phone(store, { ...pairing, web: { ...pairing.web, deviceId: 'other' } })
  t.after(() => other.tasks.close())
  await other.tasks.start()
  await send(other, { chunk: text })
  assert.deepEqual(other.sent, [])
  assert.equal(other.view().notice, '')
  await send(a, { chunk: text, digest: '0'.repeat(64) })
  assert.equal(a.sent.length, 1)
  assert.equal(a.view().notice, 'report_unconfirmed')
  await send(a, { chunk: text })
  assert.equal(a.sent[1].type, 'scheduler_origin_result')
  await send(a, { chunkCount: 0 })
  assert.equal(a.sent[2].actualMessageCountForReportId, 0)
  await send(a, { control: 'commit', chunkIndex: 1 })
  assert.equal(a.sent[3].chunkIndex, 1)
  a.tasks.close()
  const restored = phone(store)
  t.after(() => restored.tasks.close())
  await restored.tasks.start()
  await send(restored, { chunkCount: 0 })
  assert.equal(restored.sent[0].actualMessageCountForReportId, 1)
  assert.equal(restored.sent[0].storedDigest, digest)
  await send(restored, { chunk: text })
  await send(restored, { control: 'commit', chunkIndex: 1 })
  assert.equal(restored.sent.length, 3)
  const replacement = '报告!!'
  const conflict = { digest: await store.digest(replacement) }
  await send(restored, { ...conflict, chunk: replacement })
  await send(restored, { ...conflict, control: 'commit', chunkIndex: 1 })
  assert.equal(restored.sent.length, 4)
  assert.equal(restored.view().notice, 'report_unconfirmed')
  await send(restored, { chunkCount: 0 })
  assert.equal(restored.sent[4].storedDigest, digest)
  assert.equal([...store.data.keys()].filter((key) => key.startsWith('task-report:')).length, 1)
})
