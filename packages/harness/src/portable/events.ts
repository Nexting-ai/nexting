// One line of the ledger: every fact the scheduler acts on is one of these.
export type LedgerEvent = { seq: number; at: number; type: string; [key: string]: unknown };
