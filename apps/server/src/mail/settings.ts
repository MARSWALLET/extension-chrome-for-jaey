import { desc } from "drizzle-orm";
import type { MailSettingsDto } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { decryptSecret, encryptSecret } from "../crypto/secret.js";
import { schema, type Database } from "../db/index.js";

export async function getMailSettingsRow(db: Database) {
  const [row] = await db.select().from(schema.mailSettings).orderBy(desc(schema.mailSettings.updatedAt)).limit(1);
  return row ?? null;
}

export function toMailSettingsDto(
  row: typeof schema.mailSettings.$inferSelect | null,
  config: ServerConfig,
): MailSettingsDto {
  const smtpHost = row?.smtpHost?.trim() ?? "";
  const smtpUser = row?.smtpUser?.trim() ?? "";
  const smtpPasswordSet = Boolean(row?.smtpPassEncrypted);
  const imapHost = row?.imapHost?.trim() ?? "";
  const imapUser = row?.imapUser?.trim() ?? "";
  const imapPasswordSet = Boolean(row?.imapPassEncrypted);
  const smtpConfigured = Boolean(smtpHost && smtpUser && smtpPasswordSet);
  const imapConfigured = Boolean(imapHost && imapUser && imapPasswordSet);
  const postalConfigured = Boolean(config.POSTAL_BASE_URL && config.POSTAL_API_KEY);
  return {
    smtpHost,
    smtpPort: row?.smtpPort ?? 587,
    smtpSecure: row?.smtpSecure ?? false,
    smtpUser,
    smtpPasswordSet,
    imapHost,
    imapPort: row?.imapPort ?? 993,
    imapSecure: row?.imapSecure ?? true,
    imapUser,
    imapPasswordSet,
    fromName: row?.fromName ?? "",
    fromEmail: row?.fromEmail ?? "",
    smtpConfigured,
    imapConfigured,
    postalConfigured,
    canSend: smtpConfigured || postalConfigured,
  };
}

export function decryptMailPasswords(
  row: typeof schema.mailSettings.$inferSelect,
  secret: string,
): { smtpPassword: string; imapPassword: string } {
  return {
    smtpPassword: row.smtpPassEncrypted ? decryptSecret(row.smtpPassEncrypted, secret) : "",
    imapPassword: row.imapPassEncrypted ? decryptSecret(row.imapPassEncrypted, secret) : "",
  };
}

export function encryptPassword(value: string | undefined, secret: string, previous: string): string {
  if (value === undefined) return previous;
  const trimmed = value.trim();
  if (!trimmed) return "";
  return encryptSecret(trimmed, secret);
}
