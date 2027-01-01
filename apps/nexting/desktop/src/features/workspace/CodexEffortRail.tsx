import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import type { CodexModel } from "../../../electron/shared/codex-control";

const HOLD_MS = 1000;
const clamp = (v: number) => Math.min(1, Math.max(0, v));

export function InfinityMark() {
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
    <path pathLength="100" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round"
      d="M8 8 C6.56 6.47 5.31 5.19 3.76 5.19 A2.81 2.81 0 1 0 3.76 10.81 C5.42 10.81 6.64 9.51 8 8 S10.62 5.19 12.24 5.19 A2.81 2.81 0 1 1 12.24 10.81 C10.61 10.81 9.37 9.5 8 8Z" />
  </svg>;
}

// Deterministic positions keep the stars still when reduced motion is on.
const stars = Array.from({ length: 38 }, (_, i) => ({
  phase: 2 * Math.PI * i / 38, radius: .82 + (i * 17 % 23) / 100,
  rate: 1.23 + (i * 13 % 38) / 100, size: .67 + (i * 31 % 85) / 100,
  elevation: (i * 7 % 17 - 8) / 5,
}));

function Orbits({ active, accelerated }: { active: boolean; accelerated: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const speed = useRef(accelerated);
  speed.current = accelerated;
  useLayoutEffect(() => {
    const el = canvas.current;
    const pen = el?.getContext("2d");
    if (!el || !pen || !active) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0, last = 0, travel = 0;
    const entered = performance.now();
    function paint(now: number) {
      if (!el || !pen || document.hidden || !el.isConnected) return;
      const w = el.clientWidth, h = el.clientHeight;
      const ratio = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
      if (w > 28 && h > 0) {
        if (el.width !== Math.round(w * ratio)) el.width = Math.round(w * ratio);
        if (el.height !== Math.round(h * ratio)) el.height = Math.round(h * ratio);
        pen.setTransform(el.width / w, 0, 0, el.height / h, 0, 0);
        pen.clearRect(0, 0, w, h);
        if (!motion.matches && last) travel += Math.min(66, now - last) * .001 * (speed.current ? 1 : 1 / 1.8);
        last = now;
        const pulse = motion.matches ? 0 : Math.pow(clamp(1 - (now - entered) / 510), 2.2);
        const center = (w - 28) / 2;
        for (const dot of stars) {
          const phase = dot.phase - dot.rate * travel;
          const z = Math.cos(phase) * center * dot.radius, scale = 600 / (600 - z);
          const x = center + Math.sin(phase) * center * dot.radius * scale * (1 - .29 * pulse) + 19 * pulse;
          const y = h * .5 - .64 + z * .0785 * scale + dot.elevation;
          pen.beginPath();
          pen.arc(x, y, dot.size * scale * (1 + .66 * pulse), 0, 2 * Math.PI);
          pen.fillStyle = "rgba(255,255,255," + (.67 + .15 * z / center + .08 * pulse) + ")";
          pen.fill();
        }
      }
      if (!motion.matches) frame = requestAnimationFrame(paint);
    }
    const resume = () => {
      cancelAnimationFrame(frame);
      last = 0;
      frame = requestAnimationFrame(paint);
    };
    resume();
    document.addEventListener("visibilitychange", resume);
    motion.addEventListener("change", resume);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", resume);
      motion.removeEventListener("change", resume);
    };
  }, [active]);
  return <canvas aria-hidden="true" ref={canvas} className="codex-orbits" />;
}

type Drag = {
  id: number; start: number; startY: number; button: boolean; moved: boolean; left: boolean; crossed: boolean;
  min: number; max: number; enter: number; span: number; grab: number; nearest: number;
  fraction: number; pull: number; since?: number; timer?: number; ready?: boolean;
};
type Preview = { index: number; fraction: number; pull: number; hold: boolean; ready: boolean };

export function CodexEffortRail({ model, revision, effort, allowed, disabled, accelerated, label, persistentLabel, valueText,
  onChange, onPreview, onToggle }: {
  model: CodexModel; revision: string; effort?: string; allowed: boolean; disabled: boolean; accelerated: boolean;
  label: string; persistentLabel: string; valueText: string; onChange: (effort: string) => void; onToggle: () => void;
  onPreview: (effort?: string, holding?: boolean) => void;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const drag = useRef<Drag>();
  const [preview, setPreview] = useState<Preview>();
  const { efforts } = model;
  const last = efforts.length - 1;
  const selected = effort === "persistent";
  const showButton = selected || allowed;
  const on = preview ? preview.ready : selected;
  const index = preview?.index ?? Math.max(0, efforts.indexOf(effort ?? ""));
  const fraction = preview?.fraction ?? index / Math.max(1, last);
  const update = (g: Drag) => {
    const hold = g.since !== undefined && !g.ready;
    setPreview({ index: g.nearest, fraction: g.fraction, pull: g.pull, hold, ready: !!g.ready });
    onPreview(hold || g.ready ? "persistent" : efforts[g.nearest], hold);
  };
  function release(g: Drag) {
    drag.current = undefined;
    window.clearTimeout(g.timer);
    if (rail.current?.hasPointerCapture(g.id)) rail.current.releasePointerCapture(g.id);
    setPreview(undefined);
    onPreview();
  }
  useLayoutEffect(() => {
    const cancel = () => { if (drag.current) release(drag.current); };
    const key = (event: KeyboardEvent) => {
      if (!drag.current) return;
      if (event.key === "Escape" || event.key === "Tab") cancel();
      if (event.key !== "Tab") { event.preventDefault(); event.stopPropagation(); }
    };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    document.addEventListener("keydown", key, true);
    return () => {
      cancel();
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
      document.removeEventListener("keydown", key, true);
    };
  }, [disabled, model.model, revision, effort, allowed]);
  useEffect(() => {
    const el = rail.current;
    if (!el || disabled) return;
    let previous = 0, amount = 0;
    function wheel(e: WheelEvent) {
      if (e.ctrlKey || drag.current) return;
      e.preventDefault();
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : -e.deltaY;
      if (e.timeStamp - previous > 160 || Math.sign(delta) !== Math.sign(amount)) amount = 0;
      previous = e.timeStamp;
      amount += e.deltaMode ? Math.sign(delta) * 30 : delta;
      if (Math.abs(amount) < 30) return;
      const i = selected ? (amount < 0 ? last : -1) : index + Math.sign(amount);
      amount = 0;
      if (efforts[i]) onChange(efforts[i]);
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [disabled, efforts, index, selected, onChange, last]);

  function scrub(event: PointerEvent) {
    const g = drag.current;
    if (!g || event.pointerId !== g.id) return;
    const dx = event.clientX - g.start;
    if (Math.abs(event.clientY - g.startY) > 40 || event.clientX > g.max + g.span + 40) {
      release(g);
      return;
    }
    if (Math.abs(dx) > 4 || Math.abs(event.clientY - g.startY) > 4) g.moved = true;
    if (g.button && !selected) return;
    if (selected && !g.left) {
      if (dx > -15) return;
      g.left = true;
    }
    const x = event.clientX - g.grab;
    const over = x - g.max;
    g.fraction = clamp((x - g.min) / Math.max(1, g.max - g.min));
    g.nearest = Math.round(g.fraction * last);
    if (over <= 0) g.crossed = true;
    g.pull = allowed && g.crossed ? clamp(over / g.span) : 0;
    if (allowed && g.crossed && over >= g.enter && g.since === undefined) {
      g.since = performance.now();
      g.timer = window.setTimeout(() => {
        if (drag.current !== g || g.since === undefined) return;
        g.ready = true;
        update(g);
      }, HOLD_MS);
    } else if (over < g.enter - 7 && g.since !== undefined) {
      window.clearTimeout(g.timer);
      g.since = undefined;
      g.ready = false;
    }
    update(g);
  }
  function start(event: PointerEvent<HTMLDivElement>) {
    if (disabled || !event.isPrimary || event.button !== 0 || drag.current || !slider.current) return;
    event.preventDefault();
    const fromButton = !!button.current?.contains(event.target as Node);
    const rect = slider.current.getBoundingClientRect();
    const min = rect.left + 13, max = rect.right - 13;
    const end = event.currentTarget.getBoundingClientRect().right - 14;
    const center = min + (max - min) * fraction;
    const grab = fromButton ? event.clientX - end
      : !selected && Math.abs(event.clientX - center) <= 14 ? event.clientX - center : 0;
    drag.current = {
      id: event.pointerId, button: fromButton, start: event.clientX, startY: event.clientY, moved: false, nearest: index,
      min, max, span: Math.max(1, end - max), enter: Math.max(1, end - max - 14), fraction, grab, pull: 0,
      left: !fromButton, crossed: !fromButton,
    };
    (fromButton ? button.current : slider.current)?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    if (!fromButton) scrub(event);
  }
  function finish(event: PointerEvent, cancelled = false) {
    const g = drag.current;
    if (!g || g.id !== event.pointerId) return;
    if (!cancelled) scrub(event);
    if (drag.current !== g) return;
    const accepted = allowed && g.since !== undefined && performance.now() - g.since >= HOLD_MS;
    release(g);
    if (cancelled || disabled) return;
    if (g.button && !g.moved) { onToggle(); return; }
    if (g.button && !g.left) return;
    onChange(accepted ? "persistent" : efforts[g.nearest]);
  }
  return (
    <div className="codex-rail" ref={rail} data-infinity={showButton} data-selected={on}
      data-pull={!!preview?.pull && !preview?.ready} data-hold={preview?.hold} data-drag={!!preview}
      aria-disabled={disabled} style={{ "--pct": fraction, "--pull": preview?.pull ?? 0 } as CSSProperties}
      onPointerDown={start} onPointerMove={scrub} onPointerUp={e => finish(e)}
      onLostPointerCapture={e => finish(e, true)} onPointerCancel={e => finish(e, true)}
      onKeyDown={e => {
        if (disabled || drag.current || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        const back = e.key === "ArrowLeft" || e.key === "ArrowDown";
        if (e.key === "Home" || e.key === "End") {
          onChange(efforts[e.key === "Home" ? 0 : last]);
          slider.current?.focus();
        } else if (selected || e.target === button.current) {
          if (back) {
            slider.current?.focus();
            if (selected) onChange(efforts[last]);
          } else button.current?.focus();
        } else if (index === last && !back && allowed) button.current?.focus();
        else if (efforts[index + (back ? -1 : 1)]) onChange(efforts[index + (back ? -1 : 1)]);
      }}>
      <div role="slider" aria-label={label} aria-valuetext={valueText} aria-valuemin={0}
        aria-valuemax={on ? last + 1 : last} aria-valuenow={on ? last + 1 : index}
        tabIndex={disabled ? -1 : 0} ref={slider} className="codex-range">
        <span className="codex-ribbon" aria-hidden="true">
          <span className="codex-band" />
          <span className="codex-marks">
            {efforts.map((id, i) => <i key={id} data-passed={i < index} />)}
          </span>
        </span>
        <span className="codex-knob" aria-hidden="true" />
      </div>
      <Orbits active={on} accelerated={accelerated} />
      {showButton && <button ref={button} type="button" className="codex-infinity" disabled={disabled}
        aria-label={persistentLabel} title={persistentLabel} aria-pressed={selected}
        onClick={e => { if (!e.detail && !drag.current) onToggle(); }}>
        <InfinityMark /><InfinityMark />
      </button>}
    </div>
  );
}
