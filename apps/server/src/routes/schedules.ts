import type { FastifyInstance } from "fastify";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ScheduledTaskDto } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { requireAuth } from "./auth.js";
import type { WsHub } from "../ws/hub.js";
import { executeScheduledTask } from "../scheduler.js";

const UuidParamSchema = z.object({ id: z.uuid() });

const CreateScheduleBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(10_000),
  browserId: z.uuid().nullable().optional(),
  browserMode: z.enum(["single", "all"]).default("all"),
  intervalMinutes: z.number().int().min(1).max(10_080).default(60),
  enabled: z.boolean().default(true),
});

const UpdateScheduleBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(10_000).optional(),
  browserId: z.uuid().nullable().optional(),
  browserMode: z.enum(["single", "all"]).optional(),
  intervalMinutes: z.number().int().min(1).max(10_080).optional(),
  enabled: z.boolean().optional(),
});

function toScheduleDto(row: typeof schema.scheduledTasks.$inferSelect): ScheduledTaskDto {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    browserId: row.browserId,
    browserMode: row.browserMode === "single" ? "single" : "all",
    intervalMinutes: row.intervalMinutes,
    enabled: row.enabled,
    lastRunAt: row.lastRunAt ? row.lastRunAt.toISOString() : null,
    nextRunAt: row.nextRunAt.toISOString(),
    lastChatId: row.lastChatId,
    lastStatus: row.lastStatus,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function registerScheduleRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
  hub: WsHub,
) {
  app.get("/api/schedules", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const rows = await db
      .select()
      .from(schema.scheduledTasks)
      .orderBy(desc(schema.scheduledTasks.createdAt));

    return reply.send({ schedules: rows.map(toScheduleDto) });
  });

  app.post("/api/schedules", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const parsed = CreateScheduleBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Name, prompt, and interval are required." });
    }

    const nextRunAt = new Date(Date.now() + parsed.data.intervalMinutes * 60_000);
    const [created] = await db
      .insert(schema.scheduledTasks)
      .values({
        name: parsed.data.name,
        prompt: parsed.data.prompt,
        browserId: parsed.data.browserId ?? null,
        browserMode: parsed.data.browserMode,
        intervalMinutes: parsed.data.intervalMinutes,
        enabled: parsed.data.enabled,
        nextRunAt,
      })
      .returning();

    if (!created) {
      return reply.code(500).send({ error: "Failed to create schedule." });
    }

    return reply.code(201).send({ schedule: toScheduleDto(created) });
  });

  app.patch("/api/schedules/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid schedule ID" });
    }

    const parsed = UpdateScheduleBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid schedule update payload" });
    }

    const [updated] = await db
      .update(schema.scheduledTasks)
      .set({
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.prompt !== undefined ? { prompt: parsed.data.prompt } : {}),
        ...(parsed.data.browserId !== undefined ? { browserId: parsed.data.browserId } : {}),
        ...(parsed.data.browserMode !== undefined ? { browserMode: parsed.data.browserMode } : {}),
        ...(parsed.data.intervalMinutes !== undefined
          ? {
              intervalMinutes: parsed.data.intervalMinutes,
              nextRunAt: new Date(Date.now() + parsed.data.intervalMinutes * 60_000),
            }
          : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.scheduledTasks.id, params.data.id))
      .returning();

    if (!updated) {
      return reply.code(404).send({ error: "Schedule not found" });
    }

    return reply.send({ schedule: toScheduleDto(updated) });
  });

  app.post("/api/schedules/:id/run", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid schedule ID" });
    }

    const [task] = await db
      .select()
      .from(schema.scheduledTasks)
      .where(eq(schema.scheduledTasks.id, params.data.id))
      .limit(1);

    if (!task) {
      return reply.code(404).send({ error: "Schedule not found" });
    }

    void executeScheduledTask({ task, config, db, hub });
    return reply.send({ started: true });
  });

  app.delete("/api/schedules/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid schedule ID" });
    }

    await db.delete(schema.scheduledTasks).where(eq(schema.scheduledTasks.id, params.data.id));
    return reply.send({ deleted: true });
  });
}
