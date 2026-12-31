/**
 * Core HTTP client for the QQ Open Platform REST API.
 *
 * - `ApiClient` is an instance — config (baseUrl, timeout, logger, UA)
 *   is injected via the constructor, eliminating module-level globals.
 * - Throws structured `ApiError` with httpStatus, bizCode, and path fields.
 * - Detects HTML error pages from CDN/gateway and returns user-friendly messages.
 */

import { ApiError, isApiError, type ApiClientConfig, type Logger } from "../types.js";
import { resolveTimeoutMs } from "../utils/timeout.js";
import { executeOnce, FetchTransport, parseRetryAfterMs, type RawHttpResponse } from "./http-transport.js";
import { normalizeBizCode } from "./platform-errors.js";

const DEFAULT_BASE_URL = "https://api.bot.qq.com";
const DEFAULT_TIMEOUT_MS = 30_000;
const FILE_UPLOAD_TIMEOUT_MS = 120_000;

export interface RequestOptions {
  timeoutMs?: number;
  redactBodyKeys?: string[];
  uploadRequest?: boolean;
  /** Optional caller cancellation signal; aborted requests throw an `ApiError` with status 0. */
  signal?: AbortSignal;
  /** `none` skips body parsing for delete-style operations; HTML interception is still checked. */
  responseType?: "json" | "text" | "bytes" | "none";
  /** Treat 204/205 as a successful empty response instead of throwing. */
  allowEmptyResponse?: boolean;
}

function redactResponseBody(body: string): string {
  return body
    .replace(/"access_token"\s*:\s*"[^"]+"/g, '"access_token":"***"')
    .replace(/"presigned_url"\s*:\s*"[^"]+"/g, '"presigned_url":"***"')
    .replace(/"preview_url"\s*:\s*"[^"]+"/g, '"preview_url":"***"');
}


/**
 * Stateful HTTP client for the QQ Open Platform.
 */
export class ApiClient {
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly fileUploadTimeoutMs: number;
  private readonly logger?: Logger;
  private readonly resolveUserAgent: () => string;
  private readonly transport = new FetchTransport();

  constructor(config: ApiClientConfig = {}) {
    this.baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fileUploadTimeoutMs = config.fileUploadTimeoutMs ?? FILE_UPLOAD_TIMEOUT_MS;
    this.logger = config.logger;
    const ua = config.userAgent ?? "qqbot-nodejs/unknown";
    this.resolveUserAgent = typeof ua === "function" ? ua : () => ua;
  }

  async request<T = unknown>(
    accessToken: string,
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;

    const headers: Record<string, string> = {
      Authorization: `QQBot ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": this.resolveUserAgent(),
    };

    const isFileUpload =
      options?.uploadRequest === true ||
      path.includes("/files") ||
      path.includes("/upload_prepare") ||
      path.includes("/upload_part_finish");
    const defaultTimeout = isFileUpload ? this.fileUploadTimeoutMs : this.defaultTimeoutMs;

    this.logger?.debug?.(`[qqbot:api] >>> ${method} ${url} (timeout: ${resolveTimeoutMs(options?.timeoutMs, defaultTimeout)}ms)`);
    if (body && this.logger?.debug) {
      const logBody = { ...(body as Record<string, unknown>) };
      for (const key of options?.redactBodyKeys ?? ["file_data"]) {
        if (typeof logBody[key] === "string") {
          logBody[key] = `<redacted ${logBody[key].length} chars>`;
        }
      }
      this.logger.debug(`[qqbot:api] >>> Body: ${JSON.stringify(logBody)}`);
    }

    let raw: RawHttpResponse;
    try {
      raw = await executeOnce(
        {
          method,
          url,
          headers,
          body: body === undefined || body === null ? undefined : JSON.stringify(body),
          errorPath: path,
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        },
        this.transport,
        defaultTimeout,
      );
    } catch (err) {
      if (isApiError(err)) {
        if (err.reason === "aborted") {
          this.logger?.debug?.(`[qqbot:api] <<< Aborted [${path}]`);
        } else {
          this.logger?.error?.(`[qqbot:api] <<< ${err.reason ?? "error"} [${path}]`);
        }
      }
      throw err;
    }

    const status = raw.status;
    const responseHeaders = raw.headers;
    const ok = status >= 200 && status < 300;
    const traceId = raw.traceId;
    const rawBody = new TextDecoder().decode(raw.body);

    this.logger?.info?.(
      `[qqbot:api] <<< Status: ${status}${traceId ? ` | TraceId: ${traceId}` : ""}`,
    );
    this.logger?.debug?.(`[qqbot:api] <<< Body: ${redactResponseBody(rawBody)}`);

    const contentType = responseHeaders.get("content-type") ?? "";
    const isHtmlResponse = contentType.includes("text/html") || rawBody.trimStart().startsWith("<");
    const retryAfterMs = status === 429 || status >= 500
      ? parseRetryAfterMs(responseHeaders.get("retry-after"))
      : undefined;

    if (!ok) {
      if (isHtmlResponse) {
        const statusHint =
          status === 502 || status === 503 || status === 504
            ? "Open platform service is temporarily unavailable"
            : status === 429
              ? "Too many requests"
              : `Open platform returned HTTP ${status}`;
        throw new ApiError(`${statusHint} [${path}], please retry later`, status, path, undefined, undefined, undefined, {
          traceId,
          retryAfterMs,
        });
      }

      try {
        const error = JSON.parse(rawBody) as {
          message?: string;
          code?: number | string;
          err_code?: number | string;
        };
        const bizCode = normalizeBizCode(error.code) ?? normalizeBizCode(error.err_code);
        throw new ApiError(
          `API Error [${path}]: ${error.message ?? rawBody}`,
          status,
          path,
          bizCode,
          error.message,
          undefined,
          { traceId, retryAfterMs },
        );
      } catch (parseErr) {
        if (parseErr instanceof ApiError) {
          throw parseErr;
        }
        throw new ApiError(
          `API Error [${path}] HTTP ${status}: ${rawBody.slice(0, 200)}`,
          status,
          path,
          undefined,
          undefined,
          undefined,
          { traceId, retryAfterMs },
        );
      }
    }

    if (isHtmlResponse) {
      throw new ApiError(
        `QQ server returned a non-JSON response [${path}], possibly a temporary failure; please retry later`,
        status,
        path,
        undefined,
        undefined,
        undefined,
        { traceId },
      );
    }

    if (options?.responseType === "none") {
      return undefined as T;
    }
    if (status === 204 || status === 205) {
      if (options?.allowEmptyResponse) {
        return undefined as T;
      }
      throw new ApiError(
        `Open platform returned an empty response [${path}]`,
        status,
        path,
        undefined,
        undefined,
        undefined,
        { traceId },
      );
    }
    if (options?.responseType === "text") {
      return rawBody as T;
    }
    if (options?.responseType === "bytes") {
      return raw.body as T;
    }

    try {
      return JSON.parse(rawBody) as T;
    } catch (error) {
      throw new ApiError(
        `Open platform returned a malformed response [${path}]; please retry later`,
        status,
        path,
        undefined,
        undefined,
        undefined,
        { cause: error, traceId },
      );
    }
  }
}
