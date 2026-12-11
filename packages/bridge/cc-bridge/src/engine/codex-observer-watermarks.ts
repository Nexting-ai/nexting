// Per-thread only. The four counters are incomparable; HTTP never writes watchEnd.
export type WatermarkState = {
  ledgerEpoch: string;
  transcriptEnd: number;
  watchEnd: number;
  httpPrefixEnd: number;
};

function copyState(state: WatermarkState): WatermarkState {
  return {
    ledgerEpoch: state.ledgerEpoch,
    transcriptEnd: state.transcriptEnd,
    watchEnd: state.watchEnd,
    httpPrefixEnd: state.httpPrefixEnd,
  };
}

export function applyHttpPrefix(state: WatermarkState, start: number, end: number): WatermarkState {
  const next = copyState(state);
  if (end < start) return next;
  if (start > next.httpPrefixEnd) return next;
  if (end > next.httpPrefixEnd) next.httpPrefixEnd = end;
  return next;
}

export function applyWatchSeq(state: WatermarkState, seq: number): WatermarkState {
  const next = copyState(state);
  if (seq > next.watchEnd) next.watchEnd = seq;
  return next;
}

export function applyLedgerReset(state: WatermarkState, nextEpoch: string): WatermarkState {
  if (nextEpoch === state.ledgerEpoch) return copyState(state);
  return {
    ledgerEpoch: nextEpoch,
    transcriptEnd: 0,
    watchEnd: 0,
    httpPrefixEnd: 0,
  };
}
