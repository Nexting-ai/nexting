import { desktopI18n, type PlainDesktopMessageKey } from "../../../electron/shared/desktop-i18n";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import Icon from "../../app/Icon";
import { invoke } from "../../lib/native";
import type { Language } from "../../lib/l10n";
import { AppsContext } from "../connected-apps/apps-context";
import { appIcon } from "../connected-apps/app-icons";
import { authorizationStatus } from "./app-authorization-model";
import type { Interaction } from "./computer-api";
import type { PaperRow } from "./workspace-model";
import "./app-authorization.css";

const statusKeys: Record<string, PlainDesktopMessageKey> = {
  "pending": "connected-apps.connection.awaitingAuthorization",
  "verifying": "workspace.appAuthorization.status.verifying",
  "connected": "workspace.appAuthorization.status.connected",
  "denied": "usage.status-unauthorized",
  "expired": "workspace.appAuthorization.status.expired",
  "failed": "workspace.appAuthorization.status.failed",
  "cancelled": "workspace.appAuthorization.status.cancelled",
  "stopped": "network.opsStopped",
  "unconfirmed": "workspace.appAuthorization.status.unconfirmed",
} as const;

const detailKeys: Record<string, PlainDesktopMessageKey> = {
  "verifying": "workspace.appAuthorization.detail.verifying",
  "connected": "workspace.appAuthorization.detail.connected",
  "denied": "workspace.appAuthorization.detail.denied",
  "expired": "workspace.appAuthorization.detail.expired",
  "failed": "workspace.appAuthorization.detail.failed",
  "stopped": "workspace.appAuthorization.detail.stopped",
  "cancelled": "workspace.appAuthorization.detail.cancelled",
  "unconfirmed": "workspace.appAuthorization.detail.unconfirmed",
  "pending": "workspace.appAuthorization.detail.pending",
} as const;

// The harness matches this option verbatim when resuming an existing authorization.
const RECONNECT_ANSWER = "重新连接并继续";

export default function AppAuthorization({ row, language, state, onCancel, interaction, onRespond, children }: {
  row: PaperRow; language: Language; state: string; onCancel?: () => void | Promise<void>;
  interaction?: Interaction; onRespond?: (response: Record<string, unknown>) => Promise<void>; children?: ReactNode;
}) {
  const apps = useContext(AppsContext), controller = apps?.controller;
  const auth = row.appAuthorization!;
  const [now, setNow] = useState(Date.now), [opened, setOpened] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const lock = useRef(false), generation = useRef(0);
  useEffect(() => { generation.current++; setError(""); return () => { generation.current++; }; }, [auth.url, interaction?.id]);
  useEffect(() => controller?.watch(), [controller]);
  useEffect(() => { void controller?.observe(); }, [controller, row.toolStatus, auth.status, auth.authorizationId]);
  useEffect(() => {
    setNow(Date.now());
    const remaining = Date.parse(auth.expiresAt) - Date.now();
    if (remaining < 0) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(remaining + 10, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [auth.expiresAt]);
  const expired = Date.parse(auth.expiresAt) <= now;
  const status = authorizationStatus(row, state, expired), success = status === "connected";
  const live = state === "running" && row.toolStatus !== "interrupted";
  const current = auth.connectionId ? apps?.state.connections.find(c => c.id === auth.connectionId) : undefined;
  const known = !!apps?.state.hasLoaded && !apps.state.observationStale;
  const detail = status === "pending" && opened === auth.url ? "workspace.appAuthorization.detail.browserOpened" : (Object.hasOwn(detailKeys, status) ? detailKeys[status] : detailKeys.unconfirmed);
  const run = async (action: () => Promise<void>, failure: string) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); const epoch = generation.current;
    try { await action(); } catch { if (epoch === generation.current) setError(failure); }
    finally { lock.current = false; setBusy(false); }
  };
  const retry = interaction && onRespond;
  const icon = appIcon(auth.appId ?? auth.app.toLowerCase());
  let currentNote = "";
  if (apps && auth.connectionId && apps.state.hasLoaded) {
    if (!known || current?.stale) currentNote = desktopI18n(language).t("workspace.appAuthorization.currentConnectionStatusUnconfirmed");
    else if (!current || current.state !== "connected") currentNote = success ? desktopI18n(language).t("workspace.appAuthorization.connectionCurrentlyUnavailable") : "";
    else if (["stopped", "cancelled"].includes(status)) currentNote = desktopI18n(language).t("workspace.appAuthorization.appNowConnected");
  }
  return <section className="app-authorization" aria-label={desktopI18n(language).t("workspace.appAuthorization.appLabel", { app: auth.app })} data-status={status}>
    <div className="app-authorization__head">
      <span className="app-authorization__logo">{icon ? <img src={icon} alt="" /> : <Icon name="link" size={26} />}</span>
      <div className="app-authorization__identity"><strong>{auth.app}</strong><small>{desktopI18n(language).t("workspace.appAuthorization.appConnection")}</small></div>
      <span className="app-authorization__status" aria-live="polite">{success && <Icon name="check" size={14} />}{desktopI18n(language).t(Object.hasOwn(statusKeys, status) ? statusKeys[status] : statusKeys.unconfirmed)}</span>
    </div>
    <p>{desktopI18n(language).t(detail)}</p>
    <div className="app-authorization__actions">
      {live && status === "pending" && !expired && !retry && <button className="ctl app-authorization__open" disabled={busy} onClick={() => void run(async () => {
        const epoch = generation.current;
        await invoke("open_external_url", { url: auth.url }); if (epoch === generation.current) setOpened(auth.url);
      }, desktopI18n(language).t("workspace.appAuthorization.couldNotOpenBrowser"))}>{(opened === auth.url ? desktopI18n(language).t("workspace.appAuthorization.reopenAuthorization") : desktopI18n(language).t("workspace.appAuthorization.connect", { app: auth.app }))} <span aria-hidden="true">↗</span></button>}
      {retry && <button className="ctl app-authorization__open" disabled={busy || state === "offline" || state === "reconnecting"} onClick={() => void run(() => onRespond!({ type: "question", answers: [{ id: interaction!.questions![0].id, selected: [RECONNECT_ANSWER] }] }), desktopI18n(language).t("workspace.appAuthorization.couldNotResume"))}>{desktopI18n(language).t("workspace.appAuthorization.reconnectContinue")}</button>}
      {(live || retry) && onCancel && <button className="ctl" disabled={busy} onClick={() => void run(async () => { await onCancel(); }, desktopI18n(language).t("workspace.appAuthorization.couldNotStop"))}>{desktopI18n(language).t("workspace.appAuthorization.cancelWait")}</button>}
      {apps && <button className="ctl app-authorization__manage" onClick={apps.open}>{desktopI18n(language).t("connected-apps.directory.connectApps")}</button>}
    </div>
    {currentNote && <p className="app-authorization__current">{currentNote}</p>}
    {error && <p role="alert">{error}</p>}
    {children}
  </section>;
}
