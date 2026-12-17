import { describe, expect, it } from "vitest";
import {
  compactOldLargeToolOutputs,
  compactSupersededReadPages,
  estimateDeepSeekCostUsd,
  extractFileExcerpt,
  formatReadPageForModel,
  trimChatHistory,
} from "./token-opt.js";

describe("DeepSeek token optimization helpers", () => {
  it("formats read_page compactly by default and supports detail='full'", () => {
    const sample = {
      tabId: 12,
      url: "https://example.com/login",
      title: "Login Page",
      textContent: "Welcome back. Please sign in to continue.",
      elements: [
        {
          ref: "e1",
          tag: "input",
          type: "email",
          placeholder: "you@example.com",
          text: "",
          rect: { x: 100, y: 200, width: 300, height: 40 },
        },
        {
          ref: "e2",
          tag: "button",
          role: "button",
          text: "Sign in",
          rect: { x: 100, y: 260, width: 120, height: 40 },
        },
      ],
    };

    const compact = formatReadPageForModel(sample, "compact");
    const full = formatReadPageForModel(sample, "full");

    expect(compact).toContain("[e1] input(email)");
    expect(compact).toContain("[e2] button");
    expect(compact).not.toContain('"rect"');
    expect(compact.length).toBeLessThan(full.length);
    expect(full).toContain('"rect"');
  });

  it("compacts superseded read_page tool messages while keeping the latest per tab", () => {
    const meta = new Map([
      ["tc1", { key: "b1:1", url: "https://a.com", title: "A" }],
      ["tc2", { key: "b1:1", url: "https://b.com", title: "B" }],
      ["tc3", { key: "b1:2", url: "https://c.com", title: "C" }],
    ]);

    const msgs = [
      { role: "tool" as const, tool_call_id: "tc1", content: "HUGE OLD DOM" },
      { role: "tool" as const, tool_call_id: "tc2", content: "LATEST TAB 1 DOM" },
      { role: "tool" as const, tool_call_id: "tc3", content: "LATEST TAB 2 DOM" },
    ];

    const out = compactSupersededReadPages(msgs, meta);
    expect(out[0]?.content).toContain("superseded by newer read_page");
    expect(out[1]?.content).toBe("LATEST TAB 1 DOM");
    expect(out[2]?.content).toBe("LATEST TAB 2 DOM");
  });

  it("supports keyword search and pagination for read_file", () => {
    const doc = `${"Intro filler. ".repeat(100)}Invoice total is $4,250 due May 1.${" Tail filler.".repeat(100)}`;

    const search = extractFileExcerpt(doc, { query: "invoice total" });
    expect(search.matchedSnippets).toBe(1);
    expect(search.excerpt).toContain("$4,250");

    const page1 = extractFileExcerpt(doc, { offset: 0, limit: 600 });
    expect(page1.hasMore).toBe(true);
    expect(page1.excerpt?.length).toBe(600);
  });

  it("trims older chat history while keeping recent turns intact", () => {
    const longMsg = "x".repeat(3000);
    const rows = Array.from({ length: 10 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      content: i === 0 || i === 9 ? longMsg : `msg-${i}`,
    }));
    const trimmed = trimChatHistory(rows, 10, 4, 500);
    expect(trimmed[0]!.content.length).toBeLessThan(600);
    expect(trimmed[9]!.content.length).toBe(3000);
  });

  it("discounts cached input tokens in DeepSeek cost estimation", () => {
    const uncached = estimateDeepSeekCostUsd({ inputTokens: 1_000_000, cacheHitTokens: 0, outputTokens: 0 });
    const cached = estimateDeepSeekCostUsd({ inputTokens: 1_000_000, cacheHitTokens: 900_000, outputTokens: 0 });
    expect(cached).toBeLessThan(uncached * 0.4);
  });

  it("compacts older large tool outputs while keeping recent ones intact", () => {
    const big = "A".repeat(4000);
    const msgs = [
      { role: "tool" as const, tool_call_id: "t1", content: big },
      { role: "assistant" as const, content: "step 1" },
      { role: "tool" as const, tool_call_id: "t2", content: big },
      { role: "assistant" as const, content: "step 2" },
      { role: "tool" as const, tool_call_id: "t3", content: big },
    ];
    const out = compactOldLargeToolOutputs(msgs, 3, 1800);
    expect(out[0]!.content!.length).toBeLessThan(450);
    expect(out[0]!.content).toContain("compacted");
    expect(out[2]!.content!.length).toBe(4000);
    expect(out[4]!.content!.length).toBe(4000);
  });
});
