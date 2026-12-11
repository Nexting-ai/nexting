import { randomBytes } from "node:crypto";
import {
  GenerationManifestStore,
  digestCommittedPrefix,
  inspectCompleteSubagentFile,
  inspectSubagentFileMetadata,
  sameSubagentSourceMetadata,
  type CompleteSubagentFile,
  type GenerationManifest,
  type SubagentSourceMetadata,
} from "./cc-subagent-manifest.js";
import {
  createCCSubagentEntryProjector,
  initialSubagentPage,
  mergeCCSubagentEntries,
  olderSubagentPage,
  projectCCSubagentEntries,
  type CCSubagentEntry,
  type CCSubagentEntryProjector,
} from "./cc-subagent-window.js";
import {
  CCSubagentEntryAuthorityStore,
  projectCCSubagentEntryAuthorities,
  verifyCCSubagentWorkspaceAuthority,
  type CCSubagentEntryAuthority,
} from "./cc-subagent-entry-authority.js";
import type {
  ChildWorkspaceAuthorityState,
  ChildWorkspaceRootIdentity,
} from "./cc-subagent-registry.js";
import { parseTranscript } from "./transcript.js";
import {
  createTranscriptFileWatcher,
  type TranscriptFileWatcher,
} from "./transcript-watcher.js";
import type { TranscriptEntry } from "./types.js";

export type CCSubagentWatcherEvent = {
  kind: "reset" | "append" | "page";
  childHandle: string;
  resetEpoch: number;
  generation: string;
  revision: number;
  authoritativeReset: boolean;
  startIndex: number;
  total: number;
  entries: CCSubagentEntry[];
};

export type CCSubagentTranscriptRequest = {
  knownResetEpoch?: number;
  knownGeneration?: string;
  olderBeforeIndex?: number;
};

export type CCSubagentWatcher = {
  start(): Promise<void>;
  poke(): Promise<void>;
  stop(): void;
  currentManifest(): GenerationManifest;
  entryAuthority(input: {
    generation: string;
    absoluteIndex: number;
    entryIdentity: string;
  }): CCSubagentEntryAuthority | null;
  requestTranscript(request: CCSubagentTranscriptRequest): CCSubagentWatcherEvent;
};

export type CreateCCSubagentWatcherOptions = {
  childHandle: string;
  file: string;
  manifestPath: string;
  parserRevision: number;
  parse?: (lines: string[]) => TranscriptEntry[];
  createEntryProjector?: () => CCSubagentEntryProjector;
  yieldToEventLoop?: () => Promise<void>;
  emit: (event: CCSubagentWatcherEvent) => boolean;
  onError?: (error: Error) => void;
  randomGeneration?: () => string;
  manifestStore?: GenerationManifestStore;
  authorityStore?: CCSubagentEntryAuthorityStore;
  workspaceAuthority?: string;
  workspaceRootIdentity?: ChildWorkspaceRootIdentity;
  workspaceAuthorityState?: ChildWorkspaceAuthorityState;
  afterManifestCommit?: (manifest: GenerationManifest) => void;
  createFileWatcher?: typeof createTranscriptFileWatcher;
  backstopMs?: number;
};

export class SubagentGenerationConflictError extends Error {
  constructor() {
    super("same_epoch_different_generation");
    this.name = "SubagentGenerationConflictError";
  }
}

function workspaceRemovedError(): Error & { code: "workspace_removed" } {
  return Object.assign(new Error("workspace_removed"), {
    code: "workspace_removed" as const,
  });
}

function completeLines(snapshot: CompleteSubagentFile): string[] {
  return completeLinesAfter(snapshot, 0);
}

function completeLinesAfter(
  snapshot: CompleteSubagentFile,
  byteOffset: number,
): string[] {
  if (snapshot.completeByteLength === byteOffset) return [];
  return snapshot.completeBytes
    .subarray(byteOffset, snapshot.completeByteLength - 1)
    .toString("utf8")
    .split("\n");
}

function manifestFor(input: {
  snapshot: CompleteSubagentFile;
  resetEpoch: number;
  generation: string;
  parserRevision: number;
  revision: number;
}): GenerationManifest {
  return {
    resetEpoch: input.resetEpoch,
    generation: input.generation,
    parserRevision: input.parserRevision,
    completeByteLength: input.snapshot.completeByteLength,
    completePrefixDigest: input.snapshot.completePrefixDigest,
    completeLineBoundary: input.snapshot.completeLineBoundary,
    revision: input.revision,
    sourceFileIdentity: input.snapshot.sourceFileIdentity,
  };
}

function hasByteContinuity(
  previous: GenerationManifest,
  snapshot: CompleteSubagentFile,
  parserRevision: number,
): boolean {
  return (
    previous.parserRevision === parserRevision &&
    previous.sourceFileIdentity === snapshot.sourceFileIdentity &&
    snapshot.completeByteLength >= previous.completeByteLength &&
    previous.completeLineBoundary === previous.completeByteLength &&
    digestCommittedPrefix(snapshot, previous.completeByteLength) ===
      previous.completePrefixDigest
  );
}

function defaultGeneration(): string {
  return randomBytes(24).toString("base64url");
}

const CHILD_PARSE_YIELD_BYTES = 256 * 1024;

function defaultYieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export function createCCSubagentWatcher(
  options: CreateCCSubagentWatcherOptions,
): CCSubagentWatcher {
  if (!Number.isSafeInteger(options.parserRevision) || options.parserRevision < 0) {
    throw new Error("parserRevision must be a nonnegative safe integer");
  }
  const parse = options.parse ?? parseTranscript;
  const statefulProjection = parse === parseTranscript;
  const createEntryProjector =
    options.createEntryProjector ?? createCCSubagentEntryProjector;
  const yieldToEventLoop = options.yieldToEventLoop ?? defaultYieldToEventLoop;
  const store =
    options.manifestStore ??
    new GenerationManifestStore({ manifestPath: options.manifestPath });
  const authorityPath = options.manifestPath.endsWith(".json")
    ? `${options.manifestPath.slice(0, -5)}.authority.json`
    : `${options.manifestPath}.authority.json`;
  const authorityStore = options.authorityStore ??
    new CCSubagentEntryAuthorityStore(authorityPath);
  const randomGeneration = options.randomGeneration ?? defaultGeneration;
  let current: GenerationManifest | null = null;
  let entries: CCSubagentEntry[] = [];
  let normalizedLines: string[] = [];
  let entryProjector: CCSubagentEntryProjector | null = null;
  let started = false;
  let busy = false;
  // Settles when the in-flight start/reconcile finishes (null while idle).
  let idle: Promise<void> | null = null;
  let releaseIdle: () => void = () => {};
  let queuedPoke: Promise<void> | null = null;
  const enterBusy = (): void => {
    busy = true;
    idle = new Promise<void>((resolve) => {
      releaseIdle = resolve;
    });
  };
  const leaveBusy = (): void => {
    busy = false;
    idle = null;
    releaseIdle();
  };
  let pendingDelivery: CCSubagentWatcherEvent | null = null;
  let fileWatcher: TranscriptFileWatcher | null = null;
  let lastSourceMetadata: SubagentSourceMetadata | null = null;
  let lifecycleEpoch = 0;

  const assertPersistedWorkspace = (): void => {
    if (options.workspaceAuthorityState === "declared_unavailable") return;
    if (!options.workspaceAuthority && !options.workspaceRootIdentity) return;
    if (!options.workspaceAuthority || !options.workspaceRootIdentity) {
      throw workspaceRemovedError();
    }
    const verified = verifyCCSubagentWorkspaceAuthority(
      options.workspaceAuthority,
      {
        root: options.workspaceAuthority,
        ...options.workspaceRootIdentity,
      },
    );
    if (!verified) throw workspaceRemovedError();
  };

  const nextGeneration = (previous?: string): string => {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = randomGeneration();
      if (
        typeof candidate === "string" &&
        candidate.length > 0 &&
        candidate.length <= 128 &&
        candidate !== previous
      ) {
        return candidate;
      }
    }
    throw new Error("failed to create a unique subagent generation");
  };

  const eventFor = (
    kind: CCSubagentWatcherEvent["kind"],
    manifest: GenerationManifest,
    pageEntries: CCSubagentEntry[],
    startIndex: number,
    total: number,
    authoritativeReset: boolean,
  ): CCSubagentWatcherEvent => ({
    kind,
    childHandle: options.childHandle,
    resetEpoch: manifest.resetEpoch,
    generation: manifest.generation,
    revision: manifest.revision,
    authoritativeReset,
    startIndex,
    total,
    entries: pageEntries.map((entry) => ({ ...entry })),
  });

  const resetEvent = (
    manifest: GenerationManifest,
    projected: readonly CCSubagentEntry[],
  ): CCSubagentWatcherEvent => {
    const page = initialSubagentPage(projected);
    return eventFor(
      "reset",
      manifest,
      page.entries,
      page.startIndex,
      page.total,
      true,
    );
  };

  const cloneEvent = (
    event: CCSubagentWatcherEvent,
  ): CCSubagentWatcherEvent => ({
    ...event,
    entries: event.entries.map((entry) => ({ ...entry })),
  });

  const deliverPending = (): boolean => {
    if (!pendingDelivery) return true;
    if (!options.emit(cloneEvent(pendingDelivery))) return false;
    pendingDelivery = null;
    return true;
  };

  const publish = (event: CCSubagentWatcherEvent): boolean => {
    if (pendingDelivery) {
      throw new Error("subagent watcher delivery ordering is invalid");
    }
    pendingDelivery = event;
    return deliverPending();
  };

  const publishReset = (
    manifest: GenerationManifest,
    projected: readonly CCSubagentEntry[],
  ): boolean => publish(resetEvent(manifest, projected));

  const commit = async (
    manifest: GenerationManifest,
    projected: readonly CCSubagentEntry[],
  ): Promise<void> => {
    const derived = projectCCSubagentEntryAuthorities({
      childHandle: options.childHandle,
      generation: manifest.generation,
      entries: projected,
      ...(options.workspaceAuthority
        ? { workspaceAuthority: options.workspaceAuthority }
        : {}),
      ...(options.workspaceRootIdentity
        ? { workspaceRootIdentity: options.workspaceRootIdentity }
        : {}),
      ...(options.workspaceAuthorityState
        ? { workspaceAuthorityState: options.workspaceAuthorityState }
        : {}),
    });
    await authorityStore.commit({
      childHandle: options.childHandle,
      generation: manifest.generation,
      entries: derived,
    });
    await store.commit(manifest);
    options.afterManifestCommit?.({ ...manifest });
  };

  const projectLinesCooperatively = async (
    projector: CCSubagentEntryProjector,
    lines: readonly string[],
    absoluteOffset: number,
    operationEpoch: number,
  ): Promise<CCSubagentEntry[]> => {
    let projected: CCSubagentEntry[] = [];
    let chunk: string[] = [];
    let chunkBytes = 0;
    const flush = (): void => {
      if (chunk.length === 0) return;
      projected = mergeCCSubagentEntries(
        projected,
        projector.projectLines(chunk, absoluteOffset + projected.length),
      );
      chunk = [];
      chunkBytes = 0;
    };
    for (const line of lines) {
      const lineBytes = Buffer.byteLength(line, "utf8") + 1;
      if (chunkBytes + lineBytes >= CHILD_PARSE_YIELD_BYTES) {
        flush();
        await yieldToEventLoop();
        if (operationEpoch !== lifecycleEpoch) return projected;
      }
      chunk.push(line);
      chunkBytes += lineBytes;
    }
    flush();
    return projected;
  };

  const projectBaseline = async (
    lines: readonly string[],
    operationEpoch: number,
  ): Promise<{
    projected: CCSubagentEntry[];
    projector: CCSubagentEntryProjector | null;
  }> => {
    if (!statefulProjection) {
      return {
        projected: projectCCSubagentEntries(lines, parse),
        projector: null,
      };
    }
    const projector = createEntryProjector();
    return {
      projected: await projectLinesCooperatively(
        projector,
        lines,
        0,
        operationEpoch,
      ),
      projector,
    };
  };

  const installReset = async (
    snapshot: CompleteSubagentFile,
    previous: GenerationManifest | null,
    operationEpoch: number,
  ): Promise<boolean> => {
    const nextLines = completeLines(snapshot);
    const baseline = await projectBaseline(nextLines, operationEpoch);
    if (operationEpoch !== lifecycleEpoch) return false;
    const projected = baseline.projected;
    const manifest = manifestFor({
      snapshot,
      resetEpoch: (previous?.resetEpoch ?? 0) + 1,
      generation: nextGeneration(previous?.generation),
      parserRevision: options.parserRevision,
      revision: projected.length,
    });
    await commit(manifest, projected);
    current = manifest;
    entries = projected;
    normalizedLines = nextLines;
    entryProjector = baseline.projector;
    // The durable commit yields; a stop() meanwhile must not publish.
    if (operationEpoch !== lifecycleEpoch) return false;
    publishReset(manifest, projected);
    return true;
  };

  const reconcile = async (
    snapshot: CompleteSubagentFile,
    operationEpoch: number,
  ): Promise<boolean> => {
    const persisted = current ?? store.current();
    if (!persisted || !hasByteContinuity(persisted, snapshot, options.parserRevision)) {
      return installReset(snapshot, persisted, operationEpoch);
    }

    let previousEntries: CCSubagentEntry[];
    if (current) {
      previousEntries = entries;
    } else {
      const previousBytes = snapshot.completeBytes.subarray(
        0,
        persisted.completeByteLength,
      );
      const previousSnapshot: CompleteSubagentFile = {
        completeBytes: Buffer.from(previousBytes),
        completeByteLength: persisted.completeByteLength,
        completePrefixDigest: persisted.completePrefixDigest,
        completeLineBoundary: persisted.completeLineBoundary,
        sourceFileIdentity: persisted.sourceFileIdentity,
        sourceMetadata: snapshot.sourceMetadata,
      };
      const previousLines = completeLines(previousSnapshot);
      const baseline = await projectBaseline(previousLines, operationEpoch);
      if (operationEpoch !== lifecycleEpoch) return false;
      previousEntries = baseline.projected;
      if (previousEntries.length !== persisted.revision) {
        return installReset(snapshot, persisted, operationEpoch);
      }
      current = persisted;
      entries = previousEntries;
      normalizedLines = previousLines;
      entryProjector = baseline.projector;
      if (!publishReset(persisted, previousEntries)) return false;
    }

    if (previousEntries.length !== persisted.revision) {
      return installReset(snapshot, persisted, operationEpoch);
    }
    if (snapshot.completeByteLength === persisted.completeByteLength) {
      current = persisted;
      return true;
    }

    const appendedLines = completeLinesAfter(
      snapshot,
      persisted.completeByteLength,
    );
    if (statefulProjection && !entryProjector) {
      const rebuilt = await projectBaseline(normalizedLines, operationEpoch);
      if (operationEpoch !== lifecycleEpoch) return false;
      if (rebuilt.projected.length !== previousEntries.length) {
        return installReset(snapshot, persisted, operationEpoch);
      }
      entryProjector = rebuilt.projector;
    }
    const nextLines = [...normalizedLines, ...appendedLines];
    const appendedProjection = statefulProjection
      ? await projectLinesCooperatively(
          entryProjector!,
          appendedLines,
          previousEntries.length,
          operationEpoch,
        )
      : null;
    if (operationEpoch !== lifecycleEpoch) return false;
    const projected = appendedProjection
      ? mergeCCSubagentEntries(previousEntries, appendedProjection)
      : projectCCSubagentEntries(nextLines, parse);
    if (projected.length < previousEntries.length) {
      return installReset(snapshot, persisted, operationEpoch);
    }
    const manifest = manifestFor({
      snapshot,
      resetEpoch: persisted.resetEpoch,
      generation: persisted.generation,
      parserRevision: options.parserRevision,
      revision: projected.length,
    });
    try {
      await commit(manifest, projected);
    } catch (error) {
      entryProjector = null;
      throw error;
    }
    const appended = projected.slice(previousEntries.length);
    current = manifest;
    entries = projected;
    normalizedLines = nextLines;
    if (operationEpoch !== lifecycleEpoch) return false;
    if (appended.length > 0) {
      publish(
        eventFor(
          "append",
          manifest,
          appended,
          previousEntries.length,
          projected.length,
          false,
        ),
      );
    }
    return true;
  };

  const inspectAndReconcile = async (operationEpoch: number): Promise<void> => {
    const snapshot = inspectCompleteSubagentFile(options.file);
    try {
      lastSourceMetadata = await reconcile(snapshot, operationEpoch)
        ? snapshot.sourceMetadata
        : null;
    } catch (error) {
      if (pendingDelivery) lastSourceMetadata = snapshot.sourceMetadata;
      throw error;
    }
  };

  const poke = async (): Promise<void> => {
    if (!started) throw new Error("subagent watcher has not started");
    if (busy) {
      // The in-flight reconcile may have inspected the file before this
      // poke's change (durable commits yield). Run exactly one follow-up
      // after it, shared by every poke that arrives meanwhile.
      queuedPoke ??= (idle ?? Promise.resolve()).then(() => {
        queuedPoke = null;
        return started ? poke() : undefined;
      });
      return queuedPoke;
    }
    enterBusy();
    const operationEpoch = lifecycleEpoch;
    try {
      if (!deliverPending()) return;
      if (
        lastSourceMetadata &&
        sameSubagentSourceMetadata(
          lastSourceMetadata,
          inspectSubagentFileMetadata(options.file),
        )
      ) {
        return;
      }
      await inspectAndReconcile(operationEpoch);
    } finally {
      leaveBusy();
    }
  };

  return {
    async start(): Promise<void> {
      if (started) return;
      if (busy) return;
      enterBusy();
      const operationEpoch = lifecycleEpoch;
      try {
        assertPersistedWorkspace();
        await inspectAndReconcile(operationEpoch);
        if (operationEpoch !== lifecycleEpoch) return;
        started = true;
        fileWatcher = (options.createFileWatcher ?? createTranscriptFileWatcher)({
          file: options.file,
          poke,
          backstopMs: options.backstopMs,
          onError: options.onError,
        });
        await fileWatcher.start();
      } catch (error) {
        fileWatcher?.stop();
        fileWatcher = null;
        started = false;
        throw error;
      } finally {
        leaveBusy();
      }
    },

    poke,

    stop(): void {
      lifecycleEpoch += 1;
      if (!started && !fileWatcher) return;
      started = false;
      fileWatcher?.stop();
      fileWatcher = null;
    },

    currentManifest(): GenerationManifest {
      if (!current) throw new Error("subagent watcher has no authoritative manifest");
      return { ...current };
    },

    entryAuthority(input): CCSubagentEntryAuthority | null {
      return authorityStore.lookup({
        childHandle: options.childHandle,
        generation: input.generation,
        absoluteIndex: input.absoluteIndex,
        entryIdentity: input.entryIdentity,
      });
    },

    requestTranscript(
      request: CCSubagentTranscriptRequest,
    ): CCSubagentWatcherEvent {
      if (!current) throw new Error("subagent watcher has no authoritative manifest");
      const missingIdentity =
        request.knownResetEpoch === undefined ||
        request.knownGeneration === undefined;
      const epochMismatch =
        request.knownResetEpoch !== undefined &&
        request.knownResetEpoch !== current.resetEpoch;
      if (missingIdentity || epochMismatch) return resetEvent(current, entries);
      if (request.knownGeneration !== current.generation) {
        throw new SubagentGenerationConflictError();
      }
      const page =
        request.olderBeforeIndex === undefined
          ? initialSubagentPage(entries)
          : olderSubagentPage(entries, request.olderBeforeIndex);
      return eventFor(
        "page",
        current,
        page.entries,
        page.startIndex,
        page.total,
        false,
      );
    },
  };
}
