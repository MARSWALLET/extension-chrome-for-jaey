import { eq } from "drizzle-orm";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import type { WsHub } from "../ws/hub.js";
import { runAgentTurn } from "../agent/runner.js";
import { sendUserNotification } from "../notifications/send.js";
import { getMailSettingsRow } from "./settings.js";

export interface EmailMatchCandidate {
  id: string;
  direction: string;
  fromAddress: string;
  toAddress: string;
  subject: string;
  plainBody: string;
}

export interface EmailWatcherCriteria {
  enabled: boolean;
  fromFilter: string;
  subjectFilter: string;
  toFilter: string;
  maxTriggers: number | null;
  triggerCount: number;
}

export function extractBareEmail(raw: string): string {
  const angle = /<([^>]+)>/.exec(raw);
  return (angle?.[1] ?? raw).trim().toLowerCase();
}

export function matchesEmailWatcher(
  watcher: EmailWatcherCriteria,
  email: EmailMatchCandidate,
  ownAddresses: string[] = [],
): boolean {
  if (!watcher.enabled) return false;
  if (email.direction !== "inbound") return false;
  if (watcher.maxTriggers !== null && watcher.triggerCount >= watcher.maxTriggers) return false;

  // Prevent infinite auto-reply loops from our own sender/IMAP addresses
  const senderBare = extractBareEmail(email.fromAddress);
  for (const own of ownAddresses) {
    const cleanOwn = extractBareEmail(own);
    if (cleanOwn && senderBare === cleanOwn) return false;
  }

  const fromF = watcher.fromFilter.trim().toLowerCase();
  const subjF = watcher.subjectFilter.trim().toLowerCase();
  const toF = watcher.toFilter.trim().toLowerCase();

  if (!fromF && !subjF && !toF) return false;

  if (fromF && !email.fromAddress.toLowerCase().includes(fromF)) return false;
  if (subjF && !email.subject.toLowerCase().includes(subjF)) return false;
  if (toF && !email.toAddress.toLowerCase().includes(toF)) return false;

  return true;
}

export async function triggerMatchingEmailWatchers(params: {
  email: typeof schema.emails.$inferSelect;
  receivedAt?: Date;
  config: ServerConfig;
  db: Database;
  hub?: WsHub;
}): Promise<number> {
  const { email, receivedAt, config, db, hub } = params;
  if (email.direction !== "inbound" || !hub) return 0;

  const watchers = await db
    .select()
    .from(schema.emailWatchers)
    .where(eq(schema.emailWatchers.enabled, true));

  if (watchers.length === 0) return 0;

  const mailSettings = await getMailSettingsRow(db);
  const ownAddresses = [
    mailSettings?.fromEmail ?? "",
    mailSettings?.smtpUser ?? "",
    mailSettings?.imapUser ?? "",
    config.POSTAL_FROM_EMAIL ?? "",
  ].filter(Boolean);

  let triggered = 0;
  for (const watcher of watchers) {
    if (receivedAt && receivedAt.getTime() < watcher.createdAt.getTime() - 60_000) continue;
    if (!matchesEmailWatcher(watcher, email, ownAddresses)) continue;

    const now = new Date();
    const nextCount = watcher.triggerCount + 1;
    const stillEnabled = watcher.maxTriggers === null || nextCount < watcher.maxTriggers;

    await db
      .update(schema.emailWatchers)
      .set({
        triggerCount: nextCount,
        enabled: stillEnabled,
        lastTriggeredAt: now,
        updatedAt: now,
      })
      .where(eq(schema.emailWatchers.id, watcher.id));

    const bodyExcerpt = email.plainBody.trim().slice(0, 6000);
    const promptText = [
      `[Incoming Email Matched Watcher "${watcher.name}"]`,
      `Email ID: ${email.id}`,
      `From: ${email.fromAddress}`,
      `To: ${email.toAddress}`,
      `Subject: ${email.subject || "(no subject)"}`,
      "",
      "Message:",
      bodyExcerpt || "(empty body)",
      "",
      `Watcher Instructions: ${watcher.instructions}`,
      "(You are running autonomously in the background while the user may be offline. Load the `email` toolkit if you need to reply with `send_email`.)",
    ].join("\n");

    await db.insert(schema.messages).values({
      chatId: watcher.chatId,
      role: "user",
      content: promptText,
    });

    triggered += 1;

    // Run asynchronously so IMAP sync / webhook response is never blocked
    void sendUserNotification({
      db,
      config,
      event: "watcher",
      title: `Email Watcher: ${watcher.name}`,
      message: `From: ${email.fromAddress}\nSubject: ${email.subject || "(no subject)"}`,
      chatId: watcher.chatId,
    }).catch(() => undefined);

    void runAgentTurn({
      chatId: watcher.chatId,
      browserId: null,
      browserMode: "single",
      approvalMode: "auto",
      config,
      db,
      hub,
    }).catch(() => {
      // Errors are persisted inside the chat turn
    });
  }

  return triggered;
}
