import { ImapFlow } from "imapflow";
import { eq } from "drizzle-orm";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import type { WsHub } from "../ws/hub.js";
import { decryptMailPasswords, getMailSettingsRow } from "./settings.js";
import { parseRawMimeEmail } from "./mime.js";
import { triggerMatchingEmailWatchers } from "./watchers.js";

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(asText).filter(Boolean).join(", ");
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    if (typeof rec.address === "string") return rec.address;
    if (Array.isArray(rec.value)) {
      return rec.value
        .map((entry) => {
          if (!entry || typeof entry !== "object") return "";
          const item = entry as { name?: string; address?: string };
          if (item.name && item.address) return `${item.name} <${item.address}>`;
          return item.address ?? item.name ?? "";
        })
        .filter(Boolean)
        .join(", ");
    }
  }
  return "";
}

export async function verifyImapSettings(params: {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const client = new ImapFlow({
    host: params.host,
    port: params.port,
    secure: params.secure,
    auth: { user: params.user, pass: params.password },
    logger: false,
  });
  try {
    await client.connect();
    await client.logout();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "IMAP connection failed." };
  } finally {
    try {
      await client.close();
    } catch {
      // ignore
    }
  }
}

export async function syncImapInbox(params: {
  config: ServerConfig;
  db: Database;
  hub?: WsHub;
}): Promise<{ ok: true; imported: number } | { ok: false; error: string }> {
  const { config, db, hub } = params;
  const row = await getMailSettingsRow(db);
  if (!row?.imapHost?.trim() || !row.imapUser.trim() || !row.imapPassEncrypted) {
    return { ok: false, error: "IMAP is not configured." };
  }

  const { imapPassword } = decryptMailPasswords(row, config.SESSION_SECRET);
  if (!imapPassword) {
    return { ok: false, error: "IMAP password is missing." };
  }

  const client = new ImapFlow({
    host: row.imapHost.trim(),
    port: row.imapPort,
    secure: row.imapSecure,
    auth: { user: row.imapUser.trim(), pass: imapPassword },
    logger: false,
  });

  let imported = 0;
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
      for await (const message of client.fetch(
        { since },
        { envelope: true, source: true, uid: true },
      )) {
        const envelope = message.envelope;
        const messageId = envelope?.messageId?.trim() || `imap-${message.uid}`;
        const [existing] = await db
          .select({ id: schema.emails.id })
          .from(schema.emails)
          .where(eq(schema.emails.messageId, messageId))
          .limit(1);
        if (existing) continue;

        const source = message.source ? Buffer.from(message.source).toString("utf8") : "";
        const parsed = parseRawMimeEmail(source);
        const plainBody = parsed.plainBody || envelope?.subject || "";
        const htmlBody = parsed.htmlBody;
        const fromAddress = asText(envelope?.from) || "unknown";
        const toAddress = asText(envelope?.to) || row.imapUser;
        const subject = envelope?.subject ?? "";

        const [saved] = await db
          .insert(schema.emails)
          .values({
            direction: "inbound",
            fromAddress,
            toAddress,
            subject,
            plainBody,
            htmlBody,
            messageId,
          })
          .returning();

        if (saved) {
          imported += 1;
          hub?.broadcastToWeb({
            type: "email_received",
            emailId: saved.id,
            fromAddress: saved.fromAddress,
            toAddress: saved.toAddress,
            subject: saved.subject,
          });
          const receivedAt = envelope?.date ? new Date(envelope.date) : undefined;
          void triggerMatchingEmailWatchers({
            email: saved,
            receivedAt: receivedAt && !Number.isNaN(receivedAt.getTime()) ? receivedAt : undefined,
            config,
            db,
            hub,
          }).catch(() => undefined);
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
    return { ok: true, imported };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "IMAP sync failed." };
  } finally {
    try {
      await client.close();
    } catch {
      // ignore
    }
  }
}
