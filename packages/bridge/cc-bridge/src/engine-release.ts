/** Kimi release policy.
 * Source controlled: environment variables, saved preferences and server capability cannot enable it.
 * Keep protocol/data support for existing archives and account cleanup.
 */
export const KIMI_RELEASE_ENABLED: boolean = true;
export const engineReleased = (engine: string): boolean => engine !== "kimi" || KIMI_RELEASE_ENABLED;
export function requireReleasedEngine(engine: string): void {
  if (!engineReleased(engine)) throw new Error("engine_release_held");
}
