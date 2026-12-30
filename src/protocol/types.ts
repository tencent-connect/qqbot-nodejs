/**
 * Protocol-level public types for the QQ Open Platform.
 *
 * 这一层只关心与 QQ 官方 API 协议相关的数据结构（HTTP 请求/响应、
 * WebSocket Gateway 事件、消息体、媒体类型等），不包含任何上层框架
 * 业务概念（路由、ACP、access policy 等）。
 *
 * 上层应用通过 `QQBot` facade 与这些类型交互；高级用户也可以从
 * `@tencent-connect/qqbot-nodejs/protocol` 直接消费这些低层类型。
 */

// ============ Structured API Error ============

/**
 * QQ 开放平台 HTTP 调用失败时抛出的结构化错误。
 *
 * 携带 HTTP 状态码、API 路径以及业务错误码，供上层重试/降级判断使用。
 */
export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    message: string,
    /** HTTP status code returned by the QQ Open Platform. */
    public readonly httpStatus: number,
    /** API path that produced the error (e.g. `/v2/users/{id}/messages`). */
    public readonly path: string,
    /** Business error code from the response body (`code` or `err_code`). */
    public readonly bizCode?: number,
    /** Original error message from the response body. */
    public readonly bizMessage?: string,
  ) {
    super(message);
  }
}

// ============ Logger ============

/**
 * Logger interface used across all protocol modules.
 *
 * `info` and `error` are required; `warn` and `debug` are optional.
 */
export interface Logger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, meta?: Record<string, unknown>) => void;
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
  debug?: (msg: string, meta?: Record<string, unknown>) => void;
}

/** @deprecated Use {@link Logger}. */
export type EngineLogger = Logger;

// ============ Chat Scope ============

/** Chat scope used to unify C2C/Group path construction. */
export type ChatScope = "c2c" | "group";

// ============ Credentials ============

/** Credentials needed to authenticate API requests. */
export interface Credentials {
  appId: string;
  clientSecret: string;
}

// ============ Message Response ============

/** Standard message send response from the QQ Open Platform. */
export interface MessageResponse {
  id: string;
  timestamp: number | string;
  /** Reference index for future quoting. */
  ext_info?: {
    ref_idx?: string;
  } & OpenFields;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

// ============ Media Types ============

/** QQ Open Platform media file type codes. */
export enum MediaFileType {
  IMAGE = 1,
  VIDEO = 2,
  VOICE = 3,
  FILE = 4,
}

/** Media upload response from the QQ Open Platform. */
export interface UploadMediaResponse {
  file_uuid: string;
  file_info: string;
  ttl: number;
  id?: string;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

// ============ Markdown Image Material Types ============

/** Image MIME types accepted by `/v2/media-images`. */
export type MarkdownImageMimeType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Maximum markdown image material size accepted by the platform (10 MiB). */
export const MARKDOWN_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** Default markdown image material lifetime when the platform omits `ttl` (90 days). */
export const MARKDOWN_IMAGE_DEFAULT_TTL_SEC = 7_776_000;

/** Body of `POST /v2/media-images/prepare` (step 1 of inline markdown image upload). */
export interface MediaImagePrepareRequest {
  file_name: string;
  file_size: number;
  content_type: MarkdownImageMimeType;
  md5: string;
  sha1: string;
}

/** Answer of `POST /v2/media-images/prepare`. */
export interface MediaImagePrepareResponse {
  upload_id: string;
  presigned_url: string;
  expires_in?: number;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

/** Body of `POST /v2/media-images/complete` (step 3 of inline markdown image upload). */
export interface MediaImageCompleteRequest {
  upload_id: string;
  /** Upload ETag (file MD5, 32 hex chars); server compares it with the COS object ETag. */
  md5: string;
}

/** Answer of `POST /v2/media-images/complete`; `url` is a `qqbot-media://` URI. */
export interface MediaImageCompleteResponse {
  image_id?: string;
  url: string;
  ttl?: number;
  preview_url?: string;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

/** One markdown image material returned by `GET /v2/media-images`. */
export interface MediaImageItem {
  image_id: string;
  /** `qqbot-media://` markdown reference. */
  url?: string;
  file_name?: string;
  /** Temporary preview URL (short-lived, do not persist). */
  preview_url?: string;
  /** Upload time (Unix seconds). */
  created_at?: number;
  /** Expiry time (Unix seconds); extended when the image is referenced. */
  expires_at?: number;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

/** Normalized answer of `GET /v2/media-images`. */
export interface MediaImageListResponse {
  images: MediaImageItem[];
  /** Cursor of the next page; empty string means end of list. */
  next_cursor: string;
  total: number;
}

/** Options of a markdown image list request. */
export interface ListMarkdownImagesOptions {
  /** Cursor returned by the previous page. */
  cursor?: string;
  signal?: AbortSignal;
}

/** Input of a markdown inline image upload; pass exactly one of `buffer` / `fileData` / `localPath`. */
export interface UploadMarkdownImageOptions {
  /** Raw PNG / JPEG / GIF / WebP bytes. */
  buffer?: Buffer;
  /** Base64 payload or `data:image/...;base64,...` URL. */
  fileData?: string;
  /** Local image file path. */
  localPath?: string;
  /** File name reported to the platform; extension must match the detected content type. */
  fileName?: string;
  signal?: AbortSignal;
}

/** Result of {@link QQBot.uploadMarkdownImage}. */
export interface UploadMarkdownImageResponse {
  image_id: string;
  /** `qqbot-media://image/v1/...` URI rendered inside `msg_type: 2` markdown. */
  url: string;
  ttl: number;
  preview_url?: string;
  width?: number;
  height?: number;
  content_type: MarkdownImageMimeType;
  file_name: string;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

/** Structured metadata recorded for outbound messages. */
export interface OutboundMeta {
  text?: string;
  mediaType?: "image" | "voice" | "video" | "file";
  mediaUrl?: string;
  mediaLocalPath?: string;
  ttsText?: string;
}

// ============ API Client Config ============

/** Configuration for the core HTTP client. */
export interface ApiClientConfig {
  baseUrl?: string;
  defaultTimeoutMs?: number;
  fileUploadTimeoutMs?: number;
  logger?: Logger;
  userAgent?: string | (() => string);
}

// ============ Chunked Upload Types ============

export interface UploadPart {
  index: number;
  presigned_url: string;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

export interface UploadPrepareResponse {
  upload_id: string;
  block_size: number;
  parts: UploadPart[];
  concurrency?: number;
  retry_timeout?: number;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

export interface UploadPrepareHashes {
  md5: string;
  sha1: string;
  md5_10m: string;
}

// ============ Stream Message Types ============

export const StreamInputMode = {
  REPLACE: "replace",
} as const;
export type StreamInputMode = (typeof StreamInputMode)[keyof typeof StreamInputMode];

export const StreamInputState = {
  GENERATING: 1,
  DONE: 10,
} as const;
export type StreamInputState = (typeof StreamInputState)[keyof typeof StreamInputState];

export const StreamContentType = {
  MARKDOWN: "markdown",
} as const;
export type StreamContentType = (typeof StreamContentType)[keyof typeof StreamContentType];

export interface StreamMessageRequest {
  input_mode: StreamInputMode;
  input_state: StreamInputState;
  content_type: StreamContentType;
  content_raw: string;
  event_id: string;
  msg_id: string;
  stream_msg_id?: string;
  msg_seq: number;
  index: number;
}

// ============ Inline Keyboard ============

export interface KeyboardButton {
  id: string;
  render_data: {
    label: string;
    visited_label: string;
    style: number;
  };
  action: {
    type: number;
    permission: { type: number };
    data: string;
    click_limit?: number;
  };
  group_id?: string;
}

export interface InlineKeyboard {
  content: {
    rows: Array<{ buttons: KeyboardButton[] }>;
  };
}

// ============ Interaction Event ============

/**
 * Boundary type: forwarded to consumers as the gateway sends it (open to
 * additive fields). A closed `InboundInteraction` domain model can be
 * introduced later if field-level tooling ever needs it.
 */
export interface InteractionEvent {
  /** Event id, used for passive replies and the interaction callback. */
  id: string;
  /** See `InteractionType`. */
  type: number;
  /** `c2c` | `group` | `guild`. */
  scene?: string;
  /** 0 = guild, 1 = group, 2 = c2c. */
  chat_type?: number;
  timestamp?: string;
  /** Guild scene only. */
  guild_id?: string;
  /** Guild scene only. */
  channel_id?: string;
  /** C2C scene only. */
  user_openid?: string;
  /** Group scene only. */
  group_openid?: string;
  /** Group scene only. */
  group_member_openid?: string;
  version: number;
  /** Bot AppID. */
  application_id?: string;
  data: {
    type?: number;
    resolved: {
      button_data?: string;
      button_id?: string;
      /** Guild scene only. */
      user_id?: string;
      /** Type 12 only. */
      feature_id?: string;
      message_id?: string;
      /** Type 13 only: `LIKE` | `UNLIKE`. */
      feedback_opt?: string;
      /** Type 13 only. */
      checked?: number;
      /** Deprecated types 15 / 16 only. */
      action?: string;
      /** Types 18 / 19 only. */
      authorize_data?: { opt_scene?: string; scope?: string } & OpenFields;
    } & OpenFields;
  } & OpenFields;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

// ============ Event Packet ============

/**
 * Event packet delivered over WebSocket or webhook: `{ op, t, d, s?, id? }`.
 */
export interface EventPacket {
  op: number;
  d: unknown;
  s?: number;
  t?: string;
  /** Outer event id, sent back as `event_id` on passive replies. */
  id?: string;
}

/** @deprecated Renamed to `EventPacket`; the packet shape is shared by WebSocket and webhook. */
export type WSPayload = EventPacket;

/** Outer packet `id` to send back as `event_id` on passive replies. Empty when absent. */
export function packetEventId(id: unknown): string {
  return typeof id === "string" ? id : "";
}

/** c2c / group peer of an event payload: `group_openid` → group, else `openid` / `user_openid` → c2c; `undefined` otherwise. */
export function eventPeer(data: unknown): { scope: ChatScope; targetId: string } | undefined {
  const record = data as Record<string, unknown> | null | undefined;
  const groupId = record?.group_openid;
  if (typeof groupId === "string" && groupId) return { scope: "group", targetId: groupId };
  const userId = record?.openid ?? record?.user_openid;
  if (typeof userId === "string" && userId) return { scope: "c2c", targetId: userId };
  return undefined;
}

export interface RawMessageAttachment {
  content_type: string;
  url: string;
  filename?: string;
  voice_wav_url?: string;
  asr_refer_text?: string;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

export interface RawMsgElement {
  msg_idx?: string;
  content?: string;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
  attachments?: Array<
    RawMessageAttachment & {
      height?: number;
      width?: number;
      size?: number;
    }
  >;
}

/**
 * Fields the platform sends but this SDK has not declared yet.
 *
 * Platform releases additive event fields before SDK type updates; consumers
 * can still read them (`author.someNewField`) instead of escaping the type
 * system with `as any`.
 */
export type OpenFields = { [key: string]: unknown };

export interface C2CMessageEvent {
  id: string;
  content: string;
  timestamp: string;
  author: { user_openid: string; avatar?: string } & OpenFields;
  attachments?: RawMessageAttachment[];
  message_scene?: { ext?: string[] } & OpenFields;
  message_type?: number;
  msg_elements?: RawMsgElement[];
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

export interface GuildMessageEvent {
  id: string;
  content: string;
  timestamp: string;
  author: { id: string; username?: string; avatar?: string } & OpenFields;
  channel_id: string;
  guild_id: string;
  attachments?: RawMessageAttachment[];
  message_scene?: { ext?: string[] } & OpenFields;
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

export interface GroupMessageEvent {
  id: string;
  content: string;
  timestamp: string;
  author: {
    member_openid: string;
    username?: string;
    bot?: boolean;
    /** Sender avatar URL; the platform started sending it as an additive field. */
    avatar?: string;
  } & OpenFields;
  group_openid: string;
  attachments?: RawMessageAttachment[];
  mentions?: Array<{
    scope?: "all" | "single";
    id?: string;
    user_openid?: string;
    member_openid?: string;
    nickname?: string;
    username?: string;
    bot?: boolean;
    is_you?: boolean;
  } & OpenFields>;
  message_scene?: { source?: string; ext?: string[] } & OpenFields;
  message_type?: number;
  msg_elements?: RawMsgElement[];
  /** Platform-added fields not declared here. */
  [key: string]: unknown;
}

// ============ Account ============

/** Lightweight account record consumed by GatewayConnection. */
export interface GatewayAccount {
  /** Stable account identifier (used for logging / session persistence). */
  accountId: string;
  appId: string;
  clientSecret: string;
  /** Whether this bot has markdown permission. */
  markdownSupport?: boolean;
}

// ============ Stream Message Error Helpers ============

/** 判定「流消息已被平台定稿」所需的错误字段（ApiError 兼容）。 */
interface StreamApiErrorLike {
  message?: string;
  bizMessage?: string;
  path?: string;
  cause?: { message?: string };
}

// 2026-10-24 v6（STAGE F）：「已经提交的消息内容不可修改」= 平台已把该流消息定稿（submitted），
// 之后任何 REPLACE 改写都会被拒（HTTP 404 + biz 文案）。这是可预期状态，不是插件故障。
// 精确匹配（该 biz 文案 + stream_messages 路径）后降级为 warn；据此把会话标记为已定稿。
export function isStreamAlreadySubmittedError(err: unknown): boolean {
  if (!err) return false;
  const text = `${(err as StreamApiErrorLike).bizMessage ?? ""} ${(err as StreamApiErrorLike).message ?? ""} ${(err as StreamApiErrorLike).cause?.message ?? ""}`;
  if (!text.includes("已经提交的消息内容不可修改")) return false;
  if (text.includes("stream_messages")) return true;
  return typeof (err as StreamApiErrorLike).path === "string" && (err as StreamApiErrorLike).path!.includes("stream_messages");
}
