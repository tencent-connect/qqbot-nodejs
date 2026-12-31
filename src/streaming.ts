/**
 * High-level helpers for QQ Bot C2C stream messages.
 *
 * QQ 开放平台只对 C2C（私聊）开放 stream_messages API。本模块提供一个
 * 简单的 sequencer，把上层应用的「逐字/逐 token 输出」适配为 QQ 协议
 * 要求的 `index + msg_seq` 序列。
 */

import { MessageApi } from "./protocol/api/messages.js";
import {
  describePlatformError,
  isPlatformErrorCode,
} from "./protocol/api/platform-errors.js";
import { getNextMsgSeq } from "./protocol/api/routes.js";
import {
  StreamContentType,
  StreamInputMode,
  StreamInputState,
  type Credentials,
  ApiError,
  isApiError,
  type Logger,
  type MessageResponse,
  type OperationOptions,
  type StreamMessageRequest,
} from "./protocol/types.js";
import { formatErrorMessage } from "./protocol/utils/format.js";

/** Throttle constants — match QQ open platform best practice. */
const DEFAULT_THROTTLE_MS = 500;
const MIN_THROTTLE_MS = 300;

export interface StreamSessionOptions extends OperationOptions {
  /** Target user openid. */
  openid: string;
  /** Inbound message id used to anchor the reply. */
  msgId: string;
  /** Credentials. */
  creds: Credentials;
  /**
   * Optional event id passed to QQ open platform `stream_messages`. Defaults
   * to the inbound `msgId` — matches QQ's expectation that this field carries
   * the originating message id, not a freshly-generated UUID.
   */
  eventId?: string;
  /** Throttle interval between flushes (ms). Default 500ms, min 300ms. */
  throttleMs?: number;
  /** Logger. */
  logger?: Logger;
}

/**
 * Lightweight controller for QQ C2C stream messages.
 *
 * Usage:
 * ```ts
 * const stream = bot.openStream({ target });
 * for (const chunk of chunks) {
 *   await stream.update(currentText);  // currentText is the full text so far
 * }
 * await stream.complete();             // marks input_state = DONE
 * ```
 *
 * Important: `update()` expects the *full* current message text, not the
 * delta. The QQ API uses `input_mode=replace` semantics — each frame
 * replaces the previous one in place.
 */
/** Maximum number of retries on rate-limit (429 / 50002). */
const MAX_FLUSH_RETRIES = 3;
/** Upper bound for a server-requested stream retry delay. */
const MAX_STREAM_RETRY_AFTER_MS = 30_000;
/** Base delay for exponential backoff on rate-limit (ms). */
const RATE_LIMIT_BASE_DELAY_MS = 1000;

export class StreamSession {
  private readonly api: MessageApi;
  private readonly opts: StreamSessionOptions;
  private readonly throttleMs: number;
  private readonly eventId: string;

  private streamMsgId: string | undefined;
  private index = 0;
  /**
   * `msg_seq` for the current stream session. QQ open platform expects all
   * frames in one stream to share the same `msg_seq` (only `index` advances).
   */
  private msgSeq: number | null = null;
  private lastFlushAt = 0;
  private lastSentText = "";
  private pendingText = "";
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private flushInProgress = false;
  private flushPromise: Promise<MessageResponse | undefined> | null = null;
  private isCompleted = false;
  private aborted = false;
  private readonly internalAbort = new AbortController();
  private readonly combinedAbort = new AbortController();
  private readonly onSignalAbort?: () => void;

  constructor(api: MessageApi, opts: StreamSessionOptions) {
    this.api = api;
    this.opts = opts;
    this.throttleMs = Math.max(opts.throttleMs ?? DEFAULT_THROTTLE_MS, MIN_THROTTLE_MS);
    this.eventId = opts.eventId ?? opts.msgId;
    this.internalAbort.signal.addEventListener(
      "abort",
      () => this.combinedAbort.abort(new DOMException("The stream was cancelled", "AbortError")),
      { once: true },
    );
    if (opts.signal) {
      if (opts.signal.aborted) {
        this.aborted = true;
        this.combinedAbort.abort(opts.signal.reason);
      } else {
        this.onSignalAbort = () => {
          this.aborted = true;
          this.combinedAbort.abort(opts.signal?.reason);
          if (this.pendingTimer) {
            clearTimeout(this.pendingTimer);
            this.pendingTimer = null;
          }
        };
        opts.signal.addEventListener("abort", this.onSignalAbort, { once: true });
      }
    }
  }

  /**
   * Update the current full message text. Will be sent at most once per
   * throttle window.
   */
  async update(fullText: string): Promise<void> {
    this.ensureNotAborted();
    if (this.isCompleted) {
      return;
    }
    this.pendingText = fullText;
    const now = Date.now();
    const elapsed = now - this.lastFlushAt;

    if (this.flushInProgress) {
      // A flush is in flight — leave pendingText for the trailing flush.
      return;
    }

    if (elapsed >= this.throttleMs) {
      await this.flush(StreamInputState.GENERATING);
      return;
    }

    if (!this.pendingTimer) {
      const wait = this.throttleMs - elapsed;
      this.pendingTimer = setTimeout(() => {
        this.pendingTimer = null;
        if (!this.isCompleted) {
          this.flush(StreamInputState.GENERATING).catch((err) => {
            this.opts.logger?.error?.(
              `[qqbot:stream] throttle flush error: ${formatErrorMessage(err)}`,
            );
          });
        }
      }, wait);
    }
  }

  /** Mark the stream as DONE. Sends a final frame with the latest text. */
  async complete(): Promise<MessageResponse | undefined> {
    this.ensureNotAborted();
    if (this.isCompleted) {
      return undefined;
    }
    this.isCompleted = true;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    // 等待当前正在进行的 flush 完成，避免 DONE 帧被跳过
    if (this.flushPromise) {
      await this.flushPromise.catch(() => {});
    }
    try {
      return await this.flush(StreamInputState.DONE);
    } finally {
      this.cleanupSignalListener();
    }
  }

  /** Force-cancel without sending a DONE frame (caller must clean up). */
  cancel(): void {
    this.isCompleted = true;
    this.internalAbort.abort();
    this.cleanupSignalListener();
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

  private ensureNotAborted(): void {
    if (this.aborted || this.opts.signal?.aborted) {
      throw new ApiError(
        `Request aborted [/v2/users/${this.opts.openid}/stream_messages]`,
        0,
        `/v2/users/${this.opts.openid}/stream_messages`,
        undefined,
        undefined,
        "aborted",
      );
    }
  }

  private cleanupSignalListener(): void {
    if (this.onSignalAbort) {
      this.opts.signal?.removeEventListener("abort", this.onSignalAbort);
    }
  }

  private async delay(ms: number): Promise<void> {
    const external = this.opts.signal;
    const internal = this.internalAbort.signal;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      const cleanup = () => {
        clearTimeout(timer);
        external?.removeEventListener("abort", onExternalAbort);
        internal.removeEventListener("abort", onInternalAbort);
      };
      const onExternalAbort = () => {
        cleanup();
        reject(new ApiError(
          `Request aborted [/v2/users/${this.opts.openid}/stream_messages]`,
          0,
          `/v2/users/${this.opts.openid}/stream_messages`,
          undefined,
          undefined,
          "aborted",
        ));
      };
      const onInternalAbort = () => {
        cleanup();
        resolve();
      };

      if (external?.aborted) {
        onExternalAbort();
        return;
      }
      if (internal.aborted) {
        onInternalAbort();
        return;
      }

      external?.addEventListener("abort", onExternalAbort, { once: true });
      internal.addEventListener("abort", onInternalAbort, { once: true });
    });
  }

  // ============ Internal ============

  private async flush(state: StreamInputState): Promise<MessageResponse | undefined> {
    this.ensureNotAborted();
    if (this.flushInProgress) {
      return undefined;
    }
    if (this.pendingText === this.lastSentText && state !== StreamInputState.DONE) {
      return undefined;
    }
    this.flushInProgress = true;
    const promise = this.doFlush(state);
    this.flushPromise = promise;
    return promise;
  }

  private async doFlush(state: StreamInputState): Promise<MessageResponse | undefined> {
    let flushFailed = false;
    try {
      const text = this.pendingText;
      if (this.msgSeq === null) {
        this.msgSeq = getNextMsgSeq(this.opts.msgId);
      }
      const currentIndex = this.index++;
      const req: StreamMessageRequest = {
        input_mode: StreamInputMode.REPLACE,
        input_state: state,
        content_type: StreamContentType.MARKDOWN,
        content_raw: text,
        event_id: this.eventId,
        msg_id: this.opts.msgId,
        msg_seq: this.msgSeq,
        index: currentIndex,
      };
      if (this.streamMsgId) {
        req.stream_msg_id = this.streamMsgId;
      }

      const resp = await this.sendWithRetry(req);
      if (resp?.id && !this.streamMsgId) {
        this.streamMsgId = resp.id;
      }
      this.lastSentText = text;
      this.lastFlushAt = Date.now();
      return resp;
    } catch (err) {
      flushFailed = true;
      this.opts.logger?.error?.(
        `[qqbot:stream] flush failed (state=${state}): ${formatErrorMessage(err)}`,
      );
      throw err;
    } finally {
      this.flushInProgress = false;
      // Trailing flush if more text arrived during the in-flight call.
      // Skip trailing flush on failure to avoid retry storm.
      if (
        !flushFailed &&
        !this.isCompleted &&
        this.pendingText !== this.lastSentText &&
        !this.pendingTimer &&
        state !== StreamInputState.DONE
      ) {
        await this.flush(StreamInputState.GENERATING);
      }
    }
  }

  /**
   * Send a stream message with exponential backoff on rate-limit errors.
   * QQ returns err_code 50002 or HTTP 429 when rate-limited.
   */
  private async sendWithRetry(req: StreamMessageRequest): Promise<MessageResponse | undefined> {
    for (let attempt = 0; attempt <= MAX_FLUSH_RETRIES; attempt++) {
      if (this.internalAbort.signal.aborted) return undefined;
      try {
        return await this.api.sendC2CStreamMessage(
          this.opts.creds,
          this.opts.openid,
          req,
          { signal: this.combinedAbort.signal, timeoutMs: this.opts.timeoutMs },
        );
      } catch (err: unknown) {
        if (this.opts.signal?.aborted) throw err;
        if (this.internalAbort.signal.aborted) return undefined;
        if (!this.isRateLimitError(err) || attempt >= MAX_FLUSH_RETRIES) {
          throw err;
        }
        const retryAfterMs = isApiError(err) ? err.retryAfterMs : undefined;
        if (retryAfterMs !== undefined && retryAfterMs > MAX_STREAM_RETRY_AFTER_MS) {
          throw err;
        }
        const delay = Math.max(RATE_LIMIT_BASE_DELAY_MS * Math.pow(2, attempt), retryAfterMs ?? 0);
        this.opts.logger?.debug?.(
          `[qqbot:stream] rate limited, retry ${attempt + 1}/${MAX_FLUSH_RETRIES} after ${delay}ms`,
        );
        await this.delay(delay);
        if (this.internalAbort.signal.aborted) return undefined;
        // Advance index for the retry to avoid stale index conflict
        req.index = this.index++;
      }
    }
    return undefined;
  }

  /** Retry only stream throttling that the platform explicitly reports as retryable. */
  private isRateLimitError(err: unknown): boolean {
    if (!isApiError(err)) return false;
    return isPlatformErrorCode(err, 40113004)
      || (err.httpStatus === 429 && describePlatformError(err)?.retry !== "never");
  }
}
