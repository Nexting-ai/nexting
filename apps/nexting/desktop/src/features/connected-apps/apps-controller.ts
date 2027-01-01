import type { Language } from "../../lib/l10n";
import { appsCopy } from "./apps-copy";
import { appsErrorCode, categoriesFor, errorMessage } from "./apps-policy";
import { parseAppsResponse, parseAuthStatus, type AppCategory, type AppConnection, type AppDefinition, type AppsAction, type AppsResponse } from "./apps-types";

/** Swift `CancellationError`: never shown as a failure. */
export class Cancelled extends Error {
  constructor() {
    super("apps_cancelled");
  }
}
/** Swift `NextingAgentTransportError.v2(code:)` raised locally. */
export class AppsFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export type AppsActivity = "" | "loading" | "connecting" | "authorization" | "browser" | "verifying" | "removing";
export type ConnectedAppsState = {
  catalog: AppDefinition[];
  categories: AppCategory[];
  connections: AppConnection[];
  busy: boolean;
  refreshing: boolean;
  hasLoaded: boolean;
  observationStale: boolean;
  activity: AppsActivity;
  completedConnection: AppConnection | null;
  addedConnectionId: string | null;
  error: string | null;
  hasRetry: boolean;
  query: string;
  category: string;
  selected: AppDefinition | null;
  showsConnected: boolean;
};
export type ConnectedAppsDeps = {
  language: Language;
  /** Cloud cannot receive localhost OAuth callbacks. */
  cloud?: boolean;
  /** `null` = `GET /apps`; an action = `POST /apps/action`. Resolves the decoded JSON body. */
  request: (action: AppsAction | null, signal?: AbortSignal) => Promise<unknown>;
  /** Non-loopback sign-in: open the vendor page, resolve the `ai.nexting.app` callback string. */
  authorize: (url: string, signal: AbortSignal) => Promise<string>;
  /** Loopback-only sign-in in the default browser. */
  openBrowser: (url: string) => Promise<boolean>;
  visible?: () => boolean;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const INITIAL: ConnectedAppsState = {
  catalog: [], categories: [], connections: [], busy: false, refreshing: false, hasLoaded: false, observationStale: false, activity: "", completedConnection: null, addedConnectionId: null,
  error: null, hasRetry: false, query: "", category: "all", selected: null, showsConnected: false,
};

const abortableSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Cancelled());
    }, { once: true });
  });

/** Port of NextConnectedAppsModel (NextConnectedAppsModel.swift:194-385). */
export class ConnectedAppsController {
  private state: ConnectedAppsState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private read: AbortController | null = null;
  private operation: AbortController | null = null;
  private authWait: AbortController | null = null;
  /** Connection whose loopback sign-in is open in the browser. */
  private browserAuthorizationId: string | null = null;
  private browserCancelled = false;
  private currentAuthorization: { id: string; authorizationId: string } | null = null;
  /** Retry only an identified connection; never replay an add whose response was lost. */
  private retryConnectionId: string | null = null;
  private errorFromLoad = false;
  private observers = 0;
  private observationTimer: ReturnType<typeof setTimeout> | null = null;
  private observing: Promise<void> | null = null;
  private readonly opening = new Set<string>();

  /** Account-scoped read-only observation, shared by the sheet and visible chat cards. */
  watch = (): (() => void) => {
    this.observers++;
    void this.observe();
    this.scheduleObservation();
    let released = false;
    return () => { if (released) return; released = true; this.observers = Math.max(0, this.observers - 1); if (!this.observers && this.observationTimer) { clearTimeout(this.observationTimer); this.observationTimer = null; } };
  };
  private scheduleObservation(): void {
    if (!this.observers || this.observationTimer) return;
    this.observationTimer = setTimeout(() => {
      this.observationTimer = null;
      void this.observe().finally(() => this.scheduleObservation());
    }, this.state.connections.some(c => c.authorization) ? 3_000 : 15_000);
  }
  observe = (): Promise<void> => {
    if (this.observing) return this.observing;
    if (this.state.busy || this.state.refreshing || this.deps.visible?.() === false) return Promise.resolve();
    const epoch = this.generation;
    const work = (async () => {
      try { this.apply(await this.deps.request(null), epoch); }
      catch { if (epoch === this.generation) this.set({ observationStale: true }); }
    })();
    this.observing = work;
    void work.finally(() => { if (this.observing === work) this.observing = null; });
    return work;
  };

  openAuthorization = async (id: string): Promise<void> => {
    if (this.opening.has(id)) return;
    const connection = this.state.connections.find(c => c.id === id), auth = connection?.authorization;
    if (!auth || auth.status !== "pending" || Date.parse(auth.expiresAt) <= Date.now()) { await this.observe(); return; }
    this.opening.add(id);
    const epoch = this.generation;
    try { if (!(await this.deps.openBrowser(auth.url)) && epoch === this.generation) this.set({ error: errorMessage("apps_browser_unavailable", this.deps.language) }); }
    finally { this.opening.delete(id); }
  };


  constructor(private readonly deps: ConnectedAppsDeps) {}

  readonly snapshot = (): ConnectedAppsState => this.state;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private set(patch: Partial<ConnectedAppsState>, source?: "load"): void {
    if ("error" in patch) this.errorFromLoad = source === "load";
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  setQuery = (query: string) => this.set({ query });
  setCategory = (category: string) => this.set({ category, query: "" });
  select = (selected: AppDefinition | null) => this.set({ selected });
  setShowsConnected = (showsConnected: boolean) => this.set({ showsConnected });
  clearCompleted = () => this.set({ completedConnection: null });
  dismissError = () => this.set({ error: null });
  setLanguage = (language: Language) => { this.deps.language = language; };

  private apply(raw: unknown, epoch: number, signal?: AbortSignal): AppsResponse {
    if (epoch !== this.generation || signal?.aborted) throw new Cancelled();
    const response = parseAppsResponse(raw);
    const wasWaiting = this.state.connections.some(c => c.authorization);
    this.set({
      // An automatic read can recover a load error, but never confirms a failed action.
      ...(this.errorFromLoad ? { error: null } : {}),
      hasLoaded: true,
      observationStale: false,
      catalog: response.catalog,
      connections: response.connections,
      completedConnection: this.state.completedConnection
        ? (response.connections.find(
            (c) => c.id === this.state.completedConnection!.id && c.state === "connected",
          ) ?? null)
        : null,
      categories: categoriesFor(response.categories, response.catalog),
    });
    if (wasWaiting !== response.connections.some(c => c.authorization) && this.observationTimer) { clearTimeout(this.observationTimer); this.observationTimer = null; this.scheduleObservation(); }
    return response;
  }

  async load(): Promise<void> {
    if (this.state.busy || this.state.refreshing) return;
    const epoch = this.generation;
    const read = new AbortController();
    this.read = read;
    this.retryConnectionId = null;
    this.set({ refreshing: true, error: null, hasRetry: false });
    try {
      this.apply(await this.deps.request(null, read.signal), epoch, read.signal);
      if (this.state.connections.some((item) => item.state === "disconnected" || item.stale === true)) this.apply(await this.deps.request({ action: "refresh" }, read.signal), epoch, read.signal);
    } catch (error) {
      if (!(error instanceof Cancelled) && epoch === this.generation) {
        const code = appsErrorCode(error);
        const actionableLoadError =
          code === "apps_account_changed" ||
          code === "apps_storage_unreadable" ||
          code === "apps_cloud_unavailable" ||
          code === "apps_sign_in_required" ||
          code === "apps_mfa_required";
        this.set(
          {
            observationStale: this.state.hasLoaded,
            error: this.state.hasLoaded
              ? appsCopy.cachedRefreshError(this.deps.language)
              : actionableLoadError
                ? errorMessage(code, this.deps.language)
                : appsCopy.initialLoadError(this.deps.language),
          },
          "load",
        );
      }
    } finally {
      if (this.read === read) this.read = null;
      if (epoch === this.generation) this.set({ refreshing: false });
    }
  }

  connectFromDirectory(app: AppDefinition): void {
    if (this.state.busy) return;
    this.set({ selected: app });
    if (this.deps.cloud && app.redirect === "loopback") return;
    const accounts = this.state.connections.filter((item) => item.appId === app.id);
    if (accounts.length === 1 && accounts[0].authorization) { void this.openAuthorization(accounts[0].id); return; }
    if (app.webAuthorization && accounts.length === 0) { void this.run({ action: "connectWeb", appId: app.id }); return; }
    if (app.webAuthorization && accounts.length === 1 && accounts[0].state !== "connected") {
      void this.run({ action: "connectWeb", appId: app.id, id: accounts[0].id }); return;
    }
    if (accounts.length === 0) {
      // Catalog OAuth/public apps need no local account-label form.
      if (app.auth === "token") return;
      void this.run({ action: "add", appId: app.id, auth: app.auth });
      return;
    }
    const [account] = accounts;
    if (accounts.length === 1 && account.state !== "connected" && account.auth !== "token") void this.run({ action: "authorize", id: account.id });
  }

  run(action: AppsAction): Promise<void> {
    const connection = this.state.connections.find(c => c.id === action.id);
    if (action.action === "authorize" && connection?.authorization) return this.openAuthorization(connection.id);
    if (action.action === "authorize" && this.state.catalog.find(a => a.id === connection?.appId)?.webAuthorization)
      action = { action: "connectWeb", appId: connection!.appId, id: connection!.id };
    if (this.state.busy) return Promise.resolve();
    const appId = action.appId ?? this.state.connections.find(item => item.id === action.id)?.appId;
    if (this.deps.cloud && (action.action === "add" || action.action === "authorize") && this.state.catalog.some(app => app.id === appId && app.redirect === "loopback")) {
      this.set({ error: errorMessage("apps_loopback_only", this.deps.language), hasRetry: false });
      return Promise.resolve();
    }
    this.read?.abort();
    this.read = null;
    // Mutations take priority over a background read; its late answer cannot undo this action.
    this.generation += 1;
    this.retryConnectionId = null;
    this.set({ refreshing: false, busy: true, error: null, hasRetry: false, completedConnection: null, activity: action.action === "remove" ? "removing" : "connecting" });
    const epoch = this.generation;
    const controller = new AbortController();
    this.operation = controller;
    return this.perform(action, epoch, controller.signal).finally(() => {
      if (epoch !== this.generation) return;
      this.operation = null;
      this.set({ busy: false });
    });
  }

  private async perform(action: AppsAction, epoch: number, signal: AbortSignal): Promise<void> {
    let authId: string | null = action.action === "authorize" ? (action.id ?? null) : null;
    let connectionId: string | null = action.id ?? null;
    let attempt: { id: string; authorizationId: string } | null = null;
    try {
      const raw = await this.deps.request(action, signal);
      let response = this.apply(raw, epoch, signal);
      if (action.action === "connectWeb") {
        const value = raw as { connectionId?: string; connected?: boolean };
        connectionId = value.connectionId ?? null;
        if (connectionId && !value.connected) await this.openAuthorization(connectionId);
      }
      if (action.action === "add" && response.id) {
        authId = response.id;
        connectionId = response.id;
        this.set({ addedConnectionId: response.id });
        if (action.appId === "custom") this.set({ selected: null, showsConnected: true });
        const auth = response.connections.find(c => c.id === response.id)?.auth ?? action.auth;
        if (auth === "token" || auth === "none") {
          response = this.apply(await this.deps.request({ action: "check", id: response.id }, signal), epoch, signal);
        } else if (this.state.catalog.find(a => a.id === action.appId)?.webAuthorization) {
          const id = response.id;
          response = this.apply(await this.deps.request({ action: "connectWeb", appId: action.appId, id }, signal), epoch, signal);
          await this.openAuthorization(id);
        } else response = this.apply(await this.deps.request({ action: "authorize", id: response.id }, signal), epoch, signal);
      }
      if (response.authorizationUrl && authId) {
        if (!response.authorizationId || !response.authorizationProtected) throw new AppsFailure("apps_authorization_upgrade_required");
        attempt = { id: authId, authorizationId: response.authorizationId };
        this.currentAuthorization = attempt;
        if (response.redirectKind === "loopback") {
          if (this.deps.cloud) throw new AppsFailure("apps_loopback_only");
          await this.authorizeInBrowser(response.authorizationUrl, attempt, epoch, signal);
        } else {
          this.set({ activity: "authorization" });
          const callback = await this.waitForAuthorization(response.authorizationUrl, signal);
          if (epoch !== this.generation || signal.aborted) throw new Cancelled();
          this.set({ activity: "verifying" });
          this.apply(await this.deps.request({ action: "completeAuth", id: authId, callback }, signal), epoch, signal);
        }
      }
      if (!["remove", "cancelAuth"].includes(action.action)) {
        const done = this.state.connections.find((item) => item.id === connectionId);
        if (done && done.state === "connected") this.set({ completedConnection: done });
      }
    } catch (error) {
      const uncertain = appsErrorCode(error) === "apps_result_unconfirmed";
      if (attempt && epoch === this.generation && !uncertain) {
        // Cleanup may be in flight or lose its receipt. It cannot affect a successor, and
        // its snapshot must never overwrite one. Release the local wait without awaiting it.
        void this.deps.request({ action: "cancelAuth", ...attempt }).catch(() => undefined);
      }
      const userCancelled = this.browserCancelled;
      if (epoch === this.generation) {
        this.browserAuthorizationId = null;
        this.browserCancelled = false;
        this.set({ activity: "" });
      }
      if (epoch === this.generation && !(error instanceof Cancelled) && !userCancelled) {
        this.retryConnectionId = uncertain ? null : authId;
        this.set({ error: errorMessage(appsErrorCode(error), this.deps.language), hasRetry: this.retryConnectionId !== null });
      }
    } finally {
      if (this.currentAuthorization === attempt) this.currentAuthorization = null;
    }
  }

  private async waitForAuthorization(url: string, signal: AbortSignal): Promise<string> {
    const wait = new AbortController();
    this.authWait = wait;
    const forward = () => wait.abort();
    signal.addEventListener("abort", forward, { once: true });
    try {
      return await this.deps.authorize(url, wait.signal);
    } finally {
      signal.removeEventListener("abort", forward);
      if (this.authWait === wait) this.authWait = null;
    }
  }

  /** The harness owns the loopback listener and relays the callback; success is only its `connected` answer. */
  private async authorizeInBrowser(url: string, attempt: { id: string; authorizationId: string }, epoch: number, signal: AbortSignal): Promise<void> {
    const { id } = attempt;
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (!parsed || parsed.protocol !== "https:") throw new AppsFailure("apps_invalid_authorization_url");
    this.set({ activity: "browser" });
    this.browserAuthorizationId = id;
    this.browserCancelled = false;
    if (!(await this.deps.openBrowser(url))) throw new AppsFailure("apps_browser_unavailable");
    const sleep = this.deps.sleep ?? abortableSleep;
    for (;;) {
      if (epoch !== this.generation || signal.aborted) throw new Cancelled();
      const raw = await this.deps.request({ action: "awaitAuth", ...attempt }, signal);
      if (epoch !== this.generation || signal.aborted) throw new Cancelled();
      const status = parseAuthStatus(raw);
      if (status === "pending") {
        await sleep(200, signal);
        continue;
      }
      if (status === "connected") {
        this.set({ activity: "verifying" });
        this.apply(raw, epoch, signal);
        this.browserAuthorizationId = null;
        return;
      }
      throw new AppsFailure("apps_authorization_failed");
    }
  }

  /** 取消授权: ends the authorization-window wait, or tells the harness and Cloud to drop a browser sign-in. */
  cancelAuthorization(): void {
    if (this.state.activity === "authorization") {
      this.authWait?.abort();
      return;
    }
    if (this.state.activity !== "browser" || !this.browserAuthorizationId) return;
    this.browserCancelled = true;
    this.operation?.abort();
  }

  recover(): void {
    if (this.retryConnectionId) void this.run({ action: "authorize", id: this.retryConnectionId });
    else void this.load();
  }

  /** Closing a view never cancels an authorization or the task observing it. */
  close(): void {
    this.set({ query: "", category: "all", selected: null, showsConnected: false, completedConnection: null });
  }

  /** Owner ended: discard pending observations and all account data. */
  stop(): void {
    if (this.currentAuthorization) void this.deps.request({ action: "cancelAuth", ...this.currentAuthorization }).catch(() => undefined);
    if (this.observationTimer) clearTimeout(this.observationTimer);
    this.observationTimer = null;
    this.currentAuthorization = null;
    this.observers = 0;
    this.browserAuthorizationId = null;
    this.browserCancelled = false;
    this.generation += 1;
    this.read?.abort();
    this.read = null;
    this.operation?.abort();
    this.operation = null;
    this.authWait?.abort();
    this.authWait = null;
    this.retryConnectionId = null;
    this.set(INITIAL);
  }


}
