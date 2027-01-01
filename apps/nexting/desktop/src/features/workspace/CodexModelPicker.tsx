import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  codexModelChange, codexSelectionAllowed, codexSpeeds, ordinaryEffort,
  type CodexEdit, type CodexLive, type CodexModel, type CodexOutcome, type CodexSelection, type CodexSpeed,
} from "../../../electron/shared/codex-control";
import { desktopI18n, type DesktopI18n } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import { CodexEffortRail } from "./CodexEffortRail";
import "./codex-model-picker.css";

const pretty = (model: string) => model.replace(/^gpt-([0-9.]+)(?:-(.*))?$/i, (_, version, family) =>
  "GPT-" + version + (family ? " " + family.replace(/(^|-)[a-z]/g,
    (s: string) => s.replace("-", " ").toUpperCase()) : ""));
function effortLabel(t: DesktopI18n["t"], effort: string) {
  switch (effort) {
    case "none": return t("workspace.codex.none");
    case "minimal": return t("workspace.codex.minimal");
    case "low": return t("workspace.codex.low");
    case "medium": return t("workspace.codex.medium");
    case "high": return t("workspace.models.effortHigh");
    case "xhigh": return t("workspace.codex.xhigh");
    case "max": return t("workspace.codex.max");
    case "ultra": return t("workspace.codex.ultra");
    case "persistent": return t("workspace.codex.persistent");
    default: return effort[0]?.toUpperCase() + effort.slice(1);
  }
}

function speedLabel(t: DesktopI18n["t"], tier?: string, tiers?: CodexSpeed[]) {
  if (tier === "priority") return t("workspace.codex.fastName");
  if (tier === "ultrafast") return t("workspace.codex.ultrafast");
  if (tier === "default") return t("workspace.codex.standard");
  if (!tier) return t("workspace.codex.unconfirmed");
  const name = tiers?.find(row => row.id === tier)?.name;
  return name && name !== tier ? name + " (" + tier + ")" : tier;
}

// Nexting Persistent V6 (nexting-persistent-prototype-v2.html).
// The composer and speed picker use the same marks at 14 and 16 px.
const filledMark = "M12.35 2.47C13.59.94 15.95 2 15.45 3.97L14.26 8H19.3C21.22 8 21.98 9.82 20.73 11.32L11.56 21.49C10.23 23.01 7.99 21.97 8.51 20.01L9.74 16H4.74C2.76 16 2.04 14.18 3.29 12.7Z";
const outlineMark = "M12.95 2.57C13.79 1.57 15.22 2.08 14.92 3.44L12.96 9H19.52C20.97 9 21.43 10.25 20.55 11.26L11.07 21.51C10.2 22.46 8.82 21.9 9.08 20.58L11.07 15H4.52C3.11 15 2.53 13.79 3.45 12.72Z";
const doubleMark = "M8.81 2.35C9.98.94 12.06 2.04 11.64 3.86L10.4 8.15H13.1L14.17 3.8C13.68 4.45 12.34 4.07 12.88 2.98L13.6 2.09C14.82.61 17.01 1.8 16.52 3.76L15.29 8.15H20.93C22.47 8.15 23.08 9.79 22.02 11.01L13.38 21.45C12.52 22.51 11.09 21.31 11.89 20.28L20.29 10.05H17.8L8.29 21.43C7.04 22.89 4.96 21.73 5.45 19.91L6.73 15.83H2.5C.87 15.83.29 14.07 1.41 12.84Z";
function Bolt({ tier, size = 16 }: { tier?: string; size?: number }) {
  if (tier !== "default" && tier !== "priority" && tier !== "ultrafast") return null;
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" data-tier={tier}>
    {tier === "default"
      ? <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" d={outlineMark} />
      : <path fill="currentColor" d={tier === "ultrafast" ? doubleMark : filledMark} />}
  </svg>;
}

function arrowKeys(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
  if (!items.length) return;
  event.preventDefault();
  event.stopPropagation();
  const i = items.indexOf(document.activeElement as HTMLButtonElement);
  items[(i + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
}

function SpeedPicker({ model, effort, tier, disabled, language, change }: {
  model: CodexModel; effort?: string; tier?: string; disabled: boolean; language: Language;
  change: (tier: string) => void;
}) {
  const { t, formatNumber } = desktopI18n(language);
  // The Codex picker uses 1.5× for Fast, independently of the CLI's catalog description.
  const multiplier = formatNumber(1.5);
  const fastDetail = t("workspace.codex.fast", { multiplier });
  const choices = codexSpeeds(model, effort);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLSpanElement>(null);
  const [showTip, setShowTip] = useState(false);
  const label = speedLabel(t, tier, choices);
  const two = choices.length === 2 && choices[1].id === "priority" && (tier === "default" || tier === "priority");
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    const panel = menu.current, anchor = trigger.current;
    if (!open || !panel || !anchor) return;
    panel.setAttribute("popover", "manual");
    if (!panel.matches(":popover-open")) panel.showPopover();
    const rect = (anchor.closest(".codex-model-panel") ?? anchor).getBoundingClientRect();
    const above = rect.top >= innerHeight - rect.bottom || rect.top >= panel.offsetHeight + 9;
    const room = above ? rect.top : innerHeight - rect.bottom;
    panel.style.maxHeight = Math.max(64, room - 9) + "px";
    panel.style.left = Math.max(8, Math.min(rect.left, innerWidth - panel.offsetWidth - 8)) + "px";
    panel.style.top = above ? "auto" : rect.bottom + 1 + "px";
    panel.style.bottom = above ? innerHeight - rect.top + 1 + "px" : "auto";
    (panel.querySelector<HTMLButtonElement>('[aria-checked="true"]') ?? panel.querySelector("button"))?.focus({ preventScroll: true });
    function outside(event: Event) {
      if (!panel?.contains(event.target as Node) && !anchor?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  useLayoutEffect(() => {
    const popup = tip.current, anchor = trigger.current;
    if (!two || !showTip || disabled || !popup || !anchor) return;
    // The picker scrolls on small windows. Keep the tooltip outside its clipping area.
    popup.setAttribute("popover", "manual");
    const dismiss = () => setShowTip(false);
    const timer = window.setTimeout(() => {
      if (!anchor.matches(":hover, :focus-visible") || !popup.isConnected) return;
      popup.showPopover();
      const rect = anchor.getBoundingClientRect();
      const x = rect.left + (rect.width - popup.offsetWidth) / 2;
      popup.style.left = Math.max(6, Math.min(x, innerWidth - popup.offsetWidth - 6)) + "px";
      const above = rect.top - popup.offsetHeight - 5;
      popup.style.top = (above >= 6 ? above : rect.bottom + 5) + "px";
    }, 340);
    window.addEventListener("blur", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("scroll", dismiss, true);
      if (popup.matches(":popover-open")) popup.hidePopover();
    };
  }, [two, showTip, disabled, language]);
  if (choices.length <= 1 && (!tier || tier === "default")) return null;
  const name = two ? t("workspace.codex.fastName") : t("workspace.codex.speed") + " " + label;
  return <>
    <button ref={trigger} type="button" className="codex-fast" data-tier={tier}
      title={two ? undefined : name} aria-label={name} aria-description={two ? fastDetail : undefined}
      onPointerEnter={event => { if (two && event.pointerType !== "touch") setShowTip(true); }}
      onFocus={event => { if (two && event.currentTarget.matches(":focus-visible")) setShowTip(true); }}
      onPointerLeave={() => setShowTip(false)} onPointerDown={() => setShowTip(false)}
      onPointerCancel={() => setShowTip(false)} onBlur={() => setShowTip(false)}
      aria-pressed={two ? tier === "priority" : undefined} aria-haspopup={two ? undefined : "menu"}
      aria-expanded={two ? undefined : open} disabled={disabled}
      onClick={() => {
        setShowTip(false);
        if (two) change(tier === "priority" ? "default" : "priority");
        else setOpen(!open);
      }}>
      {tier === "priority" || tier === "ultrafast" || tier === "default" ? <Bolt tier={tier} /> : <Icon name="chevron-down" size={14} />}
    </button>
    {two && <span ref={tip} className="codex-fast-tip" role="tooltip" aria-hidden="true">
      <span>{t("workspace.codex.fastSpeed", { multiplier })}</span>
      <span>{t("workspace.codex.moreUsage")}</span>
    </span>}
    {open && <div ref={menu} className="codex-speed-options" role="menu" aria-label={t("workspace.codex.speed")}
      onKeyDown={event => {
        if (event.key !== "Escape") return arrowKeys(event);
        event.preventDefault();
        event.stopPropagation();
        close();
      }}>
      {choices.map(row => <button type="button" role="menuitemradio" key={row.id} aria-checked={row.id === tier}
        disabled={disabled} onClick={() => { close(); change(row.id); }}>
        <span>{speedLabel(t, row.id, choices)}
          {row.id === "default" && <small>{t("workspace.codex.standardDetail")}</small>}
          {row.id === "priority" && <small>{fastDetail}</small>}
          {row.id === "ultrafast" && <small>{t("workspace.codex.ultrafastDetail")}</small>}
        </span>
        {row.id === tier && <Icon name="check" size={16} />}
      </button>)}
    </div>}
  </>;
}

function receipt(t: DesktopI18n["t"], outcome?: CodexOutcome) {
  if (!outcome) return;
  if (outcome.next === "unknown") return t("workspace.codex.outOfSync");
  if (outcome.next === "rejected") return t("workspace.codex.selectionChanged");
  switch (outcome.active) {
    case "accepted": return t("workspace.codex.accepted");
    case "ended": return t("workspace.codex.ended");
    case "rejected": return t("workspace.codex.rejected");
    case "unknown": return t("workspace.codex.activeUnknown");
    default: return t("workspace.codex.saved");
  }
}

type Props = {
  live?: CodexLive;
  last?: CodexSelection & Partial<Pick<CodexLive, "models">>;
  enabled: boolean;
  language: Language;
  persistent: boolean;
  busy: boolean;
  draft?: boolean;
  refresh: () => Promise<unknown>;
  change: (patch: CodexEdit, turnId?: string) => Promise<CodexLive | null | undefined> | undefined;
};

export function CodexModelPicker({ live, last, enabled, language, persistent, busy, draft, refresh, change }: Props) {
  const { t } = desktopI18n(language);
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState(false);
  const [manual, setManual] = useState<CodexModel>();
  const [immediate, setImmediate] = useState<string>();
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState(false);
  const [problem, setProblem] = useState(false);
  const [result, setResult] = useState<CodexOutcome>();
  const [preview, setPreview] = useState<{ effort: string; holding?: boolean }>();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const remembered = useRef(new Map<string, string>());
  const operation = useRef(0);
  const selected = live ?? last;
  const model = live?.models.find(m => m.model === live.model);
  const tier = selected?.serviceTier;
  const effort = selected?.effort;
  const allowed = !!model?.persistent && persistent;
  const readonly = !live?.models.length || !live.models.every(m =>
    Array.isArray(m.efforts) && m.efforts.length && Array.isArray(m.serviceTiers) && typeof m.persistent === "boolean");
  const slider = !!model && !models && !readonly;
  const active = live?.active;
  const now = immediate && immediate === live?.turnId && live?.canUpdateActive ? immediate : undefined;
  const label = t("workspace.codex.selectModel");
  const status = selected?.model ? t("workspace.codex.applied") : t("workspace.events.unavailable");
  const mode = preview?.effort ?? effort ?? (model && ordinaryEffort(model));
  const speed = speedLabel(t, tier, model?.serviceTiers);
  const unknownTier = tier && !["default", "priority", "ultrafast"].includes(tier);
  const message = problem ? t("workspace.codex.selectionChanged") : receipt(t, result);
  const helper = preview?.holding ? t("workspace.codex.hold") : !preview && notice && mode === "persistent"
    ? t("workspace.codex.usage") : undefined;

  function close(focus = true) {
    operation.current++;
    setOpen(false);
    setPreview(undefined);
    setModels(false);
    setManual(undefined);
    setNotice(false);
    setResult(undefined);
    setProblem(false);
    setImmediate(undefined);
    if (focus) trigger.current?.focus({ preventScroll: true });
  }
  function reload() {
    if (checking || busy) return;
    setChecking(true);
    setResult(undefined);
    setProblem(false);
    void refresh().finally(() => setChecking(false));
  }
  useEffect(() => {
    if (model && effort && model.efforts.includes(effort)) remembered.current.set(model.model, effort);
  }, [model, effort]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(false), 2000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useLayoutEffect(() => {
    // Do not reinterpret a gesture that began as an immediate write after
    // a passive refresh has changed the owner, model or running turn.
    if (immediate) close(false);
    setManual(undefined);
    setPreview(undefined);
  }, [live?.turnId, live?.model, live?.epoch, live?.canUpdateActive]);

  useLayoutEffect(() => {
    if (!open || !panel.current || !trigger.current) return;
    const el = panel.current, anchor = trigger.current;
    el.setAttribute("popover", "manual");
    if (!el.matches(":popover-open")) el.showPopover();
    const rect = anchor.getBoundingClientRect();
    const above = rect.top >= 132 || rect.top > innerHeight - rect.bottom;
    el.style.maxHeight = Math.max(80, (above ? rect.top : innerHeight - rect.bottom) - 16) + "px";
    el.style.top = above ? "auto" : rect.bottom + 6 + "px";
    el.style.bottom = above ? innerHeight - rect.top + 6 + "px" : "auto";
    el.style.left = Math.max(8, Math.min(innerWidth - el.offsetWidth - 8,
      draft ? rect.left : rect.right - el.offsetWidth)) + "px";
    (el.querySelector<HTMLElement>('[role="slider"]') ??
      el.querySelector<HTMLButtonElement>('button[aria-checked="true"]') ?? el.querySelector("button"))?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (!el.contains(event.target as Node) && !anchor.contains(event.target as Node)) close(false);
    };
    const resize = () => close(false);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("resize", resize);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("resize", resize);
    };
  }, [open, slider, draft, manual, readonly]);

  async function edit(patch: CodexEdit) {
    if (busy || !live || readonly || (immediate && !now)) return;
    if (!codexSelectionAllowed(live.models, { ...live, ...patch }) ||
        (now && (patch.model || !active || !codexSelectionAllowed(live.models, { ...active, ...patch })))) {
      setProblem(true);
      return;
    }
    if (!now && (!patch.model || patch.model === live.model) && (!patch.effort || patch.effort === effort) &&
        (!patch.serviceTier || patch.serviceTier === tier)) return;
    const revision = ++operation.current;
    setProblem(false);
    setImmediate(undefined);
    if (patch.effort && patch.effort !== "persistent") setNotice(false);
    const result = await change(patch, now);
    if (revision !== operation.current) return;
    if (result && result.effort === "persistent" && effort !== "persistent") setNotice(true);
    setResult(result?.outcome);
    if (result && patch.model && result.outcome?.next !== "unknown" && result.outcome?.next !== "rejected") {
      setModels(false);
      setManual(undefined);
    }
  }

  function toggle() {
    if (!model) return;
    const next = effort === "persistent" ? ordinaryEffort(model, remembered.current.get(model.model))
      : allowed ? "persistent" : undefined;
    if (next) void edit({ effort: next });
    else setProblem(true);
  }

  const content = <>
    {draft && <span>Codex ·</span>}
    {(tier === "priority" || tier === "ultrafast") && <Bolt tier={tier} size={14} />}
    <span>{pretty(model?.label ?? last?.models?.find(m => m.model === selected?.model)?.label ?? selected?.model ?? t("usage.model")) || t("usage.model")}</span>
    {effort && <span className="codex-effort" data-effort={effort}>{effortLabel(t, effort)}</span>}
    {unknownTier && <span>{speed}</span>}
  </>;
  if (!enabled) return selected?.model ?
    <span className="codex-applied codex-model" title={status}>{content}</span> : null;
  return <>
    <button className="codex-applied codex-model" ref={trigger} type="button" disabled={busy && !open}
      title={readonly && !draft ? status : label} data-readonly={readonly || undefined} aria-expanded={open}
      aria-haspopup={readonly ? "dialog" : "true"}
      aria-label={[label, selected?.model, effort && effortLabel(t, effort), tier && speed].filter(Boolean).join(" · ")}
      onClick={() => {
        if (open) return close();
        setOpen(true);
        if (draft) reload();
      }}>
      {content}<Icon name={readonly && !draft ? "info" : "chevron"} size={12} />
    </button>
    {open && <div className="codex-choices codex-model-panel" ref={panel} data-kind="model" data-slider={slider}
      role={readonly ? "dialog" : slider ? "group" : "menu"}
      aria-label={readonly ? t("usage.model") : slider ? t("workspace.codex.selectEffort") : label}
      aria-busy={busy || checking} onKeyDown={event => {
        if (event.key !== "Escape") return arrowKeys(event);
        event.preventDefault();
        event.stopPropagation();
        if (manual) setManual(undefined);
        else if (models && model) setModels(false);
        else close();
      }}>
      {readonly || !live ? <>
        <p role="status">{checking ? t("common.loading") : status}</p>
        <button type="button" aria-disabled={checking} onClick={reload}>{t("text.refresh")}<Icon name="refresh" size={14} /></button>
      </> : slider && model ? <>
        {live.turnId && <div className="codex-timing">
          <p>{t("workspace.codex.thisTurn")} · {active
            ? [pretty(active.model), active.effort && effortLabel(t, active.effort), speedLabel(t, active.serviceTier)].filter(Boolean).join(" · ")
            : t("workspace.codex.unconfirmed")}</p>
          {live.canUpdateActive ? <>
            <div role="group" aria-label={t("workspace.codex.timing")}>
              <button type="button" disabled={busy} aria-pressed={!now} onClick={() => setImmediate(undefined)}>
                {t("workspace.codex.nextOnly")}
              </button>
              <button type="button" disabled={busy} aria-pressed={!!now} onClick={() => setImmediate(live.turnId)}>
                {t("workspace.codex.immediate")}
              </button>
            </div>
            {now && <>
              <p>{t("workspace.codex.immediateDetail")}</p>
              {effort && active?.effort !== effort && (effort !== "persistent" || allowed) &&
                <button type="button" disabled={busy} onClick={() => void edit({ effort })}>{t("workspace.codex.applyEffort")}</button>}
              {tier && active?.serviceTier !== tier &&
                <button type="button" disabled={busy} onClick={() => void edit({ serviceTier: tier })}>{t("workspace.codex.applySpeed")}</button>}
            </>}
          </> : <p>{t("workspace.codex.nextOnlyDetail")}</p>}
        </div>}
        {(message || busy) && <p role="status" className="codex-receipt">
          {busy ? t("common.loading") : message}
          {!busy && (problem || result?.active === "unknown" || result?.next === "unknown") &&
            <button type="button" onClick={reload}>{t("text.refresh")}</button>}
        </p>}
        <div className="codex-effort-choice" data-effort={mode} data-hold={!!preview?.holding}>
          <SpeedPicker key={live.epoch + model.model} model={model} effort={effort} tier={tier}
            language={language} disabled={busy || !!preview} change={serviceTier => void edit({ serviceTier })} />
          <strong key={mode}>{mode ? effortLabel(t, mode) : t("workspace.codex.reasoning")}</strong>
          <button type="button" className="codex-change-model" disabled={busy || !!preview || !!now}
            aria-label={t("workspace.codex.selectModel") + " · " + pretty(model.label)} onClick={() => setModels(true)}>
            <span key={helper}>{helper ?? pretty(model.label)}</span>{!helper && <Icon name="chevron-right" size={10} />}
          </button>
          <button className="codex-reset" type="button" aria-label={t("workspace.codex.reset")}
            title={t("workspace.codex.reset")} disabled={busy || !model.defaultEffort || effort === model.defaultEffort}
            onClick={() => model.defaultEffort && void edit({ effort: model.defaultEffort })}>
            <Icon name="refresh" size={15} />
          </button>
          <CodexEffortRail key={JSON.stringify([live.turnId, model.model, model.efforts])} revision={live.epoch}
            model={model} allowed={allowed} disabled={busy} effort={effort ?? ordinaryEffort(model)}
            label={t("workspace.codex.reasoning")} persistentLabel={t("workspace.codex.persistent")}
            valueText={[mode && effortLabel(t, mode), helper].filter(Boolean).join(" · ")}
            accelerated={tier === "priority" || tier === "ultrafast"} onToggle={toggle}
            onChange={next => void edit({ effort: next })}
            onPreview={(value, holding) => setPreview(value ? { effort: value, holding } : undefined)} />
        </div>
      </> : manual ? <>
        <p>{pretty(manual.label)} · {t("workspace.codex.reasoning")}</p>
        {manual.efforts.map(item => <button key={item} type="button" role="menuitem" disabled={busy}
          onClick={() => void edit({ model: manual.model, effort: item, serviceTier: "default" })}>{effortLabel(t, item)}</button>)}
      </> : <>
        <p>{t("workspace.codex.selectModel")}</p>
        {live.models.map(m => {
          const patch = codexModelChange(m, live);
          return <button key={m.model} type="button" role="menuitemradio" disabled={busy} aria-checked={m.model === live.model}
            onClick={() => {
              if (m.model === live.model) setModels(false);
              else if (patch) void edit(patch);
              else setManual(m);
            }}>
            <span>{pretty(m.label)}{tier && tier !== "default" && patch?.serviceTier === "default" &&
              <small>{t("workspace.codex.standard")}</small>}</span>
            {m.model === live.model && <Icon name="check" size={15} />}
          </button>;
        })}
      </>}
    </div>}
  </>;
}
