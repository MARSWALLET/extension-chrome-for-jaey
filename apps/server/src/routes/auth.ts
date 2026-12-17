import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { LoginRequestSchema } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { verifyPassword } from "../auth/password.js";
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
  verifySessionToken,
} from "../auth/session.js";

export function isAuthenticatedRequest(request: FastifyRequest, config: ServerConfig): boolean {
  const token = request.cookies[SESSION_COOKIE_NAME];
  return verifySessionToken(token, config.SESSION_SECRET);
}

export async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  config: ServerConfig,
): Promise<boolean> {
  if (!isAuthenticatedRequest(request, config)) {
    await reply.code(401).send({ error: "Unauthorized" });
    return false;
  }
  return true;
}

export function registerAuthRoutes(app: FastifyInstance, config: ServerConfig) {
  app.post(
    "/api/auth/login",
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: "15 minutes",
        },
      },
    },
    async (request, reply) => {
      const parsed = LoginRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid request body" });
      }

      const valid = await verifyPassword(parsed.data.password, config.ADMIN_PASSWORD_HASH);
      if (!valid) {
        return reply.code(401).send({ error: "Invalid password" });
      }

      const token = createSessionToken(config.SESSION_SECRET);
      const isProd = config.NODE_ENV === "production";
      reply.setCookie(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: "lax",
        secure: isProd,
        path: "/",
        maxAge: 60 * 60 * 24 * 30,
        ...(config.COOKIE_DOMAIN ? { domain: config.COOKIE_DOMAIN } : {}),
      });

      return reply.send({ authenticated: true });
    },
  );

  app.post("/api/auth/logout", async (_request, reply) => {
    reply.clearCookie(SESSION_COOKIE_NAME, {
      path: "/",
      ...(config.COOKIE_DOMAIN ? { domain: config.COOKIE_DOMAIN } : {}),
    });
    return reply.send({ authenticated: false });
  });

  app.get("/api/auth/me", async (request, reply) => {
    const authenticated = isAuthenticatedRequest(request, config);
    if (!authenticated) {
      return reply.code(401).send({ authenticated: false });
    }
    return reply.send({ authenticated: true });
  });
}
