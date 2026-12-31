/**
 * 私聊触发后上传一张 markdown 内联图片素材，并发送 `msg_type: 2` 图文消息（演示用）。
 *
 * 流程：
 * 1. `uploadMarkdownImage` 完成 `/v2/media-images` 三步上传，拿到 `qqbot-media://` 引用；
 * 2. 在 markdown 中按 `![说明 #宽px #高px](url)` 引用；
 * 3. 可选演示 `listMarkdownImages` / `deleteMarkdownImage` 管理素材。
 *
 * 默认使用脚本内置的 200x120 PNG 演示图；设置 `QQBOT_IMAGE_PATH` 可换成本地图片。
 * 设置 `QQBOT_DELETE_IMAGE=1` 会在发送后删除该素材（已发送消息不受影响）。
 * 发送完成后保持在线，可重复触发；按 Ctrl+C 退出。
 *
 * 可用指令（忽略大小写，支持不带 `/` 前缀；其他任意文本等同 `/send`）：
 * - `/send`（发图）：上传当前图片并发送 markdown 图文消息
 * - `/upload`（上传）：仅上传素材，不发消息
 * - `/list`（列表）：列出当前有效素材（自动翻页）
 * - `/delete [image_id]`（删除）：删除指定素材；省略 id 时删除本会话最近上传的素材
 * - `/help`（帮助）：显示指令说明
 */

import { QQBot, type MediaImageItem, type QQBotInboundMessage, type UploadMarkdownImageResponse } from "../../src/index.js";

const IMAGE_PATH = process.env.QQBOT_IMAGE_PATH?.trim();
const DELETE_IMAGE = process.env.QQBOT_DELETE_IMAGE === "1";

// 200x120 纯色 PNG（避免示例依赖外部图片文件或网络）。
const DEMO_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAMgAAAB4CAIAAAA48Cq8AAAA7UlEQVR42u3SQQ0AAAjEsDOEScSiAw+EZ5MqWJbqgXeRAGNhLIwFxsJYGAuMhbEwFhgLY2EsMBbGwlhgLIyFscBYGAtjgbEwFsYCY2EsjAXGwlgYC4yFsTAWGAtjYSwwFsbCWGAsjIWxwFgYC2OBsTAWxgJjYSyMBcbCWBgLjIWxMBYYC2NhLDAWxsJYYCyMhbHAWBgLY4GxMBbGAmNhLIwFxsJYGAuMhbEwFhgLY2EsMBbGwlgYSwWMhbEwFhgLY2EsMBbGwlhgLIyFscBYGAtjgbEwFsYCY2EsjAXGwlgYC4yFsTAWGAtjYSy4WCEUWW3HwhUwAAAAAElFTkSuQmCC";

const appId = process.env.QQBOT_APP_ID?.trim();
const appSecret = process.env.QQBOT_APP_SECRET?.trim();
if (!appId || !appSecret) {
  console.error("❌ 缺少 QQBOT_APP_ID / QQBOT_APP_SECRET 环境变量");
  process.exit(1);
}

const TARGET_OPENID = process.env.QQBOT_TARGET_OPENID?.trim();

const logger = {
  info: (msg: string) => console.error(`[INFO]  ${msg}`),
  error: (msg: string) => console.error(`[ERROR] ${msg}`),
  warn: (msg: string) => console.error(`[WARN]  ${msg}`),
  debug: (_: string) => {},
};

const bot = new QQBot({ appId, appSecret, logger });
const ac = new AbortController();
let sending = false;
let lastImageId: string | undefined;

const HELP_TEXT = [
  "可用指令：",
  "/send（发图）- 上传当前图片并发送 markdown 图文消息",
  "/upload（上传）- 仅上传素材，不发消息",
  "/list（列表）- 列出当前有效素材",
  "/delete [image_id]（删除）- 删除指定素材；省略 id 则删除本会话最近上传的素材",
  "/help（帮助）- 显示本帮助",
  "其他任意文本等同 /send。",
].join("\n");

async function reply(msg: QQBotInboundMessage, text: string): Promise<void> {
  try {
    await bot.sendText(msg.replyTarget, text);
  } catch (err) {
    console.error(`✗ 回复文本失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function uploadImage(): Promise<UploadMarkdownImageResponse> {
  const material = await bot.uploadMarkdownImage(
    IMAGE_PATH
      ? { localPath: IMAGE_PATH, signal: ac.signal }
      : { buffer: Buffer.from(DEMO_PNG_BASE64, "base64"), fileName: "qqbot-markdown-demo.png", signal: ac.signal },
  );
  lastImageId = material.image_id;
  console.error(
    `✓ 素材上传完成：image_id=${material.image_id}，url=${material.url}，` +
      `尺寸=${material.width ?? "?"}x${material.height ?? "?"}，ttl=${material.ttl}s`,
  );
  return material;
}

async function listAllImages(): Promise<MediaImageItem[]> {
  const images: MediaImageItem[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bot.listMarkdownImages({ cursor, signal: ac.signal });
    images.push(...page.images);
    if (!page.next_cursor || page.next_cursor === cursor) {
      break;
    }
    cursor = page.next_cursor;
  }
  return images;
}

async function handleSend(msg: QQBotInboundMessage): Promise<void> {
  console.error(`\n→ /send 触发，开始上传 markdown 内联图片素材`);
  try {
    const material = await uploadImage();

    const markdown = [
      "### QQBot Markdown 内联图片示例",
      "",
      `![QQBot 示例图 #${material.width ?? 0}px #${material.height ?? 0}px](${material.url})`,
      "",
      `素材 image_id: ${material.image_id}，有效期 ${material.ttl} 秒（每次引用自动顺延）。`,
    ].join("\n");

    const result = await bot.sendMarkdown(msg.replyTarget, markdown);
    console.error(`✓ Markdown 图文消息发送完成，msgId=${result.id ?? "(none)"}`);

    const page = await bot.listMarkdownImages({ signal: ac.signal });
    console.error(
      `当前有效素材 ${page.total} 张` +
        (page.next_cursor ? `（还有下一页 cursor=${page.next_cursor}）` : "") +
        `：${page.images.map((item) => item.image_id).join(", ") || "(空)"}`,
    );

    if (DELETE_IMAGE) {
      await bot.deleteMarkdownImage(material.image_id, { signal: ac.signal });
      if (lastImageId === material.image_id) {
        lastImageId = undefined;
      }
      console.error(`✓ 已删除素材 ${material.image_id}`);
    }
  } catch (err) {
    console.error(`✗ 发送失败：${err instanceof Error ? err.message : String(err)}`);
    await reply(msg, `✗ 发送失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function handleUpload(msg: QQBotInboundMessage): Promise<void> {
  console.error(`\n→ /upload 触发，仅上传素材`);
  try {
    const material = await uploadImage();
    await reply(
      msg,
      [
        "✓ 上传成功",
        `image_id: ${material.image_id}`,
        `url: ${material.url}`,
        `尺寸: ${material.width ?? "?"}x${material.height ?? "?"}，ttl: ${material.ttl}s`,
      ].join("\n"),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`✗ 上传失败：${message}`);
    await reply(msg, `✗ 上传失败：${message}`);
  }
}

async function handleList(msg: QQBotInboundMessage): Promise<void> {
  console.error(`\n→ /list 触发，查询素材列表`);
  try {
    const images = await listAllImages();
    const lines = [`当前有效素材 ${images.length} 张`];
    for (const [index, item] of images.entries()) {
      const expires = item.expires_at ? `，过期时间 ${new Date(item.expires_at * 1000).toISOString()}` : "";
      lines.push(`${index + 1}. ${item.image_id}${item.file_name ? `（${item.file_name}）` : ""}${expires}`);
    }
    if (images.length === 0) {
      lines.push("(空)");
    }
    console.error(lines.join("\n"));
    await reply(msg, lines.join("\n"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`✗ 查询失败：${message}`);
    await reply(msg, `✗ 查询失败：${message}`);
  }
}

async function handleDelete(msg: QQBotInboundMessage, arg: string): Promise<void> {
  const imageId = arg || lastImageId;
  if (!imageId) {
    const usage = "用法：/delete <image_id>（当前会话尚未上传过素材，无法省略 id）";
    console.error(`⚠️  ${usage}`);
    await reply(msg, usage);
    return;
  }
  console.error(`\n→ /delete 触发，删除素材 ${imageId}`);
  try {
    await bot.deleteMarkdownImage(imageId, { signal: ac.signal });
    if (lastImageId === imageId) {
      lastImageId = undefined;
    }
    console.error(`✓ 已删除素材 ${imageId}`);
    await reply(msg, `✓ 已删除素材 ${imageId}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`✗ 删除失败：${message}`);
    await reply(msg, `✗ 删除失败：${message}`);
  }
}

async function handleCommand(msg: QQBotInboundMessage): Promise<void> {
  const content = (msg.content ?? "").trim();
  const tokens = content.split(/\s+/).filter(Boolean);
  const first = tokens[0] ?? "";
  const arg = tokens.slice(1).join(" ");
  const command = first.replace(/^[/／]/, "").toLowerCase();

  switch (command) {
    case "help":
    case "?":
    case "？":
    case "帮助": {
      console.error(`\n→ /help 触发`);
      console.error(HELP_TEXT);
      await reply(msg, HELP_TEXT);
      break;
    }
    case "send":
    case "发图": {
      await handleSend(msg);
      break;
    }
    case "upload":
    case "上传": {
      await handleUpload(msg);
      break;
    }
    case "list":
    case "列表": {
      await handleList(msg);
      break;
    }
    case "delete":
    case "del":
    case "删除": {
      await handleDelete(msg, arg);
      break;
    }
    default: {
      if (first.startsWith("/") || first.startsWith("／")) {
        const text = `未知指令：${first}\n\n${HELP_TEXT}`;
        console.error(`\n→ ${text}`);
        await reply(msg, text);
        return;
      }
      await handleSend(msg);
    }
  }
}

bot.on("ready", () =>
  console.error(`\n🟢 Bot online. 等待 ${TARGET_OPENID ?? "任意用户"} 发送指令或任意消息...（/help 查看指令）`),
);
bot.on("message", async (_ctx, msg) => {
  if (sending || (TARGET_OPENID && msg.senderId !== TARGET_OPENID)) {
    return;
  }
  sending = true;
  try {
    await handleCommand(msg);
  } finally {
    sending = false;
  }
});
bot.on("error", (err) => console.error(`🔴 ${err.message}`));

process.on("SIGINT", () => ac.abort());
process.on("SIGTERM", () => ac.abort());

console.error(
  `🚀 准备就绪 (appId=${appId})。请用 ${TARGET_OPENID ?? "任意账号"} 私聊机器人发送指令（/help 查看全部，` +
    `图片=${IMAGE_PATH ?? "内置演示 PNG"}）。`,
);

try {
  await bot.start(ac.signal);
  console.error("Bot 已停止。");
} catch (err) {
  console.error(`💥 ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
