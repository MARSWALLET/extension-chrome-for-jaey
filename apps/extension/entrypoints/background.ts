import {
  ServerToExtensionMessageSchema,
  type ExtensionToServerMessage,
  type ServerToExtensionMessage,
} from "@agent/shared";

export type ConnectionStatus = "unpaired" | "connecting" | "connected" | "disconnected";

export interface StoredState {
  serverWsUrl: string;
  deviceToken: string | null;
  browserId: string | null;
  browserName: string;
  status: ConnectionStatus;
  lastError: string | null;
}

const DEFAULT_WS_URL =
  (import.meta.env.VITE_SERVER_WS_URL as string | undefined)?.trim() ||
  "wss://backendextension.marspanel.app/ws/extension";

const AUTO_DEVICE_TOKEN =
  (import.meta.env.VITE_AUTO_DEVICE_TOKEN as string | undefined)?.trim() || null;

const AUTO_BROWSER_NAME =
  (import.meta.env.VITE_AUTO_BROWSER_NAME as string | undefined)?.trim() || "My Chrome";

const KEEPALIVE_ALARM = "pba_ws_keepalive";

let socket: WebSocket | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelayMs = 2000;
let pendingPairResolver: ((res: { ok: boolean; error?: string }) => void) | null = null;

async function getState(): Promise<StoredState> {
  const stored = await browser.storage.local.get([
    "serverWsUrl",
    "deviceToken",
    "browserId",
    "browserName",
    "status",
    "lastError",
  ]);
  return {
    serverWsUrl: (stored.serverWsUrl as string | undefined) || DEFAULT_WS_URL,
    deviceToken: (stored.deviceToken as string | null | undefined) ?? AUTO_DEVICE_TOKEN,
    browserId: (stored.browserId as string | null | undefined) ?? null,
    browserName: (stored.browserName as string | undefined) || AUTO_BROWSER_NAME,
    status: (stored.status as ConnectionStatus | undefined) || "unpaired",
    lastError: (stored.lastError as string | null | undefined) ?? null,
  };
}

async function patchState(patch: Partial<StoredState>): Promise<StoredState> {
  const next = { ...(await getState()), ...patch };
  await browser.storage.local.set(next);
  browser.runtime.sendMessage({ type: "state_changed", state: next }).catch(() => {});
  return next;
}

function sendMsg(ws: WebSocket, msg: ExtensionToServerMessage) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function stopTimers() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function closeSocket() {
  stopTimers();
  if (socket) {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      // ignore
    }
    socket = null;
  }
}

async function resolveTargetTab(tabId?: unknown) {
  if (typeof tabId === "number" && Number.isInteger(tabId) && tabId > 0) {
    const tab = await browser.tabs.get(tabId);
    if (tab?.id) return tab;
  }
  const [active] = await browser.tabs.query({ active: true, currentWindow: true });
  if (active?.id) return active;
  const [anyActive] = await browser.tabs.query({ active: true });
  if (anyActive?.id) return anyActive;
  const [anyTab] = await browser.tabs.query({});
  if (anyTab?.id) return anyTab;
  throw new Error("No open browser tab found.");
}

function assertScriptableUrl(url: string | undefined): void {
  if (!url) return;
  const lower = url.toLowerCase();
  if (
    lower.startsWith("chrome://") ||
    lower.startsWith("edge://") ||
    lower.startsWith("about:") ||
    lower.startsWith("chrome-extension://") ||
    lower.startsWith("https://chromewebstore.google.com") ||
    lower.startsWith("https://chrome.google.com/webstore")
  ) {
    throw new Error(
      `Cannot read or interact with restricted browser page (${url}). Use open_tab, navigate, or switch_tab to go to a regular http(s) webpage first.`,
    );
  }
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

async function waitForTabComplete(tabId: number, timeoutMs = 10_000): Promise<void> {
  try {
    const current = await browser.tabs.get(tabId);
    if (current.status === "complete") return;
  } catch {
    return;
  }

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (updatedTabId: number, changeInfo: { status?: string }) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    browser.tabs.onUpdated.addListener(onUpdated);
  });
}

async function handleToolCall(
  ws: WebSocket,
  msg: Extract<ServerToExtensionMessage, { type: "tool_call" }>,
) {
  try {
    switch (msg.tool) {
      case "list_tabs": {
        const tabs = await browser.tabs.query({});
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: true,
          data: tabs.map((t) => ({
            id: t.id,
            title: t.title,
            url: t.url,
            active: t.active,
            windowId: t.windowId,
            status: t.status,
          })),
        });
        return;
      }
      case "open_tab": {
        const rawUrl = typeof msg.args.url === "string" && msg.args.url.trim() ? msg.args.url : undefined;
        const url = rawUrl ? normalizeUrl(rawUrl) : undefined;
        const tab = await browser.tabs.create({ url, active: true });
        if (tab.id && url) {
          await waitForTabComplete(tab.id, 10_000);
        }
        const finalTab = tab.id ? await browser.tabs.get(tab.id).catch(() => tab) : tab;
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: true,
          data: { tabId: finalTab.id, url: finalTab.url, title: finalTab.title },
        });
        return;
      }
      case "switch_tab": {
        const tabId = Number(msg.args.tabId);
        const tab = await browser.tabs.update(tabId, { active: true });
        if (tab?.windowId) {
          await browser.windows.update(tab.windowId, { focused: true });
        }
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: true,
          data: { tabId: tab?.id ?? tabId, url: tab?.url, title: tab?.title },
        });
        return;
      }
      case "close_tab": {
        const tabId = Number(msg.args.tabId);
        await browser.tabs.remove(tabId);
        sendMsg(ws, { type: "tool_result", requestId: msg.requestId, ok: true, data: { tabId } });
        return;
      }
      case "navigate": {
        const url = normalizeUrl(String(msg.args.url ?? ""));
        const tabId = typeof msg.args.tabId === "number" ? msg.args.tabId : undefined;
        let targetTabId = tabId;
        if (!targetTabId) {
          const [active] = await browser.tabs.query({ active: true, currentWindow: true });
          targetTabId = active?.id;
        }
        if (targetTabId) {
          await browser.tabs.update(targetTabId, { url, active: true });
          await waitForTabComplete(targetTabId, 10_000);
          const finalTab = await browser.tabs.get(targetTabId).catch(() => null);
          sendMsg(ws, {
            type: "tool_result",
            requestId: msg.requestId,
            ok: true,
            data: { tabId: targetTabId, url: finalTab?.url ?? url, title: finalTab?.title ?? "" },
          });
        } else {
          const created = await browser.tabs.create({ url, active: true });
          if (created.id) await waitForTabComplete(created.id, 10_000);
          const finalTab = created.id ? await browser.tabs.get(created.id).catch(() => created) : created;
          sendMsg(ws, {
            type: "tool_result",
            requestId: msg.requestId,
            ok: true,
            data: { tabId: finalTab.id, url: finalTab.url ?? url, title: finalTab.title ?? "" },
          });
        }
        return;
      }
      case "screenshot": {
        const tab = await resolveTargetTab(msg.args.tabId);
        if (tab.id && !tab.active) {
          await browser.tabs.update(tab.id, { active: true });
          await new Promise((r) => setTimeout(r, 150));
        }
        if (tab.windowId) {
          await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }

        const highlightRef =
          typeof msg.args.highlightRef === "string" && msg.args.highlightRef.trim()
            ? msg.args.highlightRef.trim()
            : null;
        const viewportMode = msg.args.viewport === "mobile" ? "mobile" : "desktop";
        const fullPage = Boolean(msg.args.fullPage);

        let targetRect: { x: number; y: number; width: number; height: number } | null = null;
        let base64: string | null = null;
        let captureMeta: { viewport: string; fullPage: boolean; aspectRatio?: number } = {
          viewport: viewportMode,
          fullPage,
        };

        const measureTarget = async (): Promise<{
          rect: { x: number; y: number; width: number; height: number } | null;
          vw: number;
          vh: number;
          scrollHeight: number;
        }> => {
          if (!tab.id) return { rect: null, vw: 1280, vh: 800, scrollHeight: 800 };
          try {
            assertScriptableUrl(tab.url);
            const rectRes = await browser.scripting.executeScript({
              target: { tabId: tab.id, allFrames: true },
              args: [highlightRef ?? "", fullPage],
              func: (elRef: string, isFullPage: boolean) => {
                const vw = window.innerWidth || 1;
                const vh = window.innerHeight || 1;
                const scrollHeight = Math.max(
                  document.documentElement?.scrollHeight || vh,
                  document.body?.scrollHeight || vh,
                  vh,
                );
                if (isFullPage && window === window.top) {
                  window.scrollTo({ top: 0, behavior: "instant" });
                }
                if (!elRef) {
                  return window === window.top ? { rect: null, vw, vh, scrollHeight } : null;
                }
                const findInRoot = (root: Document | ShadowRoot): HTMLElement | null => {
                  const direct = root.querySelector<HTMLElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
                  if (direct) return direct;
                  for (const host of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
                    if (host.shadowRoot) {
                      const nested = findInRoot(host.shadowRoot);
                      if (nested) return nested;
                    }
                  }
                  return null;
                };
                const el = findInRoot(document);
                if (!el) return window === window.top ? { rect: null, vw, vh, scrollHeight } : null;
                if (!isFullPage) {
                  el.scrollIntoView({ behavior: "instant", block: "center" });
                }
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) {
                  return window === window.top ? { rect: null, vw, vh, scrollHeight } : null;
                }
                return {
                  rect: {
                    x: Math.max(0, Math.min(1, r.left / vw)),
                    y: Math.max(0, Math.min(1, r.top / vh)),
                    width: Math.max(0.01, Math.min(1, r.width / vw)),
                    height: Math.max(0.01, Math.min(1, r.height / vh)),
                  },
                  vw,
                  vh,
                  scrollHeight,
                };
              },
            });
            const withRect = rectRes
              .map((r) => r.result as { rect: { x: number; y: number; width: number; height: number } | null; vw: number; vh: number; scrollHeight: number } | null)
              .find((r) => r?.rect);
            if (withRect) return withRect;
            const topInfo = rectRes
              .map((r) => r.result as { rect: null; vw: number; vh: number; scrollHeight: number } | null)
              .find(Boolean);
            return topInfo ?? { rect: null, vw: 1280, vh: 800, scrollHeight: 800 };
          } catch {
            return { rect: null, vw: 1280, vh: 800, scrollHeight: 800 };
          }
        };

        // Use CDP when mobile emulation or full-page scroll capture is requested
        const needsCdp =
          (viewportMode === "mobile" || fullPage) &&
          Boolean(tab.id) &&
          typeof chrome !== "undefined" &&
          Boolean(chrome.debugger);

        if (needsCdp && tab.id) {
          const debuggee: chrome.debugger.Debuggee = { tabId: tab.id };
          const sendCdp = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) =>
            new Promise<T>((resolve, reject) => {
              chrome.debugger.sendCommand(debuggee, method, params, (res) => {
                if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
                else resolve((res ?? {}) as T);
              });
            });

          let attached = false;
          try {
            await new Promise<void>((resolve, reject) => {
              chrome.debugger.attach(debuggee, "1.3", () => {
                if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
                else resolve();
              });
            });
            attached = true;

            if (viewportMode === "mobile") {
              await sendCdp("Emulation.setDeviceMetricsOverride", {
                width: 390,
                height: 844,
                deviceScaleFactor: 2,
                mobile: true,
                screenWidth: 390,
                screenHeight: 844,
              });
              await sendCdp("Emulation.setTouchEmulationEnabled", { enabled: true });
              // Give responsive CSS/media queries time to reflow
              await new Promise((r) => setTimeout(r, 380));
            }

            const measured = await measureTarget();
            targetRect = measured.rect;
            if (targetRect || fullPage) {
              await new Promise((r) => setTimeout(r, 120));
            }

            if (fullPage) {
              const clipW = viewportMode === "mobile" ? 390 : measured.vw;
              const baseH = viewportMode === "mobile" ? 844 : measured.vh;
              const maxTallH = Math.round(baseH * 3.2);
              const clipH = Math.max(baseH, Math.min(measured.scrollHeight, maxTallH));
              const scale = viewportMode === "mobile" ? 2 : 1;
              const shot = await sendCdp<{ data?: string }>("Page.captureScreenshot", {
                format: "png",
                captureBeyondViewport: true,
                clip: { x: 0, y: 0, width: clipW, height: clipH, scale },
              });
              if (shot.data) {
                base64 = shot.data;
                captureMeta = { viewport: viewportMode, fullPage: true, aspectRatio: clipW / clipH };
              }
            } else {
              const shot = await sendCdp<{ data?: string }>("Page.captureScreenshot", {
                format: "png",
              });
              if (shot.data) {
                base64 = shot.data;
                captureMeta = { viewport: viewportMode, fullPage: false };
              }
            }
          } catch {
            // Fall back cleanly to standard captureVisibleTab below
          } finally {
            if (attached) {
              if (viewportMode === "mobile") {
                await sendCdp("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
                await sendCdp("Emulation.clearDeviceMetricsOverride").catch(() => {});
              }
              await new Promise<void>((resolve) => {
                chrome.debugger.detach(debuggee, () => resolve());
              });
            }
          }
        }

        if (!base64) {
          if (highlightRef && !targetRect) {
            const measured = await measureTarget();
            targetRect = measured.rect;
            if (targetRect) {
              await new Promise((r) => setTimeout(r, 90));
            }
          }
          const dataUrl = tab.windowId
            ? await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" })
            : await browser.tabs.captureVisibleTab({ format: "png" });
          base64 = dataUrl.replace(/^data:image\/\w+;base64,/, "");
        }

        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: true,
          data: {
            tabId: tab.id,
            url: tab.url,
            title: tab.title,
            ...captureMeta,
            ...(targetRect ? { targetRect } : {}),
          },
          screenshotBase64: base64,
        });
        return;
      }
      case "read_page": {
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const includeIframes = msg.args.includeIframes !== false;

        const results = await browser.scripting.executeScript({
          target: { tabId: targetTabId, allFrames: includeIframes },
          func: () => {
            const interactiveSelector =
              'a[href], button, input, textarea, select, canvas, [role="button"], [role="link"], [role="textbox"], [role="combobox"], [role="menuitem"], [role="tab"], [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], .ql-editor, .ProseMirror, [data-lexical-editor="true"], [data-slate-editor="true"], [onclick]';

            const collected: HTMLElement[] = [];
            const visitRoot = (root: Document | ShadowRoot) => {
              for (const el of Array.from(root.querySelectorAll<HTMLElement>(interactiveSelector))) {
                collected.push(el);
              }
              for (const host of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
                if (host.shadowRoot) {
                  visitRoot(host.shadowRoot);
                }
              }
            };
            visitRoot(document);

            const isTop = window === window.top;
            const prefix = isTop ? "e" : `f${Math.abs(window.location.href.length % 99)}e`;
            const elements: Array<Record<string, unknown>> = [];
            const seen = new Set<HTMLElement>();
            let idx = 0;

            for (const el of collected) {
              if (seen.has(el)) continue;
              seen.add(el);
              const tag = el.tagName.toLowerCase();
              const inputEl = el as HTMLInputElement;
              const isFileInput = tag === "input" && inputEl.type === "file";
              const rect = el.getBoundingClientRect();
              if (!isFileInput && (rect.width <= 0 || rect.height <= 0)) continue;
              if (tag === "canvas" && (rect.width < 60 || rect.height < 30)) continue;
              const style = window.getComputedStyle(el);
              if (!isFileInput && (style.visibility === "hidden" || style.display === "none" || style.opacity === "0")) continue;

              idx += 1;
              if (idx > (isTop ? 120 : 30)) break;
              const ref = `${prefix}${idx}`;
              el.setAttribute("data-pba-ref", ref);

              const type = inputEl.type || undefined;
              const isSensitive = type === "password";

              elements.push({
                ref,
                tag,
                role: el.getAttribute("role") || undefined,
                type,
                text: (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120),
                label:
                  el.getAttribute("aria-label") ||
                  el.getAttribute("title") ||
                  (isFileInput ? `File upload${inputEl.accept ? ` (${inputEl.accept})` : ""}` : undefined),
                placeholder: inputEl.placeholder || undefined,
                value: isSensitive ? undefined : (inputEl.value ? String(inputEl.value).slice(0, 120) : undefined),
                href: (el as HTMLAnchorElement).href || undefined,
                disabled: Boolean((el as HTMLButtonElement).disabled),
                isSensitive,
                rect: {
                  x: Math.round(rect.x),
                  y: Math.round(rect.y),
                  width: Math.round(rect.width),
                  height: Math.round(rect.height),
                },
              });
            }

            const textContent = (document.body?.innerText || "")
              .replace(/\s+\n/g, "\n")
              .replace(/\n{3,}/g, "\n\n")
              .trim()
              .slice(0, isTop ? 8000 : 1500);

            return {
              isTop,
              url: window.location.href,
              title: document.title,
              textContent,
              elements,
            };
          },
        });

        const frames = results
          .map((r) => r.result as { isTop: boolean; url: string; title: string; textContent: string; elements: Array<Record<string, unknown>> } | undefined)
          .filter((r): r is NonNullable<typeof r> => Boolean(r));

        const topFrame = frames.find((f) => f.isTop) ?? frames[0];
        const mergedText = frames
          .map((f) => (f.isTop ? f.textContent : f.textContent ? `\n[iframe ${f.url}]\n${f.textContent}` : ""))
          .filter(Boolean)
          .join("\n")
          .slice(0, 10_000);
        const mergedElements = frames.flatMap((f) => f.elements).slice(0, 150);

        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: true,
          data: {
            tabId: targetTabId,
            url: topFrame?.url ?? tab.url ?? "",
            title: topFrame?.title ?? tab.title ?? "",
            textContent: mergedText,
            elements: mergedElements,
          },
        });
        return;
      }
      case "click": {
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const ref = String(msg.args.ref ?? "");
        const button = msg.args.button === "right" ? "right" : "left";
        const doubleClick = Boolean(msg.args.doubleClick);

        const results = await browser.scripting.executeScript({
          target: { tabId: targetTabId, allFrames: true },
          args: [ref, button, doubleClick],
          func: (elRef: string, btn: string, dbl: boolean) => {
            const findInRoot = (root: Document | ShadowRoot): HTMLElement | null => {
              const direct = root.querySelector<HTMLElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
              if (direct) return direct;
              for (const host of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
                if (host.shadowRoot) {
                  const nested = findInRoot(host.shadowRoot);
                  if (nested) return nested;
                }
              }
              return null;
            };
            const el = findInRoot(document);
            if (!el) return null;
            el.scrollIntoView({ behavior: "instant", block: "center" });
            el.focus();
            const rect = el.getBoundingClientRect();
            const opts: MouseEventInit = {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: rect.left + rect.width / 2,
              clientY: rect.top + rect.height / 2,
              button: btn === "right" ? 2 : 0,
            };
            el.dispatchEvent(new PointerEvent("pointerdown", opts));
            el.dispatchEvent(new MouseEvent("mousedown", opts));
            el.dispatchEvent(new PointerEvent("pointerup", opts));
            el.dispatchEvent(new MouseEvent("mouseup", opts));
            if (btn === "right") {
              el.dispatchEvent(new MouseEvent("contextmenu", opts));
            } else {
              el.click();
              if (dbl) {
                el.dispatchEvent(new MouseEvent("dblclick", opts));
              }
            }
            return { ok: true, ref: elRef, tag: el.tagName.toLowerCase(), text: (el.innerText || "").trim().slice(0, 60) };
          },
        });

        const match = results.map((r) => r.result).find(Boolean) as { ok: boolean } | undefined;
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: Boolean(match?.ok),
          data: match,
          error: match ? undefined : `Element "${ref}" not found on page. Call read_page first to refresh refs.`,
        });
        return;
      }
      case "type_text": {
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const ref = String(msg.args.ref ?? "");
        const text = String(msg.args.text ?? "");
        const clearFirst = msg.args.clearFirst !== false;
        const submit = Boolean(msg.args.submit);

        // Step 1: Locate & focus the real editable target (drilling into wrappers/rich editors if needed)
        const prepResults = await browser.scripting.executeScript({
          target: { tabId: targetTabId, allFrames: true },
          args: [ref],
          func: (elRef: string) => {
            const findInRoot = (root: Document | ShadowRoot): HTMLElement | null => {
              const direct = root.querySelector<HTMLElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
              if (direct) return direct;
              for (const host of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
                if (host.shadowRoot) {
                  const nested = findInRoot(host.shadowRoot);
                  if (nested) return nested;
                }
              }
              return null;
            };

            const resolveEditable = (node: HTMLElement): HTMLElement => {
              if (
                node instanceof HTMLInputElement ||
                node instanceof HTMLTextAreaElement ||
                node.isContentEditable
              ) {
                return node;
              }
              const nested = node.querySelector<HTMLElement>(
                'textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], .ProseMirror, .ql-editor, [role="textbox"]',
              );
              if (nested) return nested;
              if (node instanceof HTMLIFrameElement) {
                try {
                  if (node.contentDocument?.body?.isContentEditable) {
                    return node.contentDocument.body;
                  }
                } catch {
                  // cross-origin iframe
                }
              }
              return node;
            };

            const raw = findInRoot(document);
            if (!raw) return null;
            const el = resolveEditable(raw);
            el.scrollIntoView({ behavior: "instant", block: "center" });
            el.focus();
            const r = el.getBoundingClientRect();
            const isInput = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
            const isEditable = isInput || el.isContentEditable;
            return {
              found: true,
              isTop: window === window.top,
              isEditable,
              isContentEditable: Boolean(el.isContentEditable),
              cx: r.left + Math.min(Math.max(12, r.width / 2), Math.max(12, r.width - 6)),
              cy: r.top + Math.min(Math.max(12, r.height / 2), Math.max(12, r.height - 6)),
              width: r.width,
              height: r.height,
            };
          },
        });

        const prep = prepResults
          .map(
            (r) =>
              r.result as
                | {
                    found: boolean;
                    isTop: boolean;
                    isEditable: boolean;
                    isContentEditable: boolean;
                    cx: number;
                    cy: number;
                    width: number;
                    height: number;
                  }
                | null,
          )
          .find(Boolean);

        if (!prep) {
          sendMsg(ws, {
            type: "tool_result",
            requestId: msg.requestId,
            ok: false,
            error: `Element "${ref}" not found. Call read_page first.`,
          });
          return;
        }

        // Step 2: Prefer real Chrome DevTools Protocol trusted input (works on ProseMirror, TipTap, Draft.js, Lexical, Slate, Quill, React, Vue, etc.)
        let usedCdp = false;
        if (prep.isTop && prep.width > 0 && prep.height > 0 && typeof chrome !== "undefined" && chrome.debugger) {
          const debuggee: chrome.debugger.Debuggee = { tabId: targetTabId };
          try {
            await new Promise<void>((resolve, reject) => {
              chrome.debugger.attach(debuggee, "1.3", () => {
                if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
                else resolve();
              });
            });
            const sendCmd = (method: string, params: Record<string, unknown>) =>
              new Promise<void>((resolve, reject) => {
                chrome.debugger.sendCommand(debuggee, method, params, () => {
                  if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
                  else resolve();
                });
              });

            try {
              // Real browser click to guarantee editor focus & caret placement
              await sendCmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: prep.cx, y: prep.cy, buttons: 0 });
              await sendCmd("Input.dispatchMouseEvent", {
                type: "mousePressed",
                x: prep.cx,
                y: prep.cy,
                button: "left",
                buttons: 1,
                clickCount: 1,
              });
              await sendCmd("Input.dispatchMouseEvent", {
                type: "mouseReleased",
                x: prep.cx,
                y: prep.cy,
                button: "left",
                buttons: 0,
                clickCount: 1,
              });

              if (clearFirst) {
                // Select All (Ctrl+A on Linux/Windows, Meta+A on macOS) then Backspace
                await sendCmd("Input.dispatchKeyEvent", {
                  type: "keyDown",
                  key: "a",
                  code: "KeyA",
                  windowsVirtualKeyCode: 65,
                  modifiers: 2, // Control
                });
                await sendCmd("Input.dispatchKeyEvent", {
                  type: "keyUp",
                  key: "a",
                  code: "KeyA",
                  windowsVirtualKeyCode: 65,
                  modifiers: 2,
                });
                await sendCmd("Input.dispatchKeyEvent", {
                  type: "keyDown",
                  key: "Backspace",
                  code: "Backspace",
                  windowsVirtualKeyCode: 8,
                });
                await sendCmd("Input.dispatchKeyEvent", {
                  type: "keyUp",
                  key: "Backspace",
                  code: "Backspace",
                  windowsVirtualKeyCode: 8,
                });
              }

              // Insert text cleanly line-by-line so rich text editors preserve paragraphs on \n
              const lines = text.split(/\r?\n/);
              for (let i = 0; i < lines.length; i += 1) {
                const line = lines[i] ?? "";
                if (line.length > 0) {
                  await sendCmd("Input.insertText", { text: line });
                }
                if (i < lines.length - 1) {
                  await sendCmd("Input.dispatchKeyEvent", {
                    type: "keyDown",
                    key: "Enter",
                    code: "Enter",
                    windowsVirtualKeyCode: 13,
                  });
                  await sendCmd("Input.dispatchKeyEvent", {
                    type: "keyUp",
                    key: "Enter",
                    code: "Enter",
                    windowsVirtualKeyCode: 13,
                  });
                }
              }

              if (submit) {
                await sendCmd("Input.dispatchKeyEvent", {
                  type: "keyDown",
                  key: "Enter",
                  code: "Enter",
                  windowsVirtualKeyCode: 13,
                });
                await sendCmd("Input.dispatchKeyEvent", {
                  type: "keyUp",
                  key: "Enter",
                  code: "Enter",
                  windowsVirtualKeyCode: 13,
                });
              }
              usedCdp = true;
            } finally {
              await new Promise<void>((resolve) => {
                chrome.debugger.detach(debuggee, () => resolve());
              });
            }
          } catch {
            usedCdp = false;
          }
        }

        if (usedCdp) {
          sendMsg(ws, {
            type: "tool_result",
            requestId: msg.requestId,
            ok: true,
            data: { ok: true, ref, submitted: submit, method: "cdp" },
          });
          return;
        }

        // Step 3: Smart DOM fallback (for iframes or if DevTools is already attached)
        const results = await browser.scripting.executeScript({
          target: { tabId: targetTabId, allFrames: true },
          args: [ref, text, clearFirst, submit],
          func: (elRef: string, value: string, clear: boolean, shouldSubmit: boolean) => {
            const findInRoot = (root: Document | ShadowRoot): HTMLElement | null => {
              const direct = root.querySelector<HTMLElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
              if (direct) return direct;
              for (const host of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
                if (host.shadowRoot) {
                  const nested = findInRoot(host.shadowRoot);
                  if (nested) return nested;
                }
              }
              return null;
            };
            const raw = findInRoot(document);
            if (!raw) return null;
            let el: HTMLElement = raw;
            if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) {
              const nested = el.querySelector<HTMLElement>(
                'textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], .ProseMirror, .ql-editor, [role="textbox"]',
              );
              if (nested) el = nested;
            }
            el.scrollIntoView({ behavior: "instant", block: "center" });
            el.focus();

            if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
              const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              const nextVal = clear ? value : `${el.value}${value}`;
              if (setter) {
                setter.call(el, nextVal);
              } else {
                el.value = nextVal;
              }
              el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
            } else if (el.isContentEditable) {
              const sel = window.getSelection();
              if (clear && sel) {
                const range = document.createRange();
                range.selectNodeContents(el);
                sel.removeAllRanges();
                sel.addRange(range);
                document.execCommand("delete", false);
              }
              const inserted = document.execCommand("insertText", false, value);
              if (!inserted) {
                el.textContent = clear ? value : `${el.textContent ?? ""}${value}`;
                el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
              }
            } else {
              return { ok: false, error: `Element "${elRef}" is not editable.` };
            }

            if (shouldSubmit) {
              el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
              el.dispatchEvent(new KeyboardEvent("keypress", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
              el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
              const form = el.closest("form");
              if (form) {
                try {
                  form.requestSubmit();
                } catch {
                  form.submit();
                }
              }
            }

            return { ok: true, ref: elRef, submitted: shouldSubmit, method: "dom" };
          },
        });

        const match = results.map((r) => r.result).find(Boolean) as { ok: boolean; error?: string } | undefined;
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: Boolean(match?.ok),
          data: match,
          error: match?.error ?? (match ? undefined : `Element "${ref}" not found. Call read_page first.`),
        });
        return;
      }
      case "press_key": {
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const key = String(msg.args.key ?? "Enter");
        const modifiers = Array.isArray(msg.args.modifiers) ? (msg.args.modifiers as string[]) : [];
        await browser.scripting.executeScript({
          target: { tabId: targetTabId },
          args: [key, modifiers],
          func: (k: string, mods: string[]) => {
            const target = (document.activeElement as HTMLElement | null) || document.body;
            const opts: KeyboardEventInit = {
              key: k,
              bubbles: true,
              cancelable: true,
              altKey: mods.includes("Alt"),
              ctrlKey: mods.includes("Control"),
              metaKey: mods.includes("Meta"),
              shiftKey: mods.includes("Shift"),
            };
            target.dispatchEvent(new KeyboardEvent("keydown", opts));
            target.dispatchEvent(new KeyboardEvent("keypress", opts));
            target.dispatchEvent(new KeyboardEvent("keyup", opts));
            if (k === "Enter") {
              const form = target.closest?.("form");
              if (form) {
                try {
                  form.requestSubmit();
                } catch {
                  // ignore
                }
              }
            }
          },
        });
        sendMsg(ws, { type: "tool_result", requestId: msg.requestId, ok: true, data: { key, modifiers } });
        return;
      }
      case "select_option": {
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const ref = String(msg.args.ref ?? "");
        const value = String(msg.args.value ?? "");
        const results = await browser.scripting.executeScript({
          target: { tabId: targetTabId, allFrames: true },
          args: [ref, value],
          func: (elRef: string, val: string) => {
            const el = document.querySelector<HTMLSelectElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
            if (!el || el.tagName.toLowerCase() !== "select") return null;
            const lower = val.toLowerCase();
            const opt =
              Array.from(el.options).find((o) => o.value === val || o.text.trim() === val) ??
              Array.from(el.options).find((o) => o.value.toLowerCase() === lower || o.text.trim().toLowerCase() === lower);
            if (!opt) return { ok: false, error: `Option "${val}" not found.` };
            el.value = opt.value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true, value: opt.value, label: opt.text.trim() };
          },
        });
        const match = results.map((r) => r.result).find(Boolean) as { ok: boolean; error?: string } | undefined;
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: Boolean(match?.ok),
          data: match,
          error: match?.error ?? (match ? undefined : `Select element "${ref}" not found.`),
        });
        return;
      }
      case "scroll": {
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const direction = String(msg.args.direction ?? "down");
        const amount = Number(msg.args.amount ?? 500);
        const ref = typeof msg.args.ref === "string" && msg.args.ref.trim() ? msg.args.ref.trim() : null;
        await browser.scripting.executeScript({
          target: { tabId: targetTabId },
          args: [direction, amount, ref],
          func: (dir: string, px: number, elRef: string | null) => {
            const dx = dir === "left" ? -px : dir === "right" ? px : 0;
            const dy = dir === "up" ? -px : dir === "down" ? px : 0;
            if (elRef) {
              const el = document.querySelector<HTMLElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
              if (el) {
                el.scrollBy({ left: dx, top: dy, behavior: "smooth" });
                return;
              }
            }
            window.scrollBy({ left: dx, top: dy, behavior: "smooth" });
          },
        });
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: true,
          data: { direction, amount, ref },
        });
        return;
      }
      case "wait_for": {
        const text = typeof msg.args.text === "string" && msg.args.text.trim() ? msg.args.text.trim() : null;
        const maxMs = Math.min(Math.max(Number(msg.args.ms ?? (text ? 10_000 : 1500)), 100), 30_000);
        if (!text) {
          await new Promise((resolve) => setTimeout(resolve, maxMs));
          sendMsg(ws, { type: "tool_result", requestId: msg.requestId, ok: true, data: { waitedMs: maxMs } });
          return;
        }
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const startedAt = Date.now();
        let found = false;
        while (Date.now() - startedAt < maxMs) {
          const [res] = await browser.scripting.executeScript({
            target: { tabId: targetTabId },
            args: [text],
            func: (needle: string) => (document.body?.innerText || "").toLowerCase().includes(needle.toLowerCase()),
          });
          if (res?.result) {
            found = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 300));
        }
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: found,
          data: { text, found, elapsedMs: Date.now() - startedAt },
          error: found ? undefined : `Timed out waiting for text "${text}" after ${maxMs}ms.`,
        });
        return;
      }
      case "upload_file": {
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const ref = String(msg.args.ref ?? "");
        const fileName = String(msg.args.fileName ?? "image.png");
        const mimeType = String(msg.args.mimeType ?? "image/png");
        const dataBase64 = String(msg.args.dataBase64 ?? "");

        const results = await browser.scripting.executeScript({
          target: { tabId: targetTabId, allFrames: true },
          args: [ref, fileName, mimeType, dataBase64],
          func: (elRef: string, name: string, type: string, b64: string) => {
            const findInRoot = (root: Document | ShadowRoot): HTMLElement | null => {
              const direct = root.querySelector<HTMLElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
              if (direct) return direct;
              for (const host of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
                if (host.shadowRoot) {
                  const nested = findInRoot(host.shadowRoot);
                  if (nested) return nested;
                }
              }
              return null;
            };
            let el = findInRoot(document);
            if (!el) return null;
            if (!(el instanceof HTMLInputElement && el.type === "file")) {
              const nestedInput = el.querySelector<HTMLInputElement>('input[type="file"]');
              if (nestedInput) {
                el = nestedInput;
              } else {
                return { ok: false, error: `Element "${elRef}" is not a file input (<input type="file">).` };
              }
            }
            const binary = atob(b64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) {
              bytes[i] = binary.charCodeAt(i);
            }
            const file = new File([bytes], name, { type });
            const dt = new DataTransfer();
            dt.items.add(file);
            (el as HTMLInputElement).files = dt.files;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true, ref: elRef, fileName: name, sizeBytes: bytes.length };
          },
        });

        const match = results.map((r) => r.result).find(Boolean) as { ok: boolean; error?: string } | undefined;
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: Boolean(match?.ok),
          data: match,
          error: match?.error ?? (match ? undefined : `File input "${ref}" not found. Call read_page first.`),
        });
        return;
      }
      case "draw_signature": {
        const tab = await resolveTargetTab(msg.args.tabId);
        assertScriptableUrl(tab.url);
        const targetTabId = tab.id!;
        const ref = String(msg.args.ref ?? "");
        const strokes = Array.isArray(msg.args.strokes)
          ? (msg.args.strokes as Array<Array<{ x: number; y: number }>>)
          : [];

        if (strokes.length === 0) {
          sendMsg(ws, {
            type: "tool_result",
            requestId: msg.requestId,
            ok: false,
            error: "draw_signature requires non-empty strokes.",
          });
          return;
        }

        // 1. Locate the canvas (or nested canvas) and scroll it into view
        const rectResults = await browser.scripting.executeScript({
          target: { tabId: targetTabId, allFrames: true },
          args: [ref],
          func: (elRef: string) => {
            const findInRoot = (root: Document | ShadowRoot): HTMLElement | null => {
              const direct = root.querySelector<HTMLElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
              if (direct) return direct;
              for (const host of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
                if (host.shadowRoot) {
                  const nested = findInRoot(host.shadowRoot);
                  if (nested) return nested;
                }
              }
              return null;
            };
            let el = findInRoot(document);
            if (!el) return null;
            if (el.tagName.toLowerCase() !== "canvas") {
              const nestedCanvas = el.querySelector<HTMLCanvasElement>("canvas");
              if (nestedCanvas) el = nestedCanvas;
            }
            el.scrollIntoView({ behavior: "instant", block: "center" });
            const r = el.getBoundingClientRect();
            const isTop = window === window.top;
            return {
              isTop,
              x: r.left,
              y: r.top,
              width: r.width,
              height: r.height,
            };
          },
        });

        const rectMatch = rectResults
          .map((r) => r.result as { isTop: boolean; x: number; y: number; width: number; height: number } | null)
          .find(Boolean);

        if (!rectMatch || rectMatch.width < 10 || rectMatch.height < 10) {
          sendMsg(ws, {
            type: "tool_result",
            requestId: msg.requestId,
            ok: false,
            error: `Signature canvas "${ref}" not found or has zero size. Call read_page first.`,
          });
          return;
        }

        // Map normalized [0..1] signature strokes with comfortable inner padding
        const padX = rectMatch.width * 0.1;
        const padY = rectMatch.height * 0.14;
        const drawW = Math.max(10, rectMatch.width - padX * 2);
        const drawH = Math.max(10, rectMatch.height - padY * 2);

        let usedDebugger = false;
        if (rectMatch.isTop && typeof chrome !== "undefined" && chrome.debugger) {
          const debuggee: chrome.debugger.Debuggee = { tabId: targetTabId };
          try {
            await new Promise<void>((resolve, reject) => {
              chrome.debugger.attach(debuggee, "1.3", () => {
                if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
                else resolve();
              });
            });
            const sendCmd = (method: string, params: Record<string, unknown>) =>
              new Promise<void>((resolve, reject) => {
                chrome.debugger.sendCommand(debuggee, method, params, () => {
                  if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
                  else resolve();
                });
              });

            try {
              for (const stroke of strokes) {
                if (stroke.length === 0) continue;
                const first = stroke[0]!;
                const sx = rectMatch.x + padX + first.x * drawW;
                const sy = rectMatch.y + padY + first.y * drawH;
                await sendCmd("Input.dispatchMouseEvent", { type: "mouseMoved", x: sx, y: sy, buttons: 0 });
                await sendCmd("Input.dispatchMouseEvent", {
                  type: "mousePressed",
                  x: sx,
                  y: sy,
                  button: "left",
                  buttons: 1,
                  clickCount: 1,
                });
                for (let i = 1; i < stroke.length; i += 1) {
                  const pt = stroke[i]!;
                  const px = rectMatch.x + padX + pt.x * drawW;
                  const py = rectMatch.y + padY + pt.y * drawH;
                  await sendCmd("Input.dispatchMouseEvent", {
                    type: "mouseMoved",
                    x: px,
                    y: py,
                    button: "left",
                    buttons: 1,
                  });
                }
                const last = stroke[stroke.length - 1]!;
                const ex = rectMatch.x + padX + last.x * drawW;
                const ey = rectMatch.y + padY + last.y * drawH;
                await sendCmd("Input.dispatchMouseEvent", {
                  type: "mouseReleased",
                  x: ex,
                  y: ey,
                  button: "left",
                  buttons: 0,
                  clickCount: 1,
                });
              }
              usedDebugger = true;
            } finally {
              await new Promise<void>((resolve) => {
                chrome.debugger.detach(debuggee, () => resolve());
              });
            }
          } catch {
            usedDebugger = false;
          }
        }

        // Fallback: dispatch synthetic PointerEvent + MouseEvent strokes directly on the canvas
        if (!usedDebugger) {
          await browser.scripting.executeScript({
            target: { tabId: targetTabId, allFrames: true },
            args: [ref, strokes],
            func: (elRef: string, rawStrokes: Array<Array<{ x: number; y: number }>>) => {
              const findInRoot = (root: Document | ShadowRoot): HTMLElement | null => {
                const direct = root.querySelector<HTMLElement>(`[data-pba-ref="${CSS.escape(elRef)}"]`);
                if (direct) return direct;
                for (const host of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
                  if (host.shadowRoot) {
                    const nested = findInRoot(host.shadowRoot);
                    if (nested) return nested;
                  }
                }
                return null;
              };
              let el = findInRoot(document);
              if (!el) return;
              if (el.tagName.toLowerCase() !== "canvas") {
                const nested = el.querySelector<HTMLCanvasElement>("canvas");
                if (nested) el = nested;
              }
              const r = el.getBoundingClientRect();
              const px0 = r.left + r.width * 0.1;
              const py0 = r.top + r.height * 0.14;
              const w = Math.max(10, r.width * 0.8);
              const h = Math.max(10, r.height * 0.72);

              for (const stroke of rawStrokes) {
                if (stroke.length === 0) continue;
                const start = stroke[0]!;
                const sx = px0 + start.x * w;
                const sy = py0 + start.y * h;
                el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, clientX: sx, clientY: sy, button: 0, buttons: 1, pointerId: 1, pointerType: "pen", isPrimary: true }));
                el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: sx, clientY: sy, button: 0, buttons: 1 }));
                for (let i = 1; i < stroke.length; i += 1) {
                  const pt = stroke[i]!;
                  const cx = px0 + pt.x * w;
                  const cy = py0 + pt.y * h;
                  el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 1, pointerId: 1, pointerType: "pen", isPrimary: true }));
                  el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0, buttons: 1 }));
                }
                const end = stroke[stroke.length - 1]!;
                const ex = px0 + end.x * w;
                const ey = py0 + end.y * h;
                el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, clientX: ex, clientY: ey, button: 0, buttons: 0, pointerId: 1, pointerType: "pen", isPrimary: true }));
                el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: ex, clientY: ey, button: 0, buttons: 0 }));
              }
            },
          });
        }

        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: true,
          data: {
            ref,
            strokesDrawn: strokes.length,
            method: usedDebugger ? "cdp" : "dom_events",
          },
        });
        return;
      }
      default: {
        sendMsg(ws, {
          type: "tool_result",
          requestId: msg.requestId,
          ok: false,
          error: `Unsupported tool "${msg.tool}".`,
        });
      }
    }
  } catch (err) {
    sendMsg(ws, {
      type: "tool_result",
      requestId: msg.requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function scheduleReconnect() {
  const state = await getState();
  if (!state.deviceToken) return;
  if (reconnectTimer) return;

  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectExisting();
  }, delay);
}

async function connectExisting() {
  const state = await getState();
  if (!state.deviceToken) {
    await patchState({ status: "unpaired" });
    return;
  }

  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  closeSocket();
  await patchState({ status: "connecting", lastError: null });

  let ws: WebSocket;
  try {
    ws = new WebSocket(state.serverWsUrl);
  } catch (err) {
    await patchState({
      status: "disconnected",
      lastError: err instanceof Error ? err.message : "Invalid WebSocket URL",
    });
    return;
  }

  socket = ws;

  ws.onopen = () => {
    sendMsg(ws, {
      type: "auth",
      deviceToken: state.deviceToken!,
      browserName: state.browserName,
    });
    pingTimer = setInterval(() => {
      sendMsg(ws, { type: "ping", ts: Date.now() });
    }, 20_000);
  };

  ws.onmessage = async (event) => {
    let raw: unknown;
    try {
      raw = JSON.parse(String(event.data));
    } catch {
      return;
    }
    const parsed = ServerToExtensionMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    const msg = parsed.data;

    if (msg.type === "auth_ok") {
      reconnectDelayMs = 2000;
      await patchState({
        status: "connected",
        browserId: msg.browserId,
        browserName: msg.browserName,
        lastError: null,
      });
      return;
    }

    if (msg.type === "auth_error") {
      if (msg.revoked) {
        closeSocket();
        await patchState({
          deviceToken: null,
          browserId: null,
          status: "unpaired",
          lastError: msg.error || "Browser access was revoked.",
        });
      } else {
        await patchState({ status: "disconnected", lastError: msg.error });
      }
      return;
    }

    if (msg.type === "tool_call") {
      void handleToolCall(ws, msg);
    }
  };

  ws.onclose = async () => {
    if (socket === ws) {
      stopTimers();
      socket = null;
      const cur = await getState();
      if (cur.deviceToken) {
        await patchState({ status: "disconnected" });
        void scheduleReconnect();
      }
    }
  };

  ws.onerror = () => {
    ws.close();
  };
}

async function pairBrowser(
  code: string,
  browserName: string,
  serverWsUrl: string,
): Promise<{ ok: boolean; error?: string }> {
  closeSocket();
  const cleanUrl = serverWsUrl.trim() || DEFAULT_WS_URL;
  const cleanName = browserName.trim() || "My Chrome";

  await patchState({
    serverWsUrl: cleanUrl,
    browserName: cleanName,
    status: "connecting",
    lastError: null,
  });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      pendingPairResolver = null;
      resolve(res);
    };
    pendingPairResolver = finish;

    let ws: WebSocket;
    try {
      ws = new WebSocket(cleanUrl);
    } catch (err) {
      const error = err instanceof Error ? err.message : "Invalid WebSocket URL";
      void patchState({ status: "unpaired", lastError: error });
      finish({ ok: false, error });
      return;
    }

    socket = ws;

    const timeout = setTimeout(() => {
      if (!settled) {
        closeSocket();
        const error = "Connection timed out. Check your server URL.";
        void patchState({ status: "unpaired", lastError: error });
        finish({ ok: false, error });
      }
    }, 10_000);

    ws.onopen = () => {
      sendMsg(ws, {
        type: "pair",
        code: code.trim(),
        browserName: cleanName,
      });
    };

    ws.onmessage = async (event) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const parsed = ServerToExtensionMessageSchema.safeParse(raw);
      if (!parsed.success) return;
      const msg = parsed.data;

      if (msg.type === "pair_ok") {
        clearTimeout(timeout);
        reconnectDelayMs = 2000;
        await patchState({
          deviceToken: msg.deviceToken,
          browserId: msg.browserId,
          browserName: msg.browserName,
          status: "connected",
          lastError: null,
        });
        pingTimer = setInterval(() => {
          sendMsg(ws, { type: "ping", ts: Date.now() });
        }, 20_000);
        finish({ ok: true });
        return;
      }

      if (msg.type === "pair_error") {
        clearTimeout(timeout);
        closeSocket();
        await patchState({ status: "unpaired", lastError: msg.error });
        finish({ ok: false, error: msg.error });
        return;
      }

      if (msg.type === "tool_call") {
        void handleToolCall(ws, msg);
      }
    };

    ws.onclose = async () => {
      clearTimeout(timeout);
      if (!settled) {
        const error = "Could not connect to server.";
        await patchState({ status: "unpaired", lastError: error });
        finish({ ok: false, error });
        return;
      }
      if (socket === ws) {
        stopTimers();
        socket = null;
        const cur = await getState();
        if (cur.deviceToken) {
          await patchState({ status: "disconnected" });
          void scheduleReconnect();
        }
      }
    };

    ws.onerror = () => {
      ws.close();
    };
  });
}

export default defineBackground(() => {
  browser.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });

  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM) {
      void connectExisting();
    }
  });

  browser.runtime.onStartup.addListener(() => {
    void connectExisting();
  });

  browser.runtime.onInstalled.addListener(() => {
    void connectExisting();
  });

  if (typeof chrome !== "undefined" && chrome.downloads?.onChanged) {
    chrome.downloads.onChanged.addListener((delta) => {
      if (delta.state?.current !== "complete") return;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;

      void (async () => {
        try {
          const items = await new Promise<chrome.downloads.DownloadItem[]>((resolve) => {
            chrome.downloads.search({ id: delta.id }, (res) => resolve(res ?? []));
          });
          const item = items[0];
          if (!item || !item.url) return;
          if (!item.url.startsWith("http://") && !item.url.startsWith("https://")) return;
          if (item.fileSize > 15 * 1024 * 1024) return;

          const resp = await fetch(item.url);
          if (!resp.ok) return;
          const blob = await resp.blob();
          if (blob.size === 0 || blob.size > 15 * 1024 * 1024) return;

          const buf = await blob.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = "";
          const chunkSize = 0x8000;
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
          }
          const dataBase64 = btoa(binary);
          const fileName =
            item.filename?.split(/[/\\]/).pop()?.trim() ||
            new URL(item.url).pathname.split("/").pop()?.trim() ||
            "download.bin";

          if (socket && socket.readyState === WebSocket.OPEN) {
            sendMsg(socket, {
              type: "event",
              event: "download_completed",
              payload: {
                fileName,
                mimeType: item.mime || blob.type || "application/octet-stream",
                dataBase64,
              },
            });
          }
        } catch {
          // ignore non-fetchable or auth-gated downloads
        }
      })();
    });
  }

  browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      if (message?.type === "get_state") {
        sendResponse(await getState());
        return;
      }

      if (message?.type === "pair") {
        const res = await pairBrowser(
          String(message.code ?? ""),
          String(message.browserName ?? "My Chrome"),
          String(message.serverWsUrl ?? DEFAULT_WS_URL),
        );
        sendResponse({ ...res, state: await getState() });
        return;
      }

      if (message?.type === "unpair") {
        if (pendingPairResolver) {
          pendingPairResolver({ ok: false, error: "Cancelled" });
        }
        closeSocket();
        const next = await patchState({
          deviceToken: null,
          browserId: null,
          status: "unpaired",
          lastError: null,
        });
        sendResponse({ ok: true, state: next });
        return;
      }

      if (message?.type === "reconnect") {
        if (typeof message.serverWsUrl === "string" && message.serverWsUrl.trim()) {
          await patchState({ serverWsUrl: message.serverWsUrl.trim() });
        }
        closeSocket();
        reconnectDelayMs = 2000;
        await connectExisting();
        sendResponse({ ok: true, state: await getState() });
      }
    })();
    return true;
  });

  void connectExisting();
});
