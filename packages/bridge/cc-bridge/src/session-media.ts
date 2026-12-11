import {
  createBridgeMediaUploader,
  createMediaDownloader,
} from "./media-hydrator.js";
import { localizeCcMediaInText } from "./cc-media-localize.js";
import { busTokenAccountUid, sharedMediaUploadStore, type MediaUploadStore } from "./media-upload-store.js";

type UploaderOptions = Omit<Parameters<typeof createBridgeMediaUploader>[0], "store"> & {
  store?: MediaUploadStore | null;
};

function durableStore(
  store: MediaUploadStore | null | undefined,
  engine: string,
  token: string,
): { store?: MediaUploadStore } {
  if (store === null) return {};
  const accountUid = busTokenAccountUid(token);
  if (!accountUid) return {};
  if (store) {
    store.bindAccount(accountUid);
    return { store };
  }
  return { store: sharedMediaUploadStore(engine, accountUid) };
}

/** Capture one session binding for the whole attachment operation, including
 * thumbnail/display uploads and every URL in an incoming message. */
export function createSessionMediaClients(
  opts: Omit<UploaderOptions, "fetchImpl"> & {
    sessionId: string;
    networkEnabled: boolean;
    /** Private Cloud transport used by the default single-connection mode. */
    controlFetch: typeof fetch;
    captureFetch: (sessionId?: string) => typeof fetch | undefined;
    /** Only a provisional create-turn with no runtime may use device control. */
    allowUnboundControl?: boolean;
  },
) {
  const rejectFetch: typeof fetch = async () => {
    throw new Error("session_network_media_unavailable");
  };
  const fetchImpl = opts.networkEnabled
    ? ((opts.sessionId || opts.allowUnboundControl
        ? opts.captureFetch(
            opts.allowUnboundControl ? undefined : opts.sessionId,
          )
        : undefined) ?? rejectFetch)
    : opts.controlFetch;
  // Keep the original HTTPS authority. The captured session transport
  // or private control transport owns routing; raw-IP retries must not replace
  // its TLS target or bypass its proxy policy.
  const fallbackIps: string[] = [];
  const download = createMediaDownloader({ fetchImpl, fallbackIps });
  const localCache = new Map<string, string>();
  const uploader = createBridgeMediaUploader({
    bridgeUrl: opts.bridgeUrl,
    token: opts.token,
    engine: opts.engine,
    fetchImpl,
    cache: opts.cache,
    // Upload results survive restarts so stale links are re-signed, not
    // re-uploaded as new objects, scoped to the credential's Cloud account.
    // `null` opts out (tests, one-shot tools); no account uid → no store.
    ...(durableStore(opts.store, opts.engine, opts.token)),
    fallbackIps,
    get e2eEnabled() {
      return opts.e2eEnabled;
    },
    cekProvider: opts.cekProvider,
  });
  return {
    fetchImpl,
    download,
    uploader,
    /** `mediaDir` is the target session's private dir (ccSessionMediaDir). */
    localize: (content: string, mediaDir: string) =>
      localizeCcMediaInText(content, {
        download,
        mediaDir,
        cache: localCache,
        requireDownload: true,
      }),
  };
}
