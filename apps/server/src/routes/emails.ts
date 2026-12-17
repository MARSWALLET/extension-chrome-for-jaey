import { createVerify } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { getLibraryFile } from "../files/library.js";
import { toEmailDto } from "../mail/dto.js";
import { getMailSettingsRow, toMailSettingsDto } from "../mail/settings.js";
import { sendOutboundEmail } from "../mail/send.js";
import { triggerMatchingEmailWatchers } from "../mail/watchers.js";
import { requireAuth } from "./auth.js";
import type { WsHub } from "../ws/hub.js";

const UuidParamSchema = z.object({ id: z.uuid() });

const SendEmailBodySchema = z.object({
  to: z.string().trim().min(3).max(320),
  subject: z.string().trim().min(1).max(300),
  body: z.string().min(1).max(100_000),
  from: z.string().trim().min(3).max(320).optional(),
  html: z.boolean().default(false),
  attachmentIds: z.array(z.uuid()).max(8).optional(),
});

export { toEmailDto } from "../mail/dto.js";

function extractAddress(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(extractAddress).filter(Boolean).join(", ");
  }
  if (value && typeof value === "object" && "email" in value) {
    return String((value as { email: unknown }).email ?? "");
  }
  return "";
}

function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (unfolded[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(unfolded.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeRfc2047(text: string): string {
  return text.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_m, _cs, enc: string, val: string) => {
    try {
      if (enc.toUpperCase() === "B") {
        return Buffer.from(val, "base64").toString("utf8");
      }
      return decodeQuotedPrintable(val.replace(/_/g, " "));
    } catch {
      return val;
    }
  });
}

function parseHeaders(headerBlock: string): Record<string, string> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const map: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = decodeRfc2047(line.slice(idx + 1).trim());
    map[key] = val;
  }
  return map;
}

function decodePartBody(body: string, encoding: string | undefined): string {
  const enc = (encoding ?? "").toLowerCase().trim();
  if (enc === "base64") {
    try {
      return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {
      return body;
    }
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(body);
  }
  return body;
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractMimeParts(rawMime: string): {
  headers: Record<string, string>;
  plainBody: string;
  htmlBody: string | null;
} {
  const sepMatch = rawMime.match(/\r?\n\r?\n/);
  if (!sepMatch || sepMatch.index === undefined) {
    return { headers: {}, plainBody: rawMime.trim(), htmlBody: null };
  }

  const headerRaw = rawMime.slice(0, sepMatch.index);
  const bodyRaw = rawMime.slice(sepMatch.index + sepMatch[0].length);
  const headers = parseHeaders(headerRaw);
  const contentType = headers["content-type"] ?? "text/plain";
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);

  if (!boundaryMatch) {
    const decoded = decodePartBody(bodyRaw, headers["content-transfer-encoding"]).trim();
    if (/text\/html/i.test(contentType)) {
      return { headers, plainBody: stripHtml(decoded), htmlBody: decoded };
    }
    return { headers, plainBody: decoded, htmlBody: null };
  }

  const boundary = boundaryMatch[1] ?? boundaryMatch[2]!;
  const segments = bodyRaw.split(`--${boundary}`);
  let plainBody = "";
  let htmlBody: string | null = null;

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed || trimmed === "--") continue;
    const part = extractMimeParts(trimmed);
    const partCt = part.headers["content-type"] ?? "text/plain";
    if (!plainBody && (!/text\/html/i.test(partCt)) && part.plainBody) {
      plainBody = part.plainBody;
    }
    if (!htmlBody && part.htmlBody) {
      htmlBody = part.htmlBody;
    }
  }

  if (!plainBody && htmlBody) {
    plainBody = stripHtml(htmlBody);
  }

  return { headers, plainBody, htmlBody };
}

function decodeBase64RawEmail(rawB64: string): {
  from?: string;
  to?: string;
  subject?: string;
  messageId?: string;
  plainBody: string;
  htmlBody: string | null;
} {
  let rawText = rawB64;
  try {
    const cleaned = rawB64.replace(/\s+/g, "");
    if (/^[A-Za-z0-9+/=]+$/.test(cleaned) && cleaned.length >= 16) {
      rawText = Buffer.from(cleaned, "base64").toString("utf8");
    }
  } catch {
    rawText = rawB64;
  }

  const parsed = extractMimeParts(rawText);
  return {
    from: parsed.headers.from,
    to: parsed.headers.to,
    subject: parsed.headers.subject,
    messageId: parsed.headers["message-id"],
    plainBody: parsed.plainBody,
    htmlBody: parsed.htmlBody,
  };
}

function verifyPostalSignature(rawBody: string, signatureB64: string, publicKeyInput: string): boolean {
  try {
    const pem = publicKeyInput.includes("BEGIN PUBLIC KEY")
      ? publicKeyInput
      : `-----BEGIN PUBLIC KEY-----\n${publicKeyInput.replace(/\s+/g, "").match(/.{1,64}/g)?.join("\n") ?? ""}\n-----END PUBLIC KEY-----`;
    const verifier = createVerify("RSA-SHA1");
    verifier.update(rawBody, "utf8");
    return verifier.verify(pem, Buffer.from(signatureB64, "base64"));
  } catch {
    return false;
  }
}

export function registerEmailRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
  hub: WsHub,
) {
  app.get("/api/emails", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const rows = await db
      .select()
      .from(schema.emails)
      .orderBy(desc(schema.emails.createdAt))
      .limit(100);

    const mailRow = await getMailSettingsRow(db);
    const mail = toMailSettingsDto(mailRow, config);
    return reply.send({
      configured: mail.canSend,
      fromEmail: mail.fromEmail || config.POSTAL_FROM_EMAIL || null,
      smtpConfigured: mail.smtpConfigured,
      imapConfigured: mail.imapConfigured,
      postalConfigured: mail.postalConfigured,
      emails: rows.map(toEmailDto),
    });
  });

  app.post("/api/emails/send", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const parsed = SendEmailBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Recipient, subject, and body are required." });
    }

    const attachments = [];
    for (const id of parsed.data.attachmentIds ?? []) {
      const file = await getLibraryFile(db, id);
      if (!file) {
        return reply.code(400).send({ error: `Attachment ${id} was not found in the file library.` });
      }
      attachments.push({
        filename: file.name,
        content: file.content,
        contentType: file.mimeType,
      });
    }

    const result = await sendOutboundEmail({
      config,
      db,
      to: parsed.data.to,
      subject: parsed.data.subject,
      body: parsed.data.body,
      from: parsed.data.from,
      html: parsed.data.html,
      attachments,
    });

    if (!result.ok) {
      return reply.code(400).send({ error: result.error });
    }

    return reply.code(201).send({ email: result.email });
  });

  app.delete("/api/emails/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid email ID" });
    }

    await db.delete(schema.emails).where(eq(schema.emails.id, params.data.id));
    return reply.send({ deleted: true });
  });

  app.delete("/api/emails", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    await db.delete(schema.emails);
    return reply.send({ deletedAll: true });
  });

  // Postal HTTP webhook for incoming messages (supports JSON payloads, base64 raw RFC2822, and X-Postal-Signature)
  void app.register(async (webhookScope) => {
    webhookScope.addContentTypeParser(
      "application/json",
      { parseAs: "string" },
      (req, body, done) => {
        const raw = typeof body === "string" ? body : body.toString("utf8");
        (req as typeof req & { rawBody?: string }).rawBody = raw;
        try {
          done(null, raw ? JSON.parse(raw) : {});
        } catch (err) {
          done(err as Error, undefined);
        }
      },
    );

    webhookScope.post("/api/webhooks/postal", async (request, reply) => {
      if (config.POSTAL_WEBHOOK_SECRET) {
        const headerSecret = request.headers["x-postal-secret"];
        const querySecret = (request.query as Record<string, unknown> | undefined)?.secret;
        const provided =
          typeof headerSecret === "string"
            ? headerSecret
            : typeof querySecret === "string"
              ? querySecret
              : "";
        if (provided !== config.POSTAL_WEBHOOK_SECRET) {
          return reply.code(401).send({ error: "Invalid webhook secret" });
        }
      }

      if (config.POSTAL_WEBHOOK_PUBLIC_KEY) {
        const sig = request.headers["x-postal-signature"];
        const sigStr = typeof sig === "string" ? sig : "";
        const rawBody =
          (request as typeof request & { rawBody?: string }).rawBody ??
          (typeof request.body === "string" ? request.body : JSON.stringify(request.body ?? {}));
        if (!sigStr || !verifyPostalSignature(rawBody, sigStr, config.POSTAL_WEBHOOK_PUBLIC_KEY)) {
          return reply.code(401).send({ error: "Invalid X-Postal-Signature" });
        }
      }

      const body = (request.body ?? {}) as Record<string, unknown>;
      const payload =
        body.payload && typeof body.payload === "object"
          ? (body.payload as Record<string, unknown>)
          : body;
      const nestedMsg =
        payload.message && typeof payload.message === "object"
          ? (payload.message as Record<string, unknown>)
          : payload;

      const rawB64Candidate =
        typeof payload.raw_message === "string"
          ? payload.raw_message
          : typeof payload.message === "string"
            ? payload.message
            : typeof body.message === "string"
              ? body.message
              : null;

      const decodedRaw = rawB64Candidate ? decodeBase64RawEmail(rawB64Candidate) : null;

      const fromAddress =
        extractAddress(nestedMsg.from) ||
        extractAddress(payload.mail_from) ||
        extractAddress(body.mail_from) ||
        extractAddress(body.from) ||
        decodedRaw?.from ||
        "unknown@unknown";

      const toAddress =
        extractAddress(nestedMsg.to) ||
        extractAddress(payload.rcpt_to) ||
        extractAddress(body.rcpt_to) ||
        extractAddress(body.to) ||
        decodedRaw?.to ||
        config.POSTAL_FROM_EMAIL ||
        "inbox";

      const subject = String(
        nestedMsg.subject ?? payload.subject ?? decodedRaw?.subject ?? "(no subject)",
      );

      const plainBody =
        String(nestedMsg.plain_body ?? payload.plain_body ?? payload.text ?? "").trim() ||
        decodedRaw?.plainBody ||
        "";

      const htmlBodyRaw = nestedMsg.html_body ?? payload.html_body ?? payload.html;
      const htmlBody =
        typeof htmlBodyRaw === "string" && htmlBodyRaw ? htmlBodyRaw : (decodedRaw?.htmlBody ?? null);

      const messageIdRaw = nestedMsg.message_id ?? payload.message_id ?? decodedRaw?.messageId;
      const messageId = typeof messageIdRaw === "string" ? messageIdRaw : null;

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
        hub.broadcastToWeb({
          type: "email_received",
          emailId: saved.id,
          fromAddress: saved.fromAddress,
          toAddress: saved.toAddress,
          subject: saved.subject,
        });
        void triggerMatchingEmailWatchers({ email: saved, config, db, hub }).catch(() => undefined);
      }

      return reply.send({ ok: true, id: saved?.id ?? null });
    });
  });
}
