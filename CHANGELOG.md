# Unreleased

### Added

* Markdown inline image APIs (`uploadMarkdownImage`, `listMarkdownImages`, `deleteMarkdownImage`)
* Platform error-code helpers; richer `ApiError` (`cause`, `retryAfterMs`, `traceId`) and `RetryPolicy`

### Changed

* Upload limits match QQ docs (image 20 MB, video 30 MB, voice 20 MB, file 200 MB); oversized media is uploaded as `FILE`
* `sendWakeup()` accepts passive ids; `MsgType` adds 6/8; `ApiError.message` is English
* **api:** the default base URL for OpenAPI and token requests is now `https://api.bot.qq.com`; override with `baseUrl` / `tokenBaseUrl`
* **gateway:** the WebSocket address still comes from `GET /gateway`

### Fixed

* Timeout/cancel classification, streaming DONE/cancel, chunked 403/cancellation, Token shared waits, 204 handling, and log redaction

# 1.1.0 (2026-12-02)

### Features

* **sdk:** interaction events expose `ctx.eventId` and a ready-to-use `ctx.replyTarget` for passive replies (`event_id`)
* **sdk:** `ReplyTarget` gains `eventId`; a target with only `eventId` is a passive reply instead of a proactive push
* **webhook:** raw events are delivered over webhook as well, matching WebSocket

### Behavior changes

* When a target carries both `msgId` and `eventId`, `msgId` wins
* `InteractionEvent.data.type` is optional; `WSPayload` is renamed to `EventPacket` (alias kept)

# 1.0.6 (2026-11-23)

### Features

* **sdk:** new `bot.connectionState` and `connection` event — read or watch the connection state without combining individual events
* **sdk:** new `bot.ping` and `bot.lastHeartbeatAt`
* **sdk:** message events expose a normalized `msg.author` object with the sender avatar; flat sender fields are deprecated, and unmapped author fields stay readable without `as any`
* **gateway:** dead connections are detected and reconnected instead of hanging
* **gateway:** a server-requested reconnect resumes the previous session and replays messages missed while offline

### Bug Fixes

* **gateway:** a server-requested reconnect no longer drops the session, which could lose messages received while offline

### Behavior changes

* `ConnectionState` gains `resuming` and `QQBotEventMap` gains `connection`; exhaustive switches need updating

# 1.0.5 (2026-10-12)

### Features

* **gateway:** startup now fails fast with a clear reason when the connection can't be established, instead of waiting forever
* **gateway:** new `disconnected` event reports why the connection dropped and whether the SDK will recover on its own
* **gateway:** reconnects are now configurable — cap the attempts and tune the backoff; unrecoverable cases (banned bot, sandbox-only account) are reported once and explicitly
* **sdk:** `bot.getCredentials()` exposes the configured credentials for calling the lower-level APIs directly

### Bug Fixes

* **gateway:** retries are no longer reset by a connection that is accepted then immediately rejected, so a misconfigured bot can't spin in a tight reconnect loop
* **gateway:** fixed several issues that could stall or misjudge the connection: an exception in your own handler, a silently dropped handshake, and a platform-requested reconnect treated as permanent
* **token:** restarting the bot no longer cancels the token refresh belonging to the new session

### Behavior changes

* The SDK now keeps retrying until the failure is clearly unrecoverable (previously it gave up after 100 attempts). Set `reconnect.maxAttempts` for a hard cap.

## 1.0.4 (2026-07-14)

### Bug Fixes

* **token:** fetching an access token now times out, and failures report the HTTP status and server response instead of a generic error
* **token:** fixed edge cases that could leave token refresh stuck or log a crash that never happened

## 1.0.3 (2026-07-13)


### Features

* **sdk:** add universal send(), API gateway, rawEvent, and P1 messaging capabilities
* **media:** auto-fill fileName from localPath/URL in uploadMedia
* **media:** pre-check fileData size before upload
* **middleware:** concurrency-guard merge support
* **middleware:** enhance types & buffered reply
* **concurrency:** add maxProcessingMs timeout with abort
* **concurrency:** add urgentPredicate for priority flush
* **quote-ref:** prefer msg_elements over stored entry
* **quote-ref:** add enrichEntry & extend entry
* **api:** support data in acknowledge interaction
* **sanitizer:** support new face tag format
* **slash:** add per-command authorized check
* export webhook transport types
* update mention-gate


### Bug Fixes

* **slash:** check rawEventType for group @bot detection
* **media:** use raw https for COS chunked upload
* **media:** pass Uint8Array directly to fetch body
* **middleware:** refine mention-gate logic


## 1.0.2 (2026-06-10)


### Features

* **qqbot:** support tokenPrefetch option for sync/async token initialization


## 1.0.1 (2026-05-20)


### Features

* **middleware:** add concurrencyGuard for per-target serial processing
* **middleware:** add ctx.abort() and ctx.signal for async cancellation
* **middleware:** add typing keepalive to typingIndicator
* **middleware:** add receivedAt to MiddlewareContext for latency measurement
* **concurrency:** add merge strategy with dependency-inverted dispatch
* **slash:** add allowFrom option for command access control
* **event:** expose messageScene on C2C inbound messages
* **transport:** add webhook example and update readme
* dataflow middleware pipeline
* check slash scope


### Bug Fixes

* **webhook:** async dispatch to prevent ACK timeout on long-running handlers
* **webhook:** log full event payload in dispatch debug output
* **stream:** ensure DONE frame is sent even when flush is in progress
* **streaming:** catch throttle flush error to prevent unhandledRejection
* **streaming:** fix rate-limit retry storm in flush
* **concurrency-guard:** evict queued waiters on abort to prevent stale replies


# 1.0.0 (2026-04-30)


### Features

* initialize QQ Open Platform Node.js SDK
