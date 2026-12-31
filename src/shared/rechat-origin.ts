export const RECHAT_ORIGIN_ARGUMENT_PREFIX = "--bili-rechat-origin=";

/**
 * Reads the runtime origin of the rechat process passed by the main process.
 * The value comes from the port that rechat actually bound to, not from a
 * hard-coded configuration value.
 */
export function readRechatOriginArgument(
  argv: readonly string[],
): string | undefined {
  for (const argument of argv) {
    if (!argument.startsWith(RECHAT_ORIGIN_ARGUMENT_PREFIX)) continue;
    const raw = argument.slice(RECHAT_ORIGIN_ARGUMENT_PREFIX.length);
    try {
      const origin = new URL(raw);
      if (
        (origin.protocol !== "http:" && origin.protocol !== "https:") ||
        origin.hostname !== "127.0.0.1"
      ) {
        return undefined;
      }
      return origin.origin;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
