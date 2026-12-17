import type { EmailDto } from "@agent/shared";
import { schema } from "../db/index.js";

export function toEmailDto(row: typeof schema.emails.$inferSelect): EmailDto {
  return {
    id: row.id,
    direction: row.direction,
    fromAddress: row.fromAddress,
    toAddress: row.toAddress,
    subject: row.subject,
    plainBody: row.plainBody,
    htmlBody: row.htmlBody,
    messageId: row.messageId,
    createdAt: row.createdAt.toISOString(),
  };
}
