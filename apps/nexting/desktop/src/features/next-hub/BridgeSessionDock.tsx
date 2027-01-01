import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import NextingMark from "../../app/NextingMark";
import type { Language } from "../../lib/l10n";
import { EngineLogo } from "../workspace/EngineLogo";
import { agentDisplayName } from "../computer-link/agent-rail-policy";
import { tabKey, type DirectoryItem } from "./session-directory";
import LocalSourceSessionPane, { type LocalSourceSendMeta, type LocalSourceSessionTarget } from "./LocalSourceSessionPane";
import type { HubSessionDrafts } from "./use-hub-session-draft";

export function originLabel(item: Pick<DirectoryItem, "origin" | "engine">, language: Language) {
  const { t } = desktopI18n(language);
  switch (item.origin) {
    case "bridge": return "Nexting";
    case "cli": return t("workspace.bench.terminal");
    case "vscode": return "VS Code";
    case "desktop": return agentDisplayName(item.engine);
    default: return t("hub-workspace.unknownOrigin");
  }
}

export function SessionOrigin({ item, language }: { item: DirectoryItem; language: Language }) {
  const label = originLabel(item, language);
  return (
    <span className="directory-origin" aria-label={label} title={label} role="img">
      {item.origin === "bridge" ? <NextingMark size={14} /> :
        item.origin === "desktop" ? <Icon name="laptop" size={14} /> :
        item.origin === "cli" ? <Icon name="terminal" size={14} /> :
        item.origin === "vscode" ? <span aria-hidden="true">&lt;/&gt;</span> :
        <span className="directory-dot" />}
    </span>
  );
}

type State = { scope: string; tabs: DirectoryItem[]; active: string | null };
const dragType = "application/x-nexting-session";
export function useBridgeDock(scope: string, reveal: () => void) {
  const blank: State = { scope, tabs: [], active: null };
  const [state, setState] = useState(blank);
  const current = state.scope === scope ? state : blank;
  const [drag, setDrag] = useState<{ scope: string; token: string; lead: DirectoryItem; items: DirectoryItem[] } | null>(null);
  const dragging = drag?.scope === scope ? drag.items : null;
  const drafts = useMemo<HubSessionDrafts>(() => new Map(), [scope]);
  useEffect(() => {
    setState(old => old.scope === scope ? old : { scope, tabs: [], active: null });
    setDrag(null);
  }, [scope]);
  function open(items: DirectoryItem[], lead = items[0]) {
    if (!items.length) return;
    const next = new Map(current.tabs.map(item => [tabKey(item), item]));
    for (const item of items) next.set(tabKey(item), item);
    setState({ scope, tabs: [...next.values()], active: tabKey(lead) });
    reveal();
  }
  function close(key: string) {
    const index = current.tabs.findIndex(item => tabKey(item) === key);
    const tabs = current.tabs.filter(item => tabKey(item) !== key);
    const neighbor = tabs[index] ?? tabs[index - 1];
    setState({ scope, tabs, active: key !== current.active ? current.active : neighbor ? tabKey(neighbor) : null });
  }
  function start(event: DragEvent, items: DirectoryItem[], lead: DirectoryItem) {
    // Only an opaque nonce leaves the renderer. Ignore foreign and replayed drops.
    const token = crypto.randomUUID();
    event.dataTransfer.setData(dragType, token);
    event.dataTransfer.effectAllowed = "copyMove";
    setDrag({ scope, token, items, lead });
  }
  function take(event: DragEvent) {
    if (!dragging || event.dataTransfer.getData(dragType) !== drag?.token) return [];
    event.preventDefault();
    event.stopPropagation();
    setDrag(null);
    return dragging;
  }
  const drop = {
    onDragOver(event: DragEvent) {
      if (!dragging) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDrop(event: DragEvent) { open(take(event), drag?.lead); },
  };
  return { ...current, drafts, dragging, start, take, drop, open, close,
    cancel: () => setDrag(null), select: (active: string | null) => setState({ ...current, active }) };
}
export type BridgeDock = ReturnType<typeof useBridgeDock>;

export function BridgeTabs({ dock, language, homeLabel }: { dock: BridgeDock; language: Language; homeLabel?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const { t } = desktopI18n(language);
  useEffect(() => {
    ref.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [dock.active]);
  return (
    <div className="bridge-tabs" ref={ref} role="tablist" aria-label={t("text.allSessions")}
      onKeyDown={event => {
        const keys = [null, ...dock.tabs.map(tabKey)];
        const index = keys.indexOf(dock.active);
        const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (!delta) return;
        event.preventDefault();
        const i = (index + delta + keys.length) % keys.length;
        dock.select(keys[i]);
        ref.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[i]?.focus();
      }}>
      <button type="button" role="tab" aria-selected={!dock.active} onClick={() => dock.select(null)}>
        <Icon name={homeLabel ? "chat" : "next"} size={14} />{homeLabel ?? "Next"}
      </button>
      {dock.tabs.map(item => {
        const key = tabKey(item);
        return (
          <div key={key} className="bridge-tab">
            <button type="button" role="tab" aria-selected={dock.active === key}
              title={[agentDisplayName(item.engine), item.title, originLabel(item, language), item.path].filter(Boolean).join(" · ")}
              onClick={() => dock.select(key)}>
              <EngineLogo engine={item.engine} size={14} /><span>{item.title}</span>
            </button>
            <button type="button" aria-label={t("workspace.rightSidebar.closeTab") + " " + item.title} onClick={() => dock.close(key)}>
              <Icon name="x" size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function BridgePane({ item, localAddress, execution, language, visible, drafts, protectedContent, cloud, send, manage }: {
  localAddress?: LocalSourceSessionTarget["localAddress"];
  execution?: LocalSourceSessionTarget["execution"];
  item: DirectoryItem; language: Language; visible: boolean; drafts: HubSessionDrafts;
  protectedContent: boolean; cloud: boolean; manage: () => void;
  send?: (text: string, meta?: LocalSourceSendMeta) => Promise<void>;
}) {
  const { t } = desktopI18n(language);
  // Multi-open creates tabs immediately, but reads a history only when first viewed.
  const [visited, setVisited] = useState(visible);
  useEffect(() => { if (visible) setVisited(true); }, [visible]);
  if (!visited && !visible) return null;
  const encrypted = item.row.e2eKeyRevision != null || item.row.displayName?.startsWith("e2e:v1:");
  const canSend = !cloud && !protectedContent && !encrypted && !item.row.archived && !item.row.readOnly && send;
  return (
    <div className="bridge-pane" role="tabpanel" hidden={!visible} data-engine={item.engine}>
      {cloud && send && <span className="bridge-hint">{t("hub-workspace.localOnly")}</span>}
      <LocalSourceSessionPane
        target={{ localAddress, engine: item.engine, engineLabel: agentDisplayName(item.engine), sessionId: item.id,
          fallbackTitle: item.title, encrypted, execution }}
        watchHistory localHistory={!cloud && !localAddress} sessionDrafts={drafts} language={language} visible={visible}
        readOnlyReason={protectedContent || encrypted ? "status_only" : null}
        onSendMessage={canSend || undefined} onOpenAgentControl={manage}
      />
    </div>
  );
}
