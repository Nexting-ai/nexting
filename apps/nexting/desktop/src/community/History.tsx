import { useEffect, useState } from "react"
import Icon from "../app/Icon"
import { useDesktopPreferences } from "../lib/preferences"
import { invoke } from "../lib/native"
import type { AgentSession } from "../features/agent-control/agent-types"
import { CatalogList } from "../features/next-hub/HubBridgeCatalog"
import { BridgePane, BridgeTabs, useBridgeDock } from "../features/next-hub/BridgeSessionDock"
import { directoryGroups, nativeOrder, readOrder, storageKey, tabKey } from "../features/next-hub/session-directory"
import { EngineLogo } from "../features/workspace/EngineLogo"
import type { Summary, Translate, Tab } from "./bridge"

type Kind = "claude" | "codex"
type Session = {sessionId:string; engine:Kind; title:string; cwd:string|null; updatedAt:number}
const kinds:Kind[] = ["claude","codex"]

export default function History({t,visible,info,open}:{t:Translate;visible:boolean;info:Summary;open:(key:Tab)=>void}) {
  const {preferences:{effectiveLocale:language}} = useDesktopPreferences()
  const [sessions,setSessions] = useState<Session[]>([])
  const [engine,select]=useState<Kind|null>(null)
  const [version,refresh] = useState(0)
  const [phase,status] = useState("loading")
  const dock = useBridgeDock(info.origin,()=>open("history"))
  const storage = engine ? storageKey("community",info.origin,engine) : undefined
  const [layout,setLayout] = useState(nativeOrder)
  useEffect(()=>{
    setLayout(storage ? readOrder(storage) : nativeOrder)
  },[storage])
  useEffect(() => {
    if (!visible) return
    let active = true
    status("loading")
    void invoke<Session[]>("session_snapshot_list").then(list => {
      if (!active) return
      setSessions(list)
      status("ready")
    },()=> { if(active) status("failed") })
    return () => { active=false }
  },[visible,version])
  const groupsFor = (kind:Kind) => directoryGroups(kind,sessions.filter(row=>row.engine === kind).map((row):AgentSession=>({
    key:row.sessionId, displayName:row.title, status:"idle", source:"external", readOnly:true, origin:"cli",
    cwd:row.cwd ?? "", projectPath:row.cwd??"", totalMessages:0, updatedAt:new Date(row.updatedAt).toISOString(),
  })),engine ? layout : nativeOrder,new Set())
  const items = kinds.flatMap(kind=>groupsFor(kind).flatMap(group=>group.items))
  const groups = engine ? groupsFor(engine) : items.length ? [{key:"recent",title:"",path:"",position:0,items}] : []
  const reload=()=>refresh(n=>n+1)
  return <section hidden={!visible} className="cm-hist">
    <section className="hub-manager cm-manager">
      <div className="hub-manager__head">
        <h1>{t("本机会话","Local history")}</h1>
        <button aria-label={t("刷新","Refresh")} onClick={reload}><Icon name="refresh" size={15}/></button>
      </div>
      <div className="hub-bridge-list">
        <button aria-pressed={!engine} onClick={()=>select(null)}>{t("全部","All")}</button>
        {kinds.map(kind=><button key={kind} aria-pressed={engine===kind} onClick={()=>select(kind)}>
          <EngineLogo engine={kind} size={15}/>{kind==="claude"?"Claude Code":"Codex"}
        </button>)}
      </div>
      <CatalogList key={engine??"all"} dock={dock} language={language}
        source={{engine,groups,layout,setLayout,storage,loading:phase==="loading",failed:phase==="failed",
          unavailable:false,staleEngine:()=>false,reload}}/>
    </section>
    <div className="cm-history-body" {...dock.drop}>
      <BridgeTabs dock={dock} language={language} homeLabel={t("会话","History")}/>
      {!dock.active && <div className="cm-center">
        <Icon name="chat" size={27}/><h2>{t("社区版的会话记录","Community history")}</h2>
        <p>{t("选中或拖入 Claude Code 和 Codex 会话，一次可以打开多个标签。这里仅供阅读。要发送消息，请在任务页选择已连接的会话。","Open or drag Claude Code and Codex sessions into tabs. Read them here. Send messages through a connected session under Agents.")}</p>
        <button className="cm-button" onClick={()=>open("agents")}>{t("打开任务","Open Agents")}</button>
      </div>}
      {dock.tabs.map(item=><BridgePane key={tabKey(item)} item={item} language={language}
        visible={visible&&dock.active===tabKey(item)} drafts={dock.drafts} cloud={false} protectedContent={false}
        manage={()=>open("agents")}/>)}
    </div>
  </section>
}
