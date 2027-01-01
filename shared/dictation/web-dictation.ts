/**
 * Voice dictation for browser and renderer surfaces without a native recorder.
 * Records 16 kHz mono Int16 PCM with Web Audio and sends one WAV to the speech
 * service the caller names in `apiBase`:
 *
 * - `POST /api/v1/stt/transcribe?origin=app` returns `{ text }`.
 * - `POST /api/v1/dictation/polish` (optional, longer text) returns `{ text, changed }`.
 * - `POST /api/v1/voice-clips` stores a recording only with explicit history permission.
 */

export const WEB_DICTATION_SAMPLE_RATE = 16_000;
export const WEB_DICTATION_MIN_PCM_BYTES = 16_000; // 0.5 s at 16 kHz mono Int16
export const WEB_DICTATION_MAX_PCM_BYTES = 1_920_000; // 60 s, the longest clip the service accepts
const MAX_TEXT_BYTES = 16_384;
const TRANSCRIBE_TIMEOUT_MS = 20_000;
const POLISH_TIMEOUT_MS = 6_000;
const UPLOAD_TIMEOUT_MS = 60_000;

export type WebDictationPhase = "idle" | "recording" | "finishing" | "failed";
export type WebDictationFailure =
  | "microphoneDenied"
  | "microphoneUnavailable"
  | "network"
  | "signedOut"
  | "recognition"
  | "noSpeech"
  | "quotaUsedUp"
  | "quotaDailyLimit";

export type WebDictationState = {
  phase: WebDictationPhase;
  level: number;
  failure: WebDictationFailure | null;
};

export type WebDictationOptions = {
  /** Origin of the speech service, for example "https://speech.example.test". There is no default. */
  apiBase: string;
  surface?: "mac_global" | "web_chat" | "windows_desktop";
  /** Current account's explicit consent to retain audio and text. Off by default. */
  allowVoiceHistory?: () => boolean;
  getAccessToken: () => Promise<string | null | undefined>;
  onStateChange: (state: WebDictationState) => void;
  onTranscript: (text: string) => void;
  fetchImpl?: typeof fetch;
};

export type WebDictationController = {
  state(): WebDictationState;
  toggle(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  cancel(): void;
  dispose(): void;
};

const IDLE_STATE: WebDictationState = { phase: "idle", level: 0, failure: null };

export function resampleToInt16Mono(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = WEB_DICTATION_SAMPLE_RATE,
): Int16Array {
  if (!input.length || !Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
    return new Int16Array(0);
  }
  if (Math.round(inputSampleRate) === targetSampleRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const clamped = Math.max(-1, Math.min(1, input[i]));
      out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    }
    return out;
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(input.length - 1, left + 1);
    const frac = pos - left;
    const sample = input[left] + (input[right] - input[left]) * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return out;
}

/** Matches MacDictationMicrophone.level(): RMS of Int16 PCM mapped to 0..1. */
export function pcmLevel(samples: Int16Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const normalized = samples[i] / 0x7fff;
    sum += normalized * normalized;
  }
  const rms = Math.sqrt(sum / samples.length);
  return Math.max(0, Math.min(1, rms * 6));
}

export function encodeMonoWav16k(pcmBytes: Uint8Array): Uint8Array {
  const wav = new Uint8Array(44 + pcmBytes.byteLength);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.byteLength, true);
  writeAscii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, WEB_DICTATION_SAMPLE_RATE, true);
  view.setUint32(28, WEB_DICTATION_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, pcmBytes.byteLength, true);
  wav.set(pcmBytes, 44);
  return wav;
}

function concatBytes(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function graphemeCount(text: string): number {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].length;
  }
  return Array.from(text).length;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function classifyMicrophoneError(error: unknown): WebDictationFailure {
  const name = error instanceof Error ? error.name : isRecord(error) && typeof error.name === "string" ? error.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "microphoneDenied";
  }
  return "microphoneUnavailable";
}

export function classifyTranscribeError(status: number, body: unknown): WebDictationFailure {
  if (status === 401 || status === 403) return "signedOut";
  const code = isRecord(body) && typeof body.error === "string" ? body.error : "";
  if (code === "dictation_daily_limit") return "quotaDailyLimit";
  if (code === "stt_usage_limit_reached" || code === "dictation_quota_exhausted" || status === 429) {
    return "quotaUsedUp";
  }
  return "recognition";
}

function randomTakeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `web-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  parentSignal?.throwIfAborted();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  try {
    return await fetchImpl(url, { ...init, redirect: "error", signal: controller.signal });
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

export function insertTextAtTextareaSelection(
  textarea: HTMLTextAreaElement | null,
  currentValue: string,
  insertedText: string,
): { value: string; caret: number } {
  if (!textarea) {
    const joined = !currentValue
      ? insertedText
      : `${currentValue}${/[\s\n]$/.test(currentValue) ? "" : " "}${insertedText}`;
    return { value: joined, caret: joined.length };
  }
  const start = typeof textarea.selectionStart === "number" ? textarea.selectionStart : currentValue.length;
  const end = typeof textarea.selectionEnd === "number" ? textarea.selectionEnd : start;
  const safeStart = Math.max(0, Math.min(currentValue.length, start));
  const safeEnd = Math.max(safeStart, Math.min(currentValue.length, end));
  const next = `${currentValue.slice(0, safeStart)}${insertedText}${currentValue.slice(safeEnd)}`;
  return { value: next, caret: safeStart + insertedText.length };
}

export function createWebDictationController(options: WebDictationOptions): WebDictationController {
  const endpoint = new URL(options.apiBase);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))
      || endpoint.username || endpoint.password || /[?#]/.test(endpoint.href)) {
    throw new TypeError("Dictation requires an HTTPS service or a loopback server");
  }
  const apiBase = endpoint.href.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const surface = options.surface ?? "web_chat";
  function historyAllowed() {
    try { return options.allowVoiceHistory?.() === true; }
    catch { return false; } // An unavailable preference cannot authorize storage.
  }

  let currentState: WebDictationState = { ...IDLE_STATE };
  let disposed = false;
  let dismissTimer: ReturnType<typeof setTimeout> | null = null;
  let activeCapture: {
    id: string;
    token: string;
    recordedAt: string;
    historyAtStart: boolean;
    stream: MediaStream;
    context: AudioContext;
    source: MediaStreamAudioSourceNode;
    processor: ScriptProcessorNode;
    sink: GainNode;
    chunks: Uint8Array[];
    totalBytes: number;
    stopping: boolean;
  } | null = null;
  let inflightAbort: AbortController | null = null;
  let opening: AbortController | null = null;
  const uploads = new Set<AbortController>();
  let levelEmitAt = 0;

  const clearDismiss = () => {
    if (dismissTimer !== null) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
  };

  const emit = (next: WebDictationState) => {
    currentState = next;
    if (!disposed) options.onStateChange(next);
  };

  const fail = (failure: WebDictationFailure) => {
    clearDismiss();
    emit({ phase: "failed", level: 0, failure });
    const ms = failure === "microphoneDenied" || failure === "quotaUsedUp" ? 8_000 : 3_500;
    dismissTimer = setTimeout(() => {
      dismissTimer = null;
      if (!disposed && currentState.phase === "failed") emit({ ...IDLE_STATE });
    }, ms);
  };

  const teardownCapture = () => {
    const capture = activeCapture;
    activeCapture = null;
    if (!capture) return null;
    try { capture.processor.onaudioprocess = null; } catch { /* ignore */ }
    try { capture.source.disconnect(); } catch { /* ignore */ }
    try { capture.processor.disconnect(); } catch { /* ignore */ }
    try { capture.sink.disconnect(); } catch { /* ignore */ }
    for (const track of capture.stream.getTracks()) {
      try { track.stop(); } catch { /* ignore */ }
    }
    void capture.context.close().catch(() => undefined);
    return capture;
  };

  const stop = async (): Promise<void> => {
    opening?.abort();
    opening = null;
    const capture = activeCapture;
    if (!capture || capture.stopping) return;
    capture.stopping = true;
    teardownCapture();

    if (disposed) return;
    if (capture.totalBytes < WEB_DICTATION_MIN_PCM_BYTES) {
      emit({ ...IDLE_STATE });
      return;
    }

    emit({ phase: "finishing", level: 0, failure: null });
    const abort = new AbortController();
    inflightAbort = abort;

    try {
      const token = await options.getAccessToken().catch(() => null);
      if (abort.signal.aborted || disposed) return;
      if (!token || token !== capture.token) {
        fail("signedOut");
        return;
      }

      const pcm = concatBytes(capture.chunks, capture.totalBytes);
      const wav = encodeMonoWav16k(pcm);
      const wavBytes = new Uint8Array(wav.byteLength);
      wavBytes.set(wav);
      const form = new FormData();
      form.set("file", new Blob([wavBytes], { type: "audio/wav" }), "dictation.wav");

      let response: Response;
      try {
        response = await fetchWithTimeout(
          fetchImpl,
          `${apiBase}/api/v1/stt/transcribe?origin=app`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
            body: form,
            credentials: "omit",
          },
          TRANSCRIBE_TIMEOUT_MS,
          abort.signal,
        );
      } catch {
        if (abort.signal.aborted || disposed) return;
        fail("network");
        return;
      }

      if (abort.signal.aborted || disposed) return;
      let parsed: unknown = null;
      try { parsed = await response.json(); } catch { parsed = null; }
      if (abort.signal.aborted || disposed) return;

      if (response.status !== 200) {
        fail(classifyTranscribeError(response.status, parsed));
        return;
      }
      if (!isRecord(parsed) || typeof parsed.text !== "string" || utf8ByteLength(parsed.text) > MAX_TEXT_BYTES) {
        fail("recognition");
        return;
      }

      const raw = parsed.text.trim();
      if (!raw) {
        fail("noSpeech");
        return;
      }

      let finalText = raw;
      if (graphemeCount(raw) >= 20) {
        try {
          const polishResp = await fetchWithTimeout(
            fetchImpl,
            `${apiBase}/api/v1/dictation/polish`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ text: raw, hotwords: [], appCategory: "chat" }),
              credentials: "omit",
            },
            POLISH_TIMEOUT_MS,
            abort.signal,
          );
          if (polishResp.ok) {
            const polishJson = await polishResp.json().catch(() => null);
            if (isRecord(polishJson) && polishJson.changed !== false && typeof polishJson.text === "string") {
              const candidate = polishJson.text.trim();
              const count = graphemeCount(candidate);
              const original = graphemeCount(raw);
              if (
                candidate
                && count <= original * 1.5 + 40
                && count >= original * 0.25
                && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(candidate)
              ) {
                finalText = candidate;
              }
            }
          }
        } catch {
          // Best-effort polish: fall back cleanly to raw transcript.
        }
      }

      if (abort.signal.aborted || disposed) return;
      const currentToken = await options.getAccessToken().catch(() => null);
      if (abort.signal.aborted || disposed) return;
      if (currentToken !== token) {
        fail("signedOut");
        return;
      }
      emit({ ...IDLE_STATE });
      if (abort.signal.aborted || disposed) return;
      options.onTranscript(finalText);

      if (disposed || abort.signal.aborted || !capture.historyAtStart || !historyAllowed()) return;
      // A storage failure must not undo the text that has already been inserted.
      const historyForm = new FormData();
      historyForm.set("id", capture.id);
      historyForm.set("recordedAt", capture.recordedAt);
      historyForm.set("durationMs", String(Math.round(pcm.byteLength / 32)));
      historyForm.set("transcript", raw);
      historyForm.set("mode", "cloud");
      historyForm.set("source", "dictation");
      historyForm.set("surface", surface);
      historyForm.set("file", new Blob([wavBytes], { type: "audio/wav" }), `${capture.id}.wav`);
      uploads.add(abort);
      void fetchWithTimeout(
        fetchImpl,
        `${apiBase}/api/v1/voice-clips`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: historyForm,
          credentials: "omit",
        },
        UPLOAD_TIMEOUT_MS,
        abort.signal,
      ).catch(() => undefined).finally(() => uploads.delete(abort));
    } finally {
      if (inflightAbort === abort) inflightAbort = null;
    }
  };

  const openMicrophone = async (signal: AbortSignal): Promise<void> => {
    const token = await options.getAccessToken().catch(() => null);
    if (signal.aborted) return;
    if (!token) {
      fail("signedOut");
      return;
    }

    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      fail("microphoneUnavailable");
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (firstError) {
      if (signal.aborted) return;
      const classified = classifyMicrophoneError(firstError);
      if (classified === "microphoneDenied") {
        fail("microphoneDenied");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (secondError) {
        if (!signal.aborted) fail(classifyMicrophoneError(secondError));
        return;
      }
    }

    if (signal.aborted) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    const AudioCtx = globalThis.AudioContext
      ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      for (const track of stream.getTracks()) track.stop();
      fail("microphoneUnavailable");
      return;
    }

    let context: AudioContext | undefined;
    try {
      try {
        context = new AudioCtx({ sampleRate: WEB_DICTATION_SAMPLE_RATE });
      } catch {
        context = new AudioCtx();
      }
      if (context.state === "suspended") await context.resume();
      signal.throwIfAborted();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(2048, 1, 1);
      const sink = context.createGain();
      sink.gain.value = 0;

      const capture = {
        id: randomTakeId(),
        token,
        recordedAt: new Date().toISOString(),
        historyAtStart: historyAllowed(),
        stream,
        context,
        source,
        processor,
        sink,
        chunks: [] as Uint8Array[],
        totalBytes: 0,
        stopping: false,
      };
      activeCapture = capture;

      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (activeCapture !== capture || capture.stopping || disposed) return;
        const channel = event.inputBuffer.getChannelData(0);
        const samples = resampleToInt16Mono(channel, capture.context.sampleRate, WEB_DICTATION_SAMPLE_RATE);
        if (!samples.length) return;
        const rawBytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
        const remaining = WEB_DICTATION_MAX_PCM_BYTES - capture.totalBytes;
        if (remaining <= 0) {
          void stop();
          return;
        }
        const clipped = rawBytes.byteLength > remaining ? rawBytes.subarray(0, remaining - (remaining % 2)) : rawBytes;
        const copy = new Uint8Array(clipped.byteLength);
        copy.set(clipped);
        capture.chunks.push(copy);
        capture.totalBytes += copy.byteLength;

        const now = Date.now();
        if (now - levelEmitAt >= 60) {
          levelEmitAt = now;
          emit({ phase: "recording", level: pcmLevel(samples), failure: null });
        }
        if (capture.totalBytes >= WEB_DICTATION_MAX_PCM_BYTES) {
          void stop();
        }
      };

      source.connect(processor);
      processor.connect(sink);
      sink.connect(context.destination);
      emit({ phase: "recording", level: 0, failure: null });
    } catch {
      if (activeCapture?.stream === stream) teardownCapture();
      else {
        for (const track of stream.getTracks()) track.stop();
        void context?.close().catch(() => undefined);
      }
      if (!signal.aborted) fail("microphoneUnavailable");
    }
  };

  const start = async (): Promise<void> => {
    if (disposed || opening || activeCapture || currentState.phase === "finishing") return;
    clearDismiss();
    const request = new AbortController();
    opening = request;
    try { await openMicrophone(request.signal); }
    finally { if (opening === request) opening = null; }
  };

  const cancel = () => {
    clearDismiss();
    opening?.abort();
    opening = null;
    for (const upload of uploads) upload.abort();
    uploads.clear();
    teardownCapture();
    inflightAbort?.abort();
    inflightAbort = null;
    if (!disposed) emit({ ...IDLE_STATE });
  };

  return {
    state: () => currentState,
    async toggle() {
      if (activeCapture || opening) await stop();
      else await start();
    },
    start,
    stop,
    cancel,
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
