import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerDto, McpToolInfo, McpTransport } from "@agent/shared";
import { decryptSecret, encryptSecret } from "../crypto/secret.js";
import type { CachedMcpTool, mcpServers } from "../db/schema.js";

export type McpServerRow = typeof mcpServers.$inferSelect;

export function encryptMcpHeaders(
  headers: Record<string, string> | undefined,
  secret: string,
  previous = "",
): string {
  if (headers === undefined) return previous;
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.trim();
    const val = v.trim();
    if (key && val) cleaned[key] = val;
  }
  if (Object.keys(cleaned).length === 0) return "";
  return encryptSecret(JSON.stringify(cleaned), secret);
}

export function decryptMcpHeaders(encrypted: string, secret: string): Record<string, string> {
  if (!encrypted) return {};
  try {
    const raw = decryptSecret(encrypted, secret);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim() && v.trim()) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function toMcpServerDto(row: McpServerRow, secret: string): McpServerDto {
  const headers = decryptMcpHeaders(row.headersEncrypted, secret);
  const headerKeys = Object.keys(headers);
  const transport: McpTransport =
    row.transport === "streamable_http" || row.transport === "sse" ? row.transport : "auto";
  const tools: McpToolInfo[] = Array.isArray(row.cachedToolsJson) ? row.cachedToolsJson : [];
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    transport,
    hasHeaders: headerKeys.length > 0,
    headerKeys,
    enabled: row.enabled,
    tools,
    lastError: row.lastError ?? null,
    lastConnectedAt: row.lastConnectedAt ? row.lastConnectedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Generates a DeepSeek/OpenAI-compatible tool function name (^[a-zA-Z0-9_-]{1,64}$).
 */
export function buildMcpFunctionName(serverName: string, toolName: string, used: Set<string>): string {
  const slug = serverName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 16) || "srv";
  const cleanTool = toolName
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 38) || "tool";
  const base = `mcp__${slug}__${cleanTool}`.slice(0, 60);
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${base.slice(0, 56)}_${n}`;
    n += 1;
  }
  used.add(candidate);
  return candidate;
}

async function withMcpClient<T>(
  server: { url: string; transport: string; headersEncrypted: string },
  secret: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const url = new URL(server.url);
  const headers = decryptMcpHeaders(server.headersEncrypted, secret);
  const requestInit: RequestInit | undefined = Object.keys(headers).length > 0 ? { headers } : undefined;
  const transportMode =
    server.transport === "streamable_http" || server.transport === "sse" ? server.transport : "auto";

  const connectStreamable = async () => {
    const client = new Client({ name: "personal-browser-agent", version: "1.0.0" }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined);
    await client.connect(transport);
    return client;
  };

  const connectSse = async () => {
    const client = new Client({ name: "personal-browser-agent", version: "1.0.0" }, { capabilities: {} });
    const transport = new SSEClientTransport(url, requestInit ? { requestInit } : undefined);
    await client.connect(transport);
    return client;
  };

  let client: Client;
  if (transportMode === "streamable_http") {
    client = await connectStreamable();
  } else if (transportMode === "sse") {
    client = await connectSse();
  } else {
    try {
      client = await connectStreamable();
    } catch (streamErr) {
      try {
        client = await connectSse();
      } catch {
        throw streamErr;
      }
    }
  }

  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function discoverMcpTools(
  server: { url: string; transport: string; headersEncrypted: string },
  secret: string,
): Promise<CachedMcpTool[]> {
  return withMcpClient(server, secret, async (client) => {
    const result = await client.listTools();
    const list = Array.isArray(result.tools) ? result.tools : [];
    return list.slice(0, 60).map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description.slice(0, 300) } : {}),
      ...(t.inputSchema && typeof t.inputSchema === "object"
        ? { inputSchema: t.inputSchema as Record<string, unknown> }
        : {}),
    }));
  });
}

export interface McpBinaryAsset {
  name: string;
  mimeType: string;
  dataBase64: string;
}

function extFromMime(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  if (m.includes("pdf")) return "pdf";
  if (m.includes("json")) return "json";
  if (m.includes("csv")) return "csv";
  if (m.includes("plain")) return "txt";
  return "bin";
}

export async function callMcpTool(
  server: { url: string; transport: string; headersEncrypted: string },
  secret: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<
  { ok: true; data: unknown; assets: McpBinaryAsset[] } | { ok: false; error: string }
> {
  try {
    const result = await withMcpClient(server, secret, async (client) => {
      return client.callTool({ name: toolName, arguments: args });
    });

    const resObj = result as {
      isError?: boolean;
      content?: Array<{
        type?: string;
        text?: string;
        data?: string;
        mimeType?: string;
        resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
      }>;
      structuredContent?: unknown;
    };

    const assets: McpBinaryAsset[] = [];
    const textParts: string[] = [];

    if (Array.isArray(resObj.content)) {
      resObj.content.forEach((c, idx) => {
        if (c.type === "text" && typeof c.text === "string") {
          textParts.push(c.text);
        } else if (c.type === "image" && typeof c.data === "string" && c.data.length > 0) {
          const mime = c.mimeType || "image/png";
          const name = `mcp-${toolName.replace(/[^a-z0-9_-]+/gi, "-")}-${idx + 1}.${extFromMime(mime)}`;
          assets.push({ name, mimeType: mime, dataBase64: c.data });
          textParts.push(`[Saved image: ${name} (${mime})]`);
        } else if (c.type === "resource" && c.resource) {
          const r = c.resource;
          const mime = r.mimeType || "application/octet-stream";
          const uriBase = (r.uri ?? "").split("/").pop()?.replace(/[^a-zA-Z0-9._-]+/g, "_") || "";
          if (typeof r.blob === "string" && r.blob.length > 0) {
            const name = uriBase || `mcp-resource-${idx + 1}.${extFromMime(mime)}`;
            assets.push({ name, mimeType: mime, dataBase64: r.blob });
            textParts.push(`[Saved resource: ${name} (${mime})]`);
          } else if (typeof r.text === "string") {
            textParts.push(r.text);
          }
        }
      });
    }

    const combinedText = textParts.join("\n").trim();
    if (resObj.isError) {
      return { ok: false, error: combinedText || "MCP tool returned an error." };
    }

    if (resObj.structuredContent !== undefined) {
      return { ok: true, data: resObj.structuredContent, assets };
    }
    if (combinedText) {
      try {
        return { ok: true, data: JSON.parse(combinedText), assets };
      } catch {
        return { ok: true, data: { text: combinedText }, assets };
      }
    }
    return { ok: true, data: result, assets };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "MCP tool call failed." };
  }
}

export async function listMcpResources(
  server: { url: string; transport: string; headersEncrypted: string },
  secret: string,
): Promise<Array<{ uri: string; name: string; description?: string; mimeType?: string }>> {
  return withMcpClient(server, secret, async (client) => {
    const res = await client.listResources();
    const list = Array.isArray(res.resources) ? res.resources : [];
    return list.slice(0, 60).map((r) => ({
      uri: r.uri,
      name: r.name,
      ...(r.description ? { description: r.description.slice(0, 200) } : {}),
      ...(r.mimeType ? { mimeType: r.mimeType } : {}),
    }));
  });
}

export async function readMcpResource(
  server: { url: string; transport: string; headersEncrypted: string },
  secret: string,
  uri: string,
): Promise<{ text: string | null; assets: McpBinaryAsset[] }> {
  return withMcpClient(server, secret, async (client) => {
    const res = await client.readResource({ uri });
    const contents = Array.isArray(res.contents) ? res.contents : [];
    const textParts: string[] = [];
    const assets: McpBinaryAsset[] = [];

    contents.forEach((item, idx) => {
      const rec = item as { uri?: string; mimeType?: string; text?: string; blob?: string };
      if (typeof rec.text === "string") {
        textParts.push(rec.text);
      }
      if (typeof rec.blob === "string" && rec.blob.length > 0) {
        const mime = rec.mimeType || "application/octet-stream";
        const uriBase = (rec.uri ?? uri).split("/").pop()?.replace(/[^a-zA-Z0-9._-]+/g, "_") || "";
        const name = uriBase || `mcp-resource-${idx + 1}.${extFromMime(mime)}`;
        assets.push({ name, mimeType: mime, dataBase64: rec.blob });
      }
    });

    return {
      text: textParts.length > 0 ? textParts.join("\n").slice(0, 12_000) : null,
      assets,
    };
  });
}
