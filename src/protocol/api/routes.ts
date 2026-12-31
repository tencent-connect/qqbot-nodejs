/**
 * Centralized API route templates for the QQ Open Platform.
 *
 * Eliminates C2C/Group path duplication by parameterizing on `ChatScope`.
 */

import type { ChatScope } from "../types.js";

export function messagePath(scope: ChatScope, targetId: string): string {
  const id = encodeURIComponent(targetId);
  return scope === "c2c" ? `/v2/users/${id}/messages` : `/v2/groups/${id}/messages`;
}

export function channelMessagePath(channelId: string): string {
  return `/channels/${encodeURIComponent(channelId)}/messages`;
}

export function dmMessagePath(guildId: string): string {
  return `/dms/${encodeURIComponent(guildId)}/messages`;
}

export function mediaUploadPath(scope: ChatScope, targetId: string): string {
  const id = encodeURIComponent(targetId);
  return scope === "c2c" ? `/v2/users/${id}/files` : `/v2/groups/${id}/files`;
}

export function uploadPreparePath(scope: ChatScope, targetId: string): string {
  const id = encodeURIComponent(targetId);
  return scope === "c2c"
    ? `/v2/users/${id}/upload_prepare`
    : `/v2/groups/${id}/upload_prepare`;
}

export function uploadPartFinishPath(scope: ChatScope, targetId: string): string {
  const id = encodeURIComponent(targetId);
  return scope === "c2c"
    ? `/v2/users/${id}/upload_part_finish`
    : `/v2/groups/${id}/upload_part_finish`;
}

export function uploadCompletePath(scope: ChatScope, targetId: string): string {
  return mediaUploadPath(scope, targetId);
}

export function streamMessagePath(openid: string): string {
  return `/v2/users/${encodeURIComponent(openid)}/stream_messages`;
}

/** Collection path of inline markdown image materials (`GET /v2/media-images`). */
export function mediaImagesPath(): string {
  return "/v2/media-images";
}

/** Step 1 of inline markdown image upload (`POST /v2/media-images/prepare`). */
export function mediaImagePreparePath(): string {
  return "/v2/media-images/prepare";
}

/** Step 3 of inline markdown image upload (`POST /v2/media-images/complete`). */
export function mediaImageCompletePath(): string {
  return "/v2/media-images/complete";
}

/** Delete one inline markdown image material (`DELETE /v2/media-images/{id}/delete`). */
export function mediaImageDeletePath(imageId: string): string {
  return `/v2/media-images/${encodeURIComponent(imageId)}/delete`;
}

export function gatewayPath(): string {
  return "/gateway";
}

export function interactionPath(interactionId: string): string {
  return `/interactions/${encodeURIComponent(interactionId)}`;
}

/**
 * Generate a message sequence number in the 0..65535 range.
 *
 * Used by both `messages.ts` and `media.ts` to avoid duplicate definitions.
 */
export function getNextMsgSeq(_msgId: string): number {
  const timePart = Date.now() % 100_000_000;
  const random = Math.floor(Math.random() * 65536);
  return (timePart ^ random) % 65536;
}

/**
 * `msg_seq` for an outbound message: a fresh number for every reply bound to
 * `msgId` or `eventId` (so repeated replies are not deduplicated), `1` otherwise.
 */
export function resolveReplyMsgSeq(msgId: string | undefined, eventId: string | undefined): number {
  const replyKey = msgId ?? eventId;
  return replyKey ? getNextMsgSeq(replyKey) : 1;
}

/**
 * Reply anchors to put on an outbound body. `msg_id` wins when both are set,
 * so `event_id` is only ever sent for replies not anchored to a message.
 */
export function resolveReplyIds(
  msgId: string | undefined,
  eventId: string | undefined,
): { msg_id?: string; event_id?: string } {
  if (msgId) return { msg_id: msgId };
  if (eventId) return { event_id: eventId };
  return {};
}
