import type { FastifyInstance } from "fastify";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { RenameBrowserRequestSchema, type BrowserDto } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { requireAuth } from "./auth.js";
import {
  generatePairingCode,
  hashSecret,
  normalizePairingCode,
  type WsHub,
} from "../ws/hub.js";

const PAIRING_TTL_MS = 10 * 60 * 1000; // 10 minutes
const UuidParamSchema = z.object({ id: z.uuid() });

function toBrowserDto(
  row: typeof schema.browsers.$inferSelect,
  online: boolean,
): BrowserDto {
  return {
    id: row.id,
    name: row.name,
    online: row.enabled ? online : false,
    enabled: row.enabled,
    lastSeenAt: row.lastSeenAt ? row.lastSeenAt.toISOString() : null,
    pairedAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
  };
}

export function registerBrowserRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
  hub: WsHub,
) {
  app.get("/api/browsers", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const rows = await db
      .select()
      .from(schema.browsers)
      .orderBy(desc(schema.browsers.createdAt));

    const browsers = rows.map((row) => toBrowserDto(row, hub.isBrowserOnline(row.id)));
    return reply.send({ browsers });
  });

  app.post("/api/browsers/pair-code", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const code = generatePairingCode();
    const codeHash = hashSecret(normalizePairingCode(code));
    const expiresAt = new Date(Date.now() + PAIRING_TTL_MS);

    await db.insert(schema.pairingCodes).values({
      codeHash,
      expiresAt,
    });

    return reply.code(201).send({
      code,
      expiresAt: expiresAt.toISOString(),
    });
  });

  app.patch("/api/browsers/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid browser ID" });
    }

    const body = RenameBrowserRequestSchema.safeParse(request.body);
    if (!body.success || (body.data.name === undefined && body.data.enabled === undefined)) {
      return reply.code(400).send({ error: "Provide name or enabled" });
    }

    const patch: Partial<typeof schema.browsers.$inferInsert> = {};
    if (body.data.name !== undefined) patch.name = body.data.name;
    if (body.data.enabled !== undefined) patch.enabled = body.data.enabled;

    const [updated] = await db
      .update(schema.browsers)
      .set(patch)
      .where(eq(schema.browsers.id, params.data.id))
      .returning();

    if (!updated) {
      return reply.code(404).send({ error: "Browser not found" });
    }

    if (body.data.name !== undefined) {
      hub.updateBrowserName(updated.id, updated.name);
    }
    if (body.data.enabled === false) {
      hub.disconnectBrowser(updated.id);
    }
    return reply.send({ browser: toBrowserDto(updated, hub.isBrowserOnline(updated.id)) });
  });

  app.post("/api/browsers/:id/revoke", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;

    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid browser ID" });
    }

    const [updated] = await db
      .update(schema.browsers)
      .set({ revokedAt: new Date() })
      .where(eq(schema.browsers.id, params.data.id))
      .returning();

    if (!updated) {
      return reply.code(404).send({ error: "Browser not found" });
    }

    hub.disconnectBrowser(updated.id, "Browser revoked by owner");
    return reply.send({ browser: toBrowserDto(updated, false) });
  });
}
