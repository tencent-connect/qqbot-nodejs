/**
 * Inline markdown image material API (`/v2/media-images`).
 *
 * QQ clients cannot render chat-scoped `/files` `file_info` keys inside a
 * `msg_type: 2` markdown body. Inline images use Tencent's 3-step material API:
 *
 * 1. `POST /v2/media-images/prepare` → `{ upload_id, presigned_url }`
 * 2. `PUT <presigned_url>` with raw image bytes and matching `Content-Type`
 * 3. `POST /v2/media-images/complete` → `{ image_id, url: "qqbot-media://image/v1/...", ttl }`
 *
 * The resulting URI is bot-scoped and counts against the bot's 100-image
 * material quota; {@link MediaImageApi.list} and {@link MediaImageApi.delete}
 * let callers implement cache/eviction policies around that quota.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import {
  ApiError,
  MARKDOWN_IMAGE_DEFAULT_TTL_SEC,
  MARKDOWN_IMAGE_MAX_BYTES,
  type Credentials,
  type ListMarkdownImagesOptions,
  type Logger,
  type MarkdownImageMimeType,
  type MediaImageCompleteRequest,
  type MediaImageCompleteResponse,
  type MediaImageItem,
  type MediaImageListResponse,
  type MediaImagePrepareRequest,
  type MediaImagePrepareResponse,
  type OperationOptions,
  type UploadMarkdownImageOptions,
  type UploadMarkdownImageResponse,
} from "../types.js";
import { formatFileSize } from "../utils/format.js";
import { parseImageSize } from "../utils/image-size.js";
import { sanitizeFileName } from "../utils/file-utils.js";
import { tryParseDataUrl } from "../utils/media-source.js";
import { ApiClient } from "./api-client.js";
import { executeOnce, FetchTransport } from "./http-transport.js";
import {
  mediaImageCompletePath,
  mediaImageDeletePath,
  mediaImagePreparePath,
  mediaImagesPath,
} from "./routes.js";
import { TokenManager } from "./token.js";

const MIME_TO_EXT: Readonly<Record<MarkdownImageMimeType, string>> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Accepted file extensions per content type (docs: extension must match content_type). */
const MIME_EXTENSIONS: Readonly<Record<MarkdownImageMimeType, readonly string[]>> = {
  "image/png": ["png"],
  "image/jpeg": ["jpeg", "jpg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
};

/** Keep a caller-provided name only when its extension matches the detected content type. */
function normalizeFileName(fileName: string | undefined, contentType: MarkdownImageMimeType, sha1: string): string {
  const fallback = `img_${sha1.slice(0, 12)}.${MIME_TO_EXT[contentType]}`;
  if (!fileName) return fallback;
  const sanitized = sanitizeFileName(fileName);
  const dot = sanitized.lastIndexOf(".");
  if (dot <= 0) return `${sanitized}.${MIME_TO_EXT[contentType]}`;
  const ext = sanitized.slice(dot + 1).toLowerCase();
  if (!MIME_EXTENSIONS[contentType].includes(ext)) {
    throw new Error(
      `uploadMarkdownImage: file name extension ".${ext}" does not match content_type ${contentType}`,
    );
  }
  return sanitized;
}

/**
 * Detect one of the four QQ markdown image MIME types from magic bytes.
 *
 * Accepts PNG, JPEG, GIF and WebP only; unsupported payloads (BMP/SVG/HTML)
 * return `null`.
 */
export function detectMarkdownImageMime(bytes: Buffer): MarkdownImageMimeType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export interface MediaImageApiConfig {
  logger?: Logger;
}

/** Normalized answer shape of `GET /v2/media-images`. */
function normalizeMediaImageList(raw: unknown): MediaImageListResponse {
  const record = (raw && typeof raw === "object" ? raw : {}) as {
    total?: unknown;
    images?: unknown;
    next_cursor?: unknown;
    data?: { total?: unknown; images?: unknown; next_cursor?: unknown };
  };
  const rawImages = Array.isArray(record.images)
    ? record.images
    : Array.isArray(record.data?.images)
      ? record.data.images
      : [];
  const images = rawImages.filter(
    (item): item is MediaImageItem =>
      Boolean(
        item &&
          typeof item === "object" &&
          typeof (item as { image_id?: unknown }).image_id === "string" &&
          (item as { image_id: string }).image_id,
      ),
  );
  const rawTotal = record.total ?? record.data?.total ?? images.length;
  const total = Number(rawTotal);
  const nextCursor = record.next_cursor ?? record.data?.next_cursor;
  return {
    images,
    next_cursor: typeof nextCursor === "string" ? nextCursor : "",
    total: Number.isFinite(total) ? total : images.length,
  };
}

/** Resolve the raw image bytes of one upload request. */
async function readUploadBytes(opts: UploadMarkdownImageOptions): Promise<Buffer> {
  const sources = [opts.buffer, opts.fileData, opts.localPath].filter((v) => v !== undefined);
  if (sources.length === 0) {
    throw new Error("uploadMarkdownImage: one of buffer/fileData/localPath is required");
  }
  if (sources.length > 1) {
    throw new Error(
      `uploadMarkdownImage: buffer/fileData/localPath are mutually exclusive (got ${sources.length})`,
    );
  }
  if (opts.buffer !== undefined) return opts.buffer;
  if (opts.localPath !== undefined) return await fs.promises.readFile(opts.localPath);
  const raw = opts.fileData!;
  const parsed = tryParseDataUrl(raw);
  return Buffer.from(parsed ? parsed.data : raw, "base64");
}

/**
 * Protocol-layer client for `/v2/media-images`.
 *
 * High-level {@link upload} performs MIME/dimension detection, hashing and the
 * full 3-step upload; the individual steps are exposed for callers that need
 * finer control.
 */
const MEDIA_IMAGE_PUT_PATH = "/media-images/put";

export class MediaImageApi {
  private readonly client: ApiClient;
  private readonly transport = new FetchTransport();
  private readonly tokenManager: TokenManager;
  private readonly logger?: Logger;

  constructor(client: ApiClient, tokenManager: TokenManager, config: MediaImageApiConfig = {}) {
    this.client = client;
    this.tokenManager = tokenManager;
    this.logger = config.logger;
  }

  /** Step 1: prepare an upload and obtain the presigned COS URL. */
  async prepare(
    body: MediaImagePrepareRequest,
    creds: Credentials,
    options: OperationOptions = {},
  ): Promise<MediaImagePrepareResponse> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const path = mediaImagePreparePath();
    const result = await this.client.request<MediaImagePrepareResponse>(token, "POST", path, body, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    if (
      !result ||
      typeof result.upload_id !== "string" ||
      !result.upload_id ||
      typeof result.presigned_url !== "string" ||
      !result.presigned_url
    ) {
      throw new ApiError("POST /v2/media-images/prepare answered without upload_id or presigned_url", 200, path);
    }
    return result;
  }

  /**
   * Step 2: PUT raw image bytes to the unsigned presigned URL (no QQ Authorization header).
   *
   * @returns the trimmed ETag (file MD5) from the COS response, when the server returned one.
   */
  async put(
    presignedUrl: string,
    data: Buffer,
    contentType: MarkdownImageMimeType,
    options: OperationOptions = {},
  ): Promise<string | undefined> {
    const raw = await executeOnce(
      {
        method: "PUT",
        url: presignedUrl,
        headers: { "Content-Type": contentType },
        body: data,
        errorPath: MEDIA_IMAGE_PUT_PATH,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      },
      this.transport,
      300_000,
    );

    if (raw.status < 200 || raw.status >= 300) {
      const preview = new TextDecoder().decode(raw.body).trim().slice(0, 200);
      throw new ApiError(
        `PUT presigned media image answered ${raw.status}${preview ? `: ${preview}` : ""}`,
        raw.status,
        MEDIA_IMAGE_PUT_PATH,
        undefined,
        undefined,
        undefined,
        { traceId: raw.traceId },
      );
    }

    const rawEtag = raw.headers.get("etag");
    if (!rawEtag) return undefined;
    const etag = rawEtag.replace(/^W\//, "").replace(/^"|"$/g, "").trim();
    return etag || undefined;
  }

  /** Step 3: complete the upload and obtain the `qqbot-media://` URI. */
  async complete(
    body: MediaImageCompleteRequest,
    creds: Credentials,
    options: OperationOptions = {},
  ): Promise<MediaImageCompleteResponse> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    const path = mediaImageCompletePath();
    const result = await this.client.request<MediaImageCompleteResponse>(token, "POST", path, body, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
    const url = typeof result?.url === "string" ? result.url.trim() : "";
    if (!url) {
      throw new ApiError("POST /v2/media-images/complete answered without url", 200, path);
    }
    return { ...result, url };
  }

  /** List markdown image materials owned by the bot (cursor pagination). */
  async list(
    creds: Credentials,
    opts: ListMarkdownImagesOptions = {},
  ): Promise<MediaImageListResponse> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, opts);
    const path = opts.cursor
      ? `${mediaImagesPath()}?cursor=${encodeURIComponent(opts.cursor)}`
      : mediaImagesPath();
    const raw = await this.client.request<unknown>(token, "GET", path, undefined, {
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    return normalizeMediaImageList(raw);
  }

  /** Delete one markdown image material. */
  async delete(imageId: string, creds: Credentials, options: OperationOptions = {}): Promise<void> {
    const token = await this.tokenManager.getAccessToken(creds.appId, creds.clientSecret, options);
    await this.client.request(token, "DELETE", mediaImageDeletePath(imageId), undefined, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      responseType: "none",
    });
  }

  /**
   * Upload one inline markdown image through prepare → presigned PUT → complete.
   *
   * @param creds - credentials of the bot that owns the material.
   * @param opts - exactly one of `buffer` / `fileData` / `localPath`.
   * @returns platform material id, `qqbot-media://` URI, TTL and parsed dimensions.
   */
  async upload(creds: Credentials, opts: UploadMarkdownImageOptions): Promise<UploadMarkdownImageResponse> {
    const bytes = await readUploadBytes(opts);
    if (bytes.length === 0) {
      throw new Error("uploadMarkdownImage: image data is empty");
    }
    if (bytes.length > MARKDOWN_IMAGE_MAX_BYTES) {
      throw new Error(
        `uploadMarkdownImage: image is too large (${formatFileSize(bytes.length)}); ` +
          `QQ markdown image limit is ${formatFileSize(MARKDOWN_IMAGE_MAX_BYTES)}`,
      );
    }
    const contentType = detectMarkdownImageMime(bytes);
    if (!contentType) {
      throw new Error("uploadMarkdownImage: unsupported image format (expected PNG, JPEG, GIF or WebP)");
    }

    const dimensions = parseImageSize(bytes);
    const md5 = crypto.createHash("md5").update(bytes).digest("hex");
    const sha1 = crypto.createHash("sha1").update(bytes).digest("hex");
    const fileName = normalizeFileName(opts.fileName, contentType, sha1);
    const prepareBody: MediaImagePrepareRequest = {
      file_name: fileName,
      file_size: bytes.length,
      content_type: contentType,
      md5,
      sha1,
    };

    const options: OperationOptions = { signal: opts.signal, timeoutMs: opts.timeoutMs };
    const prepared = await this.prepare(prepareBody, creds, options);
    const uploadEtag = await this.put(prepared.presigned_url, bytes, contentType, options);
    const completed = await this.complete(
      { upload_id: prepared.upload_id, md5: uploadEtag ?? md5 },
      creds,
      options,
    );

    const ttl =
      typeof completed.ttl === "number" && Number.isFinite(completed.ttl) && completed.ttl > 0
        ? completed.ttl
        : MARKDOWN_IMAGE_DEFAULT_TTL_SEC;
    const result: UploadMarkdownImageResponse = {
      ...completed,
      image_id:
        typeof completed.image_id === "string" && completed.image_id
          ? completed.image_id
          : prepared.upload_id,
      url: completed.url,
      ttl,
      content_type: contentType,
      file_name: fileName,
    };
    if (dimensions) {
      result.width = dimensions.width;
      result.height = dimensions.height;
    }
    this.logger?.debug?.(
      `[qqbot:media-images] uploaded ${fileName} (${formatFileSize(bytes.length)}) -> ${completed.url}`,
    );
    return result;
  }
}
