import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CodexControl, CodexLive, CodexProfile } from "../../../electron/shared/codex-control";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { CodexDisplay } from "../../../electron/shared/local-transcript";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import { invoke } from "../../lib/native";
import { CodexModelPicker } from "./CodexModelPicker";
import { useCodexPersistentEntry } from "./codex-preference";
import { InfinityMark } from "./CodexEffortRail";
import { workDuration } from "./codex-turns";
import { getCachedCodexControl, setCachedCodexControl } from "./session-view-cache";

type Address = { account?: string; device?: string; sessionId?: string };
type Action = Exclude<CodexControl, { action: "inspect" }>;
type State = { key: string; value?: CodexLive; last?: CodexLive; pending?: boolean; error?: Action["action"] };
const refreshEvent = "nexting:codex-settings-read";

export function useCodexControl(enabled: boolean, { account, device, sessionId }: Address, displayed?: CodexDisplay) {
  const key = enabled && account && device && sessionId ? JSON.stringify([account, device, sessionId]) : "";
  const persistent = useCodexPersistentEntry(account, device);
  const hydrateControl = (): State | undefined => {
    if (!key) return undefined;
    const cached = getCachedCodexControl(account, device, sessionId);
    return cached ? { key, last: cached } : undefined;
  };
  const [state, setState] = useState<State | undefined>(hydrateControl);
  const generation = useRef(0);
  const locked = useRef(false);
  const run = useCallback(async (request: CodexControl) => {
    if (!key || locked.current) return;
    const revision = ++generation.current;
    const writing = request.action !== "inspect";
    if (writing) {
      locked.current = true;
      setState(prev => ({ key, value: prev?.key === key ? prev.value : undefined, pending: true }));
    }
    const offline = (error?: State["error"]) => setState(prev => ({
      key, last: prev?.key === key ? prev.value ?? prev.last : undefined,
      error: error ?? (prev?.key === key ? prev.error : undefined),
    }));
    try {
      const value = await invoke<CodexLive | null>("codex_thread_control", { account, device, sessionId, request });
      if (revision !== generation.current) return;
      if (request.action === "interrupt") {
        setState(prev => {
          const next = prev?.value && { ...prev.value, turnId: undefined, active: undefined };
          if (next) setCachedCodexControl(account, device, sessionId, next);
          return { key, value: next };
        });
      } else if (!value) {
        offline(request.action === "inspect" ? undefined : request.action);
      } else if ((request.action === "update" || request.action === "update_active_and_next") &&
          value.outcome?.requestId !== request.requestId) {
        offline(request.action);
      } else {
        setCachedCodexControl(account, device, sessionId, value);
        setState({ key, value });
        if (value.outcome?.next === "unknown" || value.outcome?.active === "unknown" ||
            value.outcome?.active === "ended") {
          // Reconcile only the original owner. No write is ever retried.
          const fresh = await invoke<CodexLive | null>("codex_thread_control", {
            account, device, sessionId, request: { action: "inspect" },
          }).catch(() => null);
          if (revision !== generation.current) return;
          if (fresh) {
            const reconciled = { ...fresh, outcome: value.outcome.next === "unknown"
              ? undefined : value.outcome };
            setCachedCodexControl(account, device, sessionId, reconciled);
            setState({ key, value: reconciled });
          }
          else offline(request.action === "inspect" ? undefined : request.action);
        }
      }
      if (writing) window.dispatchEvent(new CustomEvent(refreshEvent, { detail: key }));
      return value;
    } catch {
      if (revision === generation.current) offline(request.action === "inspect" ? undefined : request.action);
    } finally {
      if (revision === generation.current) locked.current = false;
    }
  }, [key, account, device, sessionId]);
  const refresh = useCallback(() => void run({ action: "inspect" }), [run]);
  useLayoutEffect(() => {
    setState(hydrateControl());
    return () => { generation.current++; locked.current = false; };
  }, [key]);
  const observed = JSON.stringify(displayed);
  const current = state?.key === key ? state : hydrateControl();
  const watching = !!(current?.value?.turnId || current?.last?.turnId || displayed?.status === "running");
  useEffect(() => {
    if (!key) return;
    refresh();
    const changed = (event: Event) => { if ((event as CustomEvent).detail === key) refresh(); };
    window.addEventListener("focus", refresh);
    window.addEventListener(refreshEvent, changed);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener(refreshEvent, changed);
    };
  }, [key, observed, refresh]);
  useEffect(() => {
    if (!key || !watching || current?.pending) return;
    const retry = window.setTimeout(refresh, 6000);
    return () => window.clearTimeout(retry);
  }, [key, watching, current, refresh]);
  const blocked = current?.pending || current?.value?.outcome?.next === "unknown" ||
    current?.error === "update" || current?.error === "update_active_and_next";
  return { ...current, key, run, refresh, blocked, persistent: persistent.enabled };
}

type Control = ReturnType<typeof useCodexControl>;

// The App Server's text and queue APIs do not process native slash commands.
// Native terminals keep their own command handling, including existing goals.
export function codexCommandNeedsMenu(text: string) {
  return /^\/(?:persistent|goal)(?:\s|$)/i.test(text.trimStart());
}

export function CodexWorking({ control, language }: { control: Control; language: Language }) {
  const { t } = desktopI18n(language);
  const active = (control.value ?? control.last)?.active;
  const stale = !control.value;
  const sleeping = active?.sleeping;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active || stale || active.waiting || (sleeping ? !sleeping.wakeAt : !active.startedAt)) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [stale, active, sleeping]);
  if (!active || active.effort !== "persistent" || active.waiting) return null;
  return <div className="codex-persistent-work" role="status" data-still={stale || !!sleeping}>
    <span><InfinityMark /><InfinityMark /></span>
    {stale ? t("workspace.codex.outOfSync") : sleeping ? t("workspace.codex.sleeping") : t("workspace.codex.working")}
    {!stale && <time aria-live="off">
      {sleeping ? sleeping.wakeAt && sleeping.wakeAt > now &&
        t("workspace.codex.remaining", { duration: workDuration(sleeping.wakeAt - now, language) })
        : active.startedAt && active.startedAt <= now && workDuration(now - active.startedAt, language)}
    </time>}
  </div>;
}

export function CodexPicker({ kind, language, control, applied, disabled }: {
  disabled?: boolean;
  kind: "model" | "permissions"; language: Language; control: Control;
  applied?: CodexDisplay["applied"];
}) {
  if (kind === "model") {
    return <CodexModelPicker language={language} live={control.value} last={control.last ?? applied}
      enabled={!!control.key} persistent={control.persistent} busy={!!(control.pending || disabled)}
      refresh={() => control.run({ action: "inspect" })}
      change={(patch, turnId) => {
        const live = control.value;
        if (!live || control.blocked || (turnId && turnId !== live.turnId)) return;
        const common = { requestId: crypto.randomUUID(), epoch: live.epoch, patch };
        return control.run(turnId ? { ...common, action: "update_active_and_next", turnId }
          : { ...common, action: "update" });
      }} />;
  }
  return <CodexPermissions language={language} control={control} applied={applied} disabled={disabled} />;
}

function CodexPermissions({ language, control, applied, disabled }: {
  language: Language; control: Control; applied?: CodexDisplay["applied"]; disabled?: boolean;
}) {
  const { t } = desktopI18n(language);
  const { value: live, pending, run } = control;
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const profile = live
    ? live.profile
    : control.last?.profile ?? applied?.profile ?? (applied?.fullAccess ? ":danger-full-access" : undefined);
  const reviewer = live ? live.reviewer : control.last?.reviewer ?? applied?.reviewer;
  const access = (p?: CodexProfile, review = reviewer) => p === ":danger-full-access" ? t("workspace.codex.fullAccess")
    : p === ":workspace" ? review === "auto_review" ? t("workspace.codex.review") : t("workspace.bench.ask")
    : p === ":read-only" ? t("hub-workspace.readOnly") : t("hub-workspace.permissions");
  const label = t("workspace.permissions.accessPermissions");
  const available = live?.profiles.some(p => p !== ":workspace" || live.reviewers.length > 0);
  const close = () => { setOpen(false); setConfirm(false); trigger.current?.focus(); };
  const choose = (request: Action) => { close(); void run(request); };

  useLayoutEffect(() => {
    if (!open) return;
    if (!available) { close(); return; }
    if (!panel.current || !trigger.current) return;
    const el = panel.current;
    el.setAttribute("popover", "manual");
    if (!el.matches(":popover-open")) el.showPopover();
    const rect = trigger.current.getBoundingClientRect();
    el.style.bottom = Math.max(8, innerHeight - rect.top + 6) + "px";
    el.style.maxHeight = Math.max(96, rect.top - 18) + "px";
    el.style.left = Math.min(innerWidth - el.offsetWidth - 8, Math.max(8, rect.left)) + "px";
    (el.querySelector<HTMLButtonElement>('button[aria-checked="true"]') ?? el.querySelector("button"))?.focus({ preventScroll: true });
    const outside = (e: Event) => {
      if (!el.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) {
        setOpen(false);
        setConfirm(false);
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("resize", close);
    };
  }, [open, confirm, live?.epoch, available]);

  const className = "codex-applied codex-access";
  if (!available || !live) {
    if (!profile) return null;
    return <span className={className} data-full={profile === ":danger-full-access"}
      title={t("workspace.codex.applied")}>{access(profile)}</span>;
  }
  return <>
    <button ref={trigger} type="button" disabled={pending || disabled}
      aria-haspopup="menu" aria-expanded={open} title={label} className={className}
      data-full={profile === ":danger-full-access"} onClick={() => open ? close() : setOpen(true)}>
      {access(profile)}
    </button>
    {open && <div className="codex-choices" data-kind="permissions" ref={panel}
      role="menu" aria-label={label} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.nativeEvent.isComposing || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
        event.preventDefault();
        const rows = Array.from(event.currentTarget.querySelectorAll("button"));
        const index = rows.indexOf(document.activeElement as HTMLButtonElement);
        rows[(index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
      }}>
      {confirm ? <>
        <p>{t("text.computerHarnessFullAccessConfirmBody")}</p>
        <button role="menuitem" type="button" onClick={() => setConfirm(false)}>{t("text.cancel")}</button>
        <button role="menuitem" type="button" onClick={() => choose({
          action: "permissions", profile: ":danger-full-access", epoch: live.epoch, confirmed: true,
        })}>{t("workspace.codex.fullAccess")}</button>
      </> : <>
        <p>{live.turnId ? t("workspace.codex.nextTurn") : label}</p>
        {live.profiles.flatMap(p => {
          const routes: Array<"user" | "auto_review" | undefined> = p === ":workspace"
            ? (["user", "auto_review"] as const).filter(r => live.reviewers.includes(r)) : [undefined];
          return routes.map(r => {
            const checked = profile === p && (!r || r === reviewer);
            return <button key={p + r} role="menuitemradio" type="button" aria-checked={checked}
              data-full={p === ":danger-full-access"} onClick={() => checked ? close() : p === ":danger-full-access"
                ? setConfirm(true) : choose({ action: "permissions", profile: p, reviewer: r, epoch: live.epoch })}>
              <span>{access(p, r)}<small>{t(p === ":read-only" ? "workspace.permissions.detail.read-only"
                : p === ":workspace" ? r === "auto_review" ? "workspace.codex.reviewDetail" : "workspace.bench.askDetail"
                : "workspace.permissions.detail.danger-full-access")}</small></span>
              {checked && <Icon name="check" size={15} />}
            </button>;
          });
        })}
      </>}
    </div>}
  </>;
}
