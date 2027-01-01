import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const valid = /^[0-9a-z][0-9a-z._-]{0,126}$/i
const codexId = /^rollout-.+-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i
const safeFolder = async path => {
  try { return (await lstat(path)).isDirectory() && await realpath(path) === path }
  catch (err) { if (err.code === 'ENOENT') return false; throw err }
}

async function* files(dir, depth) {
  if (!await safeFolder(dir)) return
  for (const item of await readdir(dir,{withFileTypes:true})) {
    if (item.isSymbolicLink() || item.name.startsWith('.')) continue
    const file = join(dir,item.name)
    if (depth && item.isDirectory()) yield* files(file,depth-1)
    if (item.isFile() && item.name.endsWith('.jsonl')) yield { file, name:item.name }
  }
}

async function lines(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const buffer = Buffer.alloc(65536)
    const {bytesRead} = await handle.read(buffer,0,buffer.length,0)
    return buffer.subarray(0,bytesRead).toString().split('\n')
  } finally { await handle.close() }
}

function publicEntry(row) {
  const fields = ['kind','uuid','text','timestamp','subtype','name','inputJson','toolUseId','isError',
    'isApiErrorMessage','hiddenOnOfficialWindow','fileChanges','fileChangeStatus','commandActions']
  return Object.fromEntries(fields.filter(field => Object.hasOwn(row,field)).map(field => [field,row[field]]))
}

export class CommunityHistory {
  #index = new Map()
  #cache = new Map()
  constructor(runtime) {
    this.home = runtime.env.HOME
    this.load = file => import(pathToFileURL(join(runtime.root,'packages/bridge/cc-bridge/dist',file + '.js')).href)
  }

  async list() {
    const [claude,codex] = await Promise.all([this.load('transcript'),this.load('codex-transcript')])
    const rows = new Map()
    for (const [engine,base,depth] of [['claude','.claude/projects',1],['codex','.codex/sessions',3],['codex','.codex/archived_sessions',1]]) {
      for await (const {file,name} of files(join(this.home,base),depth)) {
        const sessionId = engine === 'codex' ? codexId.exec(name)?.[1] : name.slice(0,-6)
        if (!sessionId || !valid.test(sessionId)) continue
        const key = engine + '/' + sessionId
        const stat = await lstat(file)
        if (stat.nlink !== 1 || !stat.isFile() || (process.getuid && stat.uid !== process.getuid())) continue
        if (rows.has(key)) { rows.set(key,null); continue }
        rows.set(key, {file,sessionId,engine,updatedAt:stat.mtimeMs})
      }
    }
    const ready = [...rows.values()].filter(Boolean).sort((a,b) => b.updatedAt - a.updatedAt).slice(0,500)
    const index = new Map()
    const results = []
    for (const entry of ready) {
      const {file,sessionId,engine,updatedAt} = entry
      const raw = await lines(file)
      const parse = engine === 'codex' ? codex.parseCodexTranscript : claude.parseTranscript
      const title = parse(raw).find(row => row.kind === 'user_text' && row.text)?.text?.trim().slice(0,100) || sessionId
      let cwd = null
      for (const line of raw.slice(0,6)) {
        try {
          const data = JSON.parse(line)
          const hint = engine === 'codex' ? data.payload?.cwd : data.cwd
          if (typeof hint === 'string') { cwd = hint; break }
        } catch { /* Ignore incomplete streaming lines. */ }
      }
      const row = {sessionId,engine,title,cwd,updatedAt}
      index.set(engine+'/'+sessionId,{...row,file,parse})
      results.push(row)
    }
    this.#index = index
    return results
  }

  async transcript(q) {
    if (typeof q.sessionId !== 'string' || !valid.test(q.sessionId) || !['claude','cc','codex'].includes(q.engine))
      throw new Error('invalid_history_request')
    const engine = q.engine === 'cc' ? 'claude' : q.engine
    const entry = this.#index.get(engine+'/'+q.sessionId)
    if (!entry) throw new Error('unlisted_session')
    const {file,sessionId,title,cwd,updatedAt,parse} = entry
    const info = await lstat(file)
    if (info.nlink !== 1 || !info.isFile() || await realpath(file) !== file || (process.getuid && info.uid !== process.getuid()))
      throw new Error('unlisted_session')
    const {readIndexedTranscriptWindow} = await this.load('transcript-window-core')
    const bounded = n => Number.isSafeInteger(n) && n > 0 ? Math.min(n,500) : 100
    const opts = Number.isSafeInteger(q.fromIndex) && q.fromIndex >= 0 ?
      {fromIndex:q.fromIndex,limit:bounded(q.limit)} : {tail:bounded(q.tail)}
    if (this.#cache.size > 24) this.#cache.clear()
    const page = await readIndexedTranscriptWindow(file,opts,this.#cache,parse)
    return {sessionId,engine:engine === 'claude' ? 'cc' : engine,title,cwd,updatedAt,
      found:!page.notFound, entries:page.entries.map(publicEntry), total:page.total,
      startIndex:page.startIndex,hasEarlier:page.startIndex > 0}
  }
}
