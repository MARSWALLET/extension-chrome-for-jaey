import { describe, expect, it } from "vitest";
import { attachBrowserContextToResult, resolveBrowserTarget } from "./browser-target.js";

const BROWSER_A = { id: "11111111-1111-4111-8111-111111111111", name: "Work Chrome" };
const BROWSER_B = { id: "22222222-2222-4222-8222-222222222222", name: "Personal Chrome" };

describe("resolveBrowserTarget", () => {
  it("routes strictly to the selected single browser when online", () => {
    const res = resolveBrowserTarget({
      isMulti: false,
      primaryBrowserId: BROWSER_B.id,
      requestedTarget: BROWSER_A.id,
      toolName: "navigate",
      onlineBrowsers: [BROWSER_A, BROWSER_B],
    });
    expect(res).toEqual({ kind: "single", browser: BROWSER_B });
  });

  it("errors in single mode when the selected browser is offline even if another is online", () => {
    const res = resolveBrowserTarget({
      isMulti: false,
      primaryBrowserId: BROWSER_B.id,
      requestedTarget: undefined,
      toolName: "read_page",
      onlineBrowsers: [BROWSER_A],
    });
    expect(res).toEqual({ kind: "error", error: "Selected browser is currently offline." });
  });

  it("queries all online browsers for list_tabs when browserId is omitted in multi mode", () => {
    const res = resolveBrowserTarget({
      isMulti: true,
      primaryBrowserId: BROWSER_A.id,
      requestedTarget: undefined,
      toolName: "list_tabs",
      onlineBrowsers: [BROWSER_A, BROWSER_B],
    });
    expect(res).toEqual({ kind: "all", browsers: [BROWSER_A, BROWSER_B] });
  });

  it("refuses silent fallback when 2+ browsers are online and browserId is omitted", () => {
    const res = resolveBrowserTarget({
      isMulti: true,
      primaryBrowserId: BROWSER_A.id,
      requestedTarget: undefined,
      toolName: "click",
      onlineBrowsers: [BROWSER_A, BROWSER_B],
    });
    expect(res.kind).toBe("error");
    if (res.kind === "error") {
      expect(res.error).toContain(BROWSER_A.id);
      expect(res.error).toContain(BROWSER_B.id);
    }
  });

  it("resolves by unique case-insensitive browser name in multi mode", () => {
    const res = resolveBrowserTarget({
      isMulti: true,
      primaryBrowserId: BROWSER_A.id,
      requestedTarget: "personal chrome",
      toolName: "navigate",
      onlineBrowsers: [BROWSER_A, BROWSER_B],
    });
    expect(res).toEqual({ kind: "single", browser: BROWSER_B });
  });

  it("attaches browser context to object and array tool results", () => {
    expect(attachBrowserContextToResult({ tabId: 5 }, BROWSER_B)).toEqual({
      browserId: BROWSER_B.id,
      browserName: BROWSER_B.name,
      tabId: 5,
    });
    expect(attachBrowserContextToResult([{ id: 1 }], BROWSER_B)).toEqual({
      browserId: BROWSER_B.id,
      browserName: BROWSER_B.name,
      result: [{ id: 1 }],
    });
  });
});
