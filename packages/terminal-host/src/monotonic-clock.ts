import { hrtime } from 'node:process';

/** IPC receipt and policy validation use one monotonic clock that predates this process. */
export function monotonicTimeMs(): number {
 return Number(hrtime.bigint()) / 1_000_000;
}
