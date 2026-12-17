import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import { buildMotionPlayerHtml, type MotionProjectPayload } from "./motion-html.js";

const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter((p): p is string => Boolean(p));

export function findChromiumBinary(): string | null {
  for (const p of CHROMIUM_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return null;
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
            else entry.resolve(msg.result ?? {});
          }
        }
      } catch {
        // ignore malformed frames
      }
    });
    ws.on("close", () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP connect timeout")), 10_000);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    return new SimpleCdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 20_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Renders a deterministic HTML5/Canvas MotionProjectPayload frame-by-frame in
 * headless Chromium and pipes JPEG frames straight into FFmpeg to produce a
 * silky 30fps H.264 video-only MP4.
 */
export async function renderMotionVideoWithChromium(params: {
  payload: MotionProjectPayload;
  workDir: string;
  outVideoPath: string;
  onProgress?: (percent: number, frame: number, totalFrames: number) => void;
}): Promise<void> {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    throw new Error("Chromium binary not found");
  }

  const { payload, workDir, outVideoPath } = params;
  const htmlPath = join(workDir, "motion-player.html");
  await writeFile(htmlPath, buildMotionPlayerHtml(payload), "utf8");

  const profileDir = join(workDir, "chrome-profile");
  const chromeProc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--hide-scrollbars",
      "--mute-audio",
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      `--window-size=${payload.width},${payload.height}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let cdp: SimpleCdpClient | null = null;
  let ffmpegProc: ReturnType<typeof spawn> | null = null;

  try {
    // 1. Wait for Chromium DevTools WS URL from stderr
    const browserWsUrl = await new Promise<string>((resolve, reject) => {
      let stderrBuf = "";
      const timer = setTimeout(() => reject(new Error("Chromium startup timed out")), 15_000);
      chromeProc.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      chromeProc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited early (${code}): ${stderrBuf.slice(-300)}`));
      });
    });

    // 2. Discover a page target via HTTP /json/list
    const u = new URL(browserWsUrl);
    const listResp = await fetch(`http://${u.host}/json/list`);
    const targets = (await listResp.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    let pageWsUrl = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
    if (!pageWsUrl) {
      const newResp = await fetch(`http://${u.host}/json/new?about:blank`, { method: "PUT" }).catch(() =>
        fetch(`http://${u.host}/json/new?about:blank`),
      );
      const created = (await newResp.json()) as { webSocketDebuggerUrl?: string };
      pageWsUrl = created.webSocketDebuggerUrl;
    }
    if (!pageWsUrl) {
      throw new Error("Could not acquire Chromium page target");
    }

    cdp = await SimpleCdpClient.connect(pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: payload.width,
      height: payload.height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // 3. Load our deterministic motion player HTML and wait until ready + images decoded
    await cdp.send("Page.navigate", { url: pathToFileURL(htmlPath).href });
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const check = await cdp.send("Runtime.evaluate", {
        expression: `Boolean(window.__motionReady) && Array.from(document.images).every(img => img.complete && img.naturalWidth > 0)`,
        returnByValue: true,
      });
      const val = (check.result as { value?: boolean } | undefined)?.value;
      if (val) break;
      await new Promise((r) => setTimeout(r, 60));
    }

    // 4. Spawn FFmpeg image2pipe receiver
    const ffmpegArgs = [
      "-y",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-r",
      String(payload.fps),
      "-i",
      "pipe:0",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "20",
      "-threads",
      "0",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(payload.fps),
      "-an",
      outVideoPath,
    ];
    ffmpegProc = spawn("ffmpeg", ffmpegArgs, { stdio: ["pipe", "ignore", "pipe"] });
    let ffmpegErr = "";
    ffmpegProc.stderr?.on("data", (d: Buffer) => {
      ffmpegErr += d.toString("utf8");
      if (ffmpegErr.length > 4000) ffmpegErr = ffmpegErr.slice(-4000);
    });
    const ffmpegExit = new Promise<void>((resolve, reject) => {
      ffmpegProc!.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg pipe encode failed (${code}): ${ffmpegErr.slice(-300)}`));
      });
      ffmpegProc!.once("error", reject);
    });

    // 5. Render each deterministic frame & pipe JPEG into FFmpeg
    const totalFrames = Math.max(1, Math.ceil(payload.totalDurationSec * payload.fps));
    let lastReportedPct = -1;
    for (let f = 0; f < totalFrames; f++) {
      const t = f / payload.fps;
      await cdp.send("Runtime.evaluate", {
        expression: `window.__renderAt(${t.toFixed(4)})`,
      });
      const shot = await cdp.send("Page.captureScreenshot", {
        format: "jpeg",
        quality: 85,
      });
      const b64 = typeof shot.data === "string" ? shot.data : "";
      if (!b64) continue;
      const frameBuf = Buffer.from(b64, "base64");
      const canContinue = ffmpegProc.stdin!.write(frameBuf);
      if (!canContinue) {
        await new Promise<void>((resolve) => ffmpegProc!.stdin!.once("drain", resolve));
      }
      if (params.onProgress) {
        const pct = Math.min(99, Math.round(((f + 1) / totalFrames) * 100));
        if (pct >= lastReportedPct + 8 || f === totalFrames - 1) {
          lastReportedPct = pct;
          params.onProgress(pct, f + 1, totalFrames);
        }
      }
    }

    ffmpegProc.stdin!.end();
    await ffmpegExit;
  } finally {
    cdp?.close();
    try {
      chromeProc.kill("SIGKILL");
    } catch {
      // ignore
    }
    try {
      ffmpegProc?.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}
