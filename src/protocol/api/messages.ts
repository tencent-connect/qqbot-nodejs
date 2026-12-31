/**
 * Message-sending API for the QQ Open Platform.
 */

import type {
  ChatScope,
  Credentials,
  InlineKeyboard,
  Logger,
  MessageResponse,
  OperationOptions,
  OutboundMeta,
  StreamMessageRequest,
} from "../types.js";
import { formatErrorMessage } from "../utils/format.js";
import { ApiClient } from "./api-client.js";
import {
  channelMessagePath,
  dmMessagePath,
  gatewayPath,
  interactionPath,
  messagePath,
  resolveReplyIds,
  resolveReplyMsgSeq,
  streamMessagePath,
} from "./routes.js";
import { TokenManager } from "./token.js";

export interface MessageApiConfig {
  /** Whether the QQ Bot has markdown permission. */
  markdownSupport: boolean;
  logger?: Logger;
}

type OnMessageSentCallback = (refIdx: string, meta: OutboundMeta) => void;

export class MessageApi {
  private readonly client: ApiClient;
  private readonly tokenManager: TokenManager;
  private readonly markdownSupport: boolean;
  private readonly logger?: Logger;
  private messageSentHook: OnMessageSentCallback | null = null;

  constructor(client: ApiClient, tokenManager: TokenManager, config: MessageApiConfig) {
    this.client = client;
    this.tokenManager = tokenManager;
    this.markdownSupport = config.markdownSupport;
    this.logger = config.logger;
  }

  onMessageSent(callback: OnMessageSentCallback): void {
    this.messageSentHook = callback;
  }

  notifyMessageSent(refIdx: string, meta: OutboundMeta): void {
    if (this.messageSentHook) {
      try {
        this.messageSentHook(refIdx, meta);
      } catch (err) {
        this.logger?.error?.(
          `[qqbot:messages] onMessageSent hook error: ${formatErrorMessage(err)}`,
        );
      }
    }
  }

  async sendMessage(
    scope: ChatScope,
    targetId: string,
    content: string,
    creds: Credentials,
    opts?: {
      msgId?: string;
      eventId?: string;
      messageReference?: string;
      inlineKeyboard?: InlineKeyboard;
    } & OperationOptions,
  ): Promise<MessageResponse> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, opts);
    const msgSeq = resolveReplyMsgSeq(opts?.msgId, opts?.eventId);
    const body = this.buildMessageBody(
      content,
      opts?.msgId,
      opts?.eventId,
      msgSeq,
      opts?.messageReference,
      opts?.inlineKeyboard,
    );
    const path = messagePath(scope, targetId);
    return this.sendAndNotify(creds.appId, token, "POST", path, body, { text: content }, opts);
  }

  async sendProactiveMessage(
    scope: ChatScope,
    targetId: string,
    content: string,
    creds: Credentials,
    options?: OperationOptions,
  ): Promise<MessageResponse> {
    if (!content?.trim()) {
      throw new Error("Proactive message content must not be empty");
    }
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const body = this.buildProactiveBody(content);
    const path = messagePath(scope, targetId);
    return this.sendAndNotify(creds.appId, token, "POST", path, body, { text: content }, options);
  }

  async sendChannelMessage(opts: {
    channelId: string;
    content: string;
    creds: Credentials;
    msgId?: string;
  } & OperationOptions): Promise<MessageResponse> {
    const token = await this.tokenManager.getAccessToken(opts.creds.appId, opts.creds.clientSecret, opts);
    return this.client.request<MessageResponse>(token, "POST", channelMessagePath(opts.channelId), {
      content: opts.content,
      ...(opts.msgId ? { msg_id: opts.msgId } : {}),
    }, { signal: opts.signal, timeoutMs: opts.timeoutMs });
  }

  async sendDmMessage(opts: {
    guildId: string;
    content: string;
    creds: Credentials;
    msgId?: string;
  } & OperationOptions): Promise<MessageResponse> {
    const token = await this.tokenManager.getAccessToken(opts.creds.appId, opts.creds.clientSecret, opts);
    return this.client.request<MessageResponse>(token, "POST", dmMessagePath(opts.guildId), {
      content: opts.content,
      ...(opts.msgId ? { msg_id: opts.msgId } : {}),
    }, { signal: opts.signal, timeoutMs: opts.timeoutMs });
  }

  /** Send a typing indicator to a C2C user. */
  async sendInputNotify(opts: {
    openid: string;
    creds: Credentials;
    msgId?: string;
    inputSecond?: number;
  } & OperationOptions): Promise<{ refIdx?: string }> {
    const inputSecond = opts.inputSecond ?? 60;
    const token = await this.tokenManager.getAccessToken(opts.creds.appId, opts.creds.clientSecret, opts);
    const msgSeq = resolveReplyMsgSeq(opts.msgId, undefined);
    const response = await this.client.request<{ ext_info?: { ref_idx?: string } }>(
      token,
      "POST",
      messagePath("c2c", opts.openid),
      {
        msg_type: 6,
        input_notify: { input_type: 1, input_second: inputSecond },
        msg_seq: msgSeq,
        ...(opts.msgId ? { msg_id: opts.msgId } : {}),
      },
      { signal: opts.signal, timeoutMs: opts.timeoutMs },
    );
    return { refIdx: response.ext_info?.ref_idx };
  }

  async acknowledgeInteraction(
    interactionId: string,
    creds: Credentials,
    code = 0,
    data?: Record<string, unknown>,
    options?: OperationOptions,
  ): Promise<void> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const body: Record<string, unknown> = { code };
    if (data) body.data = data;
    await this.client.request(token, "PUT", interactionPath(interactionId), body, {
      ...options,
      responseType: "none",
    });
  }

  /** Get the WebSocket gateway URL for the bot. */
  async getGatewayUrl(creds: Credentials, options?: OperationOptions): Promise<string> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const data = await this.client.request<{ url: string }>(token, "GET", gatewayPath(), undefined, options);
    return data.url;
  }

  /**
   * Send a C2C stream message chunk (`/v2/users/{openid}/stream_messages`).
   * Only supported for one-to-one chats.
   */
  async sendC2CStreamMessage(
    creds: Credentials,
    openid: string,
    req: StreamMessageRequest,
    options: OperationOptions = {},
  ): Promise<MessageResponse> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const path = streamMessagePath(openid);
    const body: Record<string, unknown> = {
      input_mode: req.input_mode,
      input_state: req.input_state,
      content_type: req.content_type,
      content_raw: req.content_raw,
      msg_id: req.msg_id,
      msg_seq: req.msg_seq,
      index: req.index,
    };
    if (req.event_id) {
      body.event_id = req.event_id;
    }
    if (req.stream_msg_id) {
      body.stream_msg_id = req.stream_msg_id;
    }
    return this.client.request<MessageResponse>(token, "POST", path, body, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  }

  /**
   * Raw message send — transparently forwards all fields to the QQ Open Platform API.
   *
   * This is the "escape hatch" for any message type not covered by the
   * higher-level helpers. Fields like `msg_type`, `markdown`, `ark`, `embed`,
   * `keyboard`, `media`, `message_reference`, `is_wakeup` etc. are passed through
   * as-is to `/v2/users/{targetId}/messages` or `/v2/groups/{group_openid}/messages`.
   *
   * Auto-injects `msg_seq` if not provided.
   */
  async sendRaw(
    scope: ChatScope,
    targetId: string,
    creds: Credentials,
    body: Record<string, unknown>,
    options?: OperationOptions,
  ): Promise<MessageResponse> {
    const payload = this.normalizeReplyIds(body);

    // Auto-inject msg_seq if missing
    if (payload.msg_seq === undefined) {
      payload.msg_seq = resolveReplyMsgSeq(payload.msg_id as string | undefined, payload.event_id as string | undefined);
    }
    // Auto-detect msg_type if missing
    if (payload.msg_type === undefined) {
      if (payload.markdown) payload.msg_type = 2;
      else if (payload.ark) payload.msg_type = 3;
      else if (payload.embed) payload.msg_type = 4;
      else if (payload.input_notify) payload.msg_type = 6;
      else if (payload.media) payload.msg_type = 7;
      else if (payload.card) payload.msg_type = 8;
      else payload.msg_type = 0;
    }

    return this.sendRawBody(scope, targetId, creds, payload, options);
  }

  /**
   * Send an exact wire body without any auto-injection or reply-field rewriting.
   *
   * Only `undefined` values are dropped before JSON serialization; `msg_seq`,
   * `msg_type`, `msg_id` and `event_id` are sent exactly as provided.
   */
  async sendRawBody(
    scope: ChatScope,
    targetId: string,
    creds: Credentials,
    body: Record<string, unknown>,
    options?: OperationOptions,
  ): Promise<MessageResponse> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const cleaned = Object.fromEntries(
      Object.entries(body).filter(([, v]) => v !== undefined),
    );
    return this.sendAndNotify(
      creds.appId,
      token,
      "POST",
      messagePath(scope, targetId),
      cleaned,
      { text: (cleaned.content as string) ?? (cleaned.markdown as { content?: string } | undefined)?.content },
      options,
    );
  }

  /**
   * Send a message to a guild text channel.
   * Supports content, keyboard, message_reference, and arbitrary extra fields.
   */
  async sendChannelMessageRaw(
    channelId: string,
    creds: Credentials,
    body: Record<string, unknown>,
    options?: OperationOptions,
  ): Promise<MessageResponse> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const cleaned = Object.fromEntries(
      Object.entries(this.normalizeReplyIds(body)).filter(([, v]) => v !== undefined),
    );
    return this.client.request<MessageResponse>(
      token, "POST", channelMessagePath(channelId), cleaned, options,
    );
  }

  /**
   * Send a DM (direct message) in a guild.
   */
  async sendDmMessageRaw(
    guildId: string,
    creds: Credentials,
    body: Record<string, unknown>,
    options?: OperationOptions,
  ): Promise<MessageResponse> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const cleaned = Object.fromEntries(
      Object.entries(this.normalizeReplyIds(body)).filter(([, v]) => v !== undefined),
    );
    return this.client.request<MessageResponse>(
      token, "POST", dmMessagePath(guildId), cleaned, options,
    );
  }

  /**
   * Recall (delete) a message.
   */
  async recallMessage(
    scope: ChatScope,
    targetId: string,
    messageId: string,
    creds: Credentials,
    options?: OperationOptions,
  ): Promise<void> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const path = `${messagePath(scope, targetId)}/${encodeURIComponent(messageId)}`;
    await this.client.request(token, "DELETE", path, undefined, {
      ...options,
      responseType: "none",
    });
  }

  private async sendAndNotify(
    _appId: string,
    accessToken: string,
    method: string,
    path: string,
    body: unknown,
    meta: OutboundMeta,
    options?: OperationOptions,
  ): Promise<MessageResponse> {
    const result = await this.client.request<MessageResponse>(accessToken, method, path, body, options);
    if (result.ext_info?.ref_idx && this.messageSentHook) {
      try {
        this.messageSentHook(result.ext_info.ref_idx, meta);
      } catch (err) {
        this.logger?.error?.(
          `[qqbot:messages] onMessageSent hook error: ${formatErrorMessage(err)}`,
        );
      }
    }
    return result;
  }

  private buildMessageBody(
    content: string,
    msgId: string | undefined,
    eventId: string | undefined,
    msgSeq: number,
    messageReference?: string,
    inlineKeyboard?: InlineKeyboard,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = this.markdownSupport
      ? { markdown: { content }, msg_type: 2, msg_seq: msgSeq }
      : { content, msg_type: 0, msg_seq: msgSeq };

    Object.assign(body, resolveReplyIds(msgId, eventId));
    if (messageReference && !this.markdownSupport) {
      body.message_reference = { message_id: messageReference };
    }
    if (inlineKeyboard) {
      body.keyboard = inlineKeyboard;
    }
    return body;
  }

  private buildProactiveBody(content: string): Record<string, unknown> {
    return this.markdownSupport ? { markdown: { content }, msg_type: 2 } : { content, msg_type: 0 };
  }

  /** Apply the `msg_id`-over-`event_id` rule; dropped anchors become `undefined` for the caller to strip. */
  private normalizeReplyIds(body: Record<string, unknown>): Record<string, unknown> {
    return {
      ...body,
      msg_id: undefined,
      event_id: undefined,
      ...resolveReplyIds(body.msg_id as string | undefined, body.event_id as string | undefined),
    };
  }
}

export { getNextMsgSeq } from "./routes.js";
