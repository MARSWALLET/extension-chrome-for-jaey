import { createHmac, timingSafeEqual } from "node:crypto";

export function deriveTelegramWebhookSecret(sessionSecret: string, botToken: string): string {
  // Telegram allows 1-256 chars of [A-Za-z0-9_-]
  return createHmac("sha256", sessionSecret)
    .update(`tg-webhook:${botToken}`)
    .digest("base64url")
    .slice(0, 48);
}

export function verifyTelegramSecretHeader(
  provided: string | undefined,
  expected: string,
): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function registerTelegramWebhook(params: {
  botToken: string;
  webhookUrl: string;
  secretToken: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const resp = await fetch(`https://api.telegram.org/bot${params.botToken}/setWebhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: params.webhookUrl,
      secret_token: params.secretToken,
      allowed_updates: ["message"],
      drop_pending_updates: true,
    }),
  });
  const body = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  if (!resp.ok || !body.ok) {
    return { ok: false, error: body.description ?? `Telegram setWebhook failed (${resp.status})` };
  }
  return { ok: true };
}

export async function sendTelegramTyping(botToken: string, chatId: string): Promise<void> {
  await fetch(`https://api.telegram.org/bot${botToken}/sendChatAction`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action: "typing" }),
  }).catch(() => undefined);
}

export async function sendTelegramReply(botToken: string, chatId: string, text: string): Promise<void> {
  const clean = text.trim() || "Done.";
  // Telegram max message length is 4096 chars
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += 3800) {
    chunks.push(clean.slice(i, i + 3800));
  }
  for (const chunk of chunks) {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: chunk,
        disable_web_page_preview: true,
      }),
    }).catch(() => undefined);
  }
}
