import { describe, expect, it } from "vitest";
import {
  ExtensionToServerMessageSchema,
  LoginRequestSchema,
  ServerToExtensionMessageSchema,
  ToolInputs,
} from "./index.js";

describe("@agent/shared schemas", () => {
  it("validates login requests", () => {
    expect(LoginRequestSchema.safeParse({ password: "secret" }).success).toBe(true);
    expect(LoginRequestSchema.safeParse({ password: "" }).success).toBe(false);
  });

  it("validates extension pairing and tool result messages", () => {
    const pair = ExtensionToServerMessageSchema.safeParse({
      type: "pair",
      code: "ABCD1234",
      browserName: "Laptop Chrome",
    });
    expect(pair.success).toBe(true);

    const invalid = ExtensionToServerMessageSchema.safeParse({
      type: "unknown",
    });
    expect(invalid.success).toBe(false);
  });

  it("validates server tool_call messages", () => {
    const msg = ServerToExtensionMessageSchema.safeParse({
      type: "tool_call",
      requestId: "11111111-1111-4111-8111-111111111111",
      tool: "navigate",
      args: { url: "https://example.com" },
    });
    expect(msg.success).toBe(true);
  });

  it("applies defaults on tool inputs", () => {
    const parsed = ToolInputs.type_text.parse({
      ref: "e1",
      text: "hello",
    });
    expect(parsed.clearFirst).toBe(true);
    expect(parsed.submit).toBe(false);
  });
});
