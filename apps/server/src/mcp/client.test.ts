import { describe, expect, it } from "vitest";
import {
  buildMcpFunctionName,
  decryptMcpHeaders,
  encryptMcpHeaders,
  toMcpServerDto,
} from "./client.js";

describe("MCP client helpers", () => {
  const secret = "test-session-secret-at-least-32-chars";

  it("encrypts and decrypts headers without leaking values in DTO", () => {
    const encrypted = encryptMcpHeaders(
      { Authorization: "Bearer secret-token", "X-Custom": "123" },
      secret,
    );
    expect(encrypted).not.toContain("secret-token");

    const decrypted = decryptMcpHeaders(encrypted, secret);
    expect(decrypted).toEqual({ Authorization: "Bearer secret-token", "X-Custom": "123" });

    const dto = toMcpServerDto(
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Notion",
        url: "https://mcp.notion.com/mcp",
        transport: "auto",
        headersEncrypted: encrypted,
        enabled: true,
        cachedToolsJson: [{ name: "search", description: "Search pages" }],
        lastError: null,
        lastConnectedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      secret,
    );
    expect(dto.hasHeaders).toBe(true);
    expect(dto.headerKeys).toEqual(["Authorization", "X-Custom"]);
    expect(JSON.stringify(dto)).not.toContain("secret-token");
  });

  it("builds unique valid function names for MCP tools", () => {
    const used = new Set<string>();
    const a = buildMcpFunctionName("My Notion!", "search-pages", used);
    const b = buildMcpFunctionName("My Notion!", "search-pages", used);
    expect(a).toBe("mcp__my_notion__search-pages");
    expect(b).toBe("mcp__my_notion__search-pages_2");
    expect(a.length).toBeLessThanOrEqual(64);
  });
});
