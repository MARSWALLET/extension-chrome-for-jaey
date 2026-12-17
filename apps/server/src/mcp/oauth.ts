import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, eq, isNull } from "drizzle-orm";
import type { ServerConfig } from "../config.js";
import { verifyPassword } from "../auth/password.js";
import { isAuthenticatedRequest } from "../routes/auth.js";
import { schema, type Database } from "../db/index.js";

interface RegisteredClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

interface PendingAuthCode {
  code: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  expiresAt: number;
}

const registeredClients = new Map<string, RegisteredClient>();
const pendingCodes = new Map<string, PendingAuthCode>();

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function getPublicOrigin(request: FastifyRequest): string {
  const xfProto = request.headers["x-forwarded-proto"];
  const proto =
    typeof xfProto === "string" && xfProto.trim()
      ? xfProto.split(",")[0]!.trim()
      : request.protocol || "http";
  const xfHost = request.headers["x-forwarded-host"];
  const host =
    typeof xfHost === "string" && xfHost.trim()
      ? xfHost.split(",")[0]!.trim()
      : request.headers.host || "localhost:4000";
  return `${proto}://${host}`;
}

function isAllowedRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]")
    ) {
      return true;
    }
    // Native desktop app custom URI schemes (e.g. cursor://, claude://)
    if (/^[a-z][a-z0-9+.-]*:$/i.test(parsed.protocol) && parsed.protocol !== "javascript:" && parsed.protocol !== "data:") {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function renderConsentPage(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  isLoggedIn: boolean;
  error?: string;
}): string {
  const hiddenInputs = `
    <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
    <input type="hidden" name="client_name" value="${escapeHtml(params.clientName)}" />
    <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
    <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
  `;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize MCP Access — Personal Browser Agent</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f1117; color: #f1f5f9; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 16px; }
    .card { width: 100%; max-width: 420px; background: #171b24; border: 1px solid #282f3d; border-radius: 20px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 8px; font-size: 19px; font-weight: 600; }
    p { margin: 0 0 18px; font-size: 13px; color: #94a3b8; line-height: 1.5; }
    .scope { background: #11151d; border: 1px solid #252c3a; border-radius: 12px; padding: 12px 14px; margin-bottom: 18px; font-size: 12px; color: #cbd5e1; }
    .scope li { margin: 4px 0; }
    label { display: block; font-size: 12px; font-weight: 500; margin-bottom: 6px; color: #cbd5e1; }
    input[type="password"] { width: 100%; box-sizing: border-box; height: 42px; padding: 0 12px; border-radius: 10px; border: 1px solid #334155; background: #0f1117; color: #f8fafc; font-size: 14px; margin-bottom: 16px; }
    .err { background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.35); color: #fca5a5; border-radius: 10px; padding: 10px 12px; font-size: 12px; margin-bottom: 14px; }
    .actions { display: flex; gap: 10px; }
    button { flex: 1; height: 42px; border-radius: 999px; font-size: 13px; font-weight: 600; cursor: pointer; border: none; }
    .primary { background: #60a5fa; color: #0b1120; }
    .primary:hover { opacity: 0.92; }
    .ghost { background: #232936; color: #cbd5e1; }
    .ghost:hover { background: #2c3444; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize ${escapeHtml(params.clientName)}</h1>
    <p><strong>${escapeHtml(params.clientName)}</strong> is requesting OAuth access to your Personal Browser Agent MCP server.</p>
    <div class="scope">
      <ul style="margin:0;padding-left:18px;">
        <li>Control your paired Chrome browsers</li>
        <li>Read and send emails in your mailbox</li>
        <li>Read, create, and edit saved PDFs &amp; files</li>
        <li>Read and update long-term memories</li>
      </ul>
    </div>
    ${params.error ? `<div class="err">${escapeHtml(params.error)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      ${hiddenInputs}
      ${
        params.isLoggedIn
          ? ""
          : `<label for="password">Owner Password</label>
             <input id="password" name="password" type="password" autocomplete="current-password" placeholder="Enter your password" required autofocus />`
      }
      <div class="actions">
        <button type="submit" name="decision" value="deny" class="ghost" formnovalidate>Deny</button>
        <button type="submit" name="decision" value="approve" class="primary">${params.isLoggedIn ? "Approve Access" : "Sign in & Approve"}</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

export function registerMcpOAuthRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
) {
  // OAuth 2.0 Protected Resource Metadata (RFC 9728 — required by Claude MCP OAuth)
  const protectedResourceHandler = async (request: FastifyRequest) => {
    const origin = getPublicOrigin(request);
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools"],
    };
  };
  app.get("/.well-known/oauth-protected-resource", protectedResourceHandler);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceHandler);

  // OAuth 2.0 Authorization Server Metadata (RFC 8414)
  const authServerMetadataHandler = async (request: FastifyRequest) => {
    const origin = getPublicOrigin(request);
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:tools"],
    };
  };
  app.get("/.well-known/oauth-authorization-server", authServerMetadataHandler);
  app.get("/.well-known/openid-configuration", authServerMetadataHandler);

  // Dynamic Client Registration (RFC 7591)
  app.post("/oauth/register", async (request, reply) => {
    const body = (request.body ?? {}) as {
      client_name?: string;
      redirect_uris?: string[];
    };
    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string" && isAllowedRedirectUri(u))
      : [];
    const clientId = `mcp_client_${randomBytes(12).toString("hex")}`;
    const clientName =
      typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.trim().slice(0, 80)
        : "MCP Client";

    registeredClients.set(clientId, { clientId, clientName, redirectUris });

    return reply.code(201).send({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  // Authorization Consent Page (GET)
  app.get("/oauth/authorize", async (request, reply) => {
    const q = (request.query ?? {}) as Record<string, string | undefined>;
    const clientId = (q.client_id ?? "").trim();
    const redirectUri = (q.redirect_uri ?? "").trim();
    const state = q.state ?? "";
    const codeChallenge = (q.code_challenge ?? "").trim();
    const codeChallengeMethod = (q.code_challenge_method ?? "S256").trim();

    if (!redirectUri || !isAllowedRedirectUri(redirectUri)) {
      return reply.code(400).send({ error: "invalid_request", error_description: "Invalid or missing redirect_uri." });
    }

    const client = registeredClients.get(clientId);
    const clientName = client?.clientName ?? (clientId || "MCP Client");
    const isLoggedIn = isAuthenticatedRequest(request, config);

    return reply
      .type("text/html; charset=utf-8")
      .send(
        renderConsentPage({
          clientName,
          clientId,
          redirectUri,
          state,
          codeChallenge,
          codeChallengeMethod,
          isLoggedIn,
        }),
      );
  });

  // Authorization Consent Submit (POST)
  app.post("/oauth/authorize", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, string | undefined>;
    const clientId = (body.client_id ?? "").trim();
    const clientName = (body.client_name ?? "MCP Client").trim();
    const redirectUri = (body.redirect_uri ?? "").trim();
    const state = body.state ?? "";
    const codeChallenge = (body.code_challenge ?? "").trim();
    const codeChallengeMethod = (body.code_challenge_method ?? "S256").trim();
    const decision = body.decision ?? "approve";
    const password = body.password ?? "";

    if (!redirectUri || !isAllowedRedirectUri(redirectUri)) {
      return reply.code(400).send({ error: "invalid_request", error_description: "Invalid redirect_uri." });
    }

    const target = new URL(redirectUri);

    if (decision === "deny") {
      target.searchParams.set("error", "access_denied");
      if (state) target.searchParams.set("state", state);
      return reply.redirect(target.toString());
    }

    const isLoggedIn = isAuthenticatedRequest(request, config);
    if (!isLoggedIn) {
      const valid = password ? await verifyPassword(password, config.ADMIN_PASSWORD_HASH) : false;
      if (!valid) {
        return reply
          .code(401)
          .type("text/html; charset=utf-8")
          .send(
            renderConsentPage({
              clientName,
              clientId,
              redirectUri,
              state,
              codeChallenge,
              codeChallengeMethod,
              isLoggedIn: false,
              error: "Incorrect password. Please try again.",
            }),
          );
      }
    }

    const code = randomBytes(24).toString("base64url");
    pendingCodes.set(code, {
      code,
      clientId,
      clientName,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    target.searchParams.set("code", code);
    if (state) target.searchParams.set("state", state);
    return reply.redirect(target.toString());
  });

  // OAuth 2.1 Token Endpoint (authorization_code + PKCE & refresh_token)
  app.post("/oauth/token", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, string | undefined>;
    const grantType = body.grant_type;

    if (grantType === "authorization_code") {
      const code = (body.code ?? "").trim();
      const redirectUri = (body.redirect_uri ?? "").trim();
      const codeVerifier = (body.code_verifier ?? "").trim();

      const pending = pendingCodes.get(code);
      if (!pending || pending.expiresAt < Date.now()) {
        pendingCodes.delete(code);
        return reply.code(400).send({ error: "invalid_grant", error_description: "Authorization code expired or invalid." });
      }
      pendingCodes.delete(code);

      if (redirectUri && pending.redirectUri !== redirectUri) {
        return reply.code(400).send({ error: "invalid_grant", error_description: "redirect_uri mismatch." });
      }

      if (pending.codeChallenge) {
        if (!codeVerifier) {
          return reply.code(400).send({ error: "invalid_grant", error_description: "Missing PKCE code_verifier." });
        }
        const computed = sha256Base64Url(codeVerifier);
        if (computed !== pending.codeChallenge) {
          return reply.code(400).send({ error: "invalid_grant", error_description: "Invalid PKCE code_verifier." });
        }
      }

      const accessToken = `pba_oauth_${randomBytes(24).toString("hex")}`;
      const refreshToken = `pba_rt_${randomBytes(24).toString("hex")}`;
      const label = `OAuth · ${pending.clientName}`.slice(0, 80);

      await db.insert(schema.mcpApiKeys).values([
        {
          name: label,
          keyPrefix: accessToken.slice(0, 16),
          keyHash: sha256Hex(accessToken),
        },
        {
          name: `${label} (refresh)`.slice(0, 80),
          keyPrefix: refreshToken.slice(0, 14),
          keyHash: sha256Hex(refreshToken),
        },
      ]);

      return reply.send({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 60 * 60 * 24 * 30,
        refresh_token: refreshToken,
        scope: "mcp:tools",
      });
    }

    if (grantType === "refresh_token") {
      const rt = (body.refresh_token ?? "").trim();
      if (!rt.startsWith("pba_rt_")) {
        return reply.code(400).send({ error: "invalid_grant", error_description: "Invalid refresh_token." });
      }
      const [existing] = await db
        .select()
        .from(schema.mcpApiKeys)
        .where(and(eq(schema.mcpApiKeys.keyHash, sha256Hex(rt)), isNull(schema.mcpApiKeys.revokedAt)))
        .limit(1);
      if (!existing) {
        return reply.code(400).send({ error: "invalid_grant", error_description: "Refresh token revoked or unknown." });
      }

      const accessToken = `pba_oauth_${randomBytes(24).toString("hex")}`;
      const label = existing.name.replace(/\s*\(refresh\)$/i, "").slice(0, 80);
      await db.insert(schema.mcpApiKeys).values({
        name: label,
        keyPrefix: accessToken.slice(0, 16),
        keyHash: sha256Hex(accessToken),
      });

      return reply.send({
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 60 * 60 * 24 * 30,
        refresh_token: rt,
        scope: "mcp:tools",
      });
    }

    return reply.code(400).send({ error: "unsupported_grant_type" });
  });
}
