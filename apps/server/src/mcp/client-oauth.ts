import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema, type Database } from "../db/index.js";
import { discoverMcpTools, encryptMcpHeaders, toMcpServerDto, type McpServerRow } from "./client.js";

interface PendingRemoteOAuth {
  state: string;
  serverId: string;
  serverName: string;
  serverUrl: string;
  chatId?: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  redirectUri: string;
  codeVerifier: string;
  expiresAt: number;
}

const pendingRemoteOAuth = new Map<string, PendingRemoteOAuth>();

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function isAuthChallengeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b401\b|unauthorized|authentication required|invalid_token|bearer/i.test(msg);
}

async function fetchJsonSafe(url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    return data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function discoverOAuthMetadata(serverUrl: string): Promise<{
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopes?: string[];
} | null> {
  const parsed = new URL(serverUrl);
  const origin = parsed.origin;
  let resourceMetaUrl: string | null = null;

  // 1. Probe the MCP endpoint to read WWW-Authenticate: Bearer resource_metadata="..."
  try {
    const probe = await fetch(serverUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "personal-browser-agent", version: "1.0.0" } } }),
      signal: AbortSignal.timeout(8000),
    });
    const wwwAuth = probe.headers.get("www-authenticate") ?? "";
    const match = /resource_metadata="([^"]+)"/i.exec(wwwAuth);
    if (match?.[1]) {
      resourceMetaUrl = match[1];
    }
  } catch {
    // ignore probe failure; fall back to well-known paths
  }

  // 2. Fetch Protected Resource Metadata (RFC 9728)
  const resourceCandidates = [
    ...(resourceMetaUrl ? [resourceMetaUrl] : []),
    `${origin}/.well-known/oauth-protected-resource${parsed.pathname === "/" ? "" : parsed.pathname}`,
    `${origin}/.well-known/oauth-protected-resource`,
  ];

  let authServerOrigin = origin;
  let scopes: string[] | undefined;

  for (const candidate of resourceCandidates) {
    const meta = await fetchJsonSafe(candidate);
    if (meta) {
      if (Array.isArray(meta.authorization_servers) && typeof meta.authorization_servers[0] === "string") {
        authServerOrigin = meta.authorization_servers[0].replace(/\/$/, "");
      }
      if (Array.isArray(meta.scopes_supported)) {
        scopes = meta.scopes_supported.filter((s): s is string => typeof s === "string");
      }
      break;
    }
  }

  // 3. Fetch Authorization Server Metadata (RFC 8414 / OIDC)
  const authCandidates = [
    `${authServerOrigin}/.well-known/oauth-authorization-server`,
    `${authServerOrigin}/.well-known/openid-configuration`,
  ];

  for (const candidate of authCandidates) {
    const meta = await fetchJsonSafe(candidate);
    if (
      meta &&
      typeof meta.authorization_endpoint === "string" &&
      typeof meta.token_endpoint === "string"
    ) {
      if (!scopes && Array.isArray(meta.scopes_supported)) {
        scopes = meta.scopes_supported.filter((s): s is string => typeof s === "string");
      }
      return {
        authorizationEndpoint: meta.authorization_endpoint,
        tokenEndpoint: meta.token_endpoint,
        registrationEndpoint:
          typeof meta.registration_endpoint === "string" ? meta.registration_endpoint : undefined,
        scopes,
      };
    }
  }

  return null;
}

export async function startRemoteMcpOAuth(params: {
  serverId: string;
  serverName: string;
  serverUrl: string;
  callbackUrl: string;
  chatId?: string;
}): Promise<{ ok: true; authorizationUrl: string } | { ok: false; error: string }> {
  const { serverId, serverName, serverUrl, callbackUrl, chatId } = params;
  const meta = await discoverOAuthMetadata(serverUrl);
  if (!meta) {
    return {
      ok: false,
      error: "This MCP server did not advertise OAuth 2.1 metadata (/.well-known/oauth-authorization-server).",
    };
  }

  let clientId = "personal-browser-agent";
  let clientSecret: string | undefined;

  if (meta.registrationEndpoint) {
    try {
      const regRes = await fetch(meta.registrationEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_name: "Personal Browser Agent",
          redirect_uris: [callbackUrl],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (regRes.ok) {
        const regJson = (await regRes.json()) as { client_id?: string; client_secret?: string };
        if (typeof regJson.client_id === "string" && regJson.client_id.trim()) {
          clientId = regJson.client_id.trim();
        }
        if (typeof regJson.client_secret === "string" && regJson.client_secret.trim()) {
          clientSecret = regJson.client_secret.trim();
        }
      }
    } catch {
      // fall back to default client_id
    }
  }

  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = sha256Base64Url(codeVerifier);
  const state = randomBytes(18).toString("base64url");

  pendingRemoteOAuth.set(state, {
    state,
    serverId,
    serverName,
    serverUrl,
    chatId,
    clientId,
    clientSecret,
    tokenEndpoint: meta.tokenEndpoint,
    redirectUri: callbackUrl,
    codeVerifier,
    expiresAt: Date.now() + 15 * 60 * 1000,
  });

  const authUrl = new URL(meta.authorizationEndpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", callbackUrl);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  if (meta.scopes && meta.scopes.length > 0) {
    authUrl.searchParams.set("scope", meta.scopes.join(" "));
  }

  return { ok: true, authorizationUrl: authUrl.toString() };
}

export async function completeRemoteMcpOAuth(params: {
  code: string;
  state: string;
  db: Database;
  secret: string;
}): Promise<
  | {
      ok: true;
      serverId: string;
      serverName: string;
      chatId?: string;
      toolCount: number;
      serverRow: McpServerRow;
      dto: ReturnType<typeof toMcpServerDto>;
    }
  | { ok: false; error: string; chatId?: string; serverName?: string }
> {
  const { code, state, db, secret } = params;
  const pending = pendingRemoteOAuth.get(state);
  if (!pending || pending.expiresAt < Date.now()) {
    pendingRemoteOAuth.delete(state);
    return { ok: false, error: "OAuth session expired or invalid. Please try connecting again." };
  }
  pendingRemoteOAuth.delete(state);

  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("code", code);
  form.set("redirect_uri", pending.redirectUri);
  form.set("client_id", pending.clientId);
  form.set("code_verifier", pending.codeVerifier);
  if (pending.clientSecret) {
    form.set("client_secret", pending.clientSecret);
  }

  const tokenRes = await fetch(pending.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(12_000),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok || !tokenJson.access_token) {
    return {
      ok: false,
      chatId: pending.chatId,
      serverName: pending.serverName,
      error: tokenJson.error_description || tokenJson.error || `Token exchange failed (${tokenRes.status}).`,
    };
  }

  const [existing] = await db
    .select()
    .from(schema.mcpServers)
    .where(eq(schema.mcpServers.id, pending.serverId))
    .limit(1);
  if (!existing) {
    return { ok: false, chatId: pending.chatId, serverName: pending.serverName, error: "MCP server record was deleted." };
  }

  const headersEncrypted = encryptMcpHeaders(
    { Authorization: `Bearer ${tokenJson.access_token}` },
    secret,
  );

  let discovered: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> = [];
  let lastError: string | null = null;
  try {
    discovered = await discoverMcpTools(
      { url: existing.url, transport: existing.transport, headersEncrypted },
      secret,
    );
  } catch (err) {
    lastError = err instanceof Error ? err.message : "Connected, but failed to list tools.";
  }

  const [updated] = await db
    .update(schema.mcpServers)
    .set({
      headersEncrypted,
      cachedToolsJson: discovered,
      lastError,
      lastConnectedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(schema.mcpServers.id, existing.id))
    .returning();

  const row = updated ?? existing;
  return {
    ok: true,
    serverId: row.id,
    serverName: row.name,
    chatId: pending.chatId,
    toolCount: discovered.length,
    serverRow: row,
    dto: toMcpServerDto(row, secret),
  };
}
