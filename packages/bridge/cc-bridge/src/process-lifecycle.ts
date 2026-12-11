export type ShutdownReason =
  | "user_interrupt"
  | "system_termination"
  | "self_update"
  | "binding_revoked"
  | "parent_disconnected"
  | "startup_failed"
  | "uncaught_exception"
  | "unhandled_rejection"
  | "normal_completion";

export type ShutdownRequest = {
  reason: ShutdownReason;
  exitCode?: number;
  error?: unknown;
};

export type ShutdownResult = {
  primary: ShutdownRequest;
  additional: ShutdownRequest[];
  startedAt: string;
  completedAt: string;
  timedOut: boolean;
  errors: string[];
};

export type ProcessLifecycleEventSource = {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
};

export type ProcessLifecycleStep = {
  name: string;
  run: () => void | Promise<void>;
};

export type ProcessLifecycleOptions = {
  steps: ProcessLifecycleStep[];
  timeoutMs?: number;
  events?: ProcessLifecycleEventSource;
  now?: () => string;
  setExitCode?: (exitCode: number) => void;
  onResult?: (result: ShutdownResult) => void;
};

export type ProcessLifecycle = {
  shutdown(request: ShutdownRequest): Promise<ShutdownResult>;
  primaryRequest(): ShutdownRequest | null;
  dispose(): void;
};

type RegisteredListener = {
  event: string;
  listener: (...args: unknown[]) => void;
};

function defaultExitCode(reason: ShutdownReason): number {
  switch (reason) {
    case "user_interrupt":
      return 130;
    case "system_termination":
      return 143;
    case "startup_failed":
    case "uncaught_exception":
    case "unhandled_rejection":
      return 1;
    case "self_update":
    case "binding_revoked":
    case "parent_disconnected":
    case "normal_completion":
      return 0;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createProcessLifecycle(
  options: ProcessLifecycleOptions,
): ProcessLifecycle {
  const events =
    options.events ?? (process as unknown as ProcessLifecycleEventSource);
  const now = options.now ?? (() => new Date().toISOString());
  const setExitCode =
    options.setExitCode ??
    ((exitCode: number) => (process.exitCode = exitCode));
  const timeoutMs = Math.max(0, options.timeoutMs ?? 10_000);
  const additional: ShutdownRequest[] = [];
  const listeners: RegisteredListener[] = [];
  let shutdownPromise: Promise<ShutdownResult> | null = null;
  let primaryRequestValue: ShutdownRequest | null = null;
  let appliedExitCode: number | null = null;
  let disposed = false;

  const applyExitCode = (request: ShutdownRequest): void => {
    const requested = request.exitCode ?? defaultExitCode(request.reason);
    if (
      appliedExitCode === null ||
      (appliedExitCode === 0 && requested !== 0)
    ) {
      appliedExitCode = requested;
      setExitCode(requested);
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const { event, listener } of listeners) {
      events.off(event, listener);
    }
    listeners.length = 0;
  };

  const runShutdown = async (
    primary: ShutdownRequest,
  ): Promise<ShutdownResult> => {
    const startedAt = now();
    const errors: string[] = [];
    let timedOut = false;

    const cleanup = (async () => {
      for (const step of options.steps) {
        try {
          await step.run();
        } catch (error) {
          errors.push(`${step.name}: ${errorMessage(error)}`);
        }
      }
    })();

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<"timeout">((resolve) => {
      timeoutHandle = setTimeout(() => resolve("timeout"), timeoutMs);
      (
        timeoutHandle as ReturnType<typeof setTimeout> & { unref?: () => void }
      ).unref?.();
    });
    const outcome = await Promise.race([
      cleanup.then(() => "complete" as const),
      timeout,
    ]);
    if (timeoutHandle) clearTimeout(timeoutHandle);

    if (outcome === "timeout") {
      timedOut = true;
      errors.push(`shutdown timed out after ${timeoutMs}ms`);
    }
    if (errors.length > 0 && appliedExitCode === 0) {
      appliedExitCode = 1;
      setExitCode(1);
    }

    dispose();
    const result: ShutdownResult = {
      primary,
      additional,
      startedAt,
      completedAt: now(),
      timedOut,
      errors,
    };
    try {
      options.onResult?.(result);
    } catch {
      // Reporting cannot reopen or fail the completed shutdown path.
    }
    return result;
  };

  const shutdown = (request: ShutdownRequest): Promise<ShutdownResult> => {
    if (shutdownPromise) {
      additional.push(request);
      applyExitCode(request);
      return shutdownPromise;
    }

    primaryRequestValue = request;
    applyExitCode(request);
    let resolveShutdown!: (result: ShutdownResult) => void;
    let rejectShutdown!: (error: unknown) => void;
    const pending = new Promise<ShutdownResult>((resolve, reject) => {
      resolveShutdown = resolve;
      rejectShutdown = reject;
    });
    shutdownPromise = pending;
    void runShutdown(request).then(resolveShutdown, rejectShutdown);
    return pending;
  };

  const register = (
    event: string,
    listener: (...args: unknown[]) => void,
  ): void => {
    listeners.push({ event, listener });
    events.on(event, listener);
  };

  register("SIGINT", () => {
    void shutdown({ reason: "user_interrupt", exitCode: 130 });
  });
  register("SIGTERM", () => {
    void shutdown({ reason: "system_termination", exitCode: 143 });
  });
  register("uncaughtException", (error) => {
    void shutdown({ reason: "uncaught_exception", exitCode: 1, error });
  });
  register("unhandledRejection", (error) => {
    void shutdown({ reason: "unhandled_rejection", exitCode: 1, error });
  });

  return {
    shutdown,
    primaryRequest: () => primaryRequestValue,
    dispose,
  };
}
