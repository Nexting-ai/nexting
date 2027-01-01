import { randomUUID } from 'node:crypto'
import { realpath, lstat } from 'node:fs/promises'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const dimension = (n, max) => {
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('invalid_terminal_size')
  return n
}

// Deliberately do not use a global terminal socket. Session IDs exist only in
// this host and cannot select, attach to, or wake a shell in another install.
export class CommunityTerminals {
  #live = new Map()
  #closed = false
  constructor(runtime, emit) {
    this.runtime = runtime
    this.emit = emit
  }
  get size() { return this.#live.size }

  async start(request) {
    const cwd = this.runtime.workspace
    if (request.cwd !== cwd || request.ptyId || request.ideAction || request.engine || request.nativeSessionId ||
        !(await lstat(cwd)).isDirectory() || await realpath(cwd) !== cwd) throw new Error('workspace_terminal_not_granted')
    if (this.#closed || this.size >= 8) throw new Error('workspace_terminal_limit')
    const cols = dimension(request.cols, 1000)
    const rows = dimension(request.rows, 500)
    const id = randomUUID()
    const subscriptionId = randomUUID()
    const shell = process.platform === 'darwin' ? '/bin/zsh'
      : process.platform === 'win32' ? process.env.COMSPEC : '/bin/bash'
    const args = process.platform === 'darwin' ? ['-f'] : process.platform === 'win32' ? ['/D'] : ['--noprofile','--norc']
    const term = require('node-pty').spawn(shell, args, {
      cwd, cols, rows, name: 'xterm-256color',
      env: { ...this.runtime.env, SHELL: shell, TERM_PROGRAM: 'NextingCommunity' }
    })
    const active = { term, subscriptionId, offset: 0 }
    this.#live.set(id, active)
    term.onData(data => {
      if (this.#live.get(id) !== active) return
      active.offset += data.length
      this.emit({ kind: 'data', id, subscriptionId, offset: active.offset, data })
    })
    term.onExit(({exitCode}) => {
      if (this.#live.get(id) !== active) return
      this.#live.delete(id)
      this.emit({ kind: 'exit', id, subscriptionId, exitCode })
    })
    return { id, subscriptionId, cols, rows, state:'running', title: shell.split('/').at(-1),
      cwd, created: true, persistent: false, mode:'control', exitCode:null, output:'', outputStart:0 }
  }

  handle(command, request) {
    if (command === 'workspace_terminal_start') return this.start(request)
    const row = this.#live.get(request.id)
    if (!row || request.subscriptionId && request.subscriptionId !== row.subscriptionId)
      throw new Error('workspace_terminal_owner_changed')
    switch (command) {
      case 'workspace_terminal_resize':
        return row.term.resize(dimension(request.cols, 1000), dimension(request.rows, 500))
      case 'workspace_terminal_input':
        if (typeof request.input !== 'string' || request.input.length > 1024 * 1024) throw new Error('invalid_input')
        return row.term.write(request.input)
      case 'workspace_terminal_interrupt':
        row.term.write('\x03')
        return { ok: true, ptyId: request.id }
      case 'workspace_terminal_close':
        this.#live.delete(request.id)
        row.term.kill()
        return
      default: throw new Error('workspace_terminal_not_granted')
    }
  }
  clear() {
    for (const {term} of this.#live.values()) term.kill()
    this.#live.clear()
  }
  close() { this.#closed = true; this.clear() }
}
