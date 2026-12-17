import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Jimp, JimpMime } from "jimp";
import { findChromiumBinary, renderMotionVideoWithChromium } from "./chromium-render.js";
import type { MotionAdaptivePalette, MotionBrandKit, MotionTimelineScene, StudioAction } from "./motion-html.js";
import { synthMusicBedWav, writeStudioSfxFiles } from "./sfx.js";
import { synthesizeNarrationMp3, type StudioMusicPreset, type StudioSettingsResolved } from "./tts.js";

const execFileAsync = promisify(execFile);

export const MAX_STUDIO_SCENES = 12;
export const MAX_STUDIO_DURATION_SEC = 90;
const RENDER_TIMEOUT_MS = 120_000;
const FPS = 24;
/** Stage supersampling factor: camera moves on a 2x canvas so zoom/pan stays smooth and crisp. */
const S = 2;

export interface NormalizedRect {
  /** Normalized 0..1 coordinates within the captured screenshot */
  x: number;
  y: number;
  width: number;
  height: number;
}

export const STUDIO_TRANSITIONS = [
  "fade",
  "fadeblack",
  "fadewhite",
  "dissolve",
  "slideleft",
  "slideup",
  "smoothleft",
  "smoothup",
  "circleopen",
  "wipeleft",
] as const;
export type StudioTransition = (typeof STUDIO_TRANSITIONS)[number];

export interface StudioCardScene {
  id: string;
  kind: "card";
  variant?: "intro" | "step" | "outro";
  label?: string;
  headline: string;
  subtitle?: string;
  cta?: string;
  narration?: string;
  durationSec?: number;
  transition?: StudioTransition;
  confetti?: boolean;
}

export interface StudioScreenScene {
  id: string;
  kind: "screen";
  imageBuffer: Buffer;
  caption?: string;
  narration?: string;
  targetRect?: NormalizedRect | null;
  zoom?: number;
  highlight?: boolean;
  /** Interaction style for the Motion Engine: click, type, scroll, highlight, confetti */
  action?: StudioAction;
  /** Trigger celebratory confetti + checkmark badge */
  confetti?: boolean;
  /** True when captured as a tall full-page screenshot for smooth scrolling */
  fullPage?: boolean;
  /** Domain/URL shown in the browser bar */
  urlLabel?: string;
  /** Text to animate typing into the target field (capture the scene BEFORE typing). */
  typedText?: string;
  durationSec?: number;
  transition?: StudioTransition;
}

export type StudioScene = StudioCardScene | StudioScreenScene;
export type StudioTheme = "adaptive" | "sunset" | "aurora" | "dark" | "light" | "blue" | "emerald";
export type StudioAspectRatio = "16:9" | "9:16";

type RGB = [number, number, number];
interface Palette {
  bg: RGB;
  bg2: RGB;
  accent: RGB;
  text: RGB;
  sub: RGB;
  panel: RGB;
}

const PALETTES: Record<StudioTheme, Palette> = {
  adaptive: { bg: [11, 17, 32], bg2: [30, 41, 59], accent: [56, 189, 248], text: [248, 250, 252], sub: [148, 163, 184], panel: [24, 33, 50] },
  sunset: { bg: [28, 11, 36], bg2: [59, 17, 56], accent: [251, 146, 60], text: [255, 247, 237], sub: [254, 215, 170], panel: [45, 16, 48] },
  aurora: { bg: [6, 21, 35], bg2: [15, 43, 60], accent: [45, 212, 191], text: [240, 253, 250], sub: [153, 246, 228], panel: [12, 34, 48] },
  dark: { bg: [11, 17, 32], bg2: [30, 41, 59], accent: [56, 189, 248], text: [248, 250, 252], sub: [148, 163, 184], panel: [24, 33, 50] },
  light: { bg: [241, 245, 249], bg2: [219, 228, 240], accent: [37, 99, 235], text: [15, 23, 42], sub: [71, 85, 105], panel: [255, 255, 255] },
  blue: { bg: [8, 18, 46], bg2: [24, 42, 92], accent: [96, 165, 250], text: [248, 250, 252], sub: [191, 219, 254], panel: [20, 34, 72] },
  emerald: { bg: [4, 26, 20], bg2: [12, 56, 44], accent: [52, 211, 153], text: [236, 253, 245], sub: [167, 243, 208], panel: [10, 44, 35] },
};

/**
 * Samples a screenshot to extract the website's dominant brand accent and dark/light surface
 * so the video backdrop and typing overlay automatically harmonize with the site!
 */
export async function extractAdaptivePalette(imageBuffer: Buffer): Promise<MotionAdaptivePalette> {
  const img = await Jimp.read(imageBuffer);
  const w = img.width;
  const h = img.height;
  const data = img.bitmap.data;
  const stepX = Math.max(1, Math.floor(w / 32));
  const stepY = Math.max(1, Math.floor(h / 32));

  let lumaSum = 0;
  let count = 0;
  let bestSat = -1;
  let accentR = 56;
  let accentG = 189;
  let accentB = 248;

  for (let y = 0; y < h; y += stepY) {
    for (let x = 0; x < w; x += stepX) {
      const idx = (y * w + x) * 4;
      const r = data[idx] ?? 0;
      const g = data[idx + 1] ?? 0;
      const b = data[idx + 2] ?? 0;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      lumaSum += luma;
      count += 1;

      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC === 0 ? 0 : (maxC - minC) / maxC;
      // Pick a vibrant mid-bright brand color (avoid near-black or near-white)
      if (sat > bestSat && maxC > 90 && minC < 210) {
        bestSat = sat;
        accentR = r;
        accentG = g;
        accentB = b;
      }
    }
  }

  const avgLuma = count > 0 ? lumaSum / count : 128;
  const isDarkPage = avgLuma < 115;

  // Build deep harmonized studio mesh from the brand accent
  const toHex = (r: number, g: number, b: number) =>
    `#${[r, g, b].map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, "0")).join("")}`;
  const bgA = toHex(accentR * 0.10 + 8, accentG * 0.10 + 10, accentB * 0.14 + 18);
  const bgB = toHex(accentR * 0.22 + 12, accentG * 0.18 + 16, accentB * 0.28 + 26);
  // Lift accent slightly so it pops cleanly on dark glass & captions
  const popR = Math.round(clamp(accentR * 1.15 + 24, 60, 255));
  const popG = Math.round(clamp(accentG * 1.15 + 24, 60, 255));
  const popB = Math.round(clamp(accentB * 1.15 + 24, 60, 255));

  return {
    bgA,
    bgB,
    orb1: `rgba(${popR},${popG},${popB},0.36)`,
    orb2: `rgba(${Math.round(clamp(popB * 0.8 + 40, 60, 240))},${Math.round(clamp(popR * 0.5 + 40, 60, 220))},${Math.round(clamp(popG * 0.9 + 50, 80, 255))},0.30)`,
    accent: toHex(popR, popG, popB),
    isDarkPage,
  };
}

const hex = (c: RGB) => `0x${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

interface Bitmapish {
  bitmap: { width: number; height: number; data: Buffer };
}

export function ensureMp4Name(raw: string): string {
  const cleaned = raw.trim().replace(/[<>:"/\\|?*]+/g, "_") || "promo-video.mp4";
  return cleaned.toLowerCase().endsWith(".mp4") ? cleaned : `${cleaned}.mp4`;
}

/** Escapes text for an FFmpeg drawtext value wrapped in single quotes (used with expansion=none). */
export function escapeDrawtext(text: string): string {
  return text
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\u2019")
    .replace(/:/g, "\\:")
    .trim();
}

/** Picks a zoom level so the target comfortably fills the frame (bigger zoom for small buttons). */
export function computeAutoZoom(
  targetW: number,
  targetH: number,
  stageW: number,
  stageH: number,
  userZoom?: number,
): number {
  if (typeof userZoom === "number" && Number.isFinite(userZoom)) {
    return clamp(userZoom, 1, 2.6);
  }
  const zx = (stageW * 0.46) / Math.max(1, targetW);
  const zy = (stageH * 0.34) / Math.max(1, targetH);
  return Math.round(clamp(Math.min(zx, zy), 1.2, 2.4) * 100) / 100;
}

export function wrapText(text: string, maxChars: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (next.length <= maxChars || !cur) {
      cur = next;
    } else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = `${kept[maxLines - 1]!.replace(/[.,;:!?]?$/, "")}\u2026`;
    return kept;
  }
  return lines;
}

// ---------- Fonts ----------
const FONT_CANDIDATES = {
  bold: [
    "/usr/share/fonts/noto/NotoSans-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf",
    "C:/Windows/Fonts/segoeuib.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
  ],
  regular: [
    "/usr/share/fonts/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "C:/Windows/Fonts/segoeui.ttf",
    "C:/Windows/Fonts/arial.ttf",
  ],
};
const fontCache = new Map<string, string>();
function fontArg(bold: boolean): string {
  const key = bold ? "bold" : "regular";
  const cached = fontCache.get(key);
  if (cached !== undefined) return cached;
  const found = FONT_CANDIDATES[key].find((p) => existsSync(p));
  const arg = found ? `fontfile='${found.replace(/\\/g, "/").replace(/:/g, "\\:")}':` : "";
  fontCache.set(key, arg);
  return arg;
}

interface DrawTextOpts {
  text: string;
  size: number;
  color: string;
  x: string;
  y: string;
  bold?: boolean;
  alpha?: string;
  enable?: string;
  box?: { color: string; border: number };
}
function drawtext(o: DrawTextOpts): string {
  let f = `drawtext=${fontArg(o.bold ?? true)}expansion=none:text='${escapeDrawtext(o.text)}':fontsize=${Math.round(o.size)}:fontcolor=${o.color}:x='${o.x}':y='${o.y}'`;
  if (o.alpha) f += `:alpha='${o.alpha}'`;
  if (o.box) f += `:box=1:boxcolor=${o.box.color}:boxborderw=${Math.round(o.box.border)}`;
  if (o.enable) f += `:enable='${o.enable}'`;
  return f;
}

/** Smooth fade + slide-up entrance starting at `delay` seconds. */
function entrance(delay: number, y: number, slide: number) {
  const p = `clip((t-${delay.toFixed(2)})/0.45,0,1)`;
  return {
    alpha: p,
    y: `${Math.round(y)}+${slide}*pow(1-${p},2)`,
  };
}

// ---------- Pixel helpers ----------
function paintBackdrop(img: Bitmapish, pal: Palette) {
  const { width: w, height: h, data } = img.bitmap;
  const g1x = w * 0.85;
  const g1y = h * 0.08;
  const g1r = Math.max(w, h) * 0.75;
  const g2x = w * 0.08;
  const g2y = h * 0.95;
  const g2r = Math.max(w, h) * 0.6;
  const cx = w / 2;
  const cy = h / 2;
  const maxD = Math.hypot(cx, cy);
  for (let y = 0; y < h; y += 1) {
    const t = y / h;
    const br = pal.bg[0] + (pal.bg2[0] - pal.bg[0]) * t * 0.85;
    const bgc = pal.bg[1] + (pal.bg2[1] - pal.bg[1]) * t * 0.85;
    const bb = pal.bg[2] + (pal.bg2[2] - pal.bg[2]) * t * 0.85;
    for (let x = 0; x < w; x += 1) {
      const d1 = Math.hypot(x - g1x, y - g1y) / g1r;
      const d2 = Math.hypot(x - g2x, y - g2y) / g2r;
      const glow = (d1 < 1 ? (1 - d1) ** 2 * 0.24 : 0) + (d2 < 1 ? (1 - d2) ** 2 * 0.12 : 0);
      const vign = 1 - 0.2 * (Math.hypot(x - cx, y - cy) / maxD) ** 2;
      const i = (y * w + x) * 4;
      data[i] = (br + (pal.accent[0] - br) * glow) * vign;
      data[i + 1] = (bgc + (pal.accent[1] - bgc) * glow) * vign;
      data[i + 2] = (bb + (pal.accent[2] - bb) * glow) * vign;
      data[i + 3] = 255;
    }
  }
}

function fillRect(img: Bitmapish, x: number, y: number, w: number, h: number, c: RGB, a = 1) {
  const { width, height, data } = img.bitmap;
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.ceil(x + w));
  const y1 = Math.min(height, Math.ceil(y + h));
  for (let yy = y0; yy < y1; yy += 1) {
    let i = (yy * width + x0) * 4;
    for (let xx = x0; xx < x1; xx += 1, i += 4) {
      data[i] = data[i]! * (1 - a) + c[0] * a;
      data[i + 1] = data[i + 1]! * (1 - a) + c[1] * a;
      data[i + 2] = data[i + 2]! * (1 - a) + c[2] * a;
      data[i + 3] = 255;
    }
  }
}

function strokeRect(img: Bitmapish, x: number, y: number, w: number, h: number, t: number, c: RGB, a = 1) {
  fillRect(img, x, y, w, t, c, a);
  fillRect(img, x, y + h - t, w, t, c, a);
  fillRect(img, x, y + t, t, h - 2 * t, c, a);
  fillRect(img, x + w - t, y + t, t, h - 2 * t, c, a);
}

function fillCircle(img: Bitmapish, cx: number, cy: number, r: number, c: RGB) {
  const { width, height, data } = img.bitmap;
  for (let y = Math.max(0, Math.floor(cy - r)); y < Math.min(height, Math.ceil(cy + r)); y += 1) {
    for (let x = Math.max(0, Math.floor(cx - r)); x < Math.min(width, Math.ceil(cx + r)); x += 1) {
      const d = Math.hypot(x - cx, y - cy);
      if (d > r) continue;
      const a = clamp(r - d, 0, 1);
      const i = (y * width + x) * 4;
      data[i] = data[i]! * (1 - a) + c[0] * a;
      data[i + 1] = data[i + 1]! * (1 - a) + c[1] * a;
      data[i + 2] = data[i + 2]! * (1 - a) + c[2] * a;
    }
  }
}

function dimOutside(img: Bitmapish, rx: number, ry: number, rw: number, rh: number, factor: number) {
  const { width, height, data } = img.bitmap;
  for (let y = 0; y < height; y += 1) {
    const insideY = y >= ry && y < ry + rh;
    for (let x = 0; x < width; x += 1) {
      if (insideY && x >= rx && x < rx + rw) continue;
      const i = (y * width + x) * 4;
      data[i] = data[i]! * factor;
      data[i + 1] = data[i + 1]! * factor;
      data[i + 2] = data[i + 2]! * factor;
    }
  }
}

function samplePixel(img: Bitmapish, x: number, y: number): RGB {
  const { width, height, data } = img.bitmap;
  const xi = clamp(Math.round(x), 0, width - 1);
  const yi = clamp(Math.round(y), 0, height - 1);
  const i = (yi * width + xi) * 4;
  return [data[i]!, data[i + 1]!, data[i + 2]!];
}

// ---------- FFmpeg helpers ----------
async function probeDurationSec(filePath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
      { timeout: 10_000 },
    );
    const val = Number.parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

export async function isFfmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync("ffmpeg", ["-version"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function runFfmpeg(args: string[]) {
  try {
    await execFileAsync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...args], {
      timeout: RENDER_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? "";
    throw new Error(`FFmpeg failed: ${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400) || (err as Error).message}`);
  }
}

const VIDEO_ENCODE = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(FPS)];

let activeRenderPromise: Promise<unknown> = Promise.resolve();
function withRenderLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = activeRenderPromise.then(fn, fn);
  activeRenderPromise = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// ---------- Scene renderers ----------
interface FrameCtx {
  W: number;
  H: number;
  portrait: boolean;
  pal: Palette;
  workDir: string;
}

async function renderCardClip(scene: StudioCardScene, dur: number, idx: number, ctx: FrameCtx): Promise<string> {
  const { W, H, portrait, pal, workDir } = ctx;
  const bg = new Jimp({ width: W * S, height: H * S, color: 0x000000ff });
  paintBackdrop(bg as unknown as Bitmapish, pal);
  const bgPath = join(workDir, `card-${idx}.png`);
  await writeFile(bgPath, Buffer.from(await bg.getBuffer(JimpMime.png)));

  const m = Math.min(W, H);
  const fsH = Math.round(m * (portrait ? 0.074 : 0.084));
  const fsS = Math.round(m * (portrait ? 0.036 : 0.038));
  const fsL = Math.round(m * 0.026);
  const fsC = Math.round(m * 0.034);
  const maxW = W * 0.84;
  const hLines = wrapText(scene.headline, Math.max(10, Math.floor(maxW / (fsH * 0.55))), 3);
  const sLines = scene.subtitle ? wrapText(scene.subtitle, Math.max(14, Math.floor(maxW / (fsS * 0.5))), 3) : [];
  const label = scene.label?.trim() || (scene.variant === "outro" ? "" : "");
  const borderL = Math.round(fsL * 0.6);
  const borderC = Math.round(fsC * 0.75);

  const labelH = label ? fsL + borderL * 2 : 0;
  const gapLabel = label ? fsH * 0.55 : 0;
  const barH = label ? 0 : Math.max(4, Math.round(m * 0.008));
  const gapBar = label ? 0 : fsH * 0.6;
  const headLineH = fsH * 1.18;
  const headH = hLines.length * headLineH;
  const gapSub = sLines.length ? fsH * 0.45 : 0;
  const subLineH = fsS * 1.42;
  const subH = sLines.length * subLineH;
  const gapCta = scene.cta ? fsS * 1.4 : 0;
  const ctaH = scene.cta ? fsC + borderC * 2 : 0;
  const total = labelH + gapLabel + barH + gapBar + headH + gapSub + subH + gapCta + ctaH;
  let y = (H - total) / 2;

  const N = Math.max(1, Math.round(dur * FPS));
  const filters: string[] = [
    `zoompan=z='1+0.045*clip(in/${N},0,1)':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${W}x${H}:fps=${FPS}`,
  ];

  if (label) {
    const a = entrance(0.15, y + borderL, 14);
    filters.push(
      drawtext({
        text: label.toUpperCase(),
        size: fsL,
        color: hex(pal.accent),
        x: "(w-text_w)/2",
        y: a.y,
        alpha: a.alpha,
        box: { color: `${hex(pal.accent)}@0.16`, border: borderL },
      }),
    );
    y += labelH + gapLabel;
  } else {
    const barW = Math.round(m * 0.075);
    filters.push(
      `drawbox=x=${Math.round((W - barW) / 2)}:y=${Math.round(y)}:w=${barW}:h=${barH}:color=${hex(pal.accent)}@1:t=fill:enable='gte(t,0.15)'`,
    );
    y += barH + gapBar;
  }

  hLines.forEach((line, i) => {
    const a = entrance(0.3 + i * 0.1, y + i * headLineH, 22);
    filters.push(drawtext({ text: line, size: fsH, color: hex(pal.text), x: "(w-text_w)/2", y: a.y, alpha: a.alpha }));
  });
  y += headH + gapSub;

  sLines.forEach((line, i) => {
    const a = entrance(0.65 + i * 0.08, y + i * subLineH, 16);
    filters.push(
      drawtext({ text: line, size: fsS, color: hex(pal.sub), x: "(w-text_w)/2", y: a.y, alpha: a.alpha, bold: false }),
    );
  });
  y += subH + gapCta;

  if (scene.cta) {
    const a = entrance(0.95, y + borderC, 16);
    filters.push(
      drawtext({
        text: scene.cta,
        size: fsC,
        color: hex(pal.bg),
        x: "(w-text_w)/2",
        y: a.y,
        alpha: a.alpha,
        box: { color: `${hex(pal.accent)}@1`, border: borderC },
      }),
    );
  }
  filters.push("format=yuv420p");

  const out = join(workDir, `clip-${idx}.mp4`);
  await runFfmpeg([
    "-y",
    "-loop",
    "1",
    "-framerate",
    String(FPS),
    "-t",
    dur.toFixed(2),
    "-i",
    bgPath,
    "-vf",
    filters.join(","),
    "-t",
    dur.toFixed(2),
    "-an",
    ...VIDEO_ENCODE,
    out,
  ]);
  return out;
}

interface ScreenTiming {
  zoomStartSec: number;
  zoomRampSec: number;
  typingDurSec: number;
}

function typingDuration(text: string | undefined): number {
  if (!text) return 0;
  return clamp(text.length * 0.065, 0.8, 2.6);
}

async function renderScreenClip(
  scene: StudioScreenScene,
  dur: number,
  idx: number,
  ctx: FrameCtx,
  timing: ScreenTiming,
): Promise<string> {
  const { W, H, portrait, pal, workDir } = ctx;
  const SW = W * S;
  const SH = H * S;

  // 1. Stage backdrop
  const stage = new Jimp({ width: SW, height: SH, color: 0x000000ff });
  const stageBm = stage as unknown as Bitmapish;
  paintBackdrop(stageBm, pal);

  // 2. Layout area for the browser window (leave room at bottom for captions)
  const padX = Math.round(SW * (portrait ? 0.05 : 0.065));
  const padTop = Math.round(SH * (portrait ? 0.06 : 0.07));
  const padBottom = Math.round(SH * (portrait ? 0.17 : 0.16));
  const areaW = SW - padX * 2;
  const areaH0 = SH - padTop - padBottom;
  const barH = Math.max(28, Math.round(Math.min(areaW, areaH0) * 0.045));
  const areaH = areaH0 - barH;
  const areaAspect = areaW / areaH;

  // 3. Focus-crop the screenshot around the target when the frame shape differs (e.g. 9:16 reels)
  const shot = await Jimp.fromBuffer(scene.imageBuffer);
  const shotW = shot.width;
  const shotH = shot.height;
  const rect = scene.targetRect && scene.targetRect.width > 0 && scene.targetRect.height > 0 ? scene.targetRect : null;
  const tcx = rect ? (rect.x + rect.width / 2) * shotW : shotW / 2;
  const tcy = rect ? (rect.y + rect.height / 2) * shotH : shotH / 2;
  const shotAspect = shotW / shotH;
  let cropX = 0;
  let cropY = 0;
  let cropW = shotW;
  let cropH = shotH;
  if (shotAspect > areaAspect * 1.2) {
    cropW = Math.min(shotW, Math.round(shotH * areaAspect * 1.12));
    cropX = Math.round(clamp(tcx - cropW / 2, 0, shotW - cropW));
  } else if (shotAspect < areaAspect / 1.2) {
    cropH = Math.min(shotH, Math.round((shotW / areaAspect) * 1.12));
    cropY = Math.round(clamp(tcy - cropH / 2, 0, shotH - cropH));
  }
  if (cropW !== shotW || cropH !== shotH) {
    shot.crop({ x: cropX, y: cropY, w: cropW, h: cropH });
  }
  const scale = Math.min(areaW / cropW, areaH / cropH);
  const drawW = Math.max(16, Math.round(cropW * scale));
  const drawH = Math.max(16, Math.round(cropH * scale));
  shot.resize({ w: drawW, h: drawH });
  const drawX = Math.round((SW - drawW) / 2);
  const drawY = Math.round(padTop + barH + (areaH - drawH) / 2);
  const winY = drawY - barH;

  // 4. Soft drop shadow + browser window chrome
  for (let k = 6; k >= 1; k -= 1) {
    const spread = k * 5 * S;
    fillRect(stageBm, drawX - spread, winY - spread + 10 * S, drawW + spread * 2, drawH + barH + spread * 2, [0, 0, 0], 0.035);
  }
  fillRect(stageBm, drawX, winY, drawW, barH, pal.panel, 1);
  const dotR = Math.max(4, barH * 0.17);
  const dotColors: RGB[] = [
    [255, 95, 86],
    [255, 189, 46],
    [39, 201, 63],
  ];
  dotColors.forEach((c, i) => fillCircle(stageBm, drawX + barH * 0.6 + i * dotR * 3.1, winY + barH / 2, dotR, c));
  fillRect(stageBm, drawX + barH * 2.7, winY + barH * 0.26, Math.min(drawW * 0.5, drawW - barH * 3.5), barH * 0.48, pal.bg, 0.55);
  stage.composite(shot, drawX, drawY);
  strokeRect(stageBm, drawX - S, winY - S, drawW + 2 * S, drawH + barH + 2 * S, S, pal.accent, 0.35);

  // 5. Target position in stage coordinates
  let target: { x: number; y: number; w: number; h: number } | null = null;
  if (rect) {
    const tx = drawX + (rect.x * shotW - cropX) * scale;
    const ty = drawY + (rect.y * shotH - cropY) * scale;
    const tw = rect.width * shotW * scale;
    const th = rect.height * shotH * scale;
    if (tx + tw > drawX && ty + th > drawY && tx < drawX + drawW && ty < drawY + drawH) {
      const x0 = Math.max(drawX, tx);
      const y0 = Math.max(drawY, ty);
      target = {
        x: x0,
        y: y0,
        w: Math.min(drawX + drawW, tx + tw) - x0,
        h: Math.min(drawY + drawH, ty + th) - y0,
      };
    }
  }

  const stagePath = join(workDir, `stage-${idx}.png`);
  await writeFile(stagePath, Buffer.from(await stage.getBuffer(JimpMime.png)));

  // 6. Spotlight version (dims everything except target + glowing ring), faded in after the zoom lands
  let spotPath: string | null = null;
  const highlight = scene.highlight !== false;
  if (target && highlight) {
    const spot = stage.clone();
    const spotBm = spot as unknown as Bitmapish;
    const pad = 8 * S;
    const r = { x: target.x - pad, y: target.y - pad, w: target.w + pad * 2, h: target.h + pad * 2 };
    dimOutside(spotBm, r.x, r.y, r.w, r.h, 0.42);
    strokeRect(spotBm, r.x, r.y, r.w, r.h, 3 * S, pal.accent, 1);
    strokeRect(spotBm, r.x - 4 * S, r.y - 4 * S, r.w + 8 * S, r.h + 8 * S, S, [255, 255, 255], 0.7);
    spotPath = join(workDir, `spot-${idx}.png`);
    await writeFile(spotPath, Buffer.from(await spot.getBuffer(JimpMime.png)));
  }

  // 7. Camera move: ease from full view into the target, keeping it slightly above center (room for caption)
  const N = Math.max(1, Math.round(dur * FPS));
  const sf = Math.round(timing.zoomStartSec * FPS);
  const rf = Math.max(1, Math.round(timing.zoomRampSec * FPS));
  const P = `clip((in-${sf})/${rf},0,1)`;
  const E = `(${P}*${P}*(3-2*${P}))`;
  const cx0 = SW / 2;
  const cy0 = SH / 2;
  let zExpr: string;
  let cxExpr: string;
  let cyExpr: string;
  if (target) {
    const zEnd = computeAutoZoom(target.w, target.h, SW, SH, scene.zoom);
    const fx = target.x + target.w / 2;
    const fy = target.y + target.h / 2 + (SH * 0.06) / zEnd;
    zExpr = `1+${(zEnd - 1).toFixed(3)}*${E}+0.025*clip((in-${sf + rf})/${N},0,1)`;
    cxExpr = `${cx0.toFixed(1)}+(${fx.toFixed(1)}-${cx0.toFixed(1)})*${E}`;
    cyExpr = `${cy0.toFixed(1)}+(${fy.toFixed(1)}-${cy0.toFixed(1)})*${E}`;
  } else {
    zExpr = `1+0.06*clip(in/${N},0,1)`;
    cxExpr = cx0.toFixed(1);
    cyExpr = cy0.toFixed(1);
  }
  const zoompan = `zoompan=z='${zExpr}':x='clip(${cxExpr}-iw/zoom/2,0,iw-iw/zoom)':y='clip(${cyExpr}-ih/zoom/2,0,ih-ih/zoom)':d=1:s=${W}x${H}:fps=${FPS}`;

  // 8. Typing animation drawn on the stage (so it zooms with the camera)
  const typingFilters: string[] = [];
  const typed = scene.typedText?.trim();
  if (typed && target && target.h >= 10 * S) {
    const fieldBg = samplePixel(stageBm, target.x + Math.min(6 * S, target.w * 0.08), target.y + target.h / 2);
    const lum = 0.2126 * fieldBg[0] + 0.7152 * fieldBg[1] + 0.0722 * fieldBg[2];
    const textColor = lum > 140 ? "0x111827" : "0xf8fafc";
    const fsT = Math.round(clamp(target.h * 0.5, 12 * S, 30 * S));
    const padL = Math.max(6 * S, Math.round(target.h * 0.3));
    const tx = Math.round(target.x + padL);
    const ty = Math.round(target.y + (target.h - fsT) / 2);
    const maxChars = Math.max(4, Math.floor((target.w - padL * 2) / (fsT * 0.56)));
    const t0 = timing.zoomStartSec + timing.zoomRampSec + 0.2;
    const tDur = timing.typingDurSec;
    typingFilters.push(
      `drawbox=x=${Math.round(target.x + 2 * S)}:y=${Math.round(target.y + 2 * S)}:w=${Math.max(2, Math.round(target.w - 4 * S))}:h=${Math.max(2, Math.round(target.h - 4 * S))}:color=${hex(fieldBg)}@1:t=fill:enable='gte(t,${t0.toFixed(2)})'`,
    );
    const steps = Math.min(typed.length, 26);
    const stepDur = tDur / steps;
    for (let k = 1; k <= steps; k += 1) {
      const prefix = typed.slice(0, Math.ceil((typed.length * k) / steps));
      const shown = prefix.length > maxChars ? prefix.slice(-maxChars) : prefix;
      const s0 = t0 + (k - 1) * stepDur;
      const enable = k === steps ? `gte(t,${s0.toFixed(2)})` : `between(t,${s0.toFixed(2)},${(s0 + stepDur).toFixed(3)})`;
      typingFilters.push(
        drawtext({
          text: k === steps ? shown : `${shown}|`,
          size: fsT,
          color: textColor,
          x: String(tx),
          y: String(ty),
          bold: false,
          enable,
        }),
      );
    }
  }

  // 9. Caption lower-third (fixed on screen, sized to the frame)
  const captionFilters: string[] = [];
  if (scene.caption?.trim()) {
    const m = Math.min(W, H);
    const fsC = Math.round(m * (portrait ? 0.044 : 0.04));
    const lines = wrapText(scene.caption.trim(), Math.max(12, Math.floor((W * 0.84) / (fsC * 0.55))), 2);
    const border = Math.round(fsC * 0.5);
    const lineH = fsC + border * 2 + Math.round(fsC * 0.2);
    const bottom = Math.round(H * (portrait ? 0.06 : 0.045));
    lines.forEach((line, i) => {
      const yTop = H - bottom - (lines.length - i) * lineH + border;
      const a = entrance(0.25 + i * 0.08, yTop, 14);
      captionFilters.push(
        drawtext({
          text: line,
          size: fsC,
          color: hex(pal.text),
          x: "(w-text_w)/2",
          y: a.y,
          alpha: a.alpha,
          box: { color: `${hex(pal.panel)}@0.92`, border },
        }),
      );
    });
  }

  // 10. Assemble filter graph
  const graph: string[] = [];
  graph.push("[0:v]format=rgba[base]");
  if (spotPath) {
    const spotStart = Math.max(0, timing.zoomStartSec + timing.zoomRampSec - 0.2);
    graph.push(`[1:v]format=rgba,fade=t=in:st=${spotStart.toFixed(2)}:d=0.4:alpha=1[spot]`);
    graph.push("[base][spot]overlay=0:0:format=auto[st]");
  } else {
    graph.push("[base]null[st]");
  }
  graph.push(typingFilters.length ? `[st]${typingFilters.join(",")}[st2]` : "[st]null[st2]");
  graph.push(`[st2]${[zoompan, ...captionFilters, "format=yuv420p"].join(",")}[v]`);

  const inputs = ["-loop", "1", "-framerate", String(FPS), "-t", dur.toFixed(2), "-i", stagePath];
  if (spotPath) inputs.push("-loop", "1", "-framerate", String(FPS), "-t", dur.toFixed(2), "-i", spotPath);

  const out = join(workDir, `clip-${idx}.mp4`);
  await runFfmpeg([
    "-y",
    ...inputs,
    "-filter_complex",
    graph.join(";"),
    "-map",
    "[v]",
    "-t",
    dur.toFixed(2),
    "-an",
    ...VIDEO_ENCODE,
    out,
  ]);
  return out;
}

function defaultTransition(prev: StudioScene, cur: StudioScene): StudioTransition {
  if (prev.kind === "card" || cur.kind === "card") return "fadeblack";
  return "smoothleft";
}

function transitionDuration(t: StudioTransition): number {
  return t === "fadeblack" || t === "fadewhite" ? 0.6 : 0.5;
}

export async function renderStudioVideo(params: {
  scenes: StudioScene[];
  aspectRatio: StudioAspectRatio;
  theme: StudioTheme;
  voiceover: boolean;
  musicPreset?: StudioMusicPreset;
  brand?: MotionBrandKit;
  backgroundImageDataUrl?: string;
  ttsSettings: StudioSettingsResolved;
  onProgress?: (stage: string, percent: number) => void;
}): Promise<{
  mp4Buffer: Buffer;
  durationSec: number;
  sceneCount: number;
  width: number;
  height: number;
  ttsNotes: string[];
}> {
  const { aspectRatio, theme, voiceover, ttsSettings, onProgress } = params;
  const musicPreset = params.musicPreset ?? ttsSettings.musicPreset ?? "off";
  const emitProgress = (stage: string, pct: number) => {
    try {
      onProgress?.(stage, Math.max(0, Math.min(100, Math.round(pct))));
    } catch {
      // ignore listener errors
    }
  };
  if (params.scenes.length === 0) {
    throw new Error("Add at least one scene before rendering a video.");
  }
  if (params.scenes.length > MAX_STUDIO_SCENES) {
    throw new Error(`Maximum ${MAX_STUDIO_SCENES} scenes allowed per video.`);
  }

  return withRenderLock(async () => {
    if (!(await isFfmpegAvailable())) {
      throw new Error("FFmpeg is not installed on this server. Rebuild the server container to enable Ads Studio.");
    }

    const W = aspectRatio === "9:16" ? 720 : 1280;
    const H = aspectRatio === "9:16" ? 1280 : 720;
    const ctxBase = { W, H, portrait: H > W, pal: PALETTES[theme] };
    const workDir = await mkdtemp(join(tmpdir(), "pba-studio-"));
    const ttsNotes: string[] = [];

    try {
      const scenes = params.scenes;

      // 1. Synthesize narration first so each scene is timed to fit its own voiceover
      emitProgress("Synthesizing voiceover...", 8);
      const narration: Array<{ path: string; dur: number } | null> = [];
      for (let i = 0; i < scenes.length; i += 1) {
        const text = scenes[i]!.narration?.trim();
        if (!voiceover || !text) {
          narration.push(null);
          continue;
        }
        try {
          const synth = await synthesizeNarrationMp3({ text, settings: ttsSettings });
          const p = join(workDir, `voice-${i}.mp3`);
          await writeFile(p, synth.buffer);
          const d = await probeDurationSec(p);
          narration.push(d > 0 ? { path: p, dur: d } : null);
          if (synth.fallbackNote && !ttsNotes.includes(synth.fallbackNote)) ttsNotes.push(synth.fallbackNote);
        } catch (err) {
          narration.push(null);
          ttsNotes.push(`Scene ${i + 1} voiceover skipped: ${err instanceof Error ? err.message : "TTS error"}`);
        }
      }

      // 2. Plan transitions, durations and absolute start times on the final timeline
      const transitions: Array<{ type: StudioTransition; dur: number } | null> = scenes.map((s, i) => {
        if (i === 0) return null;
        const type = s.transition ?? defaultTransition(scenes[i - 1]!, s);
        return { type, dur: transitionDuration(type) };
      });

      const timings: ScreenTiming[] = [];
      const durations: number[] = [];
      for (let i = 0; i < scenes.length; i += 1) {
        const s = scenes[i]!;
        const fIn = transitions[i]?.dur ?? 0;
        const fOut = transitions[i + 1]?.dur ?? 0;
        const leadIn = i === 0 ? 0.35 : fIn + 0.15;
        const audioNeed = narration[i] ? leadIn + narration[i]!.dur + fOut + 0.45 : 0;
        let visualNeed: number;
        let timing: ScreenTiming = { zoomStartSec: 0, zoomRampSec: 0, typingDurSec: 0 };
        if (s.kind === "card") {
          visualNeed = (s.durationSec ?? 3.4) + fOut * 0.5;
        } else {
          const typingDur = typingDuration(s.typedText);
          timing = { zoomStartSec: Math.max(0.3, fIn), zoomRampSec: 1.05, typingDurSec: typingDur };
          visualNeed =
            Math.max(s.durationSec ?? 4.2, timing.zoomStartSec + timing.zoomRampSec + 0.2 + typingDur + 1.1) + fOut * 0.5;
        }
        timings.push(timing);
        durations.push(Math.round(clamp(Math.max(visualNeed, audioNeed), 2.4, 20) * 100) / 100);
      }

      const starts: number[] = [];
      let kept = 0;
      for (let i = 0; i < scenes.length; i += 1) {
        const start = i === 0 ? 0 : starts[i - 1]! + durations[i - 1]! - transitions[i]!.dur;
        if (start + durations[i]! > MAX_STUDIO_DURATION_SEC && i > 0) break;
        starts.push(start);
        kept += 1;
      }
      const total = starts[kept - 1]! + durations[kept - 1]!;

      // 3. Render video track — prefer HTML5/Canvas Motion Engine (Chromium) for Screen-Studio quality,
      //    with seamless automatic fallback to the FFmpeg renderer if Chromium is unavailable.
      const videoPath = join(workDir, "video.mp4");
      let usedMotionEngine = false;

      if (findChromiumBinary()) {
        try {
          emitProgress("Preparing motion graphics...", 20);
          const motionScenes: MotionTimelineScene[] = [];
          let prevTargetRect: NormalizedRect | null = null;
          for (let i = 0; i < kept; i += 1) {
            const s = scenes[i]!;
            const trName = transitions[i]?.type ?? "smoothleft";
            const voiceOffset = i === 0 ? 0.35 : (transitions[i]?.dur ?? 0.42) + 0.15;
            const voiceDur = narration[i]?.dur;
            if (s.kind === "card") {
              prevTargetRect = null;
              motionScenes.push({
                id: s.id,
                kind: "card",
                startSec: starts[i]!,
                durationSec: durations[i]!,
                transition: trName,
                variant: s.variant,
                label: s.label,
                headline: s.headline,
                subtitle: s.subtitle,
                cta: s.cta,
                narration: s.narration,
                voiceStartOffsetSec: voiceDur ? voiceOffset : undefined,
                voiceDurSec: voiceDur,
                confetti: s.confetti,
              });
            } else {
              const decoded = await Jimp.read(s.imageBuffer);
              const imgDataUrl = `data:image/png;base64,${s.imageBuffer.toString("base64")}`;
              motionScenes.push({
                id: s.id,
                kind: "screen",
                startSec: starts[i]!,
                durationSec: durations[i]!,
                transition: trName,
                imageDataUrl: imgDataUrl,
                imageWidth: decoded.width,
                imageHeight: decoded.height,
                urlLabel: s.urlLabel,
                caption: s.caption,
                narration: s.narration,
                voiceStartOffsetSec: voiceDur ? voiceOffset : undefined,
                voiceDurSec: voiceDur,
                targetRect: s.targetRect,
                prevTargetRect,
                action: s.action ?? (s.typedText ? "type" : s.fullPage ? "scroll" : s.targetRect ? "click" : "highlight"),
                typedText: s.typedText,
                zoom: s.zoom,
                highlight: s.highlight,
                confetti: s.confetti,
                fullPage: s.fullPage,
              });
              prevTargetRect = s.targetRect ?? null;
            }
          }

          const firstScreen = scenes.slice(0, kept).find((s): s is StudioScreenScene => s.kind === "screen");
          const adaptivePalette = firstScreen
            ? await extractAdaptivePalette(firstScreen.imageBuffer).catch(() => undefined)
            : undefined;

          await renderMotionVideoWithChromium({
            payload: {
              width: W,
              height: H,
              fps: FPS,
              aspectRatio,
              theme,
              totalDurationSec: total,
              brand: params.brand,
              adaptivePalette,
              backgroundImageDataUrl: params.backgroundImageDataUrl,
              scenes: motionScenes,
            },
            workDir,
            outVideoPath: videoPath,
            onProgress: (pct, frame, totalFrames) => {
              emitProgress(`Rendering motion frames (${frame}/${totalFrames})...`, 22 + pct * 0.62);
            },
          });
          usedMotionEngine = true;
        } catch (err) {
          ttsNotes.push(
            `Motion Engine fallback (${err instanceof Error ? err.message.slice(0, 90) : "Chromium error"}); rendered with FFmpeg.`,
          );
        }
      }

      if (!usedMotionEngine) {
        const clipPaths: string[] = [];
        for (let i = 0; i < kept; i += 1) {
          const s = scenes[i]!;
          const ctx: FrameCtx = { ...ctxBase, workDir };
          clipPaths.push(
            s.kind === "card"
              ? await renderCardClip(s, durations[i]!, i, ctx)
              : await renderScreenClip(s, durations[i]!, i, ctx, timings[i]!),
          );
        }

        if (clipPaths.length === 1) {
          await runFfmpeg(["-y", "-i", clipPaths[0]!, "-c", "copy", videoPath]);
        } else {
          const inputs = clipPaths.flatMap((p) => ["-i", p]);
          const graph: string[] = clipPaths.map(
            (_, i) => `[${i}:v]settb=AVTB,setpts=PTS-STARTPTS,fps=${FPS},format=yuv420p[s${i}]`,
          );
          let prev = "[s0]";
          for (let i = 1; i < clipPaths.length; i += 1) {
            const tr = transitions[i]!;
            const out = i === clipPaths.length - 1 ? "[vout]" : `[x${i}]`;
            graph.push(`${prev}[s${i}]xfade=transition=${tr.type}:duration=${tr.dur}:offset=${starts[i]!.toFixed(3)}${out}`);
            prev = out;
          }
          await runFfmpeg(["-y", ...inputs, "-filter_complex", graph.join(";"), "-map", "[vout]", "-an", ...VIDEO_ENCODE, videoPath]);
        }
      }

      // 5. Mix per-scene voiceover + subtle synthesized UI SFX + optional auto-ducked background music
      emitProgress("Mixing voiceover, SFX & music...", 88);
      const finalPath = join(workDir, "final.mp4");
      const audioCues: Array<{ path: string; startSec: number; volume: number }> = [];
      let hasVoiceTracks = false;

      for (let i = 0; i < kept; i += 1) {
        const n = narration[i];
        if (n) {
          hasVoiceTracks = true;
          audioCues.push({
            path: n.path,
            startSec: starts[i]! + (i === 0 ? 0.35 : (transitions[i]?.dur ?? 0.42) + 0.15),
            volume: 1.0,
          });
        }
      }

      // Add subtle tactile UI SFX cues so interactions & transitions feel alive
      const sfxFiles = await writeStudioSfxFiles(workDir);
      for (let i = 0; i < kept; i += 1) {
        const s = scenes[i]!;
        if (i > 0) {
          audioCues.push({ path: sfxFiles.whooshPath, startSec: Math.max(0, starts[i]! - 0.05), volume: 0.32 });
        }
        if (s.kind === "screen" && s.targetRect && s.action !== "scroll") {
          audioCues.push({ path: sfxFiles.clickPath, startSec: starts[i]! + 0.92, volume: 0.55 });
        }
        if (s.confetti || (s.kind === "screen" && s.action === "confetti") || (s.kind === "card" && s.variant === "outro")) {
          audioCues.push({ path: sfxFiles.chimePath, startSec: starts[i]! + 0.45, volume: 0.42 });
        }
      }

      // Optional procedural background music bed (auto-ducked softly when voiceover is active)
      if (musicPreset === "upbeat" || musicPreset === "chill") {
        const musicPath = join(workDir, "bg_music.wav");
        await writeFile(musicPath, synthMusicBedWav(musicPreset, total + 0.5));
        audioCues.push({
          path: musicPath,
          startSec: 0,
          volume: hasVoiceTracks ? 0.16 : 0.36,
        });
      }

      if (audioCues.length === 0) {
        await runFfmpeg([
          "-y",
          "-i",
          videoPath,
          "-f",
          "lavfi",
          "-t",
          total.toFixed(2),
          "-i",
          "anullsrc=r=44100:cl=stereo",
          "-map",
          "0:v",
          "-map",
          "1:a",
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-b:a",
          "128k",
          "-t",
          total.toFixed(2),
          "-movflags",
          "+faststart",
          finalPath,
        ]);
      } else {
        const inputs = audioCues.flatMap((c) => ["-i", c.path]);
        const graph: string[] = audioCues.map((c, k) => {
          const ms = Math.round(c.startSec * 1000);
          return `[${k + 1}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${c.volume.toFixed(2)},adelay=${ms}|${ms}[a${k}]`;
        });
        const labels = audioCues.map((_, k) => `[a${k}]`).join("");
        graph.push(
          audioCues.length === 1
            ? `[a0]apad[aout]`
            : `${labels}amix=inputs=${audioCues.length}:duration=longest:dropout_transition=0:normalize=0,apad[aout]`,
        );
        await runFfmpeg([
          "-y",
          "-i",
          videoPath,
          ...inputs,
          "-filter_complex",
          graph.join(";"),
          "-map",
          "0:v",
          "-map",
          "[aout]",
          "-c:v",
          "copy",
          "-c:a",
          "aac",
          "-b:a",
          "160k",
          "-t",
          total.toFixed(2),
          "-movflags",
          "+faststart",
          finalPath,
        ]);
      }

      emitProgress("Finalizing MP4...", 98);
      const mp4Buffer = await readFile(finalPath);
      emitProgress("Done", 100);
      return {
        mp4Buffer,
        durationSec: Math.round(total * 10) / 10,
        sceneCount: kept,
        width: W,
        height: H,
        ttsNotes,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
