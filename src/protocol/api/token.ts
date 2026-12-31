/**
 * Token management for the QQ Open Platform.
 *
 * Per-appId token manager with caching, singleflight, and background refresh.
 * All state encapsulated in the class — no module-level globals.
 */

import { ApiError, type Logger, type OperationOptions } from "../types.js";
import { formatErrorMessage } from "../utils/format.js";
import { executeOnce, FetchTransport, parseRetryAfterMs } from "./http-transport.js";
import { normalizeBizCode } from "./platform-errors.js";
import { resolveTimeoutMs } from "../utils/timeout.js";

const DEFAULT_TOKEN_BASE_URL = "https://api.bot.qq.com";
const TOKEN_PATH = "/app/getAppAccessToken";
const DEFAULT_TOKEN_TIMEOUT_MS = 10_000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;

interface CachedToken {
  token: string;
  expiresAt: number;
  appId: string;
}

export interface BackgroundRefreshOptions {
  refreshAheadMs?: number;
  randomOffsetMs?: number;
  minRefreshIntervalMs?: number;
  retryDelayMs?: number;
}

export class TokenManager {
  private readonly cache = new Map<string, CachedToken>();
  private readonly fetchPromises = new Map<string, Promise<string>>();
  private readonly refreshControllers = new Map<string, AbortController>();
  private readonly logger?: Logger;
  private readonly resolveUserAgent: () => string;
  private readonly baseUrl: string;
  private readonly transport = new FetchTransport();

  constructor(config?: { logger?: Logger; userAgent?: string | (() => string); baseUrl?: string }) {
    this.logger = config?.logger;
    const ua = config?.userAgent ?? "qqbot-nodejs/unknown";
    this.resolveUserAgent = typeof ua === "function" ? ua : () => ua;
    this.baseUrl = config?.baseUrl ?? DEFAULT_TOKEN_BASE_URL;
  }

  async getAccessToken(
    appId: string,
    clientSecret: string,
    options: OperationOptions = {},
  ): Promise<string> {
    if (options.signal?.aborted) {
      throw new ApiError(`Request aborted [${TOKEN_PATH}]`, 0, TOKEN_PATH, undefined, undefined, "aborted");
    }
    if (options.timeoutMs !== undefined) {
      resolveTimeoutMs(options.timeoutMs, DEFAULT_TOKEN_TIMEOUT_MS);
    }
    const normalizedId = appId.trim();
    const cached = this.cache.get(normalizedId);

    const refreshAheadMs = cached
      ? Math.min(FIVE_MINUTES_MS, (cached.expiresAt - Date.now()) / 3)
      : 0;

    if (cached && Date.now() < cached.expiresAt - refreshAheadMs) {
      return cached.token;
    }

    let pending = this.fetchPromises.get(normalizedId);
    if (pending) {
      this.logger?.debug?.(`[qqbot:token:${normalizedId}] Fetch in progress, reusing promise`);
      return this.waitForToken(pending, options);
    }

    pending = (async () => {
      try {
        return await this.doFetchToken(normalizedId, clientSecret);
      } finally {
        this.fetchPromises.delete(normalizedId);
      }
    })();

    this.fetchPromises.set(normalizedId, pending);
    return this.waitForToken(pending, options);
  }

  /**
   * A caller's signal/timeout only cancels its own wait. The shared token
   * request keeps running for other callers.
   */
  private waitForToken(pending: Promise<string>, options: OperationOptions): Promise<string> {
    const { signal, timeoutMs } = options;
    if (!signal && timeoutMs === undefined) return pending;

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const fail = (reason: "aborted" | "timeout") => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ApiError(`Token wait ${reason} [${TOKEN_PATH}]`, 0, TOKEN_PATH, undefined, undefined, reason));
      };
      const onAbort = () => fail("aborted");

      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => fail("timeout"), resolveTimeoutMs(timeoutMs, DEFAULT_TOKEN_TIMEOUT_MS));
      }

      pending.then(
        (token) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(token);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  }

  clearCache(appId?: string): void {
    if (appId) {
      this.cache.delete(appId.trim());
      this.logger?.debug?.(`[qqbot:token:${appId}] Cache cleared`);
    } else {
      this.cache.clear();
      this.logger?.debug?.(`[token] All caches cleared`);
    }
  }

  getStatus(appId: string): {
    status: "valid" | "expired" | "refreshing" | "none";
    expiresAt: number | null;
  } {
    if (this.fetchPromises.has(appId)) {
      return { status: "refreshing", expiresAt: this.cache.get(appId)?.expiresAt ?? null };
    }
    const cached = this.cache.get(appId);
    if (!cached) {
      return { status: "none", expiresAt: null };
    }
    const remaining = cached.expiresAt - Date.now();
    const isValid = remaining > Math.min(FIVE_MINUTES_MS, remaining / 3);
    return { status: isValid ? "valid" : "expired", expiresAt: cached.expiresAt };
  }

  startBackgroundRefresh(
    appId: string,
    clientSecret: string,
    options?: BackgroundRefreshOptions,
  ): void {
    if (this.refreshControllers.has(appId)) {
      this.logger?.info?.(`[qqbot:token:${appId}] Background refresh already running`);
      return;
    }

    const {
      refreshAheadMs = 5 * 60 * 1000,
      randomOffsetMs = 30 * 1000,
      minRefreshIntervalMs = 60 * 1000,
      retryDelayMs = 5 * 1000,
    } = options ?? {};

    const controller = new AbortController();
    this.refreshControllers.set(appId, controller);
    const { signal } = controller;

    const loop = async () => {
      this.logger?.info?.(`[qqbot:token:${appId}] Background refresh started`);

      while (!signal.aborted) {
        try {
          await this.getAccessToken(appId, clientSecret);
          const cached = this.cache.get(appId);

          if (cached) {
            const expiresIn = cached.expiresAt - Date.now();
            const randomOffset = Math.random() * randomOffsetMs;
            const refreshIn = Math.max(
              expiresIn - refreshAheadMs - randomOffset,
              minRefreshIntervalMs,
            );
            this.logger?.debug?.(
              `[qqbot:token:${appId}] Next refresh in ${Math.round(refreshIn / 1000)}s`,
            );
            await this.abortableSleep(refreshIn, signal);
          } else {
            await this.abortableSleep(minRefreshIntervalMs, signal);
          }
        } catch (err) {
          if (signal.aborted) {
            break;
          }
          this.logger?.error?.(
            `[qqbot:token:${appId}] Background refresh failed: ${formatErrorMessage(err)}`,
          );
          await this.abortableSleep(retryDelayMs, signal);
        }
      }

      // Only release the slot we own: a stop→start cycle may already have
      // registered a replacement loop for the same appId.
      if (this.refreshControllers.get(appId) === controller) {
        this.refreshControllers.delete(appId);
      }
      this.logger?.info?.(`[qqbot:token:${appId}] Background refresh stopped`);
    };

    loop().catch((err) => {
      if (this.refreshControllers.get(appId) === controller) {
        this.refreshControllers.delete(appId);
        this.logger?.error?.(
          `[qqbot:token:${appId}] Background refresh crashed: ${formatErrorMessage(err)}`,
        );
      }
    });
  }

  stopBackgroundRefresh(appId?: string): void {
    if (appId) {
      const ctrl = this.refreshControllers.get(appId);
      if (ctrl) {
        ctrl.abort();
        this.refreshControllers.delete(appId);
      }
    } else {
      for (const ctrl of this.refreshControllers.values()) {
        ctrl.abort();
      }
      this.refreshControllers.clear();
    }
  }

  isBackgroundRefreshRunning(appId?: string): boolean {
    if (appId) {
      return this.refreshControllers.has(appId);
    }
    return this.refreshControllers.size > 0;
  }

  private async doFetchToken(appId: string, clientSecret: string): Promise<string> {
    const url = `${this.baseUrl}${TOKEN_PATH}`;
    this.logger?.debug?.(`[qqbot:token:${appId}] >>> POST ${url}`);

    const raw = await executeOnce(
      {
        method: "POST",
        url,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": this.resolveUserAgent(),
        },
        body: JSON.stringify({ appId, clientSecret }),
        errorPath: TOKEN_PATH,
        timeoutMs: DEFAULT_TOKEN_TIMEOUT_MS,
      },
      this.transport,
      DEFAULT_TOKEN_TIMEOUT_MS,
    );

    const rawBody = new TextDecoder().decode(raw.body);
    const traceId = raw.traceId;
    this.logger?.debug?.(
      `[qqbot:token:${appId}] <<< ${raw.status}${traceId ? ` | TraceId: ${traceId}` : ""}`,
    );
    const logBody = rawBody.replace(/"access_token"\s*:\s*"[^"]+"/g, '"access_token": "***"');
    this.logger?.debug?.(`[qqbot:token:${appId}] <<< Body: ${logBody}`);

    const retryAfterMs = raw.status === 429 || raw.status >= 500
      ? parseRetryAfterMs(raw.headers.get("retry-after"))
      : undefined;
    const contentType = raw.headers.get("content-type") ?? "";
    if (contentType.includes("text/html") || rawBody.trimStart().startsWith("<")) {
      throw new ApiError(
        `Token fetch failed [${TOKEN_PATH}]: HTTP ${raw.status} (non-JSON response)`,
        raw.status,
        TOKEN_PATH,
        undefined,
        rawBody.slice(0, 200),
        undefined,
        { traceId, retryAfterMs },
      );
    }

    let data: { access_token?: string; expires_in?: number; code?: unknown; err_code?: unknown; message?: string };
    try {
      data = JSON.parse(rawBody);
    } catch (err) {
      if (raw.status < 200 || raw.status >= 300) {
        throw new ApiError(
          `Token fetch failed [${TOKEN_PATH}]: HTTP ${raw.status}`,
          raw.status,
          TOKEN_PATH,
          undefined,
          rawBody.slice(0, 200),
          undefined,
          { traceId, retryAfterMs, cause: err },
        );
      }
      throw new ApiError(
        `Failed to parse access_token response [${TOKEN_PATH}]: ${formatErrorMessage(err)}`,
        raw.status,
        TOKEN_PATH,
        undefined,
        undefined,
        undefined,
        { cause: err, traceId },
      );
    }

    const bizCode = normalizeBizCode(data.code) ?? normalizeBizCode(data.err_code);
    const effectiveRetryAfterMs = retryAfterMs ?? (bizCode === 100001
      ? parseRetryAfterMs(raw.headers.get("retry-after"))
      : undefined);
    if (raw.status < 200 || raw.status >= 300 || !data.access_token) {
      throw new ApiError(
        `Token fetch failed [${TOKEN_PATH}]: HTTP ${raw.status}${data.message ? ` — ${data.message}` : ""}`,
        raw.status,
        TOKEN_PATH,
        bizCode,
        data.message,
        undefined,
        { traceId, retryAfterMs: effectiveRetryAfterMs },
      );
    }

    const expiresAt = Date.now() + (data.expires_in ?? 7200) * 1000;
    this.cache.set(appId, { token: data.access_token, expiresAt, appId });
    this.logger?.debug?.(
      `[qqbot:token:${appId}] Cached, expires at: ${new Date(expiresAt).toISOString()}`,
    );

    return data.access_token;
  }

  private abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
