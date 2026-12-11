/** Quoting utility retained for engine invocation; official daemon installers
 * are deliberately absent from the standalone distribution. */
export function shQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}
