import type { AgentSession } from "../agent-control/agent-types";
import { catalogActivityAt, idCopy, projectName } from "../agent-control/catalog-policy";
import { isTemporaryPath } from "../workspace/sidebar-model";
import { sessionDisplayTitle, type AgentId } from "../computer-link/agent-rail-policy";

export type DirectoryOrder = {
  mode: "native" | "recent" | "custom";
  order: string[];
  pins: string[];
  unpinned: string[];
};
export const nativeOrder: DirectoryOrder = { mode: "native", order: [], pins: [], unpinned: [] };
export type DirectoryItem = {
  id: string;
  engine: AgentId;
  title: string;
  /** The Agent never named it, so `title` is only the start of its ID. */
  untitled: boolean;
  origin: AgentSession["origin"];
  row: AgentSession;
  project: string;
  path: string;
  time: number;
};
export type DirectoryGroup = {
  key: string;
  title: string;
  path: string;
  position: number;
  items: DirectoryItem[];
};
export const tabKey = (item: DirectoryItem) => JSON.stringify([item.engine, item.id]);
export const storageKey = (account: string, device: string, engine: AgentId) =>
  "nexting.directory.v1:" + JSON.stringify([account, device, engine]);
export function readOrder(key: string): DirectoryOrder {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    if (value && ["native", "recent", "custom"].includes(value.mode) &&
        [value.order, value.pins, value.unpinned].every(ids =>
          Array.isArray(ids) && ids.every(id => typeof id === "string"))) return value;
  } catch { /* An invalid layout never blocks access to the directory. */ }
  return nativeOrder;
}

const rank = (n?: number | null) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : Infinity;
const cleanPath = (p?: string | null) => (p || "").trim().replace(/[\\/]+$/, "");
const hasPath = (p: string) => p && !/^[a-z]:$/i.test(p);
/** Groups that already describe themselves, instead of being one folder. */
export const mixedGroup = (key: string) => key === "pinned" || key === "singles";
const byTime = (a: DirectoryItem, b: DirectoryItem) => b.time - a.time;
const bySnapshot = (a: DirectoryItem, b: DirectoryItem) => rank(a.row.snapshotPosition) - rank(b.row.snapshotPosition);

// Interleave only supplemental rows. Preserve the order of every native anchor,
// including when two timestamps are equal or the bridge has no timestamp.
function mergeExtra(items: DirectoryItem[]) {
  const native: DirectoryItem[] = [], extra: DirectoryItem[] = [];
  for (const item of items) {
    const supplemental = item.origin && item.origin !== "desktop" &&
      rank(item.row.snapshotPosition) === Infinity && !item.row.appChat;
    (supplemental ? extra : native).push(item);
  }
  if (!extra.length) return items;
  extra.sort(byTime);
  const result: DirectoryItem[] = [];
  let cursor = 0;
  for (const row of native) {
    while (row.time && cursor < extra.length && extra[cursor].time > row.time) result.push(extra[cursor++]);
    result.push(row);
  }
  return result.concat(extra.slice(cursor));
}

export function directoryGroups(
  engine: AgentId, sessions: AgentSession[], layout: DirectoryOrder, created: ReadonlySet<string>,
): DirectoryGroup[] {
  const unique = new Map<string, AgentSession>();
  const roots = new Map<string, Set<string>>();
  const projects = new Map<string, { root: string; position: number }>();
  for (const row of sessions) {
    if (row.parentHandle?.trim()) continue;
    const id = idCopy(engine, row);
    if (!id || id === "new" || unique.has(id)) continue;
    unique.set(id, row);
    if (!row.projectId || row.appChat) continue;
    const root = cleanPath(row.projectRoot || row.cwd);
    const old = projects.get(row.projectId);
    projects.set(row.projectId, {
      root: cleanPath(row.projectRoot) || old?.root || root,
      position: Math.min(old?.position ?? Infinity, rank(row.projectPosition), row.projectPinned ? Number.MAX_SAFE_INTEGER : Infinity),
    });
    if (hasPath(root)) {
      const set = roots.get(root) ?? new Set<string>();
      roots.set(root, set.add(row.projectId));
    }
  }
  const groups = new Map<string, DirectoryGroup>();
  const pinned = new Set(layout.pins), unpinned = new Set(layout.unpinned);
  const positions = new Map(layout.order.map((id, index) => [id, index]));
  for (const [id, row] of unique) {
    const cwd = cleanPath(row.cwd || row.projectPath);
    // Only fold an unassigned terminal into a project when its directory matches
    // unambiguously. A projectless App chat must stay projectless.
    const matches = roots.get(cwd);
    const projectId = row.appChat ? undefined : row.projectId ||
      (matches?.size === 1 ? [...matches][0] : undefined);
    const project = projectId ? projects.get(projectId) : undefined;
    const path = row.appChat ? "" : project?.root || cleanPath(row.projectRoot) || cwd;
    const name = row.appChat ? "" : row.repositoryName || (hasPath(path) ? projectName(path) : "");
    const legacy = engine === "cursor" && (row.surface === "legacy" || row.nameSource === "cursor-legacy-acp");
    const isPinned = layout.mode === "custom"
      ? pinned.has(id) || (row.pinned && !unpinned.has(id))
      : row.pinned;
    const key = legacy ? "legacy" : row.archived ? "archived" : isPinned ? "pinned" :
      projectId ? "project:" + projectId : isTemporaryPath(path) ? "temporary" : !row.appChat && row.repositoryId ? "repo:" + row.repositoryId :
      name ? "path:" + path : "other";
    const position = key === "pinned" ? -1 : key === "archived" ? Infinity :
      key === "other" ? Number.MAX_VALUE : project?.position ?? Infinity;
    const group = groups.get(key) ?? { key, title: name, path, position, items: [] as DirectoryItem[] };
    const title = sessionDisplayTitle(engine, row);
    group.items.push({
      id, engine, title, untitled: title === row.key.slice(0, 8), path, project: name,
      time: catalogActivityAt(row), row,
      origin: created.has(id) ? "bridge" : row.origin,
    });
    groups.set(key, group);
  }
  // A heading above every single conversation doubles the list and says little.
  // Folders the original app placed itself keep their position.
  const single = [...groups.values()].filter(group => group.items.length === 1 &&
    group.position === Infinity && /^(?:path|repo):/.test(group.key));
  if (single.length > 1) {
    for (const group of single) groups.delete(group.key);
    groups.set("singles", { key: "singles", title: "", path: "", position: Infinity,
      items: single.flatMap(group => group.items) });
  }
  const list = [...groups.values()];
  for (const group of list) {
    group.items.sort(bySnapshot);
    if (group.key === "pinned") {
      group.items.sort((a,b) => rank(a.row.pinnedPosition) - rank(b.row.pinnedPosition));
    } else if (engine === "codex" && group.key !== "archived") {
      group.items = mergeExtra(group.items);
    }
    if (group.key === "singles" || group.key === "temporary") group.items.sort(byTime);
    if (layout.mode === "custom") {
      group.items.sort((a,b) => rank(positions.get(a.id)) - rank(positions.get(b.id)));
    }
  }
  const bucket = (group: DirectoryGroup) => group.key === "pinned" ? 0 : group.key === "legacy" ? 4 : group.key === "archived" ? 3 :
    group.key === "temporary" ? 2.5 : group.key === "other" ? 2 : group.key === "singles" ? 1.5 : 1;
  list.sort((a,b) => bucket(a) - bucket(b) || a.position - b.position);
  if (layout.mode === "recent") {
    const current = list.filter(g => bucket(g) < 3).flatMap(g => g.items).sort(byTime);
    return [...(current.length ? [{ key: "recent", title: "", path: "", position: 0, items: current }] : []),
      ...list.filter(g => bucket(g) >= 3)];
  }
  return list;
}

/** The same conversations by day, the way people remember them. */
export function timeGroups(items: readonly DirectoryItem[], now: Date): DirectoryGroup[] {
  const day = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset).getTime();
  const starts = [["time:today", day(0)], ["time:yesterday", day(1)], ["time:week", day(6)], ["time:earlier", -Infinity]] as const;
  const groups = starts.map(([key], position): DirectoryGroup => ({ key, title: "", path: "", position, items: [] }));
  for (const item of [...items].sort(byTime))
    groups[starts.findIndex(([, start]) => item.time >= start)].items.push(item);
  return groups.filter(group => group.items.length);
}

export function moveItems(
  groups: DirectoryGroup[], layout: DirectoryOrder, ids: string[], destination: string,
  anchor?: string, after = false,
): DirectoryOrder {
  if (!ids.length || destination === "archived" || destination === "legacy" || destination === "recent" ||
      (anchor && ids.includes(anchor))) return layout;
  const moving = new Set(ids);
  const all = groups.flatMap(g => g.items.map(item => item.id));
  if (ids.some(id => !all.includes(id)) ||
      groups.some(g => g.items.some(i => moving.has(i.id)) &&
        (g.key === "archived" || g.key === "legacy" || (destination !== "pinned" && g.key !== destination)))) return layout;
  const order = all.filter(id => !moving.has(id));
  if (anchor && !groups.find(group => group.key === destination)?.items.some(item => item.id === anchor)) return layout;
  const index = anchor ? order.indexOf(anchor) : 0;
  if (index < 0) return layout;
  order.splice(index + Number(after), 0, ...all.filter(id => moving.has(id)));
  const base = layout.mode === "native" ? nativeOrder : layout;
  return { ...base, mode: "custom", order,
    ...(destination === "pinned" ? {
      pins: [...new Set([...base.pins, ...ids])],
      unpinned: base.unpinned.filter(id => !moving.has(id)),
    } : {}),
  };
}

export function selectionRange(visible: string[], anchor: string | undefined, id: string) {
  const a = anchor ? visible.indexOf(anchor) : -1, b = visible.indexOf(id);
  return a < 0 || b < 0 ? [id] : visible.slice(Math.min(a,b), Math.max(a,b) + 1);
}
