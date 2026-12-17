import { desc } from "drizzle-orm";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { decryptSecret } from "../crypto/secret.js";

export type NotificationEventType = "watcher" | "schedule" | "ask_user" | "manual";

export async function getNotificationSettingsRow(db: Database) {
  const [row] = await db
    .select()
    .from(schema.notificationSettings)
    .orderBy(desc(schema.notificationSettings.updatedAt))
    .limit(1);
  return row ?? null;
}

export async function sendUserNotification(params: {
  db: Database;
  config: ServerConfig;
  event: NotificationEventType;
  title: string;
  message: string;
  chatId?: string;
  force?: boolean;
}): Promise<{ ok: boolean; channels: string[]; error?: string }> {
  const { db, config, event, title, message, chatId, force = false } = params;
  const row = await getNotificationSettingsRow(db);
  if (!row) {
    return { ok: false, channels: [], error: "Notifications are not configured." };
  }
  if (!force) {
    if (!row.enabled) return { ok: false, channels: [] };
    if (event === "watcher" && !row.notifyOnWatcher) return { ok: false, channels: [] };
    if (event === "schedule" && !row.notifyOnSchedule) return { ok: false, channels: [] };
    if (event === "ask_user" && !row.notifyOnAskUser) return { ok: false, channels: [] };
  }

  const channels: string[] = [];
  const errors: string[] = [];
  const chatUrl = chatId && config.WEB_ORIGIN ? `${config.WEB_ORIGIN.replace(/\/$/, "")}/${chatId}` : undefined;

  // 1. Telegram Bot API (DB Settings or env fallback)
  const resolvedBotToken =
    (row.telegramBotTokenEncrypted
      ? decryptSecret(row.telegramBotTokenEncrypted, config.SESSION_SECRET).trim()
      : "") ||
    config.TELEGRAM_BOT_TOKEN?.trim() ||
    "";
  const resolvedChatId = row.telegramChatId.trim() || config.TELEGRAM_CHAT_ID?.trim() || "";

  if (resolvedBotToken && resolvedChatId) {
    try {
      const botToken = resolvedBotToken;
      if (botToken) {
        const textLines = [
          `*${title.replace(/[*_`[\]]/g, "")}*`,
          message.slice(0, 3200),
          ...(chatUrl ? ["", `Open chat: ${chatUrl}`] : []),
        ];
        const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: resolvedChatId,
            text: textLines.join("\n"),
            parse_mode: "Markdown",
            disable_web_page_preview: true,
          }),
        });
        if (!resp.ok) {
          const errBody = await resp.text().catch(() => "");
          errors.push(`Telegram (${resp.status}): ${errBody.slice(0, 180)}`);
        } else {
          channels.push("telegram");
        }
      }
    } catch (err) {
      errors.push(`Telegram: ${err instanceof Error ? err.message : "failed"}`);
    }
  }

  // 2. Custom Webhook (ntfy, Discord, Slack, Zapier, etc.)
  if (row.webhookUrl.trim()) {
    try {
      const resp = await fetch(row.webhookUrl.trim(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event,
          title,
          message,
          ...(chatId ? { chatId } : {}),
          ...(chatUrl ? { chatUrl } : {}),
          timestamp: new Date().toISOString(),
        }),
      });
      if (!resp.ok) {
        errors.push(`Webhook (${resp.status})`);
      } else {
        channels.push("webhook");
      }
    } catch (err) {
      errors.push(`Webhook: ${err instanceof Error ? err.message : "failed"}`);
    }
  }

  if (channels.length === 0) {
    return {
      ok: false,
      channels,
      error: errors.join("; ") || "No Telegram or Webhook destination configured.",
    };
  }
  return { ok: true, channels };
}
