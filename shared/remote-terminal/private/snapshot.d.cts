interface Snapshot {
  readonly format: string; readonly engine: '6.0.0'; readonly cols: number; readonly rows: number;
  readonly historyDropped: number;
}
interface Adapter {
  FORMAT: string;
  prepare<T extends object>(terminal: T, version: string, options?: {role?: 'host'|'viewer'; palette?: number[][]}): T;
  capture(terminal: object, version: string, options?: {maxBytes?: number}): Snapshot;
  restore(terminal: object, snapshot: Snapshot, version: string): void;
  decodeSnapshot(json: string): Snapshot;
  validate(snapshot: unknown): void;
  syncPalette(terminal: object): void;
  defaultPalette(): number[][];
}
declare const adapter: Adapter;
export = adapter;
