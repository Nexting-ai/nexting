import {
  boundedSpring,
  clampPairwiseOffsets,
  clampScrollDrive,
  computeAppendImpulses,
  edgeWeight,
  elasticFeedDefaults,
  injectImpulse,
  rubberBandOverscroll,
  scrollImpulse,
  stepDominoChain,
  stepSpring,
  type ElasticFeedConfig,
  type ItemBounds,
  type Spring,
} from "./physics";

interface MeasuredItem extends ItemBounds {
  el: HTMLElement;
  height: number;
}
interface Options {
  scroller: HTMLElement;
  content: HTMLElement;
  itemSelector: string;
  enabled?: boolean;
  config?: Partial<ElasticFeedConfig>;
}

type NativeWheelEvent = WheelEvent & { momentum?: boolean };

const MOMENTUM_QUIET_MS = 110;
const OVERSCROLL_IDLE_MS = 38;
const OVERSCROLL_RATE_TAU = 0.028;
const OVERSCROLL_RELEASE_MS = 26;
const OVERSCROLL_RELEASE_RATIO = 0.8;
const OVERSCROLL_MIN_SPEED = 90;
const OVERSCROLL_MIN_START_DY = 1.5;
const OVERSCROLL_REENGAGE_RATIO = 1.45;
const OVERSCROLL_REENGAGE_MIN_SPEED = 320;
const OVERSCROLL_REENGAGE_MIN_DY = 6;
const OVERSCROLL_RAW_GUARD = 20000;
const PRE_ENTRY_BUFFER_PX = 420;

function isConsumedByNestedScroller(
  target: EventTarget | null,
  scroller: HTMLElement,
  dy: number,
): boolean {
  if (!target || typeof (target as Node).nodeType !== "number") return false;
  let el: Element | null =
    (target as Node).nodeType === 1 ? (target as Element) : (target as Node).parentElement;
  const getStyle = scroller.ownerDocument?.defaultView?.getComputedStyle;
  if (typeof getStyle !== "function") return false;
  while (el && el !== scroller) {
    const style = getStyle(el);
    const overflowY = style.overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
      if (el.scrollHeight > el.clientHeight + 1) {
        const overscrollY =
          style.overscrollBehaviorY || style.overscrollBehavior?.trim().split(/\s+/).at(-1) || "";
        if (overscrollY === "contain" || overscrollY === "none") return true;
        const maxTop = el.scrollHeight - el.clientHeight;
        if ((dy < 0 && el.scrollTop > 0.5) || (dy > 0 && el.scrollTop < maxTop - 1)) return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

export function createElasticFeedController({
  scroller,
  content,
  itemSelector,
  enabled = true,
  config: overrides,
}: Options) {
  const config = { ...elasticFeedDefaults, ...overrides };
  const win = scroller.ownerDocument.defaultView!;
  const motion = win.matchMedia?.("(prefers-reduced-motion: reduce)");
  const springs = new Map<HTMLElement, Spring>();
  // Only actual compositor writes count when reconstructing resting geometry.
  const painted = new Map<Element, number>();
  let items: MeasuredItem[] = [];
  let dirty = true;
  let maxScroll = 0;
  let lastScrollTop = scroller.scrollTop;
  let lastFrame = 0;
  let frame = 0;
  let skipUntil = 0;
  let wheelDelta = 0;
  let interruptedJump = false;
  let pressed: number | null = null;
  let append: HTMLElement | null = null;
  let destroyed = false;

  // Distinguish direct trackpad touch from post-flick / post-lift macOS momentum
  // wheel streams. Chromium 156 / Electron 45 exposes hardware `WheelEvent.momentum`
  // directly (0ms lift-off release); browsers without it fall back to rate decay.
  let hasNativeMomentum = false;
  let lastScrollMoveTime = -Infinity;
  let lastScrollDir: -1 | 0 | 1 = 0;
  let lastWheelTime = -Infinity;
  let lastWheelDir = 0;
  let edgeMomentumBlock = false;
  let overscrollRaw = 0;
  let overscrollEdge: "top" | "bottom" | null = null;
  let overscrollMode = false;
  let lastOverscrollWheelTime = -Infinity;
  let overscrollIntegral = 0;
  let overscrollWindow = 0;
  let overscrollPeakRate = 0;
  let overscrollFallingMs = 0;
  let overscrollReleasing = false;
  let overscrollReleaseFloor = Infinity;
  let overscrollReleaseMinDy = Infinity;

  const available = () =>
    enabled && !destroyed && !motion?.matches && typeof win.requestAnimationFrame === "function";
  const getOffset = (el: Element | null) => (el ? (painted.get(el) ?? 0) : 0);

  function clear(el: HTMLElement) {
    if (painted.delete(el)) el.style.transform = "";
    springs.delete(el);
  }

  function resetOverscroll() {
    overscrollRaw = 0;
    overscrollEdge = null;
    lastOverscrollWheelTime = -Infinity;
    overscrollIntegral = 0;
    overscrollWindow = 0;
    overscrollPeakRate = 0;
    overscrollFallingMs = 0;
  }

  function clearOverscrollRelease() {
    overscrollReleasing = false;
    overscrollReleaseFloor = Infinity;
    overscrollReleaseMinDy = Infinity;
  }

  function reset() {
    if (frame) win.cancelAnimationFrame(frame);
    frame = lastFrame = wheelDelta = 0;
    append = null;
    interruptedJump = false;
    edgeMomentumBlock = false;
    overscrollMode = false;
    lastScrollDir = 0;
    lastScrollMoveTime = -Infinity;
    clearOverscrollRelease();
    resetOverscroll();
    for (const el of springs.keys()) clear(el);
    lastScrollTop = scroller.scrollTop;
  }

  function schedule() {
    if (available() && !frame) frame = win.requestAnimationFrame(tick);
  }

  function invalidateGeometry() {
    dirty = true;
    if (springs.size || overscrollRaw !== 0) schedule();
  }

  function visibleItems(top: number, height: number) {
    let left = 0;
    let right = items.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (items[mid].bottom < top - PRE_ENTRY_BUFFER_PX) left = mid + 1;
      else right = mid;
    }
    let end = left;
    while (end < items.length && items[end].top <= top + height + PRE_ENTRY_BUFFER_PX) end++;
    return items.slice(left, end);
  }

  function tick(now: number) {
    frame = 0;
    const top = scroller.scrollTop;
    const height = scroller.clientHeight;
    let delta = pressed === null && now >= skipUntil ? top - lastScrollTop : 0;
    if (interruptedJump) {
      // Chromium can scroll on the compositor before delivering passive wheel.
      // Admit only the wheel's share if it arrived in the same frame as a jump.
      delta =
        Math.sign(delta) === Math.sign(wheelDelta)
          ? Math.sign(delta) * Math.min(Math.abs(delta), Math.abs(wheelDelta))
          : 0;
      interruptedJump = false;
    }
    const rawMoved = Math.abs(delta) >= 0.5;
    if (rawMoved) {
      lastScrollMoveTime = now;
      edgeMomentumBlock = false;
      overscrollMode = false;
      clearOverscrollRelease();
      resetOverscroll();
    }
    if (Math.abs(delta) < config.minScrollDelta) delta = 0;
    lastScrollTop = top;

    if (dirty) {
      const origin = scroller.getBoundingClientRect().top + scroller.clientTop - top;
      items = Array.from(content.querySelectorAll<HTMLElement>(itemSelector), (el) => {
        const rect = el.getBoundingClientRect();
        const y = rect.top - origin - getOffset(el);
        return { el, top: y, height: rect.height, bottom: y + rect.height };
      })
        .filter((item) => item.height > 0)
        .sort((a, b) => a.top - b.top);
      maxScroll = Math.max(0, scroller.scrollHeight - height);
      dirty = false;
    }

    const dt = lastFrame ? Math.min((now - lastFrame) / 1000, 0.032) : 0;
    const frameDt = dt || 1 / 120;
    if (delta !== 0) lastScrollDir = delta < 0 ? -1 : 1;
    const atTop = top <= 0.5;
    const atBottom = top >= maxScroll - 1;
    const pushingTop = atTop && wheelDelta < 0;
    const pushingBottom = atBottom && wheelDelta > 0;
    const unwindingOverscroll =
      !rawMoved &&
      overscrollRaw !== 0 &&
      ((overscrollEdge === "bottom" && wheelDelta < 0) ||
        (overscrollEdge === "top" && wheelDelta > 0));

    if (!hasNativeMomentum && overscrollWindow > 0) {
      const rateDecay = Math.exp(-frameDt / OVERSCROLL_RATE_TAU);
      overscrollIntegral *= rateDecay;
      overscrollWindow = overscrollWindow * rateDecay + frameDt;
    }

    if (
      !rawMoved &&
      (pushingTop || pushingBottom || unwindingOverscroll) &&
      pressed === null &&
      now >= skipUntil
    ) {
      if (hasNativeMomentum) {
        // Hardware WheelEvent.momentum === false guarantees physical finger
        // contact — store raw trackpad travel directly (no brick-wall rawCap)
        // so Apple's hyperbolic rubber-band yields smoothly at every pull depth
        // and reverses 1:1 if fingers slide back without lifting.
        if (unwindingOverscroll) {
          const next = overscrollRaw - wheelDelta;
          if (Math.sign(next) !== Math.sign(overscrollRaw) || Math.abs(next) < 0.2)
            resetOverscroll();
          else {
            overscrollRaw = next;
            lastOverscrollWheelTime = now;
          }
        } else {
          const edge = pushingTop ? "top" : "bottom";
          if (overscrollEdge && overscrollEdge !== edge) resetOverscroll();
          overscrollEdge = edge;
          overscrollRaw = Math.max(
            -OVERSCROLL_RAW_GUARD,
            Math.min(OVERSCROLL_RAW_GUARD, overscrollRaw - wheelDelta),
          );
          lastOverscrollWheelTime = now;
        }
      } else {
        // Fallback for browsers without WheelEvent.momentum (e.g. Safari):
        // block post-impact edge momentum and detect decaying release tails.
        if (now - lastScrollMoveTime < MOMENTUM_QUIET_MS) edgeMomentumBlock = true;
        if (
          !edgeMomentumBlock &&
          !overscrollReleasing &&
          (overscrollRaw !== 0 || Math.abs(wheelDelta) >= OVERSCROLL_MIN_START_DY)
        ) {
          const edge = pushingTop ? "top" : "bottom";
          if (overscrollEdge && overscrollEdge !== edge) resetOverscroll();
          if (overscrollWindow === 0) overscrollWindow = 1 / 60;
          overscrollIntegral += Math.abs(wheelDelta);
          const overscrollRate = overscrollIntegral / overscrollWindow;
          lastOverscrollWheelTime = now;
          if (overscrollRate >= overscrollPeakRate) {
            overscrollPeakRate = overscrollRate;
            overscrollFallingMs = 0;
          } else {
            overscrollFallingMs += frameDt * 1000;
          }
          const isDecayingTail =
            overscrollFallingMs >= OVERSCROLL_RELEASE_MS &&
            (overscrollRate < overscrollPeakRate * OVERSCROLL_RELEASE_RATIO ||
              overscrollRate < OVERSCROLL_MIN_SPEED);
          if (isDecayingTail) {
            overscrollReleasing = true;
            overscrollReleaseFloor = overscrollRate;
            overscrollReleaseMinDy = Math.abs(wheelDelta);
            resetOverscroll();
          } else {
            overscrollEdge = edge;
            overscrollRaw = Math.max(
              -OVERSCROLL_RAW_GUARD,
              Math.min(OVERSCROLL_RAW_GUARD, overscrollRaw - wheelDelta),
            );
          }
        }
      }
    } else if (!rawMoved && overscrollRaw !== 0) {
      if (!hasNativeMomentum) {
        const overscrollRate = overscrollWindow > 0 ? overscrollIntegral / overscrollWindow : 0;
        if (overscrollRate < overscrollPeakRate) overscrollFallingMs += frameDt * 1000;
      }
      if (now - lastOverscrollWheelTime > OVERSCROLL_IDLE_MS) {
        // Fingers stopped moving without momentum — release cleanly to rest.
        resetOverscroll();
      }
    }

    wheelDelta = 0;
    const hasOverscroll = overscrollRaw !== 0 && overscrollEdge !== null;
    if (hasOverscroll) overscrollMode = true;
    else if (!springs.size) overscrollMode = false;
    if (!delta && !hasOverscroll && !append && !springs.size) return;

    const visible = visibleItems(top, height);
    const inView = visible.filter((item) => item.bottom > top && item.top < top + height);
    const firstVisible = inView[0] ?? visible[0];
    const lastVisible = inView[inView.length - 1] ?? visible[visible.length - 1];
    const topEdgeY = firstVisible ? Math.max(top, firstVisible.top) : top;
    const bottomEdgeY = lastVisible ? Math.min(top + height, lastVisible.bottom) : top + height;

    // Entering edge gets the sharpest rush-in inertia during active scroll and
    // keeps that anchor during braking when delta drops to 0.
    const scrollDir: -1 | 0 | 1 = hasOverscroll
      ? 0
      : delta < 0
        ? -1
        : delta > 0
          ? 1
          : lastScrollDir;
    const activeEdgeY = hasOverscroll
      ? overscrollEdge === "top"
        ? topEdgeY
        : bottomEdgeY
      : scrollDir < 0
        ? topEdgeY
        : bottomEdgeY;
    const viewportMeanHeight = inView.length
      ? inView.reduce((sum, item) => sum + item.height, 0) / inView.length
      : visible.length
        ? visible.reduce((sum, item) => sum + item.height, 0) / visible.length
        : 0;
    const effectiveDelta = delta ? clampScrollDrive(delta, dt, config.maxScrollVelocity) : 0;
    const overscrollTarget = hasOverscroll
      ? rubberBandOverscroll(overscrollRaw, config.overscrollGain, config.overscrollMaxOffset)
      : null;

    const appendIndex = append ? visible.findIndex((item) => item.el === append) : -1;
    const nudges = appendIndex >= 0 ? computeAppendImpulses(visible, appendIndex, config) : null;
    append = null;

    let states: Spring[];
    if (overscrollMode && !effectiveDelta && !nudges) {
      // Coupled 1D domino mass-spring chain: only the pulled edge bubble receives
      // external drive, and neighbor springs transmit a cascading reverse squeeze
      // across every visible bubble on screen, uncoiling immediately on release.
      const edgeIndex = !hasOverscroll ? -1 : overscrollEdge === "top" ? 0 : visible.length - 1;
      const priorStates = visible.map((item) => springs.get(item.el) ?? { offset: 0, velocity: 0 });
      const chainDt = hasOverscroll ? frameDt : dt;
      states = stepDominoChain(priorStates, chainDt, edgeIndex, overscrollTarget).map((state) =>
        !hasOverscroll &&
        Math.abs(state.offset) < config.settleOffset &&
        Math.abs(state.velocity) < config.settleVelocity
          ? { offset: 0, velocity: 0 }
          : state,
      );
    } else {
      states = visible.map((item, i) => {
        const prior = springs.get(item.el);
        const ew = edgeWeight(item, activeEdgeY, height, config.edgeDecayRatio, scrollDir);
        const freq = config.angularFrequency * (1 - config.edgeFrequencyRelax * ew);
        let state: Spring = prior
          ? stepSpring(prior.offset, prior.velocity, dt, freq, config.dampingRatio)
          : { offset: 0, velocity: 0 };
        if (effectiveDelta) {
          const itemCap = config.maxOffset * (0.12 + 0.88 * ew);
          state = injectImpulse(
            state,
            scrollImpulse(
              item,
              activeEdgeY,
              height,
              effectiveDelta,
              config.lagGain,
              viewportMeanHeight,
              config.edgeDecayRatio,
              frameDt,
              config.speedRefVelocity,
            ),
            config,
            itemCap,
          );
        }
        if (nudges) state = boundedSpring(state.offset + nudges[i], state.velocity, config);
        if (
          Math.abs(state.offset) < config.settleOffset &&
          Math.abs(state.velocity) < config.settleVelocity
        ) {
          return { offset: 0, velocity: 0 };
        }
        return state;
      });
    }

    const offsets = clampPairwiseOffsets(
      visible,
      states.map((state) => state.offset),
    );
    const inWindow = new Set(visible.map((item) => item.el));
    for (const el of springs.keys()) if (!inWindow.has(el)) clear(el);
    visible.forEach(({ el }, i) => {
      const state = boundedSpring(offsets[i], states[i].velocity, config);
      if (
        !hasOverscroll &&
        Math.abs(state.offset) < config.settleOffset &&
        Math.abs(state.velocity) < config.settleVelocity
      ) {
        clear(el);
        return;
      }
      springs.set(el, state);
      const rounded = Math.round(state.offset * 20) / 20;
      if (rounded !== getOffset(el)) {
        el.style.transform = rounded ? `translate3d(0, ${rounded}px, 0)` : "";
        if (rounded) painted.set(el, rounded);
        else painted.delete(el);
      }
    });
    if (!springs.size && !hasOverscroll) overscrollMode = false;
    lastFrame = springs.size || hasOverscroll ? now : 0;
    if (springs.size || hasOverscroll) schedule();
  }

  function suppressNextScroll(durationMs = 90) {
    skipUntil = win.performance.now() + durationMs;
    wheelDelta = 0;
    clearOverscrollRelease();
    resetOverscroll();
    lastScrollTop = scroller.scrollTop;
  }

  function wheel(event: NativeWheelEvent) {
    if (!available() || pressed !== null || event.ctrlKey) return;
    const nativeMomentum = typeof event.momentum === "boolean" ? event.momentum : null;
    if (nativeMomentum !== null) {
      hasNativeMomentum = true;
      if (nativeMomentum) {
        // Hardware macOS NSEvent.momentumPhase signal: fingers lifted off the
        // trackpad. Release overscroll immediately (0ms delay) and ignore all
        // post-lift / post-impact momentum events for edge overscroll.
        wheelDelta = 0;
        if (overscrollRaw !== 0) {
          resetOverscroll();
          schedule();
        }
        return;
      }
    }
    const now = win.performance.now();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1;
    const dx = (event.deltaX ?? 0) * unit;
    const dy = event.deltaY * unit;
    if (dy === 0) return;
    if (
      overscrollRaw === 0 &&
      (Math.abs(dx) > Math.abs(dy) || isConsumedByNestedScroller(event.target, scroller, dy))
    ) {
      return;
    }
    const dir = Math.sign(dy);
    const dtWheel = now - lastWheelTime;
    // Clear fallback momentum locks once wheel events go quiet or reverse.
    if (!hasNativeMomentum && (dtWheel >= MOMENTUM_QUIET_MS || dir !== lastWheelDir)) {
      edgeMomentumBlock = false;
      clearOverscrollRelease();
    }
    lastWheelTime = now;
    lastWheelDir = dir;

    if (skipUntil > now) {
      interruptedJump = true;
      skipUntil = 0;
      wheelDelta += dy;
      schedule();
      return;
    }
    const top = scroller.scrollTop;
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const atEdge = (dy < 0 && top <= 0.5) || (dy > 0 && top >= maxTop - 1);
    const unwinding =
      overscrollRaw !== 0 &&
      ((overscrollEdge === "bottom" && dy < 0) || (overscrollEdge === "top" && dy > 0));
    if (atEdge || unwinding) {
      if (hasNativeMomentum) {
        wheelDelta += dy;
        schedule();
        return;
      }
      if (now - lastScrollMoveTime < MOMENTUM_QUIET_MS) edgeMomentumBlock = true;
      if (overscrollReleasing) {
        const absDy = Math.abs(dy);
        const speed = absDy / Math.max(dtWheel / 1000, 1 / 120);
        if (
          absDy >= OVERSCROLL_REENGAGE_MIN_DY &&
          absDy > overscrollReleaseMinDy * OVERSCROLL_REENGAGE_RATIO &&
          speed >
            Math.max(
              OVERSCROLL_REENGAGE_MIN_SPEED,
              overscrollReleaseFloor * OVERSCROLL_REENGAGE_RATIO,
            )
        ) {
          clearOverscrollRelease();
        } else {
          overscrollReleaseFloor = Math.min(overscrollReleaseFloor, speed);
          overscrollReleaseMinDy = Math.min(overscrollReleaseMinDy, absDy);
        }
      }
      if (!edgeMomentumBlock && !overscrollReleasing) {
        wheelDelta += dy;
        schedule();
      }
    }
  }

  const listeners = new win.AbortController();
  const passive = { passive: true, signal: listeners.signal };
  // Non-passive wheel keeps Chromium's BeginMainFrame / rAF synced 1:1 with
  // macOS trackpad scrolling instead of dropping to 100ms (10fps) under
  // kCompositorGesture main-frame throttling; wheel() never calls preventDefault().
  scroller.addEventListener("wheel", wheel, { passive: false, signal: listeners.signal });
  scroller.addEventListener("scroll", schedule, passive);
  content.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button === 0 && event.isPrimary !== false) {
        pressed = event.pointerId;
        append = null;
        wheelDelta = 0;
        clearOverscrollRelease();
        resetOverscroll();
      }
    },
    passive,
  );
  const release = (event: PointerEvent) => {
    if (pressed === event.pointerId) {
      pressed = null;
      lastScrollTop = scroller.scrollTop;
    }
  };
  win.addEventListener("pointerup", release, passive);
  win.addEventListener("pointercancel", release, passive);
  win.addEventListener(
    "blur",
    () => {
      pressed = null;
      reset();
    },
    passive,
  );
  const onMotionChange = () => {
    reset();
  };
  motion?.addEventListener("change", onMotionChange);
  const resize = win.ResizeObserver && new win.ResizeObserver(invalidateGeometry);
  resize?.observe(scroller);
  resize?.observe(content);
  const mutations = new win.MutationObserver(invalidateGeometry);
  mutations.observe(content, { childList: true });

  return {
    setEnabled(value: boolean) {
      enabled = value;
      reset();
    },
    suppressNextScroll,
    reset,
    getOffset,
    invalidateGeometry,
    nudgeOnAppend(el: HTMLElement | null) {
      if (!el || !available() || pressed !== null) return;
      append = el;
      invalidateGeometry();
      schedule();
    },
    destroy() {
      destroyed = true;
      reset();
      listeners.abort();
      resize?.disconnect();
      mutations.disconnect();
      motion?.removeEventListener("change", onMotionChange);
      items = [];
    },
  };
}

export type ElasticFeedController = ReturnType<typeof createElasticFeedController>;
