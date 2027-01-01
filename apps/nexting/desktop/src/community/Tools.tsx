import { useEffect, useRef, useState } from "react"
import Icon from "../app/Icon"
import { useDesktopPreferences } from "../lib/preferences"
import ComposerDictationButton, {SpeechContext} from "../features/dictation/ComposerDictationButton"
import { agents, type Engine, type Invitation, type Phone, type Summary, type Translate } from "./bridge"

type Props = {t:Translate; info:Summary}

export function Phones({t,info}:Props) {
  const [grant,setGrant]=useState<Invitation>()
  const [devices,setDevices]=useState<Phone[]>([])
  const [selection,select] = useState<Engine[]>([])
  const [error,showError]=useState("")
  const [busy,setBusy]=useState(false)
  const [now,tick]=useState(Date.now)
  const [copied,setCopied]=useState(false)
  const [commandCopied,setCommandCopied]=useState(false)
  const url = new URL(info.origin)
  const usb=info.origin===info.phoneOrigin
  const usbCommand=`adb reverse --no-rebind tcp:${url.port} tcp:${url.port}`
  const pending=info.nextPhoneOrigin!==info.phoneOrigin
  const saved=info.nextPhoneOrigin===info.origin?"":info.nextPhoneOrigin
  const [address,setAddress]=useState(saved)
  const mounted=useRef(false)
  const ticket=useRef<string>()
  const known=useRef<Phone[]>([])
  useEffect(()=>{
    if (!commandCopied) return
    const timer=window.setTimeout(()=>setCommandCopied(false),2200)
    return ()=>clearTimeout(timer)
  },[commandCopied])
  const copyUsb=async()=>{
    showError("")
    try {
      await navigator.clipboard.writeText(usbCommand)
      setCommandCopied(true)
    } catch {
      setCommandCopied(false)
      showError(t("无法访问剪贴板，请选中命令手动复制。","Select the command to copy it manually."))
    }
  }
  const clearCode=()=>{
    ticket.current=undefined
    setGrant(undefined)
    setCopied(false)
    select([])
  }
  useEffect(()=>{
    mounted.current=true
    return ()=>{
      mounted.current=false
      if (ticket.current) void window.community.cancelInvite(ticket.current).catch(()=>console.warn("invite_cancel_failed"))
    }
  },[])
  useEffect(()=>{
    let alive=true
    const load=async()=>{
      try {
        const rows = await window.community.phones()
        if (alive) {
          if (ticket.current && rows.some(row=>!known.current.some(d=>d.deviceId===row.deviceId))) clearCode()
          setDevices(known.current=rows)
        }
      } catch { if(alive) showError(t("无法读取设备列表。","Could not read paired devices.")) }
    }
    void load()
    const timer=window.setInterval(load,3500)
    const clock=window.setInterval(()=>tick(Date.now()),1000)
    return ()=>{alive=false;clearInterval(timer);clearInterval(clock)}
  },[t])
  useEffect(()=>{ if(grant && now>=grant.expiresAt) clearCode() },[now,grant])
  const issue = async ()=>{
    setBusy(true); showError(""); setCopied(false)
    try {
      setDevices(known.current=await window.community.phones())
      if(!mounted.current) return
      const result=await window.community.invite(selection)
      if(!mounted.current) {await window.community.cancelInvite(result.id);return}
      ticket.current=result.id
      setGrant(result)
      tick(Date.now())
    }
    catch { showError(t("请确认电脑桥正在运行，稍后重试。","Check that the bridge is running and try again.")) }
    finally { setBusy(false) }
  }
  const cancel=async()=>{
    if(!grant) return
    setBusy(true);showError("")
    try {
      await window.community.cancelInvite(grant.id)
      clearCode()
      setDevices(known.current=await window.community.phones())
    }
    catch {showError(t("请检查已配对设备。未取消的配对码最长 5 分钟后失效。","Check paired devices. An uncancelled code expires within 5 minutes."))}
    finally {setBusy(false)}
  }
  const saveAddress=async()=>{
    setBusy(true);showError("")
    try {
      const value=await window.community.phoneAddress(address.trim())
      setAddress(value===info.origin?"":value)
    } catch {showError(t("请填写自己的 HTTPS 域名，不含路径、密码和查询参数。","Use your HTTPS domain without a path, password or query."))}
    finally {setBusy(false)}
  }
  const revoke = async (phone:Phone)=>{
    setBusy(true); showError("")
    try { await window.community.revoke(phone.deviceId); setDevices(await window.community.phones()) }
    catch { showError(t("撤销失败，请刷新设备列表再试。","Could not revoke this phone. Refresh and retry.")) }
    finally { setBusy(false) }
  }
  return <div className="cm-scroll"><div className="cm-page">
    <div className="cm-kicker">{usb?"USB · ANDROID":"HTTPS · ANDROID / iOS"}</div><h1>{t("连接手机","Connect a phone")}</h1>
    <p>{usb?t("连接自己的安卓手机，在这台电脑上执行下面的命令，再用手机扫码。iPhone 请在下方设置自己的 HTTPS 网址。","Connect your Android phone via USB, run the command on this computer, then scan the code. For iPhone, configure your own HTTPS address below."):
      t("请确认手机可以访问下方网址，再扫码。","Check that your phone can reach the address below, then scan.")}</p>
    {pending&&<p role="status">{t("已保存。请退出并重新打开社区版，新的配对地址才会生效。","Saved. Quit and reopen Community to apply the new phone address.")}</p>}
    <div className="cm-split">
      <div>
        {usb?<><div className="cm-command cm-usb"><code>{usbCommand}</code>
          <button type="button" className="cm-link" aria-live="polite" onClick={copyUsb}>
            {commandCopied?t("已复制","Copied"):t("复制命令","Copy command")}
          </button>
        </div>
        <p>{t("需要已授权的 USB 调试。请确认只连接了要配对的手机。该地址不能通过普通 Wi-Fi 扫码访问。","Use authorized USB debugging with only your intended phone connected. This address is not reachable over Wi-Fi.")}</p></>:<div className="cm-command"><code>{info.phoneOrigin}</code></div>}
        <h3>{t("选择这部手机能用的工具","Choose tools for this phone")}</h3>
        <div className="cm-choices">{info.engines.map(engine=>
          <label key={engine}><input type="checkbox" value={engine} disabled={busy||!!grant} checked={selection.includes(engine)}
            aria-describedby={engine==="scheduler"&&selection.includes(engine)?"scheduler-grant-notice":undefined}
            onChange={ev=>select(before=>ev.target.checked?[...before,engine]:before.filter(e=>e!==engine))}/>{agents[engine]}</label>)}</div>
        {selection.includes("scheduler")&&<p id="scheduler-grant-notice" role="status">
          {t("Scheduler 允许手机查看任务。电脑启用执行工具后，这部手机还可以派发和审批任务，包括使用以后启用的工具。",
            "Scheduler grants access to tasks. Once execution tools are enabled, this phone can dispatch and approve work with them, including tools enabled later.")}
        </p>}
        {!grant && <button className="cm-primary" disabled={busy||pending||!selection.length} onClick={issue}>{t("生成一次性配对码","Create one-time code")}</button>}
        {grant && <button className="cm-button" disabled={busy} onClick={cancel}>{t("取消配对码","Cancel code")}</button>}
        <p>{t("只给可信手机扫码。离开本页会取消未使用的码。测试后请在下方撤销访问。","Pair only trusted phones. Leaving cancels an unused code. Revoke access below after testing.")}</p>
      </div>
      <div className="cm-qr">{grant ? <>
        <img alt={t("一次性配对码","One-time code")} src={grant.qr}/>
        <small>{Math.max(0,Math.ceil((grant.expiresAt-now)/1000))} {t("秒后失效 · 仅可使用一次","seconds left · single use")}</small>
        <button className="cm-button" onClick={async()=>{ try{await navigator.clipboard.writeText(grant.url);setCopied(true)}catch{showError(t("无法访问剪贴板。","Clipboard unavailable."))} }}>{copied?t("已复制","Copied"):t("复制配对链接","Copy pairing link")}</button>
      </>:<><Icon name="devices" size={40}/><small>{t("生成后 5 分钟内有效","Valid for 5 minutes")}</small></>}</div>
    </div>
    {error && <p className="cm-error" role="alert">{error}</p>}
    <h2>{t("已配对设备","Paired devices")}</h2>
    {!devices.length && <p>{t("还没有配对的手机。","No phones paired.")}</p>}
    {devices.map(phone=><div key={phone.deviceId} className="cm-row cm-line">
      <div>{phone.label} · {phone.deviceId.slice(0,8)}<small>{(Object.keys(phone.bridges) as Engine[]).map(e=>agents[e]).join(", ")}</small></div>
      <button className="cm-button" disabled={busy} onClick={()=>void revoke(phone)}>{t("撤销访问","Revoke access")}</button>
    </div>)}
    <details className="cm-address">
      <summary>{t("使用自己的 HTTPS 网址","Use your own HTTPS address")}</summary>
      <p>{t("仅使用你信任并控制的域名和代理。先让代理保留原始 Host，转发 HTTPS 和 WebSocket 到本机地址。更换域名前请撤销旧设备。","Use only a domain and proxy you trust and control. Preserve the original Host and forward HTTPS and WebSocket to this local address. Revoke old devices before changing domains.")}</p>
      <div className="cm-command"><code>{info.origin}</code></div>
      <label>{t("手机访问网址，留空恢复 USB","Phone address, leave blank for USB")}
        <input type="url" autoComplete="off" spellCheck={false} disabled={busy||!!grant} placeholder="https://mobile.example.org" value={address} onChange={event=>setAddress(event.target.value)}/>
      </label>
      <p>{t("社区版只监听本机。它不会自动创建隧道或修改你的网络。","Community only listens locally. You manage the proxy and network.")}</p>
      <button className="cm-button" disabled={busy||!!grant||address.trim()===saved} onClick={saveAddress}>{t("保存地址","Save address")}</button>
    </details>
  </div></div>
}

function OnDevice({t,insert}:{t:Translate;insert:(text:string)=>void}) {
  const [locale,choose]=useState(t("zh-CN","en-US"))
  const [state,status]=useState("checking")
  const [partial,preview]=useState("")
  const valid=["idle","error","permission","timeout","empty","microphone"].includes(state)
  const inUse=["recording","starting","finishing"].includes(state)
  const problem:Record<string,string>={
    unavailable:t("本机没有该语言的离线识别模型。可切换语言或使用自己的服务。","An offline model is not installed for this language. Choose another language or your own service."),
    permission:t("请在系统设置中允许麦克风访问。","Allow microphone access in System Settings."),
    microphone:t("麦克风不可用。","Microphone unavailable."),
    timeout:t("识别超时。","Recognition timed out."),
    empty:t("没有听清，请再试一次。","No speech detected. Try again."),
    error:t("识别失败，请重试。","Recognition failed. Please try again.")
  }
  const latest=useRef(insert)
  latest.current=insert
  useEffect(()=>{
    let active=true
    status("checking")
    const off=window.community.onDictation(({state:next,text})=>{
      if (!active) return
      if(next==="partial") { preview(text??""); return }
      preview("")
      if(next==="final" && text) latest.current(text)
      status(["final","cancelled"].includes(next)?"idle":next)
    })
    void window.community.localProbe(locale).then(ok=>{if(active) status(ok?"idle":"unavailable")},()=>{if(active)status("unavailable")})
    return ()=>{active=false;off();void window.community.localCancel()}
  },[locale])
  return <section>
    <p>{t("使用 Mac 上已安装的语音模型。音频在本机处理，最长录制 60 秒。","Uses a speech model installed on this Mac. Audio stays on device. Each recording lasts up to 60 seconds.")}</p>
    <div className="cm-form">
      <label>{t("识别语言","Spoken language")}<select value={locale} disabled={inUse} onChange={e=>choose(e.target.value)}>
        {Object.entries({"zh-CN":"普通话","en-US":"English (US)","zh-TW":"國語","de-DE":"Deutsch","es-ES":"Español","fr-FR":"Français","ja-JP":"日本語","ko-KR":"한국어"}).map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select></label>
      {inUse ? <>
        <button className="cm-primary" disabled={state!=="recording"} onClick={()=>{status("finishing");void window.community.localFinish()}}>
          {state==="finishing"?t("识别中…","Finishing…"):state==="starting"?t("正在打开…","Starting…"):t("停止并识别","Finish")}
        </button>
        <button className="cm-button" onClick={()=>{void window.community.localCancel();status("idle");preview("")}}>{t("取消","Cancel")}</button>
      </> : <button className="cm-primary" disabled={!valid} onClick={()=>{status("starting");void window.community.localStart(locale).catch(()=>status("error"))}}>
        {state==="checking"?t("正在检查…","Checking…"):t("开始本机听写","Start dictation")}
      </button>}
    </div>
    <p role="status">{partial||problem[state]||(state==="recording"?t("正在听…","Listening…"):"")}</p>
  </section>
}

export function Speech({t,visible}:{t:Translate;visible:boolean}) {
  const {preferences} = useDesktopPreferences()
  const [active,activate]=useState<{endpoint:string;token:string}|null>(null)
  const [endpoint,setEndpoint]=useState("")
  const [token,setToken]=useState("")
  const [local,setLocal]=useState(true)
  const [text,setText]=useState("")
  const [error,showError]=useState("")
  const field = useRef<HTMLTextAreaElement>(null)
  const insert=(value:string)=>{
    const node=field.current
    if(node){node.setRangeText(value,node.selectionStart,node.selectionEnd,"end");setText(node.value);node.focus()}
  }
  return <div className="cm-scroll"><div className="cm-page">
    <div className="cm-kicker">VOICE</div><h1>{t("听写","Dictation")}</h1>
    <div className="cm-choices">
      <button className={local?"cm-primary":"cm-button"} disabled={!!active} onClick={()=>{setLocal(true);setToken("");showError("")}}>{t("本机识别","On device")}</button>
      <button className={!local?"cm-primary":"cm-button"} onClick={()=>setLocal(false)}>{t("自建服务","Self-hosted")}</button>
    </div>
    {local ? visible&&<OnDevice t={t} insert={insert}/> : <>
    <p>{t("语音只发往你填写的服务。凭据只在本次使用期间保留，默认不保存语音。","Audio goes to the service you choose. The token stays in memory for this session. Audio history is off by default.")}</p>
    <form className="cm-form" onSubmit={async e=>{
      e.preventDefault(); showError("")
      try {
        const server=await window.community.speech(active ? null : endpoint.trim())
        activate(server?{endpoint:server,token:token.trim()}:null); setToken("")
      } catch { showError(t("请填写有效的 HTTPS 服务或本机地址。","Enter a valid HTTPS or loopback address.")) }
    }}>
      <label>{t("听写服务地址","Dictation service")}<input type="url" value={endpoint} onChange={e=>setEndpoint(e.target.value)} disabled={!!active} autoComplete="off" required placeholder="https://speech.example.org"/></label>
      {!active && <label>{t("访问令牌","Access token")}<input type="password" autoComplete="off" required value={token} onChange={e=>setToken(e.target.value)}/></label>}
      <button type="submit" className="cm-button">{active?t("断开并清除令牌","Disconnect and clear token"):t("本次使用","Use for this session")}</button>
    </form>
    </>}
    {error && <p className="cm-error" role="alert">{error}</p>}
    <SpeechContext.Provider value={active}>
      <textarea ref={field} className="cm-text" value={text} onChange={e=>setText(e.target.value)} placeholder={t("听写的文字会出现在这里，也可以直接输入。","Type here or use the microphone to dictate.")}/>
      <div className="cm-row">
        {visible&&!local&&<ComposerDictationButton language={preferences.effectiveLocale} onFocusInput={()=>field.current?.focus()} onInsertText={insert}/>}
        <button className="cm-button" disabled={!text} onClick={()=>navigator.clipboard.writeText(text).catch(()=>showError(t("复制失败","Could not copy")))}>{t("复制文字","Copy text")}</button>
      </div>
    </SpeechContext.Provider>
  </div></div>
}
