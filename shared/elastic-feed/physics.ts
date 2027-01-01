export interface ElasticFeedConfig {
  angularFrequency: number;
  dampingRatio: number;
  lagGain: number;
  edgeDecayRatio: number;
  edgeFrequencyRelax: number;
  overscrollGain: number;
  overscrollMaxOffset: number;
  maxScrollVelocity: number;
  speedRefVelocity: number;
  minScrollDelta: number;
  velocityCouple: number;
  maxOffset: number;
  settleOffset: number;
  settleVelocity: number;
  appendOffset: number;
  appendNeighborNudge: number;
}

export const elasticFeedDefaults: Readonly<ElasticFeedConfig> = {
  angularFrequency: 31, dampingRatio: 0.78, lagGain: 0.11, edgeDecayRatio: 0.20,
  edgeFrequencyRelax: 0.28, overscrollGain: 0.45, overscrollMaxOffset: 68,
  maxScrollVelocity: 9500, speedRefVelocity: 2600, minScrollDelta: 1.0, velocityCouple: 0.24, maxOffset: 72,
  settleOffset: 0.08, settleVelocity: 0.8, appendOffset: 10, appendNeighborNudge: 2.8,
};

export interface Spring { offset: number; velocity: number }
export interface ItemBounds { top: number; bottom: number }

/** Exact transition of x'' + 2ζωx' + ω²x = 0, with time in seconds. */
export function stepSpring(offset: number, velocity: number, dt: number, angularFrequency: number, dampingRatio: number): Spring {
  const t = Math.max(0, Math.min(dt, 0.032));
  const w = angularFrequency;
  const decay = w * dampingRatio;
  let cosine: number;
  let sineOverRate: number;
  if (dampingRatio > 1) {
    const root = Math.sqrt((dampingRatio - 1) * (dampingRatio + 1));
    // Evaluate the two decaying modes directly, avoiding overflow in cosh.
    const slow = Math.exp(-w / (dampingRatio + root) * t);
    const fast = Math.exp(-(decay + w * root) * t);
    cosine = (slow + fast) / 2;
    sineOverRate = w === 0 ? t : -slow * Math.expm1(-2 * w * root * t) / (2 * w * root);
  } else {
    const envelope = Math.exp(-decay * t);
    const rate = w * Math.sqrt(1 - dampingRatio * dampingRatio);
    cosine = envelope * Math.cos(rate * t);
    sineOverRate = envelope * (rate === 0 ? t : Math.sin(rate * t) / rate);
  }
  return {
    offset: cosine * offset + sineOverRate * (velocity + decay * offset),
    velocity: cosine * velocity - sineOverRate * (w * w * offset + decay * velocity),
  };
}

/** Apple-style hyperbolic rubber-band curve: progressive resistance from the
 * very first pixel (non-zero curvature at 0, unlike linear-then-wall tanh) and
 * asymptotic yield that never hits a dead brick wall on long pulls. */
export function rubberBandOverscroll(raw: number, gain: number, limit: number): number {
  const scaled = Math.abs(raw) * gain;
  if (scaled === 0 || limit <= 0) return 0;
  return Math.sign(raw) * (scaled * limit) / (limit + scaled);
}

/** 1D coupled mass-spring chain for edge overscroll domino propagation.
 * Only the pulled edge item receives external drive; oil-damped neighbor springs
 * transmit a silky, organically staggered reverse compression wave across every
 * visible bubble, then uncoil smoothly like velvet on release without wobble. */
export function stepDominoChain(
  states: readonly Spring[],
  dt: number,
  edgeIndex: number,
  targetOffset: number | null,
): Spring[] {
  const n = states.length;
  if (!n) return [];
  const t = Math.max(0, Math.min(dt, 0.032));
  if (t === 0) return states.map(s => ({ offset: s.offset, velocity: s.velocity }));
  const pulling = targetOffset !== null && edgeIndex >= 0 && edgeIndex < n;
  const ka = pulling ? 170 : 660;
  const ca = pulling ? 28 : 50;
  const kc = 2400;
  const cc = 62;
  const driveK = 3200;
  const driveC = 115;
  const substeps = Math.max(6, Math.ceil(t / 0.0015));
  const h = t / substeps;
  const x = states.map(s => s.offset);
  const v = states.map(s => s.velocity);
  const a = new Array<number>(n);

  for (let s = 0; s < substeps; s++) {
    for (let i = 0; i < n; i++) {
      let force = -ka * x[i] - ca * v[i];
      if (i > 0) force += kc * (x[i - 1] - x[i]) + cc * (v[i - 1] - v[i]);
      if (i < n - 1) force += kc * (x[i + 1] - x[i]) + cc * (v[i + 1] - v[i]);
      if (pulling && i === edgeIndex) {
        force += driveK * (targetOffset - x[i]) - driveC * v[i];
      }
      a[i] = force;
    }
    for (let i = 0; i < n; i++) {
      v[i] += a[i] * h;
      x[i] += v[i] * h;
    }
  }
  return states.map((_, i) => ({ offset: x[i], velocity: v[i] }));
}

/** Exponential concentration near the active (entering or overscrolled) edge:
 * items entering from off-screen or right at the active edge carry full inertia
 * while items deeper across the viewport decay exponentially and stay calm. */
export function edgeWeight(
  item: ItemBounds,
  activeEdgeY: number,
  viewportHeight: number,
  edgeDecayRatio = elasticFeedDefaults.edgeDecayRatio,
  direction: -1 | 0 | 1 = 0,
): number {
  const center = (item.top + item.bottom) / 2;
  const lambda = Math.max(110, viewportHeight * edgeDecayRatio);
  const distance = direction < 0
    ? Math.max(0, center - activeEdgeY)
    : direction > 0
      ? Math.max(0, activeEdgeY - center)
      : Math.abs(center - activeEdgeY);
  return Math.exp(-distance / lambda);
}

export function scrollImpulse(
  item: ItemBounds,
  activeEdgeY: number,
  viewportHeight: number,
  delta: number,
  gain: number,
  scaleHeight = item.bottom - item.top,
  edgeDecayRatio = elasticFeedDefaults.edgeDecayRatio,
  dt = 1 / 120,
  speedRefVelocity = elasticFeedDefaults.speedRefVelocity,
): number {
  const direction: -1 | 0 | 1 = delta < 0 ? -1 : delta > 0 ? 1 : 0;
  const weight = edgeWeight(item, activeEdgeY, viewportHeight, edgeDecayRatio, direction);
  const heightNorm = Math.max(0, Math.min(1, scaleHeight / Math.max(240, viewportHeight)));
  const frameDt = dt > 0 ? Math.min(dt, 0.032) : 1 / 120;
  const speed = Math.abs(delta) / frameDt;
  // Scale entering impulse by instantaneous scroll speed so fast vs very fast
  // flicks visibly differ instead of integrating to a speed-invariant constant.
  const speedScale = 0.55 + (speed / Math.max(1, speedRefVelocity)) * 0.65;
  return delta * gain * speedScale * weight / (1 + 0.55 * heightNorm);
}

/** Soft-saturate per-frame scroll drive by velocity before applying the spatial
 * gradient so every visible gap expands uniformly even during fast flicks,
 * instead of flattening trailing items against a per-item ceiling. */
export function clampScrollDrive(delta: number, dt: number, maxScrollVelocity: number): number {
  if (delta === 0 || maxScrollVelocity <= 0) return 0;
  const frameDt = dt > 0 ? Math.min(dt, 0.032) : 1 / 120;
  const maxDrive = maxScrollVelocity * frameDt;
  return maxDrive * Math.tanh(delta / maxDrive);
}

/** Bound total spring energy at the impulse, so subsequent free motion can
 * never cross the displacement limit, even at very low damping. */
export function boundedSpring(offset: number, velocity: number, config: ElasticFeedConfig, maxOffset = config.maxOffset): Spring {
  const cap = Math.max(0, Math.min(config.maxOffset, maxOffset));
  const x = Math.max(-cap, Math.min(cap, offset));
  const limit = config.angularFrequency * Math.sqrt(Math.max(0, cap ** 2 - x ** 2));
  return { offset: x, velocity: Math.max(-limit, Math.min(limit, velocity)) };
}

export function injectImpulse(state: Spring, impulse: number, config: ElasticFeedConfig, maxOffset = config.maxOffset): Spring {
  if (impulse === 0 || maxOffset <= 0 || config.maxOffset <= 0) return boundedSpring(state.offset, state.velocity, config);
  const cap = Math.min(config.maxOffset, maxOffset);
  if (Math.abs(state.offset) >= cap && Math.sign(state.offset) === Math.sign(impulse)) {
    return boundedSpring(state.offset, state.velocity, config);
  }
  const bound = Math.min(config.maxOffset, Math.max(cap, Math.abs(state.offset)));
  return boundedSpring(
    state.offset + impulse,
    state.velocity + impulse * config.angularFrequency * config.velocityCouple,
    config,
    bound,
  );
}

/** Project in both directions so neither end of a contiguous run becomes its
 * pivot. Both projections obey the same gap bounds, as does their average. */
export function clampPairwiseOffsets(items: readonly ItemBounds[], offsets: readonly number[]): number[] {
  const forward = offsets.slice();
  const backward = offsets.slice();
  const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
  for (let i = 1; i < items.length; i++) {
    const gap = items[i].top - items[i - 1].bottom;
    const compression = gap <= 1 ? 0 : 0.45 * gap;
    const stretch = gap <= 1 ? 0 : Math.min(44, 1.6 * gap + 14);
    forward[i] = clamp(forward[i], forward[i - 1] - compression, forward[i - 1] + stretch);
  }
  for (let i = items.length - 2; i >= 0; i--) {
    const gap = items[i + 1].top - items[i].bottom;
    const compression = gap <= 1 ? 0 : 0.45 * gap;
    const stretch = gap <= 1 ? 0 : Math.min(44, 1.6 * gap + 14);
    backward[i] = clamp(backward[i], backward[i + 1] - stretch, backward[i + 1] + compression);
  }
  if (!items.length) return [];
  const result = forward.map((v, i) => (v + backward[i]) / 2);
  const mean = offsets.reduce((sum, v) => sum + v, 0) / items.length;
  const projectedMean = result.reduce((sum, v) => sum + v, 0) / items.length;
  if (mean === projectedMean) return result;
  // Restore the common translation without exceeding the incoming extrema.
  const high = Math.max(...result) - projectedMean;
  const low = projectedMean - Math.min(...result);
  const scale = Math.min(1, high > 0 ? (Math.max(...offsets) - mean) / high : 1,
    low > 0 ? (mean - Math.min(...offsets)) / low : 1);
  return result.map(v => mean + (v - projectedMean) * scale);
}

export function computeAppendImpulses(items: readonly ItemBounds[], index: number, config: ElasticFeedConfig): number[] {
  return items.map((item, i) => {
    if (!items[index] || i > index) return 0;
    if (i === index) return config.appendOffset;
    const distance = Math.max(0, items[index].top - item.bottom);
    return -config.appendNeighborNudge * Math.exp(-distance / 100);
  });
}
