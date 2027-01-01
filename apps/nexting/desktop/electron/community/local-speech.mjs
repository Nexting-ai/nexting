import { spawn,execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const run = promisify(execFile)
const language = input => {
  if (!['zh-CN','en-US','zh-TW','ko-KR','ja-JP','es-ES','fr-FR','de-DE'].includes(input)) throw new Error('invalid_language')
  return input
}

export class LocalSpeech {
  #active
  constructor(executable,publish,spawnProcess=spawn) {
    this.executable=executable
    this.publish=publish
    this.spawnProcess=spawnProcess
  }
  async probe(input) {
    if (!this.executable) return false
    try {
      const reply=await run(this.executable,['--probe',language(input)],{maxBuffer:512,timeout:8000})
      return JSON.parse(reply.stdout).state==='available'
    } catch { return false }
  }
  start(locale) {
    if (!this.executable || this.#active) throw new Error('local_speech_unavailable')
    const child=this.spawnProcess(this.executable,['--dictate',language(locale)],{stdio:['pipe','pipe','ignore']})
    this.#active=child
    const done=(state,text='')=>{
      if (child!==this.#active) return
      this.cancel()
      this.publish({state,text})
    }
    const lines=createInterface({input:child.stdout})
    lines.on('line',line=>{
      if (child!==this.#active) return
      try {
        const {state,text=''}=JSON.parse(line)
        if(typeof text!=='string' || text.length>4000) throw new Error('invalid_result')
        if(['recording','partial'].includes(state)) this.publish({state,text})
        else if(['final','empty','permission','microphone','unavailable','cancelled','error','timeout'].includes(state)) done(state,text)
        else done('error')
      } catch {done('error')}
    })
    child.once('error',()=>done('error'))
    child.stdin.on('error',()=>done('error'))
    child.once('close',()=>done('error'))
    const timer=setTimeout(()=>done('timeout'),90000)
    timer.unref()
    child.once('close',()=>clearTimeout(timer))
  }
  finish() { this.#active?.stdin.end('finish\n') }
  cancel() {
    const child=this.#active
    this.#active=undefined
    if (child && child.exitCode==null && child.signalCode==null) {
      child.kill('SIGTERM')
      const force=setTimeout(()=>{ if(child.exitCode==null && child.signalCode==null) child.kill('SIGKILL') },2000)
      force.unref()
      child.once('close',()=>clearTimeout(force))
    }
  }
}
