import type { SchedulerSnapshot, WorkView } from '../../../packages/bridge/cc-bridge/src/selfhost/scheduler-protocol.js'
import type { Frame } from './crypto.js'
import type { AgentClient, ClientEvents, Pairing } from './client.js'
import { reportReceiver, commandFrame } from './scheduler-reports.js'

// Both phone surfaces render the same authenticated state. A button carries a
// view id, never a raw wire command or user-supplied policy constraints.
type Transport = Pick<
  AgentClient,
  'start' | 'stop' | 'pause' | 'resume' | 'send' | 'canSend' | 'canExecute' | 'reconnect'
>
type Store = {
  read(key: string): string | undefined
  write(key: string, value: string): void
  digest(text: string): Promise<string>
}
export type TaskAction = {
  action:
    | 'approve'
    | 'deny'
    | 'cancel'
    | 'go'
    | 'create'
    | 'refresh'
    | 'reconnect'
    | 'followup'
    | 'recheck'
    | 'inspect'
    | 'next'
    | 'previous'
  view?: string
  workId?: string
  stepId?: string
  text?: string
  cwd?: string
}
type Card = Pick<WorkView, 'id' | 'title' | 'status' | 'cwd' | 'error'>
type Gate = {
  id: string
  action: string
  brief: string
  scope: string[]
  outside: string[]
  reason?: string
  tool: boolean
  actionable: boolean
}
export interface PhoneTaskState {
  view: string
  state: string
  connected: boolean
  editable: boolean
  canCreate: boolean
  pending: boolean
  notice: string
  mode?: SchedulerSnapshot['mode']
  created?: string
  followed?: { id: string; workId: string; text: string }
  engines: string[]
  omitted: number
  directory?: { offset: number; ids: string[]; total: number }
  pendingCreate?: { id: string; text: string; cwd: string }
  works: (Card & {
    gates: Gate[]
    progress: { id: string; brief: string; status: string; engine: string }[]
    report?: string
    reportTruncated: boolean
    owner?: string
    planned?: string[]
    questions: string[]
    changes: string[]
    canStart: boolean
    canCancel: boolean
    canFollowUp: boolean
    followTarget?: string
  })[]
}

function gateOf(work: WorkView, stepId: string) {
  const step = work.steps.find((s) => s.status === 'you' && s.id === stepId)
  if (!step) throw Error('stale')
  const tool = step.id.startsWith('tool-')
  const scope = work.order?.scope ?? []
  const outside = step.outside ?? []
  // Verification attestations require the review UI and its evidence.
  // Never accept a truncated approval or invent missing evidence on mobile.
  const next = work.steps.find((s) => s.i === step.i + 1 && s.kind === 'external')
  const action = step.reason || tool ? step.act : next?.act || step.act
  const actionable =
    step.reason !== 'budget' &&
    work.status === 'waiting_you' &&
    !!step.brief?.trim() &&
    !step.truncated &&
    !step.id.startsWith('attest-') &&
    !step.superseded &&
    !work.reportTruncated &&
    (!tool || step.brief.length <= 16384)
  return {
    step,
    card: { id: step.id, action, brief: step.brief, scope, outside, reason: step.reason, tool, actionable },
  }
}

export class PhoneTasks {
  private state = 'connecting'
  private notice = ''
  private view = ''
  private created?: string
  private revision?: number
  private snapshot?: SchedulerSnapshot
  private pending?: { id: string; follow?: PhoneTaskState['followed']; timer: ReturnType<typeof setTimeout> }
  private followed?: PhoneTaskState['followed']
  private readonly origin: string
  private closed = false
  private paused = false
  private readonly client: Transport
  private readonly draftKey: string
  private uncertain?: { id: string; text: string; cwd: string }

  constructor(
    pairing: Pairing,
    private readonly store: Store,
    private readonly emit: (v: PhoneTaskState) => void,
    connect: (events: ClientEvents) => Transport
  ) {
    if (!pairing.web.bridges.scheduler) throw Error('not_paired')
    const account = JSON.stringify([
      pairing.serverUrl,
      pairing.accountScope,
      pairing.web.deviceId,
      'scheduler',
      pairing.web.bridges.scheduler,
    ])
    const key = 'task-origin:' + account
    this.origin = store.read(key) || crypto.randomUUID()
    store.write(key, this.origin)
    if (store.read(key) !== this.origin) throw Error('task_storage_unavailable')
    this.draftKey = 'task-pending:' + account
    const saved = store.read(this.draftKey)
    if (saved) {
      const last = JSON.parse(saved)
      if (typeof last.id !== 'string' || typeof last.text !== 'string' || typeof last.cwd !== 'string')
        throw Error('invalid_task_draft')
      this.uncertain = last
      this.notice = 'unknown'
    }
    const receive = reportReceiver(
      account,
      this.origin,
      async (address, message, signal) => {
        if (this.closed || signal?.aborted) throw Error('closed')
        const record = 'task-report:' + JSON.stringify(address)
        const prior = store.read(record)
        if (prior) {
          if (message && JSON.stringify(message) !== prior) throw Error('report_conflict')
          return [JSON.parse(prior)]
        }
        if (!message) return []
        const serialized = JSON.stringify(message)
        store.write(record, serialized)
        if (store.read(record) !== serialized) throw Error('receipt_missing')
        return [message]
      },
      Date.now,
      { digest: store.digest }
    )
    this.client = connect({
      state: (state) => {
        if (this.closed) return
        this.state = state
        if (state !== 'ready') this.invalidate()
        this.publish()
      },
      unknown: () => {
        if (!this.closed) {
          this.invalidate()
          this.publish()
        }
      },
      frame: (frame) => {
        if (this.closed || this.paused) return
        if (frame.kind === 'origin_report') {
          void receive(frame, this.client).catch(() => {
            this.notice = 'report_unconfirmed'
            this.publish()
          })
          return
        }
        this.receive(frame)
      },
    })
  }

  private invalidate() {
    this.snapshot = undefined
    this.revision = undefined
    this.view = ''
    if (this.pending) this.finish('unknown')
  }
  private finish(message: string) {
    if (this.pending) clearTimeout(this.pending.timer)
    this.pending = undefined
    this.notice = message
  }
  private receive(frame: Frame) {
    if (frame.type !== 'scheduler_snapshot' && frame.type !== 'scheduler_event') return
    const revision = frame.revision as number
    if (!Number.isSafeInteger(revision) || revision < 0) return
    const current = revision >= (this.revision ?? 0)
    const snapshot = frame.snapshot as SchedulerSnapshot
    if (current && (frame.type === 'scheduler_snapshot' || snapshot !== undefined)) {
      if (
        snapshot?.version !== 1 ||
        !['confirm', 'auto', 'dryrun'].includes(snapshot.mode) ||
        !Array.isArray(snapshot.works) ||
        !Array.isArray(snapshot.tide) ||
        (snapshot.scope !== undefined &&
          (!Array.isArray(snapshot.scope?.engines) || typeof snapshot.scope.canPlan !== 'boolean')) ||
        snapshot.works.some(
          (work) =>
            !Array.isArray(work?.steps) ||
            typeof work.id !== 'string' ||
            !work.id ||
            (work.card !== undefined && (work.card?.workId !== work.id || work.card.status !== work.status)) ||
            (work.order !== undefined && !Array.isArray(work.order?.scope)) ||
            work.steps.some((step) => !step?.id || typeof step.brief !== 'string') ||
            new Set(work.steps.map((step) => step.id)).size !== work.steps.length
        ) ||
        new Set(snapshot.works.map((work) => work.id)).size !== snapshot.works.length
      ) {
        this.invalidate()
        this.notice = 'invalid'
        this.publish()
        return
      }
      this.snapshot = snapshot
      this.revision = revision
      this.view = crypto.randomUUID()
    }
    // An acknowledgement can arrive after a newer snapshot. Settle the
    // matching command without replacing the visible state with an older one.
    if (
      frame.type === 'scheduler_event' &&
      this.uncertain &&
      this.uncertain.id === frame.requestId &&
      typeof frame.ok === 'boolean'
    ) {
      try {
        this.store.write(this.draftKey, '')
        if (this.store.read(this.draftKey)) throw Error('receipt_missing')
      } catch {
        if (this.pending?.id === frame.requestId) this.finish('storage')
        else this.notice = 'storage'
        this.publish()
        return
      }
      if (frame.ok) this.created = this.uncertain.id
      this.uncertain = undefined
      if (!this.pending) this.notice = frame.ok ? 'confirmed' : 'rejected'
    }
    if (
      frame.type === 'scheduler_event' &&
      this.pending &&
      this.pending.id === frame.requestId &&
      typeof frame.ok === 'boolean'
    ) {
      if (frame.ok && this.pending.follow) this.followed = this.pending.follow
      this.finish(frame.ok ? 'confirmed' : 'rejected')
    }
    this.publish()
  }
  private get connected() {
    return this.state === 'ready' && !!this.snapshot && !this.paused && !this.closed
  }
  private get editable() {
    return (
      this.connected &&
      this.client.canExecute &&
      !this.pending &&
      this.snapshot?.mode !== 'dryrun' &&
      this.snapshot?.scope?.engines.length !== 0
    )
  }
  private get canCreate() {
    return this.editable && this.snapshot?.scope?.canPlan !== false
  }
  private card(work: WorkView) {
    const { id, status, cwd, error } = work
    const title = work.card?.title || work.title || work.text
    const follow = work.card?.followUp
    return {
      id,
      title,
      status,
      cwd,
      error,
      gates: work.steps.filter((s) => s.status === 'you').map((s) => gateOf(work, s.id).card),
      progress: work.steps.map((s) => ({
        id: s.id,
        brief: s.act || s.brief,
        status: s.status,
        engine: s.engine ?? s.proposed ?? '',
      })),
      owner: work.card?.owner?.name ?? work.owner,
      planned: work.order?.scope,
      questions: work.clarificationQuestions ?? [],
      changes: work.card?.result?.changed ?? [],
      reportTruncated: work.reportTruncated === true,
      report: work.report?.text ?? work.card?.result?.text,
      canStart:
        work.card?.go?.type === 'go' &&
        work.card.go.workId === id &&
        status === 'planned' &&
        !!work.order &&
        !work.steps.some((s) => s.truncated),
      canCancel: work.card?.cancel?.type === 'cancel' && work.card.cancel.workId === id,
      canFollowUp: follow?.type === 'follow_up' && follow.workId === id,
      followTarget:
        follow?.type === 'follow_up' ? JSON.stringify([id, follow.matterId, follow.matterRevision]) : undefined,
    }
  }
  private publish() {
    if (this.closed) return
    const data = this.snapshot
    this.emit({
      view: this.view,
      state: this.state,
      connected: this.connected,
      editable: this.editable,
      canCreate: this.canCreate,
      pending: !!this.pending,
      notice: this.notice,
      mode: data?.mode,
      created: this.created,
      followed: this.followed,
      engines: data?.scope?.engines ?? data?.picked ?? [],
      omitted: data?.omittedWorks ?? 0,
      directory:
        data?.workIndex ??
        (data?.omittedWorks ? { offset: 0, ids: [], total: data.omittedWorks + data.works.length } : undefined),
      pendingCreate: this.uncertain,
      works: data?.works.map((work) => this.card(work)) ?? [],
    })
  }
  async start() {
    this.publish()
    await this.client.start()
  }
  close() {
    this.closed = true
    this.invalidate()
    this.client.stop()
  }
  pause() {
    if (this.closed || this.paused) return
    this.paused = true
    this.invalidate()
    this.client.pause()
    this.publish()
  }
  resume() {
    if (this.closed || !this.paused) return
    this.paused = false
    if (!this.client.resume()) this.client.reconnect()
  }
  async act(args: TaskAction) {
    if (this.closed || this.paused) return
    if (args.action === 'reconnect') {
      this.client.reconnect()
      return
    }
    try {
      const frame = this.command(args)
      let id: string = crypto.randomUUID()
      // Save the creation identity before sending. An explicit retry of the
      // same text and folder reuses that id after a dropped receipt or restart.
      if (args.action === 'create') {
        const text = args.text!,
          cwd = args.cwd?.trim() || ''
        if (this.uncertain?.text === text && this.uncertain.cwd === cwd) id = this.uncertain.id
        const draft = { id, text, cwd }
        const saved = JSON.stringify(draft)
        this.store.write(this.draftKey, saved)
        if (this.store.read(this.draftKey) !== saved) throw Error('task_storage_unavailable')
        this.uncertain = draft
      }
      this.pending = {
        id,
        follow: args.action === 'followup' ? { id, workId: args.workId!, text: args.text! } : undefined,
        timer: setTimeout(() => {
          if (this.pending?.id === id) {
            this.finish('unknown')
            this.publish()
          }
        }, 25000),
      }
      this.notice = ''
      this.publish()
      try {
        await this.client.send({ ...frame, requestId: id })
      } catch {
        if (this.pending?.id === id) {
          this.finish('unknown')
          this.publish()
        }
      }
    } catch (error) {
      this.notice =
        error instanceof Error &&
        ['stale', 'missing', 'offline', 'disabled', 'review_on_desktop'].includes(error.message)
          ? 'stale'
          : 'storage'
      this.publish()
    }
  }
  private command(req: TaskAction): Frame {
    if (this.pending || !this.connected || !this.client.canSend) throw Error('offline')
    if (req.action === 'refresh') return { type: 'scheduler_get_snapshot' }
    if (!req.view || req.view !== this.view || this.revision === undefined) throw Error('stale')
    const index = this.snapshot?.workIndex
    if (req.action === 'inspect' && req.workId && index?.ids.includes(req.workId))
      return { type: 'scheduler_get_snapshot', workId: req.workId }
    if (req.action === 'next' && (index ? index.offset + index.ids.length < index.total : this.snapshot?.omittedWorks))
      return { type: 'scheduler_get_snapshot', workOffset: index ? index.offset + index.ids.length : 0 }
    if (req.action === 'previous' && index?.offset)
      return { type: 'scheduler_get_snapshot', workOffset: Math.max(0, index.offset - 200) }
    if (!this.editable) throw Error('stale')
    if (req.action === 'create' && this.canCreate && req.text?.trim()) {
      const cwd = req.cwd?.trim()
      return { type: 'scheduler_work_create', originSessionKey: this.origin, text: req.text, ...(cwd ? { cwd } : {}) }
    }
    const work = this.snapshot!.works.find((w) => w.id === req.workId)
    if (!work) throw Error('missing')
    const card = this.card(work)
    const workId = work.id
    if (req.action === 'cancel' && card.canCancel) return commandFrame(work.card!.cancel!)
    if (req.action === 'go' && card.canStart) return commandFrame(work.card!.go!)
    if (req.action === 'followup' && card.canFollowUp && req.text?.trim())
      return commandFrame(work.card!.followUp!, req.text)
    if (req.action === 'recheck' && work.error === 'report_pending') return { type: 'scheduler_report_recheck', workId }
    if ((req.action === 'approve' || req.action === 'deny') && req.stepId) {
      const { card, step } = gateOf(work, req.stepId)
      if (!card.actionable) throw Error('review_on_desktop')
      return {
        type: 'scheduler_work_approve',
        workId,
        stepId: step.id,
        decision: req.action === 'approve' ? 'allow' : 'deny',
        expectedRevision: this.revision,
        expectedScope: work.order?.scope,
        expectedReason: step.reason,
        expectedOutside: step.outside,
        expectedAcceptanceDigest: step.acceptanceDigest,
        expectedMatterRevision: step.matterRevision,
        expectedToolBrief: card.tool ? step.brief : undefined,
      }
    }
    throw Error('disabled')
  }
}
