import {
  confinedReadFilePreview as readFilePreview,
  confinedStreamFilePreview as streamFilePreview,
  definedFields,
} from "../../file-preview.js";

type GrokFileSend = (payload: Record<string, unknown>) => void;

type GrokFileStreamState = {
  controller: AbortController;
  pendingAck?: {
    sequence: number;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
};

export type GrokFilePreviewRpcDeps = {
  send: GrokFileSend;
  readFilePreview?: typeof readFilePreview;
  streamFilePreview?: typeof streamFilePreview;
  fileStreamAckTimeoutMs?: number;
};

export async function answerGrokFilePreview(
  msg: Record<string, unknown>,
  send: GrokFileSend,
  read: typeof readFilePreview = readFilePreview,
): Promise<void> {
  const requestId = msg.requestId as string;
  const sessionId =
    typeof msg.sessionId === "string" ? msg.sessionId : undefined;
  const reqPath = typeof msg.path === "string" ? msg.path : undefined;
  const cwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
  const maxBytes = Number(msg.maxBytes);
  const metadataOnly = msg.metadataOnly === true;
  const preview = reqPath
    ? await read({
        path: reqPath,
        cwd,
        maxBytes: Number.isFinite(maxBytes) ? maxBytes : undefined,
        metadataOnly,
      })
    : {
        path: "",
        resolvedPath: "",
        name: "",
        kind: "unsupported" as const,
        mimeType: "application/octet-stream",
        sizeBytes: 0,
        mtimeMs: 0,
        truncated: false,
        error: "missing_path",
      };
  send({
    type: "cc_file_result",
    requestId,
    ...(sessionId ? { sessionId } : {}),
    ...definedFields(preview),
  });
}

export function createGrokFilePreviewRpc(deps: GrokFilePreviewRpcDeps) {
  const fileStreams = new Map<string, GrokFileStreamState>();

  const cancelFileStream = (requestId: string): void => {
    const state = fileStreams.get(requestId);
    if (!state) return;
    state.controller.abort();
    if (state.pendingAck) {
      clearTimeout(state.pendingAck.timer);
      state.pendingAck.reject(
        Object.assign(new Error("cancelled"), { code: "cancelled" }),
      );
    }
    state.pendingAck = undefined;
  };

  const handle = async (msg: Record<string, unknown>): Promise<boolean> => {
    if (msg.type === "cc_read_file") {
      await answerGrokFilePreview(
        msg,
        deps.send,
        deps.readFilePreview ?? readFilePreview,
      );
      return true;
    }
    if (msg.type === "cc_file_stream_start") {
      const requestId =
        typeof msg.requestId === "string" ? msg.requestId : "";
      const sessionId =
        typeof msg.sessionId === "string" ? msg.sessionId : "";
      const reqPath = typeof msg.path === "string" ? msg.path : "";
      const cwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
      const sourceFingerprint =
        typeof msg.sourceFingerprint === "string"
          ? msg.sourceFingerprint
          : "";
      const requestedMaxBytes = Number(msg.maxBytes);
      if (!requestId || !sessionId || !reqPath || !sourceFingerprint) {
        if (requestId) {
          deps.send({
            type: "cc_file_stream_error",
            requestId,
            error: "invalid_request",
          });
        }
        return true;
      }
      if (fileStreams.has(requestId)) {
        deps.send({
          type: "cc_file_stream_error",
          requestId,
          error: "duplicate_request",
        });
        return true;
      }

      const state: GrokFileStreamState = {
        controller: new AbortController(),
      };
      fileStreams.set(requestId, state);
      const run = deps.streamFilePreview ?? streamFilePreview;
      void run({
        path: reqPath,
        cwd,
        sourceFingerprint,
        maxBytes: Number.isFinite(requestedMaxBytes)
          ? requestedMaxBytes
          : undefined,
        signal: state.controller.signal,
        onBegin: (metadata) => {
          deps.send({
            type: "cc_file_stream_begin",
            requestId,
            sessionId,
            ...metadata,
          });
        },
        onChunk: (sequence, content) =>
          new Promise<void>((resolve, reject) => {
            if (state.controller.signal.aborted) {
              reject(
                Object.assign(new Error("cancelled"), { code: "cancelled" }),
              );
              return;
            }
            const timer = setTimeout(
              () => {
                if (state.pendingAck?.sequence !== sequence) return;
                state.pendingAck = undefined;
                reject(
                  Object.assign(new Error("ack_timeout"), {
                    code: "ack_timeout",
                  }),
                );
              },
              Math.max(1, deps.fileStreamAckTimeoutMs ?? 30_000),
            );
            state.pendingAck = { sequence, resolve, reject, timer };
            deps.send({
              type: "cc_file_stream_chunk",
              requestId,
              sessionId,
              sequence,
              contentBase64: content.toString("base64"),
            });
          }),
      })
        .then(
          (result) => {
            if (!state.controller.signal.aborted) {
              deps.send({
                type: "cc_file_stream_end",
                requestId,
                bytesSent: result.bytesSent,
              });
            }
          },
          (error: unknown) => {
            if (state.controller.signal.aborted) return;
            const code =
              error &&
              typeof error === "object" &&
              "code" in error &&
              typeof (error as { code?: unknown }).code === "string"
                ? (error as { code: string }).code
                : "read_failed";
            deps.send({
              type: "cc_file_stream_error",
              requestId,
              error: code,
            });
          },
        )
        .finally(() => {
          if (fileStreams.get(requestId) === state)
            fileStreams.delete(requestId);
        });
      return true;
    }
    if (msg.type === "cc_file_stream_ack") {
      const requestId = String(msg.requestId ?? "");
      const sequence = Number(msg.sequence);
      const state = fileStreams.get(requestId);
      if (state?.pendingAck?.sequence === sequence) {
        const pending = state.pendingAck;
        state.pendingAck = undefined;
        clearTimeout(pending.timer);
        pending.resolve();
      }
      return true;
    }
    if (msg.type === "cc_file_stream_cancel") {
      cancelFileStream(String(msg.requestId ?? ""));
      return true;
    }
    return false;
  };

  return { handle, cancelAll: () => {
    for (const requestId of [...fileStreams.keys()]) {
      cancelFileStream(requestId);
    }
  } };
}
