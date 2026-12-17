import { and, eq, lte } from "drizzle-orm";
import type { ServerConfig } from "./config.js";
import { schema, type Database } from "./db/index.js";
import type { WsHub } from "./ws/hub.js";
import { runAgentTurn } from "./agent/runner.js";
import { syncImapInbox } from "./mail/imap.js";
import { sendUserNotification } from "./notifications/send.js";

export async function executeScheduledTask(params: {
  task: typeof schema.scheduledTasks.$inferSelect;
  config: ServerConfig;
  db: Database;
  hub: WsHub;
}): Promise<void> {
  const { task, config, db, hub } = params;
  const now = new Date();
  const nextRunAt = new Date(now.getTime() + Math.max(1, task.intervalMinutes) * 60_000);

  // Immediately push nextRunAt forward (or disable if one-shot) so overlapping ticks don't double-fire
  await db
    .update(schema.scheduledTasks)
    .set({
      lastRunAt: now,
      nextRunAt,
      ...(task.runOnce ? { enabled: false } : {}),
      lastStatus: "running",
      lastError: null,
      updatedAt: now,
    })
    .where(eq(schema.scheduledTasks.id, task.id));

  let chatId = task.lastChatId;
  if (!chatId) {
    const [createdChat] = await db
      .insert(schema.chats)
      .values({
        title: `Schedule: ${task.name}`.slice(0, 120),
        browserId: task.browserId,
        approvalMode: "auto",
      })
      .returning();
    chatId = createdChat?.id ?? null;
  }

  if (!chatId) {
    await db
      .update(schema.scheduledTasks)
      .set({ lastStatus: "failed", lastError: "Failed to allocate chat for schedule.", updatedAt: new Date() })
      .where(eq(schema.scheduledTasks.id, task.id));
    return;
  }

  await db.insert(schema.messages).values({
    chatId,
    role: "user",
    content: task.prompt,
  });

  try {
    await runAgentTurn({
      chatId,
      browserId: task.browserId,
      browserMode: task.browserMode === "single" ? "single" : "all",
      approvalMode: "auto",
      config,
      db,
      hub,
    });

    await db
      .update(schema.scheduledTasks)
      .set({
        lastChatId: chatId,
        lastStatus: "completed",
        lastError: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.scheduledTasks.id, task.id));

    void sendUserNotification({
      db,
      config,
      event: "schedule",
      title: `Scheduled Task Done: ${task.name}`,
      message: `Completed at ${new Date().toLocaleTimeString("en-GB", { timeZone: config.USER_TIMEZONE })}.`,
      chatId,
    }).catch(() => undefined);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "Scheduled run failed";
    await db
      .update(schema.scheduledTasks)
      .set({
        lastChatId: chatId,
        lastStatus: "failed",
        lastError: errMsg,
        updatedAt: new Date(),
      })
      .where(eq(schema.scheduledTasks.id, task.id));

    void sendUserNotification({
      db,
      config,
      event: "schedule",
      title: `Scheduled Task Failed: ${task.name}`,
      message: errMsg,
      chatId,
    }).catch(() => undefined);
  }
}

export function startScheduler(params: {
  config: ServerConfig;
  db: Database;
  hub: WsHub;
}): () => void {
  const { config, db, hub } = params;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      const dueTasks = await db
        .select()
        .from(schema.scheduledTasks)
        .where(
          and(
            eq(schema.scheduledTasks.enabled, true),
            lte(schema.scheduledTasks.nextRunAt, now),
          ),
        );

      for (const task of dueTasks) {
        await executeScheduledTask({ task, config, db, hub });
      }
    } catch {
      // Ignore transient scheduler tick errors
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, 30_000);

  const imapTick = async () => {
    await syncImapInbox({ config, db, hub }).catch(() => undefined);
  };
  const imapTimer = setInterval(() => {
    void imapTick();
  }, 60_000);
  void imapTick();

  return () => {
    clearInterval(timer);
    clearInterval(imapTimer);
  };
}
