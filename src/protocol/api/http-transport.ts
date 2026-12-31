/**
 * Internal single-request transport and executor.
 *
 * The transport performs one HTTP exchange and reads the whole response body
 * while the request signal is still active. Retry stays in the operation layer.
 */

import * as https from "node:https";
import { ApiError } from "../types.js";
import { resolveTimeoutMs } from "../utils/timeout.js";

export interface HttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  /** Path written into ApiError.path; never the full URL for presigned requests. */
  errorPath: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RawHttpResponse {
  status: number;
  headers: Headers;
  body: Uint8Array;
  traceId?: string;
}

export interface HttpTransport {
  execute(request: HttpRequest, signal: AbortSignal): Promise<RawHttpResponse>;
}

export class FetchTransport implements HttpTransport {
  async execute(request: HttpRequest, signal: AbortSignal): Promise<RawHttpResponse> {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body ?? undefined,
      signal,
    });
    let body: Uint8Array;
    try {
      body = typeof response.arrayBuffer === "function"
        ? new Uint8Array(await response.arrayBuffer())
        : new TextEncoder().encode(await response.text());
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      const readError = new Error(
        `Failed to read response body: ${error instanceof Error ? error.message : String(error)}`,
      ) as Error & { status?: number; headers?: Headers };
      readError.status = response.status;
      readError.headers = response.headers;
      throw readError;
    }
    return {
      status: response.status,
      headers: response.headers,
      body,
      traceId: response.headers.get("x-tps-trace-id") ?? undefined,
    };
  }
}



/** Parse a Retry-After header expressed in seconds or as an HTTP-date. */
export function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** Node `https` transport for large presigned PUTs and long-running uploads. */
export class NodeHttpsTransport implements HttpTransport {
  execute(request: HttpRequest, signal: AbortSignal): Promise<RawHttpResponse> {
    return new Promise((resolve, reject) => {
      const body = request.body ?? null;
      const headers: Record<string, string> = { ...(request.headers ?? {}) };
      if (body !== null && headers["Content-Length"] === undefined && headers["content-length"] === undefined) {
        const length = typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
        headers["Content-Length"] = String(length);
      }

      const req = https.request(
        request.url,
        { method: request.method, headers, signal },
        (res) => {
          const chunks: Buffer[] = [];
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              responseHeaders.set(key, Array.isArray(value) ? value.join(", ") : String(value));
            }
            resolve({
              status: res.statusCode ?? 0,
              headers: responseHeaders,
              body: Buffer.concat(chunks),
              traceId: res.headers["x-tps-trace-id"]?.toString(),
            });
          };
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", finish);
          res.on("end", finish);
        },
      );
      req.on("error", reject);
      req.end(body ?? undefined);
    });
  }
}

interface ComposedSignal {
  signal: AbortSignal;
  firstCause: () => "aborted" | "timeout" | undefined;
  dispose: () => void;
}

function composeSignal(
  external: AbortSignal | undefined,
  timeoutMs: number,
): ComposedSignal {
  const controller = new AbortController();
  let firstCause: "aborted" | "timeout" | undefined;

  const timeout = setTimeout(() => {
    firstCause ??= "timeout";
    controller.abort(new DOMException("The request timed out", "TimeoutError"));
  }, timeoutMs);

  const onExternalAbort = () => {
    firstCause ??= "aborted";
    controller.abort(external?.reason);
  };
  if (external?.aborted) {
    firstCause = "aborted";
    controller.abort(external.reason);
  } else {
    external?.addEventListener("abort", onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    firstCause: () => firstCause,
    dispose: () => {
      clearTimeout(timeout);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

/** Execute exactly one HTTP request; never retries. */
export async function executeOnce(
  request: HttpRequest,
  transport: HttpTransport,
  defaultTimeoutMs: number,
): Promise<RawHttpResponse> {
  if (request.signal?.aborted) {
    throw new ApiError(
      `Request aborted [${request.errorPath}]`,
      0,
      request.errorPath,
      undefined,
      undefined,
      "aborted",
    );
  }

  const timeout = resolveTimeoutMs(request.timeoutMs, defaultTimeoutMs);
  const composed = composeSignal(request.signal, timeout);

  try {
    return await transport.execute(request, composed.signal);
  } catch (error) {
    if (error instanceof ApiError) throw error;

    // Classify by the first cause, not by the exception name: fetch may reject
    // with TimeoutError, a custom abort reason, or a wrapped body-read error.
    const cause = composed.firstCause();
    if (cause === "aborted") {
      throw new ApiError(
        `Request aborted [${request.errorPath}]`,
        0,
        request.errorPath,
        undefined,
        undefined,
        "aborted",
        { cause: error },
      );
    }
    if (cause === "timeout") {
      throw new ApiError(
        `Request timeout [${request.errorPath}]: exceeded ${timeout}ms`,
        0,
        request.errorPath,
        undefined,
        undefined,
        "timeout",
        { cause: error },
      );
    }

    const partialStatus = (error as { status?: number }).status;
    if (typeof partialStatus === "number") {
      const partialHeaders = (error as { headers?: Headers }).headers;
      throw new ApiError(
        `Failed to read response [${request.errorPath}]: ${error instanceof Error ? error.message : String(error)}`,
        partialStatus,
        request.errorPath,
        undefined,
        undefined,
        "network",
        { cause: error, traceId: partialHeaders?.get("x-tps-trace-id") ?? undefined },
      );
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new ApiError(
        `Request aborted [${request.errorPath}]`,
        0,
        request.errorPath,
        undefined,
        undefined,
        "aborted",
        { cause: error },
      );
    }
    const causeMessage = error instanceof Error && error.cause instanceof Error
      ? ` (cause: ${error.cause.message})`
      : "";
    throw new ApiError(
      `Network error [${request.errorPath}]: ${error instanceof Error ? error.message : String(error)}${causeMessage}`,
      0,
      request.errorPath,
      undefined,
      undefined,
      "network",
      { cause: error },
    );
  } finally {
    composed.dispose();
  }
}
