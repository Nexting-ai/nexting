/** Trusted native boundary; no shell path, command or environment comes from wire. */
export interface Size { cols: number; rows: number }
export interface Exit { exitCode: number | null; signal: string | null; outputComplete?: false }
export interface StopReceipt { confirmed: boolean; reason: string; elapsedMs: number }
export interface BackendSession {
  readonly pid: number;
  readonly shell: string;
  write(bytes: Uint8Array): void | Promise<void>;
  resize(size: Size): void | Promise<void>;
  pause(): void;
  resume(): void;
  /** Only release the private pre-exec barrier after manager registry enrollment. */
  activate(): Promise<void>;
  stop(budgetMs?: number): Promise<StopReceipt>;
}
export interface Backend {
  create(size: Size, events: { output(bytes: Uint8Array): void; exit(exit: Exit): void }): Promise<BackendSession>;
}
/** Windows implementation must prove current SID + suspended creation into owned Job. */
export interface WindowsNativeAdapter extends Backend {
  readonly platform: 'win32';
  readonly currentSid: string;
  verifyPipePeer(peer: unknown): Promise<boolean>;
}
