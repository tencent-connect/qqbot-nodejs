/**
 * SDK capability verification against the real QQ Open Platform.
 *
 * Required:
 *   QQBOT_APP_ID, QQBOT_APP_SECRET
 *   QQBOT_TARGET_OPENID        (C2C user openid used for send/stream/media checks)
 *
 * Optional:
 *   QQBOT_GROUP_OPENID         (adds group send checks)
 *   QQBOT_SEND_MARKDOWN=1      (adds proactive markdown checks)
 *   QQBOT_SKIP_MEDIA=1         (skips image upload checks)
 *   QQBOT_VERIFY_ONLY=media,stream,token
 *                              (run only checks whose name/category matches)
 *   QQBOT_VERIFY_JSON=/tmp/report.json
 *                              (write a machine-readable summary)
 *
 * Inbound commands (send these to the bot while the verifier is running):
 *   md, button, wakeup, stream:<text>
 *
 * Run:
 *   npm run example:verify 2>&1 | tee /tmp/qqbot-sdk-verify.log
 */

import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isAbortError,
  isApiError,
  isRateLimitError,
  isTimeoutError,
  MediaFileType,
  QQBot,
  type ReplyTarget,
} from "../../src/index.js";

const appId = process.env.QQBOT_APP_ID?.trim();
const appSecret = process.env.QQBOT_APP_SECRET?.trim();
const targetOpenid = process.env.QQBOT_TARGET_OPENID?.trim();
const groupOpenid = process.env.QQBOT_GROUP_OPENID?.trim();
const sendMarkdown = process.env.QQBOT_SEND_MARKDOWN === "1";
const skipMedia = process.env.QQBOT_SKIP_MEDIA === "1";

if (!appId || !appSecret) {
  console.error("缺少 QQBOT_APP_ID / QQBOT_APP_SECRET");
  process.exit(1);
}
if (!targetOpenid) {
  console.error("缺少 QQBOT_TARGET_OPENID；无法执行发送类检查");
  process.exit(1);
}

const debugLines: string[] = [];
const logger = {
  info: (msg: string) => console.error(`[INFO]  ${msg}`),
  error: (msg: string) => console.error(`[ERROR] ${msg}`),
  warn: (msg: string) => console.error(`[WARN]  ${msg}`),
  debug: (msg: string) => {
    debugLines.push(msg);
    console.error(`[DEBUG] ${msg}`);
  },
};

const bot = new QQBot({
  appId,
  appSecret,
  logger,
  markdownSupport: sendMarkdown,
  tokenPrefetch: "sync",
});

const c2c: ReplyTarget = { scope: "c2c", targetId: targetOpenid };
const group: ReplyTarget | undefined = groupOpenid
  ? { scope: "group", targetId: groupOpenid }
  : undefined;

const results: Array<{ name: string; category: string; status: "pass" | "fail" | "skip"; detail?: string }> = [];
let interrupted = false;
const onlyFilters = (process.env.QQBOT_VERIFY_ONLY ?? "")
  .split(",")
  .map((item) => item.trim().toLowerCase())
  .filter(Boolean);

function categoryOf(name: string): string {
  if (/token|gateway|restart/i.test(name)) return "lifecycle";
  if (/stream/i.test(name)) return "stream";
  if (/markdown|image|media|upload|file/i.test(name)) return "media";
  if (/button|interaction|markdown/i.test(name)) return "interaction";
  if (/group|text|wakeup|typing|raw/i.test(name)) return "messaging";
  if (/timeout|abort|cancel|rate limit|redact/i.test(name)) return "resilience";
  return "general";
}

async function check(
  name: string,
  fn: () => Promise<void | "skip">,
): Promise<void> {
  const category = categoryOf(name);
  if (onlyFilters.length && !onlyFilters.some((filter) => name.toLowerCase().includes(filter) || category.includes(filter))) {
    results.push({ name, category, status: "skip", detail: "filtered out" });
    return;
  }
  if (interrupted) {
    results.push({ name, category, status: "skip" });
    console.error(`⏭️  [${category}] ${name} (interrupted)`);
    return;
  }
  try {
    const outcome = await fn();
    results.push({ name, category, status: outcome === "skip" ? "skip" : "pass" });
    console.error(`✅ [${category}] ${name}`);
  } catch (error) {
    const detail = describeError(error);
    results.push({ name, category, status: "fail", detail });
    console.error(`❌ ${name}: ${detail}`);
  }
}

function describeError(error: unknown): string {
  if (isApiError(error)) {
    return `ApiError httpStatus=${error.httpStatus} path=${error.path} bizCode=${error.bizCode ?? "-"} `
      + `reason=${error.reason ?? "-"} retryAfterMs=${error.retryAfterMs ?? "-"} traceId=${error.traceId ?? "-"} `
      + `message=${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForReady(signal: AbortSignal, timeoutMs = 15_000): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("gateway READY timeout")), timeoutMs);
    const cleanup = () => {
      bot.off("ready", onReady);
      bot.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onReady = () => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      clearTimeout(timer);
      cleanup();
      reject(error);
    };
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error("aborted before READY"));
    };
    bot.on("ready", onReady);
    bot.on("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Streaming is a passive reply API: it must be triggered by an inbound message.
let streamFinished!: () => void;
const streamDone = new Promise<void>((resolve) => { streamFinished = resolve; });
let streamOutcome: { error?: unknown; messageId?: string } | undefined;
let groupFinished!: () => void;
const groupDone = new Promise<void>((resolve) => { groupFinished = resolve; });
let groupOutcome: { error?: unknown; messageId?: string } | undefined;
let markdownFinished!: () => void;
const markdownDone = new Promise<void>((resolve) => { markdownFinished = resolve; });
let markdownOutcome: { error?: unknown; messageId?: string } | undefined;
let buttonFinished!: () => void;
const buttonDone = new Promise<void>((resolve) => { buttonFinished = resolve; });
let buttonOutcome: { error?: unknown; messageId?: string } | undefined;
let interactionFinished!: () => void;
const interactionDone = new Promise<void>((resolve) => { interactionFinished = resolve; });
let interactionOutcome: { error?: unknown; acknowledged?: boolean } | undefined;
let wakeupFinished!: () => void;
const wakeupDone = new Promise<void>((resolve) => { wakeupFinished = resolve; });
let wakeupOutcome: { error?: unknown; messageId?: string } | undefined;

bot.on("interaction", async (ctx, event) => {
  try {
    await ctx.bot.acknowledgeInteraction(event.id, 0);
    interactionOutcome = { acknowledged: true };
  } catch (error) {
    interactionOutcome = { error };
  } finally {
    interactionFinished();
  }
});

bot.on("message", async (_ctx, msg) => {
  const text = (msg.content ?? "").trim();

  if (text === "wakeup") {
    try {
      const result = await bot.sendWakeup(msg.replyTarget, "integration wakeup OK");
      if (!result.id) throw new Error("missing wakeup message id");
      wakeupOutcome = { messageId: result.id };
    } catch (error) {
      wakeupOutcome = { error };
    } finally {
      wakeupFinished();
    }
    return;
  }

  if (text === "md") {
    try {
      const result = await bot.sendMarkdown(msg.replyTarget, "integration **markdown** OK");
      if (!result.id) throw new Error("missing markdown message id");
      markdownOutcome = { messageId: result.id };
    } catch (error) {
      markdownOutcome = { error };
    } finally {
      markdownFinished();
    }
    return;
  }

  if (text === "button") {
    try {
      // QQ only renders inline keyboards on markdown messages.
      const result = await bot.sendMarkdown(
        msg.replyTarget,
        "integration: click the button",
        {
          keyboard: {
            content: {
              rows: [{
                buttons: [{
                  id: "integration-button",
                  render_data: { label: "点击验证", visited_label: "已点击", style: 1 },
                  action: { type: 1, permission: { type: 2 }, data: "integration-click" },
                }],
              }],
            },
          },
        },
      );
      if (!result.id) throw new Error("missing button message id");
      buttonOutcome = { messageId: result.id };
    } catch (error) {
      buttonOutcome = { error };
    } finally {
      buttonFinished();
    }
    return;
  }

  if (msg.replyTarget.scope === "group") {
    console.error(`\n收到群消息：${text}`);
    try {
      const result = await bot.sendText(msg.replyTarget, `group echo: ${text}`);
      if (!result.id) throw new Error("missing group message id");
      groupOutcome = { messageId: result.id };
    } catch (error) {
      groupOutcome = { error };
    } finally {
      groupFinished();
    }
    return;
  }

  if (!text.startsWith("stream:")) return;

  console.error(`\n收到流式指令：${text}`);
  try {
    const requested = text.slice("stream:".length).trim();
    const content = requested.length > 40 ? `${requested.slice(0, 40)}…` : requested || "integration stream OK";
    const stream = bot.openStream({ target: msg.replyTarget, throttleMs: 500, signal: ac.signal });
    let buffer = "";
    for (const char of content) {
      buffer += char;
      await stream.update(buffer);
      await sleep(120);
    }
    const result = await stream.complete();
    if (!result?.id) throw new Error("missing stream message id");
    streamOutcome = { messageId: result.id };
  } catch (error) {
    streamOutcome = { error };
  } finally {
    streamFinished();
  }
});

const ac = new AbortController();
const run = bot.start(ac.signal);

process.on("SIGINT", () => {
  interrupted = true;
  console.error("\n收到 SIGINT，停止集成检查...");
  ac.abort();
  streamFinished();
});
process.on("SIGTERM", () => {
  interrupted = true;
  console.error("\n收到 SIGTERM，停止集成检查...");
  ac.abort();
  streamFinished();
});

try {
  await check("gateway READY", () => waitForReady(ac.signal));

  await check("token fetch", async () => {
    const token = await bot.tokenManager.getAccessToken(appId, appSecret, { timeoutMs: 10_000 });
    if (!token) throw new Error("empty access_token");
  });

  await check("send text", async () => {
    const result = await bot.sendText(c2c, "integration: text OK");
    if (!result.id) throw new Error("missing message id");
  });

  await check("raw message", async () => {
    const result = await bot.sendRawMessage(c2c, { content: "integration: raw OK", msg_type: 0 });
    if (!result.id) throw new Error("missing raw message id");
  });

  await check("typing indicator", async () => {
    await bot.sendTyping(c2c, 5);
  });

  await check("API gateway GET /gateway", async () => {
    const result = await bot.api.get<{ url?: string }>("/gateway");
    if (!result?.url) throw new Error("missing gateway url");
  });

  await check("group echo (send a message in the group and @mention the bot)", async () => {
    if (!groupOutcome) {
      const waitMs = Number(process.env.QQBOT_GROUP_WAIT_MS ?? 60_000);
      console.error(`等待群消息，最多 ${waitMs}ms...`);
      await Promise.race([groupDone, sleep(waitMs)]);
    }
    if (!groupOutcome) {
      console.error("⚠️  未收到群消息，跳过群聊检查");
      return "skip";
    }
    if (groupOutcome.error) throw groupOutcome.error;
    if (!groupOutcome.messageId) throw new Error("missing group message id");
  });

  if (group) {
    await check("send group text (proactive)", async () => {
      const result = await bot.sendText(group, "integration: group text OK");
      if (!result.id) throw new Error("missing message id");
    });
  }

  await check("wakeup with inbound msgId (send `wakeup` to the bot)", async () => {
    if (!wakeupOutcome) {
      const waitMs = Number(process.env.QQBOT_WAKEUP_WAIT_MS ?? 60_000);
      console.error(`等待 wakeup 指令，最多 ${waitMs}ms...`);
      await Promise.race([wakeupDone, sleep(waitMs)]);
    }
    if (!wakeupOutcome) {
      console.error("⚠️  未收到 wakeup 指令，跳过 wakeup 检查");
      return "skip";
    }
    if (wakeupOutcome.error) {
      if (isApiError(wakeupOutcome.error) && wakeupOutcome.error.bizCode === 40034122) {
        console.error("⚠️  wakeup 触发平台召回额度上限（40034122），跳过");
        return "skip";
      }
      throw wakeupOutcome.error;
    }
    if (!wakeupOutcome.messageId) throw new Error("missing wakeup message id");
  });

  await check("markdown message (send `md` to the bot)", async () => {
    if (!markdownOutcome) {
      const waitMs = Number(process.env.QQBOT_MARKDOWN_WAIT_MS ?? 60_000);
      console.error(`等待 md 指令，最多 ${waitMs}ms...`);
      await Promise.race([markdownDone, sleep(waitMs)]);
    }
    if (!markdownOutcome) {
      console.error("⚠️  未收到 md 指令，跳过 Markdown 检查");
      return "skip";
    }
    if (markdownOutcome.error) throw markdownOutcome.error;
    if (!markdownOutcome.messageId) throw new Error("missing markdown message id");
  });

  if (sendMarkdown) {
    await check("send markdown (proactive)", async () => {
      const result = await bot.sendMarkdown(c2c, "integration: **markdown** OK");
      if (!result.id) throw new Error("missing message id");
    });
  }

  await check("stream message + DONE (send `stream:hello` to the bot)", async () => {
    if (!streamOutcome) {
      const waitMs = Number(process.env.QQBOT_STREAM_WAIT_MS ?? 60_000);
      console.error(`等待流式指令，最多 ${waitMs}ms...`);
      await Promise.race([streamDone, sleep(waitMs)]);
    }
    if (!streamOutcome) {
      console.error("⚠️  未收到 stream: 指令，跳过流式检查");
      return "skip";
    }
    if (streamOutcome.error) throw streamOutcome.error;
    if (!streamOutcome.messageId) throw new Error("missing stream message id");
  });

  await check("timeout classification", async () => {
    try {
      await bot.sendText(c2c, "integration: timeout probe", { timeoutMs: 1 });
      throw new Error("expected timeout but request succeeded");
    } catch (error) {
      if (!isTimeoutError(error)) throw error;
    }
  });

  await check("caller abort classification", async () => {
    const controller = new AbortController();
    const outcome = bot.sendText(c2c, "integration: abort probe", { signal: controller.signal });
    controller.abort();
    try {
      await outcome;
      throw new Error("expected abort but request succeeded");
    } catch (error) {
      if (!isAbortError(error)) throw error;
    }
  });

  await check("recall message", async () => {
    const sent = await bot.sendText(c2c, "integration: recall probe");
    await bot.recallMessage(c2c, sent.id);
  });

  if (!skipMedia) {
    const imagePath = process.env.QQBOT_TEST_IMAGE_PATH?.trim()
      ?? new URL("../../assets/docs/qqchannel.jpg", import.meta.url).pathname;
    const imageBuffer = readFileSync(imagePath);
    const imageName = imagePath.split("/").pop() ?? "integration.jpg";
    await check("send image (buffer)", async () => {
      await bot.sendImage(c2c, { buffer: imageBuffer }, { content: "integration image" });
    });
    await check("upload image with srvSendMsg=true", async () => {
      await bot.uploadMedia({
        target: c2c,
        fileType: MediaFileType.IMAGE,
        buffer: imageBuffer,
        srvSendMsg: true,
      });
    });
    await check("markdown image upload + delete", async () => {
      const uploaded = await bot.uploadMarkdownImage({ buffer: imageBuffer, fileName: imageName });
      await bot.deleteMarkdownImage(uploaded.image_id);
    });

    await check("list markdown images", async () => {
      const result = await bot.listMarkdownImages({});
      if (!Array.isArray(result.images)) throw new Error("missing images array");
    });

    const mediaUrl = process.env.QQBOT_TEST_MEDIA_URL?.trim();
    await check("image upload by URL", async () => {
      if (!mediaUrl) {
        console.error("⚠️  未设置 QQBOT_TEST_MEDIA_URL，跳过 URL 上传检查");
        return "skip";
      }
      await bot.sendImage(c2c, { url: mediaUrl }, { content: "integration url image" });
    });

    if (process.env.QQBOT_SKIP_LARGE !== "1") {
      await check("large file chunked upload", async () => {
        const sizeMb = Number(process.env.QQBOT_LARGE_FILE_MB ?? 6);
        if (!Number.isFinite(sizeMb) || sizeMb <= 0 || sizeMb > 200) {
          throw new Error(`QQBOT_LARGE_FILE_MB must be in 1..200, got ${sizeMb}`);
        }
        const dir = mkdtempSync(join(tmpdir(), "qqbot-integration-"));
        const filePath = join(dir, `integration-large-${sizeMb}mb.txt`);
        const chunk = Buffer.alloc(1024 * 1024, 0x61);
        const fd = openSync(filePath, "w");
        try {
          for (let i = 0; i < sizeMb; i++) writeSync(fd, chunk);
        } finally {
          closeSync(fd);
        }
        console.error(`生成 ${sizeMb}MB 测试文件：${filePath}`);
        try {
          await bot.sendMedia({
            target: c2c,
            fileType: MediaFileType.FILE,
            localPath: filePath,
            fileName: `integration-large-${sizeMb}mb.txt`,
            content: `integration large file ${sizeMb}MB`,
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });

      await check("large fileData with srvSendMsg=true", async () => {
        const fileData = Buffer.alloc(7 * 1024 * 1024, 0x61).toString("base64");
        await bot.uploadMedia({
          target: c2c,
          fileType: MediaFileType.FILE,
          fileData,
          fileName: "integration-large-filedata.txt",
          srvSendMsg: true,
        });
      });

      await check("upload cancellation", async () => {
        const controller = new AbortController();
        const cancelBuffer = Buffer.alloc(6 * 1024 * 1024, 0x61);
        cancelBuffer.write(`cancel-${Date.now()}`, 0, "ascii");
        const outcome = bot.sendMedia({
          target: c2c,
          fileType: MediaFileType.FILE,
          buffer: cancelBuffer,
          fileName: "integration-cancel.txt",
          signal: controller.signal,
        }).catch((error: unknown) => error);
        setTimeout(() => controller.abort(), 100);
        const error = await outcome;
        if (!isAbortError(error)) throw new Error(`expected aborted upload, got ${String(error)}`);
      });
    }
  }

  await check("button message (send `button` to the bot)", async () => {
    if (!buttonOutcome) {
      const waitMs = Number(process.env.QQBOT_BUTTON_WAIT_MS ?? 60_000);
      console.error(`等待 button 指令，最多 ${waitMs}ms...`);
      await Promise.race([buttonDone, sleep(waitMs)]);
    }
    if (!buttonOutcome) {
      console.error("⚠️  未收到 button 指令，跳过互动按钮检查");
      return "skip";
    }
    if (buttonOutcome.error) throw buttonOutcome.error;
    if (!buttonOutcome.messageId) throw new Error("missing button message id");
  });

  await check("interaction button click", async () => {
    if (!interactionOutcome) {
      const waitMs = Number(process.env.QQBOT_INTERACTION_WAIT_MS ?? 60_000);
      console.error(`等待点击按钮，最多 ${waitMs}ms...`);
      await Promise.race([interactionDone, sleep(waitMs)]);
    }
    if (!interactionOutcome) {
      console.error("⚠️  未收到按钮点击，跳过互动回应检查");
      return "skip";
    }
    if (interactionOutcome.error) throw interactionOutcome.error;
    if (!interactionOutcome.acknowledged) throw new Error("interaction was not acknowledged");
  });

  const interactionId = process.env.QQBOT_INTERACTION_ID?.trim();
  if (interactionId) {
    await check("interaction acknowledge (direct id)", async () => {
      await bot.acknowledgeInteraction(interactionId, 0);
    });
  }

  const webhookPort = Number(process.env.QQBOT_WEBHOOK_PORT ?? 0);
  await check("webhook transport start", async () => {
    if (!webhookPort) {
      console.error("⚠️  未设置 QQBOT_WEBHOOK_PORT，跳过 Webhook 检查");
      return "skip";
    }
    const webhookBot = new QQBot({
      appId,
      appSecret,
      logger,
      transport: "webhook",
      webhook: { port: webhookPort, path: "/callback" },
    });
    const controller = new AbortController();
    const webhookRun = webhookBot.start(controller.signal);
    try {
      await sleep(1000);
      const response = await fetch(`http://127.0.0.1:${webhookPort}/callback`, {
        method: "POST",
        body: "{}",
      });
      if (response.status >= 500) throw new Error(`webhook server error: ${response.status}`);
    } finally {
      controller.abort();
      await webhookRun.catch(() => {});
    }
  });

  await check("rate limit / Retry-After (opt-in probe)", async () => {
    if (process.env.QQBOT_RATE_LIMIT_PROBE !== "1") {
      console.error("⚠️  未设置 QQBOT_RATE_LIMIT_PROBE=1，跳过真实限流探测");
      return "skip";
    }
    for (let i = 0; i < 30; i++) {
      try {
        await bot.api.get("/gateway");
      } catch (error) {
        if (isApiError(error) && error.httpStatus === 429) {
          if (!isRateLimitError(error)) throw new Error("429 was not classified as rate limit", { cause: error });
          console.error(`限流响应：retryAfterMs=${error.retryAfterMs ?? "(none)"}`);
          return;
        }
        throw error;
      }
    }
    console.error("⚠️  30 次 /gateway 请求未触发 429，跳过");
    return "skip";
  });

  await check("gateway restart", async () => {
    bot.stop();
    await run.catch(() => {});
    const controller = new AbortController();
    const restarted = bot.start(controller.signal);
    try {
      await waitForReady(controller.signal);
    } finally {
      controller.abort();
      await restarted.catch(() => {});
    }
  });

  await check("debug logs redact secrets", async () => {
    const joined = debugLines.join("\n");
    if (/"access_token"\s*:\s*"(?!\*\*\*)/.test(joined)) {
      throw new Error("access_token leaked in debug logs");
    }
    if (/presigned_url"\s*:\s*"https?:/.test(joined)) {
      throw new Error("presigned_url leaked in debug logs");
    }
  });
} finally {
  ac.abort();
  await run.catch(() => {});
}

const failed = results.filter((result) => result.status === "fail");
console.error("\n========== SDK VERIFY SUMMARY ==========");
for (const category of [...new Set(results.map((result) => result.category))]) {
  console.error(`\n[${category}]`);
  for (const result of results.filter((item) => item.category === category)) {
    console.error(`${result.status.toUpperCase().padEnd(4)} ${result.name}${result.detail ? ` — ${result.detail}` : ""}`);
  }
}
console.error("\n========================================");
console.error(`pass=${results.filter((r) => r.status === "pass").length} fail=${failed.length} skip=${results.filter((r) => r.status === "skip").length}`);

const reportPath = process.env.QQBOT_VERIFY_JSON?.trim();
if (reportPath) {
  writeFileSync(reportPath, JSON.stringify({
    appId,
    targetOpenid,
    finishedAt: new Date().toISOString(),
    summary: {
      pass: results.filter((r) => r.status === "pass").length,
      fail: failed.length,
      skip: results.filter((r) => r.status === "skip").length,
    },
    results,
  }, null, 2));
  console.error(`report: ${reportPath}`);
}

if (failed.length > 0) process.exit(1);
