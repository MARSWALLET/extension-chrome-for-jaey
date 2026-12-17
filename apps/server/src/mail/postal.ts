import type { EmailDto } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { toEmailDto } from "./dto.js";

export async function sendPostalEmail(params: {
  config: ServerConfig;
  db: Database;
  to: string;
  subject: string;
  body: string;
  from?: string;
  html?: boolean;
}): Promise<{ ok: true; email: EmailDto; postalResult: unknown } | { ok: false; error: string }> {
  const { config, db, to, subject, body, from, html = false } = params;

  if (!config.POSTAL_BASE_URL || !config.POSTAL_API_KEY) {
    return {
      ok: false,
      error: "No mail server is configured. Add SMTP in Settings, or set Postal env vars on the server.",
    };
  }

  const fromAddress = from?.trim() || config.POSTAL_FROM_EMAIL;
  if (!fromAddress) {
    return {
      ok: false,
      error: "No sender address provided and POSTAL_FROM_EMAIL is not set.",
    };
  }

  const payload: Record<string, unknown> = {
    to: to.split(",").map((s) => s.trim()).filter(Boolean),
    from: fromAddress,
    subject,
    ...(html ? { html_body: body } : { plain_body: body }),
  };

  const res = await fetch(`${config.POSTAL_BASE_URL}/api/v1/send/message`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Server-API-Key": config.POSTAL_API_KEY,
    },
    body: JSON.stringify(payload),
  });

  const json = (await res.json().catch(() => ({}))) as {
    status?: string;
    data?: { message_id?: string; message?: string; messages?: Record<string, { id?: number; token?: string }> };
  };

  if (!res.ok || json.status === "error") {
    return {
      ok: false,
      error: json.data?.message || `Postal send failed (${res.status})`,
    };
  }

  const [saved] = await db
    .insert(schema.emails)
    .values({
      direction: "outbound",
      fromAddress,
      toAddress: to,
      subject,
      plainBody: html ? "" : body,
      htmlBody: html ? body : null,
      messageId: json.data?.message_id ?? null,
    })
    .returning();

  if (!saved) {
    return { ok: false, error: "Email sent via Postal, but failed to save to database." };
  }

  return { ok: true, email: toEmailDto(saved), postalResult: json.data ?? json };
}
