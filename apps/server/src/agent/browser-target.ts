export interface OnlineBrowserInfo {
  id: string;
  name: string;
}

export type BrowserResolution =
  | { kind: "single"; browser: OnlineBrowserInfo }
  | { kind: "all"; browsers: OnlineBrowserInfo[] }
  | { kind: "error"; error: string };

function formatBrowserChoices(browsers: OnlineBrowserInfo[]): string {
  return browsers.map((b) => `"${b.name}" (${b.id})`).join(", ");
}

/**
 * Resolves which connected browser(s) a browser tool call should execute against.
 * Prevents silent fallback to Browser 1 when 2+ browsers are online in multi-browser mode.
 */
export function resolveBrowserTarget(params: {
  isMulti: boolean;
  primaryBrowserId: string | null;
  requestedTarget: unknown;
  toolName: string;
  onlineBrowsers: OnlineBrowserInfo[];
}): BrowserResolution {
  const { isMulti, primaryBrowserId, requestedTarget, toolName, onlineBrowsers } = params;

  if (!isMulti) {
    if (!primaryBrowserId) {
      return { kind: "error", error: "No browser is assigned to this chat." };
    }
    const selected = onlineBrowsers.find((b) => b.id === primaryBrowserId);
    if (!selected) {
      return { kind: "error", error: "Selected browser is currently offline." };
    }
    return { kind: "single", browser: selected };
  }

  if (onlineBrowsers.length === 0) {
    return { kind: "error", error: "No online browsers are currently connected." };
  }

  const raw = typeof requestedTarget === "string" ? requestedTarget.trim() : "";

  if (!raw) {
    if (toolName === "list_tabs") {
      return { kind: "all", browsers: onlineBrowsers };
    }
    if (onlineBrowsers.length === 1) {
      return { kind: "single", browser: onlineBrowsers[0]! };
    }
    return {
      kind: "error",
      error: `Multiple browsers are online. Pass browserId (UUID or unique browser name) to specify which browser should run "${toolName}". Online browsers: ${formatBrowserChoices(onlineBrowsers)}`,
    };
  }

  const byId = onlineBrowsers.find((b) => b.id === raw);
  if (byId) {
    return { kind: "single", browser: byId };
  }

  const lower = raw.toLowerCase();
  const byName = onlineBrowsers.filter((b) => b.name.trim().toLowerCase() === lower);
  if (byName.length === 1) {
    return { kind: "single", browser: byName[0]! };
  }
  if (byName.length > 1) {
    return {
      kind: "error",
      error: `Multiple online browsers share the name "${raw}". Pass the exact browserId UUID instead: ${formatBrowserChoices(byName)}`,
    };
  }

  return {
    kind: "error",
    error: `Target browser "${raw}" is offline or not found. Online browsers: ${formatBrowserChoices(onlineBrowsers)}`,
  };
}

/**
 * Formats tool output sent back to the LLM with explicit browser identity in multi-browser runs.
 */
export function attachBrowserContextToResult(
  resultData: unknown,
  browser: OnlineBrowserInfo,
): Record<string, unknown> {
  if (typeof resultData === "object" && resultData !== null && !Array.isArray(resultData)) {
    return {
      browserId: browser.id,
      browserName: browser.name,
      ...(resultData as Record<string, unknown>),
    };
  }
  return {
    browserId: browser.id,
    browserName: browser.name,
    result: resultData ?? { ok: true },
  };
}
