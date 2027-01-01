import { HubSignals } from "./HubSessionSignals";
import { useEffect, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import { t as label, type Language } from "../../lib/l10n";
import { emptyKind, emptyMessage, sectionTitle, subtitle, catalogActivity } from "../agent-control/catalog-policy";
import { agentDisplayName, type AgentId } from "../computer-link/agent-rail-policy";
import { EngineLogo } from "../workspace/EngineLogo";
import { isTemporaryPath } from "../workspace/sidebar-model";
import { originLabel, SessionOrigin, type BridgeDock } from "./BridgeSessionDock";
import { resumeCommandForSource } from "./LocalSourceSessionPane";
import { mixedGroup, moveItems, nativeOrder, selectionRange, tabKey, timeGroups, type DirectoryGroup, type DirectoryItem, type DirectoryOrder } from "./session-directory";

type Props = {
  language: Language;
  dock: BridgeDock;
  initialSearch?: string;
};
type Source = {
  /** Null lists every Agent together, by day. Order and pins belong to one Agent. */
  engine: AgentId | null;
  groups: DirectoryGroup[];
  layout: DirectoryOrder;
  setLayout: (next: DirectoryOrder) => void;
  storage?: string;
  loading: boolean; failed: boolean; unavailable: boolean;
  staleEngine: (engine: AgentId) => boolean;
  reload: () => void;
};
/** Rendering thousands of rows at once stalls the window. */
const PAGE = 100;

export function CatalogList({
  language,
  dock,
  source,
  initialSearch,
}: Props & { source: Source }) {
  const { engine, groups, layout, setLayout, loading, failed, unavailable } = source;
  const { t } = desktopI18n(language);
  const rowId = (item: DirectoryItem) => engine ? item.id : tabKey(item);
  const [search, setSearch] = useState(initialSearch ?? "");
  const [selection, setSelection] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ archived: true, legacy: true });
  const [message, setMessage] = useState("");
  const [menu, setMenu] = useState<{ item: DirectoryItem; pinned: boolean; x: number; y: number } | null>(null);
  const [marker, setMarker] = useState("");
  const anchor = useRef<string>();
  const list = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(PAGE);
  const now = new Date();
  const recent = !engine || layout.mode === "recent";

  const q = search.trim().toLowerCase();
  // Moves and pins use the stored groups. Days are only a way to show them.
  const arranged = groups.flatMap(group => group.key === "recent" ? timeGroups(group.items, now) : [group]);
  const matching = q ? arranged.map(group => ({ ...group, items: group.items.filter(item =>
    [item.id, item.title, item.path, item.row.gitBranch, engine ? "" : agentDisplayName(item.engine)]
      .some(v => v?.toLowerCase().includes(q))),
  })).filter(group => group.items.length) : arranged;
  const total = matching.reduce((sum, group) => sum + group.items.length, 0);
  let room = limit;
  const shown = matching.flatMap(group => {
    if (!q && collapsed[group.key]) return [{ ...group, count: group.items.length }];
    const items = group.items.slice(0, room);
    room -= items.length;
    return items.length ? [{ ...group, items, count: group.items.length }] : [];
  });
  const visible = shown.flatMap(group => !q && collapsed[group.key] ? [] : group.items);
  const chosen = new Set(selection);
  const selected = visible.filter(item => chosen.has(rowId(item)));
  const empty = emptyKind({ visibleSectionCount: shown.length, searching: !!q, loadFailed: failed,
    loading: loading && !groups.length, unavailable, signedOut: false });
  const stale = failed || unavailable;

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(""), 3000);
    return () => clearTimeout(timer);
  }, [message]);
  useEffect(() => {
    if (!dock.dragging) setMarker("");
  }, [dock.dragging]);
  useEffect(() => {
    if (!menu) return;
    function dismiss(event: Event) {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") setMenu(null);
    }
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("keydown", escape);
    };
  }, [menu]);

  function save(next: DirectoryOrder) {
    const key = source.storage;
    if (next === layout || !key) return;
    setLayout(next);
    try {
      if (next.mode === "native" && !next.order.length && !next.unpinned.length) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(next));
    } catch { setMessage(t("hub-workspace.saveOrderFailed")); }
  }
  function pin(items: DirectoryItem[], pinned: boolean) {
    const ids = items.map(item => item.id);
    if (pinned) {
      const base = layout.mode === "native" ? nativeOrder : layout;
      save({ ...base, mode: "custom", pins: base.pins.filter(id => !ids.includes(id)),
        unpinned: [...new Set([...base.unpinned, ...ids])] });
    } else {
      save(moveItems(groups, layout, ids, "pinned"));
      setCollapsed(prev => ({ ...prev, pinned: false }));
    }
  }
  function select(event: MouseEvent, item: DirectoryItem) {
    if (event.shiftKey) {
      setSelection(selectionRange(visible.map(rowId), anchor.current, rowId(item)));
      return;
    }
    const id = rowId(item);
    anchor.current = id;
    if (event.metaKey || event.ctrlKey) {
      setSelection(chosen.has(id) ? selection.filter(old => old !== id) : [...selection, id]);
      return;
    }
    setSelection([id]);
    dock.open([item]);
  }
  function showMenu(event: MouseEvent, item: DirectoryItem, pinned: boolean) {
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const bounds = list.current?.parentElement?.getBoundingClientRect();
    if (!bounds) return;
    setMenu({ item, pinned,
      x: Math.max(0, Math.min((event.clientX || rect.left) - bounds.left, bounds.width - 212)),
      y: Math.max(0, Math.min((event.clientY || rect.bottom) - bounds.top, bounds.height - 158)),
    });
  }
  function dragIds(items: DirectoryItem[]) {
    return items.filter(item => item.engine === engine).map(item => item.id);
  }
  function handleDrag(event: DragEvent, group: DirectoryGroup, item: DirectoryItem, drop: boolean) {
    const items = dock.dragging;
    if (!items || q || recent || group.key === "archived" || group.key === "legacy" ||
        items.some(i => i.row.archived || i.id === item.id ||
          (group.key !== "pinned" && !group.items.some(row => row.id === i.id)))) return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    const after = event.clientY >= box.y + box.height / 2;
    if (!drop) {
      event.dataTransfer.dropEffect = "move";
      setMarker((after ? "after:" : "before:") + item.id);
      return;
    }
    save(moveItems(groups, layout, dragIds(dock.take(event)), group.key, item.id, after));
  }
  function groupTitle(group: DirectoryGroup) {
    if (group.key === "pinned" || group.key === "archived" || group.key === "legacy") return sectionTitle(group.key, language);
    switch (group.key) {
      case "time:today": return t("network.today");
      case "time:yesterday": return t("network.yesterday");
      case "time:week": return t("hub-workspace.directory.week");
      case "time:earlier": return t("hub-workspace.directory.earlier");
      case "temporary": return t("hub-workspace.directory.temporary");
      case "singles": return t("hub-workspace.directory.singles");
    }
    return group.title || t("hub-workspace.otherSessions");
  }
  const counts = new Map<string, number>();
  for (const group of shown) {
    const name = groupTitle(group);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const resume = menu && resumeCommandForSource(menu.item.engine, menu.item.id);
  function copy(value: string) {
    void navigator.clipboard.writeText(value).then(
      () => setMessage(t("text.nextingAgentCopied")),
      () => setMessage(t("workspace.message.copyFailed")),
    );
  }
  function row(item: DirectoryItem, group: DirectoryGroup, index: number) {
    const { row: session, origin } = item;
    const id = rowId(item);
    const name = item.untitled ? t("text.historyUntitledSession") : item.title;
    const from = engine ? originLabel(item, language)
      : [agentDisplayName(item.engine), origin && originLabel(item, language)].filter(Boolean).join(" · ");
    const secondary = !!q || recent || mixedGroup(group.key);
    const place = isTemporaryPath(item.path) ? t("hub-workspace.directory.temporary")
      : item.project || t("hub-workspace.otherSessions");
    const activity = source.staleEngine(item.engine) ? null : catalogActivity(item.engine, session);
    const time = item.time ? subtitle({ ...session, cwd: "", projectPath: "", source: undefined,
      lastActiveAt: new Date(item.time).toISOString() }, language, now) : "";
    const title = [name, item.untitled && item.id, from, item.path, session.gitBranch].filter(Boolean).join(" · ");
    const isPinned = group.key === "pinned";
    return (
      <li key={id} className="agent-catalog__row directory-row" data-origin={origin || "unknown"}
        data-selected={chosen.has(id)} data-current={tabKey(item) === dock.active}
        data-line={marker === "after:" + id ? "after" : marker === "before:" + id ? "before" : undefined}
        draggable onDragStart={event => {
          const items = chosen.has(id) ? selected : [item];
          if (!chosen.has(id)) setSelection([id]);
          setMenu(null);
          dock.start(event, items, item);
        }} onDragEnd={dock.cancel}
        onDragOver={event => handleDrag(event, group, item, false)}
        onDragLeave={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setMarker(""); }}
        onDrop={event => handleDrag(event, group, item, true)}
        onContextMenu={event => showMenu(event, item, isPinned)}>
        <button className="agent-catalog__main" type="button" aria-pressed={chosen.has(id)} title={title}
          onClick={event => select(event, item)}
          onKeyDown={event => {
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
              event.preventDefault();
              setSelection(visible.map(rowId));
            } else if (event.key === "Escape") setSelection([]);
            else if (event.key === "Enter" && chosen.has(id) && selected.length > 1) {
              event.preventDefault();
              dock.open(selected);
            } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault();
              const step = event.key === "ArrowUp" ? -1 : 1;
              if (event.altKey && !q && !recent) {
                const target = group.items[index + step];
                if (target) save(moveItems(groups, layout, [id], group.key, target.id, step > 0));
                return;
              }
              const next = visible.indexOf(item) + step;
              const buttons = list.current?.querySelectorAll<HTMLButtonElement>(".agent-catalog__main");
              buttons?.[next]?.focus();
              if (event.shiftKey && visible[next]) {
                anchor.current ??= id;
                setSelection(selectionRange(visible.map(rowId), anchor.current, rowId(visible[next])));
              }
            }
          }}>
          {engine && origin ? <SessionOrigin item={item} language={language} />
            : <span className="directory-origin"><EngineLogo engine={item.engine} size={engine ? 14 : 18} tooltip={false} /></span>}
          <span className="directory-grip" aria-hidden="true" title={t("hub-workspace.dragSession")} />
          <span className="directory-title" data-untitled={item.untitled || undefined}>{name}
            {secondary && <small>{[place, session.gitBranch].filter(Boolean).join(" · ")}</small>}
          </span>
          <HubSignals language={language} running={activity === "working"}
            attention={activity === "approval" ? "approval" : activity === "input" ? "question" : undefined} />
          {time && <time title={new Date(item.time).toLocaleString()}>{time}</time>}
        </button>
        <button className="directory-more" type="button" aria-label={t("workspace.rightSidebar.moreOptions")}
          onClick={event => showMenu(event, item, isPinned)}><Icon name="more" size={15} /></button>
      </li>
    );
  }
  const heading = engine ? agentDisplayName(engine) : t("hub-workspace.directory.allAgents");
  return (
    <section className="hub-bridge-catalog" data-all={!engine || undefined} aria-label={heading}>
      <div className="directory-heading">
        <h2>{heading} · {t("common.thisComputer")}</h2>
        {engine && <select aria-label={t("agents.display.sortLabel")} value={layout.mode}
          onChange={e => {
            const mode = e.target.value;
            save({ ...layout, mode: mode === "native" || mode === "custom" ? mode : "recent" });
          }}>
          <option value="native">{t("hub-workspace.nativeOrder")}</option>
          <option value="recent">{t("hub-workspace.recentOrder")}</option>
          <option value="custom">{t("hub-workspace.customOrder")}</option>
        </select>}
      </div>
      <div className="directory-tools">
        <label><Icon name="search" size={15} /><input type="search" value={search}
          placeholder={t("agents.sessionCatalog.searchLabel")} aria-label={t("agents.sessionCatalog.searchLabel")}
          onChange={e => { setSearch(e.target.value); setLimit(PAGE); setSelection([]); anchor.current = undefined; }} /></label>
        {selected.length > 1 && <button type="button" onClick={() => dock.open(selected)}
          title={t("hub-workspace.openInSide")}><Icon name="panel-right" size={14} />{selected.length}</button>}
        <button type="button" disabled={loading} title={label("refresh", language)}
          aria-label={label("refresh", language)} onClick={source.reload}><Icon name="refresh" size={15} /></button>
      </div>
      {message && <span className="bridge-hint" role="status">{message}</span>}
      {groups.length > 0 && (loading || stale) && <span className="bridge-hint" role="status">
        {t(loading ? "agents.display.syncing" : "agents.sessionCatalog.syncUnavailable")}</span>}
      {dock.dragging && !recent && !q && !dock.dragging.some(item => item.row.archived) &&
        <div className="directory-pin-drop" onDragOver={e => e.preventDefault()}
          onDrop={e => pin(dock.take(e), false)}><Icon name="pin" size={14} />{t("hub-workspace.pin")}</div>}
      <div className="directory-list" ref={list} onScroll={() => setMenu(null)}>
        {!shown.length && <p className="bridge-hint" role="status">{empty ? emptyMessage(empty, language) :
          t("agents.sessionCatalog.loadingConversations")}</p>}
        {shown.map(group => {
          const name = groupTitle(group);
          const open = !!q || !collapsed[group.key];
          return <section key={group.key}>
            <button type="button" className="directory-group" aria-expanded={!!open}
              title={group.key.includes(":") ? group.path : name}
              onClick={() => setCollapsed(old => ({ ...old, [group.key]: open }))} disabled={!!q}>
              <Icon name={open ? "chevron-down" : "chevron-right"} size={13} />
              <span>{name}</span>
              {group.path && (counts.get(name) ?? 0) > 1 && <small>{group.path}</small>}
              <small>{group.count}</small>
            </button>
            {open && <ul>{group.items.map((item,i) => row(item,group,i))}</ul>}
          </section>;
        })}
        {limit < total && room <= 0 && <button type="button" className="directory-show-more"
          onClick={() => setLimit(old => old + PAGE)}>{t("text.agentShowMore")}</button>}
      </div>
      {menu && <div ref={menuRef} role="menu" className="directory-menu" style={{ left: menu.x, top: menu.y }}
        onClick={() => setMenu(null)}>
        <button type="button" role="menuitem" onClick={() => dock.open([menu.item])}>
          <Icon name="panel-right" size={14} />{t("hub-workspace.openInSide")}</button>
        {!recent && !menu.item.row.archived && <button type="button" role="menuitem" onClick={() => pin([menu.item], menu.pinned)}>
          <Icon name="pin" size={14} />{t(menu.pinned ? "workspace.observedTasks.unpin" : "hub-workspace.pin")}</button>}
        {resume && <button type="button" role="menuitem" onClick={() => copy(resume)}>
          <Icon name="terminal" size={14} />{t("agents.sessionCatalog.copyResumeCommand")}</button>}
        <button type="button" role="menuitem" onClick={() => copy(menu.item.id)}>
          <Icon name="copy" size={14} />{t("agents.sessionCatalog.copyConversationID")}</button>
      </div>}
    </section>
  );
}
