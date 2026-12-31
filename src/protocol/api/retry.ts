/**
 * Generic retry engine for QQ Bot API requests.
 *
 * Public policies keep their existing shape. SDK-internal policies add
 * structured retry decisions, Retry-After handling, jitter and elapsed limits.
 */

import { ApiError, isApiError, isAbortError, type Logger } from "../types.js";
import { formatErrorMessage } from "../utils/format.js";
import { describePlatformError, shouldRetryOperation } from "./platform-errors.js";

export interface RetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  backoff: "exponential" | "fixed";
  shouldRetry?: (error: Error, attempt: number) => boolean;
  /** Optional cap for one computed delay, including Retry-After. */
  maxDelayMs?: number;
  /** Only gates whether another attempt may start; never interrupts a request. */
  maxElapsedMs?: number;
  /** Apply 0.5–1 jitter to computed delays. */
  jitter?: boolean;
  /** Honor ApiError.retryAfterMs when present. */
  respectRetryAfter?: boolean;
}

export interface PersistentRetryPolicy {
  timeoutMs: number;
  intervalMs: number;
  shouldPersistRetry: (error: Error) => boolean;
  /** Consecutive transient errors tolerated while polling. */
  maxTransientErrors?: number;
}

const DEFAULT_MAX_TRANSIENT_ERRORS = 0;

export async function withRetry<T>(
  fn: () => Promise<T>,
  policy: RetryPolicy,
  persistentPolicy?: PersistentRetryPolicy,
  logger?: Logger,
  signal?: AbortSignal,
): Promise<T> {
  let lastError: Error | null = null;
  const startedAt = Date.now();

  for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(formatErrorMessage(err));

      // A caller-requested abort is terminal: never retry it.
      if (isAbortError(lastError)) {
        throw lastError;
      }

      if (persistentPolicy?.shouldPersistRetry(lastError)) {
        (logger?.warn ?? logger?.error)?.(
          `[qqbot:retry] Hit persistent-retry trigger, entering persistent loop (timeout=${persistentPolicy.timeoutMs / 1000}s)`,
        );
        return await persistentRetryLoop(fn, persistentPolicy, logger, signal, lastError);
      }

      if (policy.shouldRetry?.(lastError, attempt) === false) {
        throw lastError;
      }

      if (attempt >= policy.maxRetries) {
        throw lastError;
      }

      if (policy.maxElapsedMs !== undefined && Date.now() - startedAt >= policy.maxElapsedMs) {
        logger?.error?.(
          `[qqbot:retry] Max elapsed time reached (${policy.maxElapsedMs}ms); not starting attempt ${attempt + 1}`,
        );
        throw lastError;
      }

      let delay = policy.backoff === "exponential" ? policy.baseDelayMs * 2 ** attempt : policy.baseDelayMs;
      if (policy.jitter) {
        delay = Math.round(delay * (0.5 + Math.random() * 0.5));
      }
      if (policy.respectRetryAfter && lastError instanceof ApiError && lastError.retryAfterMs !== undefined) {
        delay = Math.max(delay, lastError.retryAfterMs);
      }
      if (policy.maxDelayMs !== undefined && delay > policy.maxDelayMs) {
        logger?.error?.(
          `[qqbot:retry] Retry delay ${delay}ms exceeds maxDelayMs ${policy.maxDelayMs}ms; not retrying`,
        );
        throw lastError;
      }

      logger?.debug?.(
        `[qqbot:retry] Attempt ${attempt + 1} failed, retrying in ${delay}ms: ${lastError.message.slice(0, 100)}`,
      );
      await sleep(delay, signal, retryPath(lastError));
    }
  }

  throw lastError!;
}

async function persistentRetryLoop<T>(
  fn: () => Promise<T>,
  policy: PersistentRetryPolicy,
  logger?: Logger,
  signal?: AbortSignal,
  initialError?: Error,
): Promise<T> {
  const deadline = Date.now() + policy.timeoutMs;
  const maxTransientErrors = policy.maxTransientErrors ?? DEFAULT_MAX_TRANSIENT_ERRORS;
  let attempt = 0;
  let transientErrors = 0;
  let lastError: Error | null = initialError ?? null;

  while (Date.now() < deadline) {
    try {
      const result = await fn();
      logger?.debug?.(`[qqbot:retry] Persistent retry succeeded after ${attempt} retries`);
      return result;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(formatErrorMessage(err));

      if (isAbortError(lastError)) {
        throw lastError;
      }

      if (policy.shouldPersistRetry(lastError)) {
        transientErrors = 0;
      } else if (isTransientError(lastError) && transientErrors < maxTransientErrors) {
        transientErrors++;
        logger?.warn?.(
          `[qqbot:retry] Persistent retry saw transient error (${transientErrors}/${maxTransientErrors})`,
        );
      } else {
        logger?.error?.(`[qqbot:retry] Persistent retry: error is no longer retryable, aborting`);
        throw lastError;
      }

      attempt++;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }

      const retryAfterMs = lastError instanceof ApiError ? lastError.retryAfterMs : undefined;
      const requestedDelay = Math.max(policy.intervalMs, retryAfterMs ?? 0);
      if (requestedDelay > remaining) {
        logger?.error?.(
          `[qqbot:retry] Persistent retry delay ${requestedDelay}ms exceeds remaining ${remaining}ms; aborting`,
        );
        throw lastError;
      }
      const actualDelay = Math.min(requestedDelay, remaining);
      (logger?.warn ?? logger?.error)?.(
        `[qqbot:retry] Persistent retry #${attempt}: retrying in ${actualDelay}ms (remaining=${Math.round(remaining / 1000)}s)`,
      );
      await sleep(actualDelay, signal, retryPath(lastError));
    }
  }

  logger?.error?.(
    `[qqbot:retry] Persistent retry timed out after ${policy.timeoutMs / 1000}s (${attempt} attempts)`,
  );
  throw lastError ?? new Error(`Persistent retry timed out (${policy.timeoutMs / 1000}s)`);
}

function isTransientError(error: Error): boolean {
  if (!isApiError(error)) return false;
  const info = describePlatformError(error);
  if (info?.retry === "never" || info?.retry === "refresh-token") return false;
  if (error.reason === "network" || error.reason === "timeout") return true;
  return error.httpStatus === 429 || error.httpStatus >= 500;
}

function retryPath(error: Error): string {
  return isApiError(error) ? error.path : "retry";
}

function sleep(ms: number, signal?: AbortSignal, path = "retry"): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError(`Request aborted [${path}]`, 0, path, undefined, undefined, "aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiError(`Request aborted [${path}]`, 0, path, undefined, undefined, "aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ============ Public pre-built policies (kept unchanged for compatibility) ============

export const UPLOAD_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 1000,
  backoff: "exponential",
  shouldRetry: (error) => {
    const msg = error.message;
    return !(
      msg.includes("400") ||
      msg.includes("401") ||
      msg.includes("Invalid") ||
      msg.includes("timeout") ||
      msg.includes("Timeout")
    );
  },
};

export const COMPLETE_UPLOAD_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 2000,
  backoff: "exponential",
};

export const PART_FINISH_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 1000,
  backoff: "exponential",
};

// ============ Internal structured policies ============

const idempotentRetry = (retryOnTimeout: boolean) => (error: Error) =>
  shouldRetryOperation(error, { idempotent: true, retryOnTimeout });

/** `/files` upload: network/5xx/429; timeout is not retried. */
export const INTERNAL_UPLOAD_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 1000,
  backoff: "exponential",
  maxDelayMs: 30_000,
  maxElapsedMs: 5 * 60_000,
  jitter: true,
  respectRetryAfter: true,
  shouldRetry: idempotentRetry(false),
};

/** `complete_upload`: idempotent; timeout retry keeps existing behavior. */
export const INTERNAL_COMPLETE_UPLOAD_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 2000,
  backoff: "exponential",
  maxDelayMs: 30_000,
  maxElapsedMs: 10 * 60_000,
  jitter: true,
  respectRetryAfter: true,
  shouldRetry: idempotentRetry(true),
};

/** `upload_part_finish`: idempotent; `40093001` is handled by the persistent policy first. */
export const INTERNAL_PART_FINISH_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  baseDelayMs: 1000,
  backoff: "exponential",
  maxDelayMs: 30_000,
  maxElapsedMs: 10 * 60_000,
  jitter: true,
  respectRetryAfter: true,
  shouldRetry: idempotentRetry(true),
};

export const NO_RETRY_POLICY: RetryPolicy = {
  maxRetries: 0,
  baseDelayMs: 0,
  backoff: "fixed",
};

export function buildPartFinishPersistentPolicy(
  retryTimeoutMs?: number,
  retryableCodes: Set<number> = PART_FINISH_RETRYABLE_CODES,
  maxTransientErrors = 0,
): PersistentRetryPolicy {
  return {
    timeoutMs: retryTimeoutMs ?? 2 * 60 * 1000,
    intervalMs: 1000,
    maxTransientErrors,
    shouldPersistRetry: (error) => {
      if (retryableCodes.size === 0) {
        return false;
      }
      if (isApiError(error) && typeof error.bizCode === "number") {
        return retryableCodes.has(error.bizCode);
      }
      return false;
    },
  };
}

export const PART_FINISH_RETRYABLE_CODES: Set<number> = new Set([40093001]);
export const UPLOAD_PREPARE_FALLBACK_CODE = 40093002;
