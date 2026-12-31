/**
 * Platform business error-code registry.
 *
 * The registry classifies codes; it never decides retry on its own. Operation
 * policies combine the classification with idempotency before retrying.
 */

import { isAbortError, isApiError, type ApiError } from "../types.js";

export type PlatformErrorCategory =
  | "auth"
  | "rate-limit"
  | "dedupe"
  | "passive-reply"
  | "permission"
  | "validation"
  | "content"
  | "upload"
  | "audit"
  | "transient"
  | "unknown";

export type PlatformErrorRetry = "never" | "backoff" | "refresh-token" | "unspecified";

export interface PlatformErrorInfo {
  /** Canonical code after old→new normalization; the original stays in ApiError.bizCode. */
  code: number;
  category: PlatformErrorCategory;
  retry: PlatformErrorRetry;
}

type PlatformErrorRule = Omit<PlatformErrorInfo, "code">;

export const PLATFORM_ERROR_CODES: Readonly<Record<number, PlatformErrorRule | undefined>> = {
  // Auth
  40011027: { category: "auth", retry: "refresh-token" },

  // Rate limit
  100001: { category: "rate-limit", retry: "unspecified" }, // token endpoint
  40011003: { category: "rate-limit", retry: "unspecified" },
  40023001: { category: "rate-limit", retry: "unspecified" },
  40034100: { category: "rate-limit", retry: "never" }, // proactive message frequency
  40034133: { category: "rate-limit", retry: "never" }, // message send frequency
  40034145: { category: "rate-limit", retry: "never" }, // per-user daily limit
  40034146: { category: "rate-limit", retry: "never" }, // per-group daily limit
  40073001: { category: "rate-limit", retry: "never" }, // proactive message frequency
  40113004: { category: "rate-limit", retry: "never" }, // stream frame too fast; stream-specific

  // Dedupe
  40034014: { category: "dedupe", retry: "never" },
  40034136: { category: "dedupe", retry: "never" },
  40054005: { category: "dedupe", retry: "never" },

  // Passive reply
  40034005: { category: "passive-reply", retry: "never" },
  40034024: { category: "passive-reply", retry: "never" },
  40034025: { category: "passive-reply", retry: "never" },
  40034026: { category: "passive-reply", retry: "never" },
  40034027: { category: "passive-reply", retry: "never" },
  40034031: { category: "passive-reply", retry: "never" },
  40034036: { category: "passive-reply", retry: "never" },
  40034128: { category: "passive-reply", retry: "never" },

  // Permission and relationship
  11253: { category: "permission", retry: "never" }, // app has no API access
  304004: { category: "permission", retry: "never" }, // no ark permission
  40034035: { category: "permission", retry: "never" }, // C2C proactive not enabled
  40034102: { category: "permission", retry: "never" }, // user disabled proactive messages
  40034105: { category: "permission", retry: "never" }, // group proactive not enabled
  40054002: { category: "permission", retry: "never" }, // bot muted
  40054004: { category: "permission", retry: "never" }, // no friend relationship
  40054013: { category: "permission", retry: "never" }, // user rejected messages

  // Validation
  40034028: { category: "validation", retry: "never" },
  40034029: { category: "validation", retry: "never" },
  40034103: { category: "validation", retry: "never" },
  40054010: { category: "validation", retry: "never" },

  // Content
  40054007: { category: "content", retry: "never" },
  40054018: { category: "content", retry: "never" },

  // Upload
  40034004: { category: "upload", retry: "never" }, // rich media transfer failed
  40034032: { category: "upload", retry: "never" }, // invalid file_info
  40093001: { category: "upload", retry: "unspecified" }, // part_finish persistent retry
  40093002: { category: "upload", retry: "never" }, // upload daily limit

  // Audit
  40034120: { category: "audit", retry: "never" },
};

/** Old code → new code, used only for lookup. */
const PLATFORM_ERROR_CODE_ALIASES: Readonly<Record<number, number | undefined>> = {
  22009: 40034100,
  50002: 40113004,
  304023: 40034120,
  304080: 40034032,
  304103: 40034031,
};

const canonicalCode = (code: number): number => PLATFORM_ERROR_CODE_ALIASES[code] ?? code;

/** Normalize a platform code: numeric strings become numbers; other values are ignored. */
export function normalizeBizCode(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Returns undefined when there is no business code; returns unknown for unregistered codes. */
export function describePlatformError(error: unknown): PlatformErrorInfo | undefined {
  if (!isApiError(error) || error.bizCode === undefined) return undefined;

  const code = canonicalCode(error.bizCode);
  const rule = PLATFORM_ERROR_CODES[code];
  if (rule) return { code, ...rule };

  if (code >= 50_000_000 && code <= 59_999_999) {
    return { code, category: "transient", retry: "backoff" };
  }
  return { code, category: "unknown", retry: "unspecified" };
}

/** Matches either old or new codes. */
export function isPlatformErrorCode(error: unknown, ...codes: number[]): boolean {
  const info = describePlatformError(error);
  return info !== undefined && codes.some((code) => canonicalCode(code) === info.code);
}

/** Answers "is this rate limiting?"; it does not answer "may this be retried?". */
export function isRateLimitError(error: unknown): boolean {
  if (!isApiError(error)) return false;
  return error.httpStatus === 429 || describePlatformError(error)?.category === "rate-limit";
}

/** Internal operation-level retry rule. */
export interface OperationRetryRule {
  idempotent: boolean;
  retryOnTimeout: boolean;
  /** Operation-specific rule; returning undefined continues with the generic checks. */
  override?: (error: ApiError) => boolean | undefined;
}

/** Internal default retry decision for one operation. */
export function shouldRetryOperation(error: unknown, rule: OperationRetryRule): boolean {
  if (!isApiError(error) || isAbortError(error)) return false;

  const overridden = rule.override?.(error);
  if (overridden !== undefined) return overridden;

  if (!rule.idempotent) return false;
  if (error.reason === "timeout") return rule.retryOnTimeout;
  if (error.reason === "network") return true;

  const info = describePlatformError(error);
  if (info?.retry === "never" || info?.retry === "refresh-token") return false;
  if (info?.retry === "backoff") return true;

  return error.httpStatus === 429 || error.httpStatus >= 500;
}

/** Default advice for an idempotent operation that does not retry timeouts. */
export function isRetryableError(error: unknown): boolean {
  return shouldRetryOperation(error, { idempotent: true, retryOnTimeout: false });
}
