import type { FastifyInstance } from "fastify";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { MemoryDto } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { requireAuth } from "./auth.js";

const UuidParamSchema = z.object({ id: z.uuid() });

const CreateMemoryBodySchema = z.object({
  content: z.string().trim().min(1).max(2000),
});

export function toMemoryDto(row: typeof schema.memories.$inferSelect): MemoryDto {
  return {
    id: row.id,
    content: row.content,
    source: row.source,
    chatId: row.chatId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function registerMemoryRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
) {
  app.get("/api/memories", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const rows = await db
      .select()
      .from(schema.memories)
      .orderBy(desc(schema.memories.createdAt));

    return reply.send({ memories: rows.map(toMemoryDto) });
  });

  app.post("/api/memories", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const parsed = CreateMemoryBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Memory content is required." });
    }

    const [created] = await db
      .insert(schema.memories)
      .values({
        content: parsed.data.content,
        source: "user",
      })
      .returning();

    if (!created) {
      return reply.code(500).send({ error: "Failed to save memory." });
    }

    return reply.code(201).send({ memory: toMemoryDto(created) });
  });

  app.patch("/api/memories/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid memory ID" });
    }

    const parsed = CreateMemoryBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Memory content is required." });
    }

    const [updated] = await db
      .update(schema.memories)
      .set({ content: parsed.data.content, updatedAt: new Date() })
      .where(eq(schema.memories.id, params.data.id))
      .returning();

    if (!updated) {
      return reply.code(404).send({ error: "Memory not found" });
    }

    return reply.send({ memory: toMemoryDto(updated) });
  });

  app.delete("/api/memories", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    await db.delete(schema.memories);
    return reply.send({ deletedAll: true });
  });

  app.delete("/api/memories/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid memory ID" });
    }

    await db.delete(schema.memories).where(eq(schema.memories.id, params.data.id));
    return reply.send({ deleted: true });
  });
}
