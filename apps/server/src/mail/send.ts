import nodemailer from "nodemailer";
import type { EmailDto } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { toEmailDto } from "./dto.js";
import { sendPostalEmail } from "./postal.js";
import { decryptMailPasswords, getMailSettingsRow } from "./settings.js";

export interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

export async function sendOutboundEmail(params: {
  config: ServerConfig;
  db: Database;
  to: string;
  subject: string;
  body: string;
  from?: string;
  html?: boolean;
  attachments?: MailAttachment[];
}): Promise<{ ok: true; email: EmailDto } | { ok: false; error: string }> {
  const { config, db, to, subject, body, from, html = false, attachments = [] } = params;
  const row = await getMailSettingsRow(db);
  const smtpReady = Boolean(row?.smtpHost?.trim() && row.smtpUser.trim() && row.smtpPassEncrypted);

  if (smtpReady && row) {
    const { smtpPassword } = decryptMailPasswords(row, config.SESSION_SECRET);
    if (!smtpPassword) {
      return { ok: false, error: "SMTP password is missing. Save it in Settings → Mail server." };
    }

    const fromEmail = from?.trim() || row.fromEmail.trim() || row.smtpUser.trim();
    if (!fromEmail) {
      return { ok: false, error: "Set a From address in Settings → Mail server." };
    }
    const fromHeader = row.fromName.trim() ? `"${row.fromName.trim()}" <${fromEmail}>` : fromEmail;

    try {
      const transporter = nodemailer.createTransport({
        host: row.smtpHost.trim(),
        port: row.smtpPort,
        secure: row.smtpSecure,
        auth: {
          user: row.smtpUser.trim(),
          pass: smtpPassword,
        },
      });

      const info = await transporter.sendMail({
        from: fromHeader,
        to,
        subject,
        text: html ? undefined : body,
        html: html ? body : undefined,
        attachments: attachments.map((file) => ({
          filename: file.filename,
          content: file.content,
          contentType: file.contentType,
        })),
      });

      const [saved] = await db
        .insert(schema.emails)
        .values({
          direction: "outbound",
          fromAddress: fromEmail,
          toAddress: to,
          subject,
          plainBody: html ? "" : body,
          htmlBody: html ? body : null,
          messageId: typeof info.messageId === "string" ? info.messageId : null,
        })
        .returning();

      if (!saved) {
        return { ok: false, error: "Email sent, but failed to save to the inbox." };
      }
      return { ok: true, email: toEmailDto(saved) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "SMTP send failed.",
      };
    }
  }

  if (attachments.length > 0) {
    return {
      ok: false,
      error: "PDF and file attachments require SMTP. Configure it in Settings → Mail server.",
    };
  }

  const postal = await sendPostalEmail({ config, db, to, subject, body, from, html });
  if (!postal.ok) return postal;
  return { ok: true, email: postal.email };
}

export async function verifySmtpSettings(params: {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const transporter = nodemailer.createTransport({
      host: params.host,
      port: params.port,
      secure: params.secure,
      auth: { user: params.user, pass: params.password },
    });
    await transporter.verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "SMTP connection failed." };
  }
}
