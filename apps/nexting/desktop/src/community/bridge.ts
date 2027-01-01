export const agents = {
  scheduler: "Scheduler", cc: "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok",
  opencode: "OpenCode", kimi: "Kimi", hermes: "Hermes", openclaw: "OpenClaw",
  dsh: "DSH", pi: "Pi", antigravity: "Antigravity"
}
export type Engine = keyof typeof agents
export type Summary = {
  version: string; workspace: string; origin: string; engines: Engine[]; guardian?: number
  phoneOrigin: string; nextPhoneOrigin: string
  active: boolean; status: Partial<Record<Engine,string>>
}
export type Phone = {deviceId:string; label:string; bridges:Partial<Record<Engine,string>>}
export type Invitation = {url:string;expiresAt:number;qr:string;id:string}
export type Translate = (zh:string,en:string) => string
export type Tab = "home" | "agents" | "history" | "terminal" | "speech" | "phones" | "settings"

declare global {
  interface Window {
    community: {
      info(): Promise<Summary>
      configure(engines:Engine[]): Promise<Summary>
      onStatus(handler:(state:Summary)=>void): () => void
      folder(): Promise<void>
      phones(): Promise<Phone[]>
      invite(engines:Engine[]): Promise<Invitation>
      cancelInvite(id:string): Promise<void>
      phoneAddress(value:string): Promise<string>
      revoke(id:string): Promise<void>
      speech(endpoint:string | null): Promise<string | null>
      localProbe(lang:string):Promise<boolean>
      localStart(lang:string):Promise<void>
      localFinish():Promise<void>
      localCancel():Promise<void>
      onDictation(fn:(event:{state:string;text?:string})=>void):()=>void
    }
  }
}
