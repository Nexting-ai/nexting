// Once-per-process log of E2E storage reason codes and safe diagnostics.
const loggedStorageEvents = new Set<string>();
const loggedKeychainWriteFailures = new Set<string>();
const MAX_KEYCHAIN_WRITE_DIAGNOSTICS = 16;
const KEYCHAIN_ERRNOS = new Set([
  "E2BIG", "EACCES", "EAGAIN", "EINTR", "EINVAL", "EIO", "EMFILE", "ENFILE",
  "ENOBUFS", "ENOENT", "ENOEXEC", "ENOMEM", "ENOSPC", "EPERM", "EPIPE", "ETIMEDOUT",
]);
const KEYCHAIN_SIGNALS = new Set([
  "SIGABRT", "SIGHUP", "SIGINT", "SIGKILL", "SIGPIPE", "SIGQUIT", "SIGSEGV", "SIGTERM",
]);

export type KeychainWriteStore = "identity" | "catalog" | "sequence_anchor";
export type KeychainWriteStep = "prepare" | "write" | "readback" | "compare";

function rememberOnce(seen: Set<string>, key: string): boolean {
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

export function logStorageEventOnce(code: string, keyId?: string): void {
  const line = `[e2e-storage] ${code}${keyId ? ` keyId=${keyId}` : ""}`;
  if (rememberOnce(loggedStorageEvents, line)) console.warn(line);
}

function sizeBand(bytes: number | undefined): string {
  if (bytes === undefined) return "none";
  if (bytes === 0) return "empty";
  if (bytes < 4 * 1024) return "lt_4kib";
  if (bytes < 128 * 1024) return "4kib_to_128kib";
  if (bytes < 1024 * 1024) return "128kib_to_1mib";
  return "ge_1mib";
}

function allowed(value: string | null | undefined, values: ReadonlySet<string>): string {
  if (value == null) return "none";
  return values.has(value) ? value : "other";
}

/** Only pass process metadata and byte counts here. The process's success at
 * the write step is not verification that the expected value was stored. */
export function logKeychainWriteFailureOnce(failure: {
  store: KeychainWriteStore;
  step: KeychainWriteStep;
  spawnFailed?: boolean;
  errno?: string;
  signal?: string | null;
  status?: number | null;
  valueBytes: number;
  readbackBytes?: number;
}): void {
  if (loggedKeychainWriteFailures.size >= MAX_KEYCHAIN_WRITE_DIAGNOSTICS) return;
  const { store, step, spawnFailed, status } = failure;
  const readback = step === "readback" || step === "compare";
  const stage = spawnFailed ? "spawn" : step;
  const write = readback ? "command_succeeded"
    : step === "prepare" || spawnFailed ? "not_started"
    : "unknown";
  const exit = status == null ? "none"
    : Number.isInteger(status) && status >= 0 && status <= 255 ? String(status)
    : "other";
  const fields = [
    `store=${store}`, `stage=${stage}`, `operation=${readback ? "readback" : "write"}`,
    `write=${write}`, `errno=${allowed(failure.errno, KEYCHAIN_ERRNOS)}`,
    `signal=${allowed(failure.signal, KEYCHAIN_SIGNALS)}`, `exit=${exit}`,
    `value_size=${sizeBand(failure.valueBytes)}`, `readback_size=${sizeBand(failure.readbackBytes)}`,
  ].join(" ");
  if (!rememberOnce(loggedKeychainWriteFailures, fields)) return;
  try {
    console.warn(`[e2e-storage] e2e_storage_keychain_write_failure ${fields} at=${new Date().toISOString()} pid=${process.pid}`);
  } catch {
    // Diagnostics must leave the original storage failure in charge.
  }
}

/** Tests only: forget what was logged so log assertions are order-independent. */
export function resetStorageEventLogForTests(): void {
  loggedStorageEvents.clear();
  loggedKeychainWriteFailures.clear();
}
