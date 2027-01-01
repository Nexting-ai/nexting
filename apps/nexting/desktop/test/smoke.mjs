// Run using npm run smoke. This file is excluded from the installed app.
import { app } from 'electron'
import { spawn, fork } from 'node:child_process'
import { once } from 'node:events'
import { join,resolve } from 'node:path'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { rm,writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { openCommunity } from '../electron/community/host.mjs'

process.umask(0o077)
app.on('window-all-closed',()=>{})
const desktopRoot = resolve(import.meta.dirname,'..')
const root = resolve(desktopRoot,'../../..')
const profile = realpathSync(mkdtempSync(join(tmpdir(),'cm-')))
app.setName('Community UI Test')
app.dock?.hide()
app.setPath('userData',profile)
app.setPath('sessionData',profile)
const screens = process.env.COMMUNITY_TEST_SCREENS
const options = {profile,root,desktopRoot,background:true}
const node = process.env.npm_node_execpath
async function main() {
if (process.platform === 'darwin') {
  assert.ok(node && node.startsWith('/'))
  const dir = join(profile,'fixtures')
  mkdirSync(dir)
  const {build} = await import('esbuild')
  const fixture = join(dir,'fixture.mjs')
  await build({entryPoints:[join(root,'packages/bridge/cc-bridge/test/helpers/controlled-security.ts')],outfile:fixture,format:'esm',platform:'node'})
  const {controlledSecurity} = await import(fixture)
  controlledSecurity(dir)
  await writeFile(join(dir,'security'),'#!/bin/sh\nexec "$QA_NODE" "$QA_STORE/controlled-security.mjs" "$@"\n',{mode:0o700})
  options.spawnGuardian = (exe,args,opts) => spawn(exe,args,{...opts,env:{...opts.env,
    PATH:dir+':'+opts.env.PATH,QA_STORE:dir,QA_NODE:node}})
}

async function until(label,fn,seconds=12) {
  const end = Date.now()+seconds*1000
  while (Date.now()<end) {
    if (await fn()) return
    await delay(140)
  }
  throw new Error('Timeout waiting for '+label)
}

let host
let mobile
let result=1
try {
  await app.whenReady()
  app.on('web-contents-created',(_e,wc)=>{
    wc.on('console-message',details=>{
      const level = details.level
      if (['error','warning',2,3].includes(level)) {
        const message=String(details.message??'')
        console.log('renderer',level,message.replace(/(Bearer |invite=|token=)[^ ;&]+/gi,'$1[hidden]').slice(0,240))
      }
    })
    wc.on('preload-error',(_event,_path,error)=>console.warn('preload',error.message))
  })
  host = await openCommunity(options)
  const {window,runtime}=host
  const records=join(runtime.env.HOME,'.claude/projects/-example')
  mkdirSync(records,{recursive:true})
  await writeFile(join(records,'example.jsonl'),['Community test session','Second synthetic prompt'].map((text,index)=>
    JSON.stringify({type:'user',uuid:'entry-'+index,cwd:runtime.workspace,message:{role:'user',content:text}})).join('\n')+'\n')
  const wc = window.webContents
  const evaluate = src=>wc.executeJavaScript(src)
  const see = async name=>{
    if(!screens)return
    await delay(330)
    const shot=await wc.capturePage(undefined,{stayHidden:true,stayAwake:true})
    assert.ok(!shot.isEmpty())
    await writeFile(join(screens,name+'.png'),shot.toPNG(),{mode:0o600})
  }
  const tab=key=>evaluate(`document.querySelector('[data-nav="${key}"]').click()`)
  await until('native shell',()=>evaluate("!!document.querySelector('.cm-home')"))
  await until('guardian',()=>runtime.summary().status.scheduler==='process_running')
  console.log('native shell and guardian ready')
  await see('home')
  await tab('settings')
  assert.equal(await evaluate("document.querySelectorAll('.cm-grid input').length"),12)
  await evaluate("const l=document.querySelector('.cm-settings select'); l.value='zh-Hans'; l.dispatchEvent(new Event('change',{bubbles:true}));")
  await until('locale',()=>evaluate("document.documentElement.lang==='zh-Hans'"))
  await tab('home')
  await see('home-zh')
  await tab('terminal')
  await until('xterm',()=>evaluate("!!document.querySelector('.xterm textarea')"))
  await see('terminal')
  await tab('history')
  await until('history',()=>evaluate("!!document.querySelector('.cm-hist .agent-catalog__main')"))
  await evaluate("document.querySelector('.cm-hist .agent-catalog__main').click()")
  await until('local transcript',()=>evaluate("document.querySelector('.cm-history-body')?.innerText.includes('Second synthetic prompt')"))
  await see('history')
  await tab('speech')
  await until('on-device dictation',()=>evaluate("!!document.querySelector('.cm-speech select')"))
  await see('offline')
  await evaluate("document.querySelectorAll('.cm-speech .cm-choices button')[1].click()")
  await until('dictation',()=>evaluate("!!document.querySelector('input[type=url]')"))
  await see('speech')
  await tab('phones')
  await until('mobile',()=>evaluate("!!document.querySelector('.cm-qr')"))
  const nothingSelected = () => evaluate("document.querySelectorAll('.cm-split input:checked').length===0 && document.querySelector('.cm-split .cm-primary')?.disabled===true")
  const chooseScheduler = () => evaluate("document.querySelector('.cm-split input[value=scheduler]').click()")
  assert.ok(await nothingSelected())
  // Exercise Copy without changing the developer's clipboard.
  const usb = await evaluate(`(async()=>{
    let text
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{text=value}}})
    try {document.querySelector('.cm-usb button').click();return text}
    finally {delete navigator.clipboard}
  })()`)
  const port = new URL(runtime.origin).port
  assert.equal(usb,`adb reverse --no-rebind tcp:${port} tcp:${port}`)
  assert.equal(usb,await evaluate("document.querySelector('.cm-usb code').textContent"))
  await chooseScheduler()
  await until('explicit task permission',()=>evaluate("!!document.querySelector('#scheduler-grant-notice') && !document.querySelector('.cm-split .cm-primary')?.disabled"))
  await see('phones')
  await evaluate("document.querySelector('.cm-split .cm-primary').click()")
  await until('QR',()=>evaluate("!!document.querySelector('.cm-qr img[src^=\"data:image/png\"]')"))
  await evaluate("document.querySelector('.cm-split .cm-button').click()")
  await until('cancel clears permissions',nothingSelected)
  await chooseScheduler()
  await evaluate("document.querySelector('.cm-split .cm-primary').click()")
  await until('fresh code',()=>evaluate("!!document.querySelector('.cm-qr img')"))
  console.log('terminal, history, speech, phone code ready')
  mobile = fork(join(import.meta.dirname,'mobile.mjs'),[],{execPath:node,timeout:85000})
  const states=[]
  mobile.on('message',state=>states.push(state))
  const ended=once(mobile,'exit')
  const marked=async state=>until('mobile '+state,()=>{
    if(states.includes(state))return true
    if(mobile.exitCode!==null||mobile.signalCode)throw new Error('mobile test did not confirm '+state)
    return false
  },52)
  mobile.send({origin:runtime.origin,pixels:await evaluate("document.querySelector('.cm-qr img').src")})
  await marked('connected')
  await until('phone listed',()=>evaluate("!!document.querySelector('.cm-page .cm-line .cm-button')"))
  assert.ok(await nothingSelected())
  assert.equal((await runtime.phones()).length,1)
  await evaluate("document.querySelector('.cm-page .cm-line .cm-button').click()")
  await marked('revoked')
  assert.equal((await ended)[0],0)
  assert.equal((await runtime.phones()).length,0)
  console.log('mobile browser verified QR pixels, encrypted snapshot, one-use code, reconnect and live revocation')
  await tab('agents')
  await until('agent frame',()=>wc.mainFrame.frames.find(f=>f.url==='https://agent.invalid/'))
  const agent=wc.mainFrame.frames.find(f=>f.url==='https://agent.invalid/')
  const inside=src=>agent.executeJavaScript(src)
  assert.equal(await inside("typeof window.nexting+':'+typeof window.community+':'+typeof require"),'undefined:undefined:undefined')
  await until('scheduler visible',()=>inside("document.querySelector('#scheduler-dialog')?.open"))
  await see('tasks')
  await until('scheduler encrypted handshake',()=>inside("!document.querySelector('#scheduler-status').textContent && document.querySelector('#scheduler-dialog').open && document.querySelector('#scheduler-view-only:not([hidden])')!==null && document.querySelector('#dispatch-send').disabled"),30)
  assert.equal(await inside("document.getElementById('forget').hidden"),true)
  await see('tasks-ready')
  await tab('terminal')
  assert.equal(await evaluate("document.querySelectorAll('.xterm').length"),1)
  console.log('isolated frame and encrypted scheduler connected')
  // Lose the renderer before it could cancel its own pending invitation.
  const orphan = await runtime.invite(['scheduler'])
  const loaded = once(wc,'did-finish-load')
  wc.reload()
  await loaded
  await until('workspace reloaded',()=>evaluate("!!document.querySelector('.cm-home')"))
  const stale = await fetch(runtime.origin + '/selfhost/invitations/redeem', {
    method:'POST', headers:{authorization:'Bearer ' + new URL(orphan.url).hash.slice(8)}
  })
  assert.equal(stale.status,410)
  assert.equal((await runtime.phones()).length,0)
  console.log('reload invalidated the pending invitation')
  result=0
} catch (err) {
  console.log('UI check failed',err.message,err.stack?.split('\n').slice(1,3))
  if (host) {
    const wc=host.window.webContents
    console.log('summary',host.runtime.summary().status)
    for (const f of [wc.mainFrame,...wc.mainFrame.frames]) {
      try { console.log(new URL(f.url).origin,await f.executeJavaScript("JSON.stringify({root:document.querySelector('#root')?.childElementCount,ready:document.readyState,error:document.querySelector('#pairing-error')?.textContent,status:document.querySelector('#scheduler-status')?.textContent})")) } catch {}
    }
  }
} finally {
  if (mobile && mobile.exitCode===null && !mobile.signalCode) mobile.kill()
  if (host) {
    const guardian=host.runtime.summary().guardian
    await host.stop()
    assert.equal(host.runtime.active,false)
    if (guardian) assert.throws(()=>process.kill(guardian,0),{code:'ESRCH'})
    host.window.destroy()
  }
  if (result===0) await writeFile(join(tmpdir(),'verified.json'),JSON.stringify({passed:true,status:'closed'}),{flag:'wx',mode:0o600})
  app.exit(result)
}
}
void main().catch(err=>{ console.error(err.message); app.exit(1) })
