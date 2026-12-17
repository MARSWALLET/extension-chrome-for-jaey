import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { MailSettingsDto } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { verifyImapSettings, syncImapInbox } from "../mail/imap.js";
import { verifySmtpSettings } from "../mail/send.js";
import {
  decryptMailPasswords,
  encryptPassword,
  getMailSettingsRow,
  toMailSettingsDto,
} from "../mail/settings.js";
import type { WsHub } from "../ws/hub.js";
import { requireAuth } from "./auth.js";

const MailSettingsBodySchema = z.object({
  smtpHost: z.string().trim().max(200).optional(),
  smtpPort: z.number().int().min(1).max(65535).optional(),
  smtpSecure: z.boolean().optional(),
  smtpUser: z.string().trim().max(320).optional(),
  smtpPassword: z.string().max(400).optional(),
  imapHost: z.string().trim().max(200).optional(),
  imapPort: z.number().int().min(1).max(65535).optional(),
  imapSecure: z.boolean().optional(),
  imapUser: z.string().trim().max(320).optional(),
  imapPassword: z.string().max(400).optional(),
  fromName: z.string().trim().max(120).optional(),
  fromEmail: z.string().trim().max(320).optional(),
});

export function registerMailRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
  hub: WsHub,
) {
  app.get("/api/mail/settings", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const row = await getMailSettingsRow(db);
    return reply.send({ settings: toMailSettingsDto(row, config) satisfies MailSettingsDto });
  });

  app.put("/api/mail/settings", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = MailSettingsBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid mail settings." });
    }

    const existing = await getMailSettingsRow(db);
    const next = {
      smtpHost: parsed.data.smtpHost ?? existing?.smtpHost ?? "",
      smtpPort: parsed.data.smtpPort ?? existing?.smtpPort ?? 587,
      smtpSecure: parsed.data.smtpSecure ?? existing?.smtpSecure ?? false,
      smtpUser: parsed.data.smtpUser ?? existing?.smtpUser ?? "",
      smtpPassEncrypted: encryptPassword(
        parsed.data.smtpPassword,
        config.SESSION_SECRET,
        existing?.smtpPassEncrypted ?? "",
      ),
      imapHost: parsed.data.imapHost ?? existing?.imapHost ?? "",
      imapPort: parsed.data.imapPort ?? existing?.imapPort ?? 993,
      imapSecure: parsed.data.imapSecure ?? existing?.imapSecure ?? true,
      imapUser: parsed.data.imapUser ?? existing?.imapUser ?? "",
      imapPassEncrypted: encryptPassword(
        parsed.data.imapPassword,
        config.SESSION_SECRET,
        existing?.imapPassEncrypted ?? "",
      ),
      fromName: parsed.data.fromName ?? existing?.fromName ?? "",
      fromEmail: parsed.data.fromEmail ?? existing?.fromEmail ?? "",
      updatedAt: new Date(),
    };

    const [saved] = existing
      ? await db.update(schema.mailSettings).set(next).returning()
      : await db.insert(schema.mailSettings).values(next).returning();

    return reply.send({ settings: toMailSettingsDto(saved ?? null, config) });
  });

  app.post("/api/mail/test-smtp", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const row = await getMailSettingsRow(db);
    if (!row?.smtpHost.trim() || !row.smtpUser.trim()) {
      return reply.code(400).send({ error: "Save SMTP host and username first." });
    }
    const { smtpPassword } = decryptMailPasswords(row, config.SESSION_SECRET);
    if (!smtpPassword) {
      return reply.code(400).send({ error: "Save an SMTP password first." });
    }
    const result = await verifySmtpSettings({
      host: row.smtpHost.trim(),
      port: row.smtpPort,
      secure: row.smtpSecure,
      user: row.smtpUser.trim(),
      password: smtpPassword,
    });
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return reply.send({ ok: true });
  });

  app.post("/api/mail/test-imap", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const row = await getMailSettingsRow(db);
    if (!row?.imapHost.trim() || !row.imapUser.trim()) {
      return reply.code(400).send({ error: "Save IMAP host and username first." });
    }
    const { imapPassword } = decryptMailPasswords(row, config.SESSION_SECRET);
    if (!imapPassword) {
      return reply.code(400).send({ error: "Save an IMAP password first." });
    }
    const result = await verifyImapSettings({
      host: row.imapHost.trim(),
      port: row.imapPort,
      secure: row.imapSecure,
      user: row.imapUser.trim(),
      password: imapPassword,
    });
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return reply.send({ ok: true });
  });

  app.post("/api/mail/sync", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const result = await syncImapInbox({ config, db, hub });
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return reply.send({ ok: true, imported: result.imported });
  });
}
