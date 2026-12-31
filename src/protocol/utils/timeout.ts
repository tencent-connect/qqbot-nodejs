/** Maximum setTimeout delay in milliseconds (2^31-1); larger values overflow in Node. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Resolve and validate a per-request timeout in milliseconds. */
export function resolveTimeoutMs(timeoutMs: number | undefined, fallbackMs: number): number {
  if (timeoutMs === undefined) return fallbackMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive finite number");
  }
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must not exceed ${MAX_TIMEOUT_MS}ms`);
  }
  return timeoutMs;
}
