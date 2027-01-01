import { lazy, Suspense, useCallback, useEffect, useState } from "react"
import Icon, {type IconName} from "../app/Icon"
import { useDesktopPreferences } from "../lib/preferences"
import { DESKTOP_THEMES } from "../../electron/shared/theme-registry"
import { agents, type Engine, type Tab, type Translate, type Summary } from "./bridge"
import { Phones, Speech } from "./Tools"

const WorkspaceTerminalPane = lazy(()=>import("../features/workspace/WorkspaceTerminalPane"))
const History = lazy(()=>import("./History"))

const glyphs:Record<Tab,IconName> = {home:"laptop",agents:"agents",history:"chat",terminal:"terminal",speech:"history",phones:"devices",settings:"settings"}
const keys = Object.keys(glyphs) as Tab[]
const preferences = {system:"System",light:"Light",dark:"Dark"} as const

function Settings({info,t,applied}:{info:Summary;t:Translate;applied:()=>void}) {
  const {preferences:p,update} = useDesktopPreferences()
  const [draft,setDraft]=useState(info.engines)
  const [saving,save]=useState(false)
  const [message,say]=useState("")
  const selected = Object.keys(agents) as Engine[]
  const apply=async()=>{
    save(true);say("")
    try { await window.community.configure(draft);applied();say(t("已重新启动社区版电脑桥。","Community bridge restarted.")) }
    catch {say(t("更改没有生效，请检查电脑桥。","Changes could not be applied. Check the bridge."))}
    finally {save(false)}
  }
  return <div className="cm-scroll"><div className="cm-page">
    <div className="cm-kicker">NEXTING COMMUNITY · {info.version}</div>
    <h1>{t("设置","Settings")}</h1>
    <div className="cm-settings">
      <label>{t("语言","Language")}<select value={p.languagePreference} onChange={e=>update({languagePreference:e.target.value as "zh-Hans"|"en"|"system"})}>
        <option value="system">{t("跟随系统","System")}</option><option value="zh-Hans">简体中文</option><option value="en">English</option>
      </select></label>
      <label>{t("外观","Appearance")}<select value={p.theme} onChange={e=>update({theme:e.target.value as keyof typeof preferences})}>
        <option value="system">{t("跟随系统","System")}</option><option value="light">{t("浅色","Light")}</option><option value="dark">{t("深色","Dark")}</option>
      </select></label>
      <label>{t("主题","Theme")}<select value={p.themePreset} onChange={e=>update({themePreset:e.target.value})}>
        {DESKTOP_THEMES.map(theme=><option key={theme.id} value={theme.id}>{theme.id}</option>)}
      </select></label>
    </div>
    <h2>{t("电脑桥","Computer bridge")}</h2>
    <p>{t("启用后，工具可读取社区版里的会话并执行你或已授权手机发来的请求。命令行工具需要在社区版终端中单独配置和登录。","Enabled tools can read Community sessions and act on requests from you and authorized phones. Set up and sign in to each CLI separately in the community terminal.")}</p>
    <div className="cm-grid">
      {selected.map(key=><label key={key}><input type="checkbox" disabled={saving} checked={draft.includes(key)}
        onChange={e=>setDraft(e.target.checked?[...draft,key]:draft.filter(a=>a!==key))}/>{agents[key]}</label>)}
    </div>
    <div className="cm-row cm-save"><button className="cm-primary" disabled={saving||!draft.length} onClick={()=>void apply()}>{saving?t("重启中…","Restarting…"):t("应用并重启电脑桥","Apply and restart bridge")}</button>
      <span role="status">{message}</span></div>
    <p>{t("应用后会中断社区版正在执行的任务。已有 Scheduler 权限的手机也能派发和审批任务。停用工具会保留配对，请在「手机」中撤销不再使用的授权。","Applying interrupts Community tasks. Phones with Scheduler access can dispatch and approve work. Disabling tools preserves pairing. Revoke unused grants under Phones.")}</p>
    <div className="cm-bottom">MIT · Nexting Community · {info.origin}</div>
  </div></div>
}

function Home({info,t,open}:{info:Summary;t:Translate;open:(key:Tab)=>void}) {
  const [failed,setFailed]=useState(false)
  const running=info.engines.filter(engine=>info.status[engine]==="process_running")
  return <div className="cm-scroll"><div className="cm-page cm-home">
    <div className="cm-kicker">NEXTING COMMUNITY</div>
    <h1>{t("本机工作台","Local workspace")}</h1>
    <p>{t("在这台 Mac 上运行，使用独立的项目目录和账号。","Runs on this Mac with separate project folders and accounts.")}</p>
    <div className="cm-actions">
      <button className="cm-action cm-feature" onClick={()=>open("agents")}>
        <span className="cm-badge"><Icon name="agents" size={22}/></span>
        <b>{t("Agent 与任务","Agents and tasks")}</b>
        <span>{t("打开会话、查看任务和处理审批。","Open conversations, review tasks and respond to approvals.")}</span>
      </button>
      <button className="cm-action" onClick={()=>open("terminal")}>
        <span className="cm-badge"><Icon name="terminal" size={22}/></span>
        <b>{t("打开终端","Open terminal")}</b>
        <span>{t("在独立环境中使用命令行工具。","Use command-line tools in this profile.")}</span>
      </button>
      <button className="cm-action" onClick={()=>open("phones")}>
        <span className="cm-badge"><Icon name="devices" size={22}/></span>
        <b>{t("连接手机","Connect a phone")}</b>
        <span>{t("通过 USB 或自有网址配对，随时撤销访问。","Pair via USB or your own domain. Revoke access at any time.")}</span>
      </button>
    </div>
    <div className="cm-row"><h2>{t("电脑桥","Computer bridge")}</h2>
      <button className="cm-link" onClick={()=>open("settings")}>{t("管理工具","Manage tools")}</button></div>
    <div className="cm-list">
      {info.engines.map(engine=><div key={engine} className="cm-row cm-line">
        <div className="cm-tool"><Icon name={engine==="scheduler"?"checklist":"terminal"} size={17}/>{agents[engine]}</div>
        <span className="cm-state"><i data-green={running.includes(engine)}/>{running.includes(engine)?t("进程运行中","Process running"):(
          info.status[engine]==="starting"?t("正在启动","Starting"):info.status[engine]==="backoff"?t("正在重试","Retrying"):t("已停止","Stopped"))}</span>
      </div>)}
    </div>
    <p>{t("默认仅启用任务调度。首次使用 Agent 时，请先在终端登录，再到设置中启用。连接状态和可执行权限在任务页查看。","Only Scheduler is enabled by default. Sign in to an agent in Terminal, then enable it in Settings. Check connection and execution readiness under Agents.")}</p>
    <div className="cm-row cm-location"><Icon name="folder" size={16}/><span title={info.workspace}>{info.workspace}</span>
      <button className="cm-link" onClick={()=>window.community.folder().then(()=>setFailed(false),()=>setFailed(true))}>{t("打开目录","Open folder")}</button></div>
    {failed && <p role="alert">{t("无法打开项目目录。","Could not open the project folder.")}</p>}
  </div></div>
}

export default function App() {
  const {preferences} = useDesktopPreferences()
  const [info,update]=useState<Summary>()
  const [failed,fail]=useState(false)
  const [tab,select]=useState<Tab>("home")
  const [showAgent,startAgent]=useState(false)
  const [showTerm,startTerm]=useState(false)
  const [showHistory,startHistory]=useState(false)
  const [showSpeech,startSpeech]=useState(false)
  const [termCount,setTermCount]=useState(1)
  const [activeTerm,focusTerm]=useState(1)
  const [openTerms,changeTerms]=useState([1])
  const [generation,refresh]=useState(0)
  const zh = preferences.effectiveLocale.startsWith("zh")
  const t = useCallback((cn:string,en:string)=>zh?cn:en,[zh])
  const titles:Record<Tab,string> = {home:t("工作台","Home"),agents:t("任务","Agents"),history:t("会话","History"),
    terminal:t("终端","Terminal"),speech:t("听写","Dictation"),phones:t("手机","Phones"),settings:t("设置","Settings")}
  const open=(key:Tab)=>{
    if (key==="agents") startAgent(true)
    if (key==="terminal") startTerm(true)
    if (key==="history") startHistory(true)
    if (key==="speech") startSpeech(true)
    select(key)
  }
  const add = ()=>{
    if (openTerms.length>=8) return
    changeTerms(before=>[...before,termCount+1]);setTermCount(n=>n+1);focusTerm(termCount+1)
  }
  const close = (id:number)=>{
    const rest=openTerms.filter(n=>n!==id)
    if (!rest.length) {
      startTerm(false);changeTerms([termCount+1]);setTermCount(n=>n+1);focusTerm(termCount+1);select("home")
    } else {
      changeTerms(rest)
      if (activeTerm===id) focusTerm(rest.at(-1)!)
    }
  }
  useEffect(()=>{
    let active=true
    const off=window.community.onStatus(state=>update(previous=>previous?{...previous,...state}:previous))
    void window.community.info().then(s=>{if(active)update(s)},()=>{if(active)fail(true)})
    const handler=(e:KeyboardEvent)=>{
      if (!(e.metaKey||e.ctrlKey) || e.altKey || e.shiftKey) return
      const key=keys[Number(e.key)-1]
      if (key) {e.preventDefault();open(key)}
      if (e.key===",") {e.preventDefault();open("settings")}
    }
    window.addEventListener("keydown",handler)
    return ()=>{active=false;off();window.removeEventListener("keydown",handler)}
  },[])
  if (!info) return <main className="cm-center">{failed?t("社区版连接失败，请重新打开。","Could not reach this workspace. Reopen the app."):t("正在打开工作台…","Opening workspace…")}</main>
  const running = info.active && !!info.guardian && info.engines.every(key=>info.status[key]==="process_running")
  return <div className="cm-shell">
    <header className="cm-title">
      <span className="cm-brand"><span className="cm-logo"><svg viewBox="0 0 28 28"><path fill="none" stroke="currentColor" strokeWidth="3.1" strokeLinecap="round" strokeLinejoin="round" d="M6 20V8l8 12 8-12v12M14 6v6"/></svg></span>Nexting <em>Community</em></span>
      <span className="cm-state"><i data-green={running}/>{running?t("本机运行中","Running locally"):t("检查电脑桥","Check bridge")}</span>
    </header>
    <div className="cm-content">
      <nav className="cm-nav">{keys.map((key,i)=><button key={key} data-nav={key} title={titles[key]+" · ⌘"+(i+1)}
        onClick={()=>open(key)} aria-current={tab===key?"page":undefined}>
        <Icon name={glyphs[key]} size={19}/><span>{titles[key]}</span></button>)}</nav>
      <main className="cm-main">
        <Suspense fallback={<div className="cm-center">{t("正在打开…","Opening…")}</div>}>
        {tab==="home"&&<Home info={info} t={t} open={open}/>}
        {showAgent&&<iframe className="cm-agent" key={generation} title="Agent Control" hidden={tab!=="agents"} src="https://agent.invalid/" sandbox="allow-scripts allow-same-origin allow-forms allow-modals" allow="clipboard-write"/>}
        {showHistory&&<History visible={tab==="history"} info={info} t={t} open={open}/>}
        {showTerm && <section className="cm-terms" hidden={tab!=="terminal"}>
          <nav className="cm-tabs">{openTerms.map(id=><div key={id} data-current={activeTerm===id}>
            <button onClick={()=>focusTerm(id)}>Shell {id}</button><button aria-label={t("关闭终端","Close shell")} onClick={()=>close(id)}><Icon name="close" size={12}/></button>
          </div>)}<button disabled={openTerms.length>=8} aria-label={t("新建终端","New shell")} onClick={add}><Icon name="plus" size={15}/></button></nav>
          {openTerms.map(id=><div className="cm-term" key={id} hidden={id!==activeTerm}>
            <WorkspaceTerminalPane fresh stopOnUnmount language={preferences.effectiveLocale} hasSelectedSession={false}
              cwd={info.workspace} visible={tab==="terminal"&&id===activeTerm} onNewTerminal={add}/>
          </div>)}
        </section>}
        {showSpeech&&<section className="cm-speech" hidden={tab!=="speech"}><Speech t={t} visible={tab==="speech"}/></section>}
        {tab==="phones"&&<Phones info={info} t={t}/>}
        {tab==="settings"&&<Settings info={info} t={t} applied={()=>refresh(n=>n+1)}/>}
        </Suspense>
      </main>
    </div>
  </div>
}
