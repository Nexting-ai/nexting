import { app,BrowserWindow,dialog,ipcMain,Menu,net,session,shell } from 'electron'
import { join } from 'node:path'
import QRCode from 'qrcode'
import { CommunityRuntime, uiOrigin, agentOrigin, privateDirectory } from './runtime.mjs'
import { frameDocument, permittedSpeech, speechOrigin, localAsset, assetHeaders } from './boundary.mjs'
import { CommunityTerminals } from './terminal.mjs'
import { CommunityHistory } from './history.mjs'
import { LocalSpeech } from './local-speech.mjs'

export async function openCommunity({root,profile,desktopRoot,background=false,spawnGuardian}) {
  let window, speech, quitting = false
  const send = (channel,data) => {
    if (window && !window.isDestroyed() && window.webContents.getURL() === uiOrigin + '/') window.webContents.send(channel,data)
  }
  const runtime = new CommunityRuntime(await privateDirectory(join(profile,'Engine')),root,
    summary => send('community:status',summary),spawnGuardian)
  const terminals = new CommunityTerminals(runtime,event => send('community:terminal',event))
  const history = new CommunityHistory(runtime)
  const local = new LocalSpeech(process.platform==='darwin'
    ? app.isPackaged ? join(process.resourcesPath,'../Helpers/CommunityMac') : process.env.COMMUNITY_MAC_HELPER
    : undefined, event=>send('community:dictation',event))
  await runtime.start()

  const ses = session.fromPartition('persist:community')
  const agentBase = join(root,'apps/web/dist')
  const renderer = join(desktopRoot,'dist/renderer')
  const forbidden = () => new Response('Blocked',{status:403})
  const serve = async request => {
    const url = new URL(request.url)
    if (permittedSpeech(url,speech)) {
      if (!['POST','OPTIONS'].includes(request.method)) return forbidden()
      return net.fetch(request,{bypassCustomProtocolHandlers:true,credentials:'omit',redirect:'error'})
    }
    if (request.method !== 'GET' || url.username || url.password || url.search) return forbidden()
    const agent = url.origin === agentOrigin
    if (!agent && url.origin !== uiOrigin) return forbidden()
    if (agent && url.pathname === '/desktop-session.json') {
      return Response.json({grant:runtime.pairing(),directory:runtime.workspace},
        {headers:{'Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin'}})
    }
    try {
      const {data,type} = await localAsset(agent ? agentBase : renderer,url.pathname)
      return new Response(data,{headers:assetHeaders(agent,runtime.origin,type)})
    } catch { return new Response('Missing asset',{status:404}) }
  }
  ses.protocol.handle('https',serve)
  ses.webRequest.onBeforeRequest((details,complete) => {
    const url = new URL(details.url)
    const trusted = [uiOrigin,agentOrigin,runtime.origin,runtime.origin.replace(/^http:/,'ws:')].includes(url.origin)
    const allow = trusted || ['blob:','data:'].includes(url.protocol) || permittedSpeech(url,speech)
    complete({cancel:!allow})
  })
  const permitted = (web,permission,requester,mediaTypes=[]) => {
    if (web !== window?.webContents) return false
    if (permission === 'media') return !!speech && requester === uiOrigin &&
      !mediaTypes.some(type => !['audio','microphone'].includes(type))
    if (['local-network-access','loopback-network','local-network'].includes(permission))
      return requester === agentOrigin || (requester === uiOrigin && !!speech)
    return false
  }
  ses.setPermissionCheckHandler((web,permission,origin,details) => permitted(web,permission,origin.replace(/\/$/,''),[details.mediaType].filter(Boolean)))
  ses.setPermissionRequestHandler((web,permission,respond,details) => {
    let origin
    try { origin = new URL(details.requestingUrl).origin } catch { respond(false); return }
    respond(permitted(web,permission,origin,details.mediaTypes))
  })
  ses.on('will-download',event => event.preventDefault())
  const native = async (command,args) => {
    if (command === 'open_external_url') {
      const target = new URL(args.url)
      if (target.protocol !== 'https:' || target.username || target.password ||
          [uiOrigin,agentOrigin].includes(target.origin) || !window.isFocused())
        throw new Error('blocked_url')
      const {response}=await dialog.showMessageBox(window,{type:'question',buttons:['Cancel','Open'],
        defaultId:0,cancelId:0,message:'Open in the default browser?',detail:target.href})
      if (response===1) await shell.openExternal(target.href)
      return
    }
    if (command === 'session_snapshot_transcript') return history.transcript(args)
    if (command === 'session_snapshot_list') return history.list()
    if (command === 'desktop_set_locale' || command === 'desktop_set_theme') return
    if (typeof command === 'string' && command.startsWith('workspace_terminal_')) return terminals.handle(command,args)
    throw new Error('unsupported_native_action')
  }

  ipcMain.handle('community:request',async (event,action,data) => {
    if (quitting || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== uiOrigin + '/') throw new Error('workspace_only')
    switch (action) {
      case 'native':
        try { return {ok:true,value:await native(data.command,data.args)} }
        catch (error) { return {ok:false,error:/^[a-z_]+$/.test(error.message) ? error.message : 'native_operation_failed'} }
      case 'info': return {...runtime.summary(),version:app.getVersion()}
      case 'configure': return runtime.configure(data)
      case 'invite.cancel': return runtime.cancelInvite(data)
      case 'phone.address': return runtime.setPhoneOrigin(data)
      case 'invite': {
        const {url,expiresAt,id} = await runtime.invite(data)
        try {
          const qr = await QRCode.toDataURL(url,{errorCorrectionLevel:'M',margin:4,width:300})
          return {url,expiresAt,qr,id}
        } catch (error) {
          await runtime.cancelInvite(id)
          throw error
        }
      }
      case 'phones': return runtime.phones()
      case 'revoke': return runtime.revoke(data)
      case 'local.probe': return local.probe(data)
      case 'local.start':
        if (speech || !window.isFocused()) throw new Error('local_speech_unavailable')
        return local.start(data)
      case 'local.finish': return local.finish()
      case 'local.cancel': return local.cancel()
      case 'speech': {
        local.cancel()
        const next = speechOrigin(data)
        if (next && new URL(next).origin === runtime.origin) throw new Error('invalid_speech_server')
        speech = next
        return next
      }
      case 'folder': {
        const error = await shell.openPath(await privateDirectory(runtime.workspace))
        if (error) throw new Error('open_folder_failed')
        return
      }
      default: throw new Error('unknown_action')
    }
  })

  const stop = async () => {
    if (quitting) return
    quitting = true
    local.cancel()
    terminals.close()
    ipcMain.removeHandler('community:request')
    await runtime.stop()
    ses.protocol.unhandle('https')
  }
  app.on('before-quit',event => {
    if (quitting) return
    event.preventDefault()
    void stop().then(() => app.quit(),() => app.exit(1))
  })
  try {
    window = new BrowserWindow({
      width:1190,height:788,minWidth:880,minHeight:600,show:false,
      title:'Nexting Community',backgroundColor:'#f6f7fa',
      ...(process.platform === 'darwin' ? {titleBarStyle:'hiddenInset',trafficLightPosition:{x:19,y:19}} : {}),
      webPreferences:{preload:join(import.meta.dirname,'preload.cjs'),session:ses,nodeIntegration:false,
        contextIsolation:true,sandbox:true,webSecurity:true,webviewTag:false,allowRunningInsecureContent:false,
        devTools:!app.isPackaged,spellcheck:false,backgroundThrottling:true}
    })
    const wc = window.webContents
    wc.setWindowOpenHandler(() => ({action:'deny'}))
    wc.on('will-navigate',event => event.preventDefault())
    wc.on('will-frame-navigate',(event,details) => {
      if (!frameDocument(details?.url ?? event.url)) event.preventDefault()
    })
    const resetRenderer = () => {
      terminals.clear()
      local.cancel()
      speech = null
      if (!quitting) void runtime.abandonInvitation().catch(() => console.warn('invite_cancel_failed'))
    }
    wc.on('did-start-navigation',(event,details,_inPlace,mainFrame) => {
      if (details?.isMainFrame ?? event.isMainFrame ?? mainFrame) resetRenderer()
    })
    wc.on('render-process-gone',resetRenderer)
    window.on('hide',()=>{local.cancel();send('community:dictation',{state:'cancelled'})})
    window.on('minimize',()=>{local.cancel();send('community:dictation',{state:'cancelled'})})
    window.on('closed',() => { if (!quitting) app.quit() })
    const reveal = () => { if (!window.isDestroyed()) { window.show(); window.focus() } }
    app.on('activate',reveal)
    app.on('second-instance',reveal)
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{role:'appMenu'}] : []),
      {role:'editMenu'}, {label:'View',submenu:[{role:'resetZoom'},{role:'zoomIn'},{role:'zoomOut'},{type:'separator'},{role:'togglefullscreen'}]},
      {label:'Window',submenu:[{label:'Nexting Community',click:reveal},{role:'minimize'},{role:'close'}]}
    ]))
    await window.loadURL(uiOrigin + '/')
    if (!background) window.show()
    return {window,runtime,stop}
  } catch (error) {
    await stop()
    throw error
  }
}

export function startupError(error) {
  const reason = error.code === 'EADDRINUSE' ? '社区版的本机端口已被占用。请释放该端口后重试。'
    : error.message?.startsWith('unsafe_community_') ? '社区版数据目录或文件的权限不安全。请检查所有者和访问权限。'
    : '社区版未能安全启动。请检查安装是否完整，并确认没有其他社区版实例正在运行。'
  dialog.showErrorBox('Nexting Community',reason)
}
