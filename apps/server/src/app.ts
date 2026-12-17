import Fastify from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyCors from "@fastify/cors";
import fastifyRateLimit from "@fastify/rate-limit";
import { sql } from "drizzle-orm";
import type { ServerConfig } from "./config.js";
import type { Database } from "./db/index.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerBrowserRoutes } from "./routes/browsers.js";
import { registerChatRoutes } from "./routes/chats.js";
import { registerEmailRoutes } from "./routes/emails.js";
import { registerExtrasRoutes } from "./routes/extras.js";
import { registerFileRoutes } from "./routes/files.js";
import { registerMailRoutes } from "./routes/mail.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { registerMcpOAuthRoutes } from "./mcp/oauth.js";
import { registerMemoryRoutes } from "./routes/memories.js";
import { registerScheduleRoutes } from "./routes/schedules.js";
import { registerTerminalRoutes } from "./routes/terminal.js";
import { startScheduler } from "./scheduler.js";
import { WsHub } from "./ws/hub.js";

export interface BuildAppOptions {
  config: ServerConfig;
  db?: Database;
  checkDbHealth?: () => Promise<boolean>;
}

export async function buildApp({ config, db, checkDbHealth }: BuildAppOptions) {
  const app = Fastify({
    logger: config.NODE_ENV !== "test",
    trustProxy: true,
  });

  await app.register(fastifyCookie);
  await app.register(fastifyCors, {
    origin: config.WEB_ORIGIN.split(",").map((s) => s.trim()),
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });
  await app.register(fastifyRateLimit, {
    global: false,
  });

  // Support application/x-www-form-urlencoded for OAuth 2.1 consent & token endpoints
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      try {
        const params = new URLSearchParams(typeof body === "string" ? body : "");
        const obj: Record<string, string> = {};
        for (const [k, v] of params.entries()) obj[k] = v;
        done(null, obj);
      } catch (err) {
        done(err as Error);
      }
    },
  );

  app.get("/health", async (_request, reply) => {
    let dbOk = true;
    if (checkDbHealth) {
      dbOk = await checkDbHealth();
    } else if (db) {
      try {
        await db.execute(sql`SELECT 1`);
      } catch {
        dbOk = false;
      }
    }

    if (!dbOk) {
      return reply.code(503).send({ status: "error", db: "down" });
    }
    return reply.send({ status: "ok", db: "up" });
  });

  registerAuthRoutes(app, config);

  if (db) {
    const hub = new WsHub(db);
    hub.attach(app, config);
    registerBrowserRoutes(app, config, db, hub);
    registerChatRoutes(app, config, db, hub);
    registerFileRoutes(app, config, db);
    registerEmailRoutes(app, config, db, hub);
    registerMailRoutes(app, config, db, hub);
    registerMcpOAuthRoutes(app, config, db);
    registerMcpRoutes(app, config, db, hub);
    registerMemoryRoutes(app, config, db);
    registerScheduleRoutes(app, config, db, hub);
    registerExtrasRoutes(app, config, db, hub);
    registerTerminalRoutes(app, config, db, hub);

    if (config.NODE_ENV !== "test") {
      const stopScheduler = startScheduler({ config, db, hub });
      app.addHook("onClose", async () => {
        stopScheduler();
      });
    }
  }

  return app;
}
