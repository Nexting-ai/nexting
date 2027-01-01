export class Framer {
  readonly state: string; readonly pending: string; readonly warnings: number; readonly cutOffset: number;
  push(bytes: Uint8Array): string;
}
