import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { McpTransportSchema, type McpApiKeyDto } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { discoverMcpTools, encryptMcpHeaders, toMcpServerDto } from "../mcp/client.js";
import { completeRemoteMcpOAuth, isAuthChallengeError, startRemoteMcpOAuth } from "../mcp/client-oauth.js";
import { getPublicOrigin } from "../mcp/oauth.js";
import { createExposedMcpServer } from "../mcp/server.js";
import type { WsHub } from "../ws/hub.js";
import { requireAuth } from "./auth.js";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function toMcpApiKeyDto(row: typeof schema.mcpApiKeys.$inferSelect): McpApiKeyDto {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function extractBearerToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const query = request.query as { token?: string } | undefined;
  if (typeof query?.token === "string" && query.token.trim()) {
    return query.token.trim();
  }
  return null;
}

const UuidParamSchema = z.object({ id: z.uuid() });

const HttpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((u) => u.startsWith("http://") || u.startsWith("https://"), {
    error: "URL must start with http:// or https://",
  });

const CreateMcpBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  url: HttpUrlSchema,
  transport: McpTransportSchema.default("auto"),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
});

const UpdateMcpBodySchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  url: HttpUrlSchema.optional(),
  transport: McpTransportSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
});

export function registerMcpRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
  hub: WsHub,
) {
  // --- Exposed MCP Server Endpoint (/mcp) for Claude Desktop, Claude Code, Cursor, Antigravity ---

  async function verifyMcpApiKey(request: FastifyRequest): Promise<boolean> {
    const token = extractBearerToken(request);
    if (!token) return false;
    const hash = sha256Hex(token);
    const [row] = await db
      .select({ id: schema.mcpApiKeys.id })
      .from(schema.mcpApiKeys)
      .where(and(eq(schema.mcpApiKeys.keyHash, hash), isNull(schema.mcpApiKeys.revokedAt)))
      .limit(1);
    if (!row) return false;
    void db
      .update(schema.mcpApiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(schema.mcpApiKeys.id, row.id))
      .catch(() => {});
    return true;
  }

  function sendMcpUnauthorized(request: FastifyRequest, reply: { header: (k: string, v: string) => unknown; code: (n: number) => { send: (b: unknown) => unknown } }) {
    const origin = getPublicOrigin(request);
    reply.header(
      "WWW-Authenticate",
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
    );
    return reply.code(401).send({ error: "Authentication required. Connect via OAuth or Bearer token." });
  }

  app.post("/mcp", async (request, reply) => {
    if (!(await verifyMcpApiKey(request))) {
      return sendMcpUnauthorized(request, reply);
    }
    const mcpServer = createExposedMcpServer({ config, db, hub });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    reply.hijack();
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } finally {
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  });

  app.get("/mcp", async (request, reply) => {
    if (!(await verifyMcpApiKey(request))) {
      return sendMcpUnauthorized(request, reply);
    }
    return reply.code(405).send({ error: "Stateless MCP endpoint accepts POST requests." });
  });

  app.delete("/mcp", async (request, reply) => {
    if (!(await verifyMcpApiKey(request))) {
      return sendMcpUnauthorized(request, reply);
    }
    return reply.code(200).send({ ok: true });
  });

  // --- MCP API Keys management (authenticated owner UI) ---

  app.get("/api/mcp/keys", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const rows = await db
      .select()
      .from(schema.mcpApiKeys)
      .orderBy(desc(schema.mcpApiKeys.createdAt));
    return reply.send({ keys: rows.map(toMcpApiKeyDto) });
  });

  app.post("/api/mcp/keys", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = z.object({ name: z.string().trim().min(1).max(80).default("Claude / MCP Client") }).safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Key name is required." });
    }

    const rawKey = `pba_mcp_${randomBytes(24).toString("hex")}`;
    const keyPrefix = rawKey.slice(0, 14);
    const keyHash = sha256Hex(rawKey);

    const [created] = await db
      .insert(schema.mcpApiKeys)
      .values({
        name: parsed.data.name,
        keyPrefix,
        keyHash,
      })
      .returning();

    if (!created) {
      return reply.code(500).send({ error: "Failed to create MCP API key." });
    }

    return reply.code(201).send({
      apiKey: rawKey,
      key: toMcpApiKeyDto(created),
    });
  });

  app.post("/api/mcp/keys/:id/revoke", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid key ID" });
    }
    const [updated] = await db
      .update(schema.mcpApiKeys)
      .set({ revokedAt: new Date() })
      .where(eq(schema.mcpApiKeys.id, params.data.id))
      .returning();
    if (!updated) {
      return reply.code(404).send({ error: "MCP API key not found" });
    }
    return reply.send({ key: toMcpApiKeyDto(updated) });
  });

  app.delete("/api/mcp/keys/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid key ID" });
    }
    await db.delete(schema.mcpApiKeys).where(eq(schema.mcpApiKeys.id, params.data.id));
    return reply.send({ deleted: true });
  });

  // --- External MCP servers (agent as MCP client) ---
  app.get("/api/mcp/servers", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const rows = await db
      .select()
      .from(schema.mcpServers)
      .orderBy(desc(schema.mcpServers.createdAt));

    return reply.send({
      servers: rows.map((r) => toMcpServerDto(r, config.SESSION_SECRET)),
    });
  });

  app.post("/api/mcp/servers", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = CreateMcpBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Provide a valid MCP server name and http(s) URL." });
    }

    const headersEncrypted = encryptMcpHeaders(parsed.data.headers, config.SESSION_SECRET);

    // Best-effort initial tool discovery so tools appear immediately when reachable
    let tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> = [];
    let lastError: string | null = null;
    let lastConnectedAt: Date | null = null;
    try {
      tools = await discoverMcpTools(
        { url: parsed.data.url, transport: parsed.data.transport, headersEncrypted },
        config.SESSION_SECRET,
      );
      lastConnectedAt = new Date();
    } catch (err) {
      lastError = err instanceof Error ? err.message : "Could not connect to MCP server.";
    }

    const [created] = await db
      .insert(schema.mcpServers)
      .values({
        name: parsed.data.name,
        url: parsed.data.url,
        transport: parsed.data.transport,
        headersEncrypted,
        enabled: parsed.data.enabled,
        cachedToolsJson: tools,
        lastError,
        lastConnectedAt,
      })
      .returning();

    if (!created) {
      return reply.code(500).send({ error: "Failed to save MCP server." });
    }

    let oauthUrl: string | undefined;
    if (lastError && isAuthChallengeError(lastError)) {
      const origin = getPublicOrigin(request);
      const oauthRes = await startRemoteMcpOAuth({
        serverId: created.id,
        serverName: created.name,
        serverUrl: created.url,
        callbackUrl: `${origin}/api/mcp/oauth/callback`,
      });
      if (oauthRes.ok) {
        oauthUrl = oauthRes.authorizationUrl;
      }
    }

    return reply.code(201).send({
      server: toMcpServerDto(created, config.SESSION_SECRET),
      ...(oauthUrl ? { oauthUrl } : {}),
    });
  });

  app.post("/api/mcp/servers/:id/oauth/start", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid MCP server ID" });

    const [existing] = await db
      .select()
      .from(schema.mcpServers)
      .where(eq(schema.mcpServers.id, params.data.id))
      .limit(1);
    if (!existing) return reply.code(404).send({ error: "MCP server not found" });

    const origin = getPublicOrigin(request);
    const body = (request.body ?? {}) as { chatId?: string };
    const oauthRes = await startRemoteMcpOAuth({
      serverId: existing.id,
      serverName: existing.name,
      serverUrl: existing.url,
      callbackUrl: `${origin}/api/mcp/oauth/callback`,
      chatId: typeof body.chatId === "string" ? body.chatId : undefined,
    });
    if (!oauthRes.ok) {
      return reply.code(400).send({ error: oauthRes.error });
    }
    return reply.send({ authorizationUrl: oauthRes.authorizationUrl });
  });

  app.get("/api/mcp/oauth/callback", async (request, reply) => {
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const code = (q.code ?? "").trim();
    const state = (q.state ?? "").trim();
    const oauthError = (q.error_description || q.error || "").trim();

    if (oauthError) {
      return reply.code(400).type("text/html; charset=utf-8").send(
        `<!doctype html><html><body style="font-family:system-ui;background:#0f1117;color:#f8fafc;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px;"><div style="max-width:420px;background:#171b24;border:1px solid #282f3d;border-radius:16px;padding:24px;text-align:center;"><h2 style="margin:0 0 8px;color:#f87171;">Authorization Denied</h2><p style="font-size:13px;color:#94a3b8;">${oauthError.replace(/</g, "&lt;")}</p></div></body></html>`,
      );
    }

    if (!code || !state) {
      return reply.code(400).send({ error: "Missing OAuth code or state." });
    }

    const result = await completeRemoteMcpOAuth({
      code,
      state,
      db,
      secret: config.SESSION_SECRET,
    });

    if (!result.ok) {
      return reply.code(400).type("text/html; charset=utf-8").send(
        `<!doctype html><html><body style="font-family:system-ui;background:#0f1117;color:#f8fafc;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px;"><div style="max-width:420px;background:#171b24;border:1px solid #282f3d;border-radius:16px;padding:24px;text-align:center;"><h2 style="margin:0 0 8px;color:#f87171;">OAuth Failed</h2><p style="font-size:13px;color:#94a3b8;">${result.error.replace(/</g, "&lt;")}</p></div></body></html>`,
      );
    }

    hub.broadcastToWeb({
      type: "mcp_oauth_completed",
      ...(result.chatId ? { chatId: result.chatId } : {}),
      serverId: result.serverId,
      serverName: result.serverName,
      toolCount: result.toolCount,
    });

    return reply.type("text/html; charset=utf-8").send(
      `<!doctype html><html><body style="font-family:system-ui;background:#0f1117;color:#f8fafc;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px;"><div style="max-width:420px;background:#171b24;border:1px solid #282f3d;border-radius:16px;padding:24px;text-align:center;"><h2 style="margin:0 0 8px;color:#34d399;">Connected to ${result.serverName.replace(/</g, "&lt;")}!</h2><p style="font-size:13px;color:#94a3b8;">Discovered ${result.toolCount} tool${result.toolCount === 1 ? "" : "s"}. You can close this window and return to chat.</p><script>setTimeout(function(){ try { window.close(); } catch(e){} }, 1500);</script></div></body></html>`,
    );
  });

  app.patch("/api/mcp/servers/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid MCP server ID" });
    }
    const parsed = UpdateMcpBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid MCP server update payload" });
    }

    const [existing] = await db
      .select()
      .from(schema.mcpServers)
      .where(eq(schema.mcpServers.id, params.data.id))
      .limit(1);
    if (!existing) {
      return reply.code(404).send({ error: "MCP server not found" });
    }

    const headersEncrypted = encryptMcpHeaders(
      parsed.data.headers,
      config.SESSION_SECRET,
      existing.headersEncrypted,
    );

    const [updated] = await db
      .update(schema.mcpServers)
      .set({
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.url !== undefined ? { url: parsed.data.url } : {}),
        ...(parsed.data.transport !== undefined ? { transport: parsed.data.transport } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        headersEncrypted,
        updatedAt: new Date(),
      })
      .where(eq(schema.mcpServers.id, params.data.id))
      .returning();

    if (!updated) {
      return reply.code(404).send({ error: "MCP server not found" });
    }

    return reply.send({ server: toMcpServerDto(updated, config.SESSION_SECRET) });
  });

  app.post("/api/mcp/servers/:id/test", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid MCP server ID" });
    }

    const [existing] = await db
      .select()
      .from(schema.mcpServers)
      .where(eq(schema.mcpServers.id, params.data.id))
      .limit(1);
    if (!existing) {
      return reply.code(404).send({ error: "MCP server not found" });
    }

    try {
      const tools = await discoverMcpTools(existing, config.SESSION_SECRET);
      const [updated] = await db
        .update(schema.mcpServers)
        .set({
          cachedToolsJson: tools,
          lastError: null,
          lastConnectedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.mcpServers.id, existing.id))
        .returning();

      return reply.send({
        ok: true,
        server: toMcpServerDto(updated ?? existing, config.SESSION_SECRET),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to connect to MCP server.";
      const [updated] = await db
        .update(schema.mcpServers)
        .set({
          lastError: message,
          updatedAt: new Date(),
        })
        .where(eq(schema.mcpServers.id, existing.id))
        .returning();

      return reply.code(400).send({
        error: message,
        server: toMcpServerDto(updated ?? existing, config.SESSION_SECRET),
      });
    }
  });

  app.delete("/api/mcp/servers/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({ error: "Invalid MCP server ID" });
    }
    await db.delete(schema.mcpServers).where(eq(schema.mcpServers.id, params.data.id));
    return reply.send({ deleted: true });
  });
}
