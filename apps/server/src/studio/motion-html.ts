import type { NormalizedRect, StudioAspectRatio, StudioTheme } from "./render.js";

export type StudioAction = "click" | "type" | "scroll" | "highlight" | "confetti";

export interface MotionTimelineScene {
  id: string;
  kind: "card" | "screen";
  startSec: number;
  durationSec: number;
  transition: string;
  // Card props
  variant?: "intro" | "step" | "outro";
  label?: string;
  headline?: string;
  subtitle?: string;
  cta?: string;
  // Screen props
  imageDataUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
  urlLabel?: string;
  caption?: string;
  narration?: string;
  /** Exact local offset & duration of this scene's voiceover MP3 for beat-accurate kinetic captions */
  voiceStartOffsetSec?: number;
  voiceDurSec?: number;
  targetRect?: NormalizedRect | null;
  /** Previous scene's target position so the demo cursor glides continuously from element to element */
  prevTargetRect?: NormalizedRect | null;
  action?: StudioAction;
  typedText?: string;
  zoom?: number;
  highlight?: boolean;
  confetti?: boolean;
  fullPage?: boolean;
}

export interface MotionBrandKit {
  brandName?: string;
  brandHandle?: string;
  brandLogoDataUrl?: string;
}

export interface MotionAdaptivePalette {
  bgA: string;
  bgB: string;
  orb1: string;
  orb2: string;
  accent: string;
  isDarkPage: boolean;
}

export interface MotionProjectPayload {
  width: number;
  height: number;
  fps: number;
  aspectRatio: StudioAspectRatio;
  theme: StudioTheme;
  totalDurationSec: number;
  brand?: MotionBrandKit;
  adaptivePalette?: MotionAdaptivePalette;
  backgroundImageDataUrl?: string;
  scenes: MotionTimelineScene[];
}

/**
 * Generates a self-contained, deterministic HTML5/CSS/Canvas motion-graphics page.
 * Headless Chromium calls `window.__renderAt(timeSec)` for every frame, guaranteeing
 * silky 30fps spring animations, animated cursor + click ripple, close-up zoom,
 * smooth page scrolling, confetti bursts, device frames, and kinetic captions.
 */
export function buildMotionPlayerHtml(payload: MotionProjectPayload): string {
  const safeJson = JSON.stringify(payload).replace(/<\/script/gi, "<\\/script");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${payload.width}px;
    height: ${payload.height}px;
    overflow: hidden;
    background: #060913;
    font-family: "Inter", "Segoe UI", "Noto Sans", system-ui, -apple-system, sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  #stage {
    position: relative;
    width: ${payload.width}px;
    height: ${payload.height}px;
    overflow: hidden;
  }
  canvas#bg-canvas, canvas#fx-canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
  }
  #bg-canvas { z-index: 1; }
  #scene-layer {
    position: absolute;
    inset: 0;
    z-index: 2;
    perspective: 1400px;
  }
  #caption-layer {
    position: absolute;
    left: 0;
    right: 0;
    z-index: 4;
    display: flex;
    justify-content: center;
    pointer-events: none;
  }
  #fx-canvas { z-index: 5; }

  .scene-node {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    will-change: transform, opacity, filter;
  }

  /* ---- Title Cards ---- */
  .card-wrap {
    width: 84%;
    max-width: 980px;
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 20px;
  }
  .card-badge {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 20px;
    border-radius: 999px;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    border: 1px solid rgba(255,255,255,0.22);
  }
  .card-headline {
    font-weight: 800;
    line-height: 1.08;
    letter-spacing: -0.03em;
    text-wrap: balance;
  }
  .card-subtitle {
    font-weight: 500;
    line-height: 1.4;
    max-width: 780px;
    opacity: 0.88;
  }
  .card-cta {
    margin-top: 8px;
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 15px 34px;
    border-radius: 999px;
    font-weight: 700;
    font-size: 20px;
    letter-spacing: -0.01em;
    box-shadow: 0 18px 44px rgba(0,0,0,0.38);
  }

  /* ---- Device Frames ---- */
  .device-shell {
    position: relative;
    border-radius: 22px;
    overflow: hidden;
    box-shadow:
      0 32px 90px rgba(0, 0, 0, 0.55),
      0 0 0 1px rgba(255, 255, 255, 0.14);
    background: #0f172a;
    transform-origin: center center;
  }
  .device-shell.phone {
    border-radius: 52px;
    padding: 12px;
    background: linear-gradient(145deg, #273142 0%, #0f141e 50%, #1d2636 100%);
    box-shadow:
      0 40px 100px rgba(0, 0, 0, 0.65),
      inset 0 0 0 2px rgba(255, 255, 255, 0.18),
      0 0 0 1px rgba(255, 255, 255, 0.12);
  }
  .phone-screen-clip {
    position: relative;
    width: 100%;
    height: 100%;
    border-radius: 40px;
    overflow: hidden;
    background: #0b1120;
  }
  .phone-island {
    position: absolute;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    width: 106px;
    height: 28px;
    border-radius: 999px;
    background: #05070c;
    z-index: 20;
    box-shadow: 0 2px 8px rgba(0,0,0,0.45);
  }
  .phone-home-bar {
    position: absolute;
    bottom: 9px;
    left: 50%;
    transform: translateX(-50%);
    width: 124px;
    height: 5px;
    border-radius: 999px;
    background: rgba(255,255,255,0.5);
    z-index: 20;
  }

  .browser-bar {
    height: 38px;
    display: flex;
    align-items: center;
    padding: 0 16px;
    gap: 8px;
    background: linear-gradient(180deg, rgba(30,41,59,0.96), rgba(15,23,42,0.96));
    border-bottom: 1px solid rgba(255,255,255,0.08);
  }
  .browser-bar.light {
    background: linear-gradient(180deg, #f8fafc, #e2e8f0);
    border-bottom: 1px solid rgba(15,23,42,0.08);
  }
  .dot { width: 11px; height: 11px; border-radius: 50%; }
  .dot.r { background: #ff5f57; }
  .dot.y { background: #febc2e; }
  .dot.g { background: #28c840; }
  .url-pill {
    margin-left: 14px;
    flex: 1;
    max-width: 420px;
    height: 22px;
    border-radius: 7px;
    background: rgba(255,255,255,0.08);
    color: rgba(255,255,255,0.72);
    font-size: 11px;
    font-weight: 500;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0 12px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .browser-bar.light .url-pill {
    background: rgba(15,23,42,0.07);
    color: #334155;
  }

  .viewport-clip {
    position: relative;
    overflow: hidden;
    background: #0b1120;
  }
  .camera-plane {
    position: absolute;
    inset: 0;
    transform-origin: 0 0;
    will-change: transform;
  }
  .page-img {
    position: absolute;
    top: 0;
    left: 0;
    display: block;
    user-select: none;
    pointer-events: none;
  }

  /* ---- Target Spotlight & Typing Box ---- */
  .target-ring {
    position: absolute;
    border-radius: 10px;
    pointer-events: none;
    z-index: 8;
  }
  .typing-overlay {
    position: absolute;
    z-index: 10;
    display: flex;
    align-items: center;
    padding: 0 12px;
    border-radius: 8px;
    font-weight: 600;
    box-shadow: 0 10px 26px rgba(0, 0, 0, 0.28);
    white-space: nowrap;
    overflow: hidden;
  }
  .typing-caret {
    display: inline-block;
    width: 2px;
    height: 1.1em;
    margin-left: 2px;
    border-radius: 2px;
  }

  /* ---- Ambient Screen Glow & Progress Bar ---- */
  .device-glow {
    position: absolute;
    inset: -24px;
    border-radius: 48px;
    pointer-events: none;
    z-index: -1;
    opacity: 0.48;
  }
  #progress-track {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 4px;
    background: rgba(255, 255, 255, 0.14);
    z-index: 9;
  }
  #progress-fill {
    height: 100%;
    width: 0%;
    border-radius: 0 4px 4px 0;
  }

  /* ---- Custom Wallpaper Layer ---- */
  #bg-wallpaper {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    z-index: 1;
    display: none;
  }
  #bg-vignette {
    position: absolute;
    inset: 0;
    z-index: 1;
    pointer-events: none;
    display: none;
    background: radial-gradient(circle at center, rgba(6,10,20,0.18) 0%, rgba(6,10,20,0.62) 100%);
  }

  /* ---- Demo Cursor & Click Ripple ---- */
  .demo-cursor {
    position: absolute;
    top: 0;
    left: 0;
    width: 34px;
    height: 34px;
    z-index: 15;
    pointer-events: none;
    filter: drop-shadow(0 6px 10px rgba(0, 0, 0, 0.45));
    transform-origin: 4px 3px;
  }
  .click-ripple {
    position: absolute;
    border-radius: 50%;
    pointer-events: none;
    z-index: 14;
    transform: translate(-50%, -50%);
  }

  /* ---- Celebration Badge ---- */
  .success-toast {
    position: absolute;
    top: 24px;
    right: 24px;
    z-index: 16;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 20px;
    border-radius: 16px;
    background: rgba(16, 185, 129, 0.96);
    color: #ffffff;
    font-weight: 700;
    font-size: 16px;
    box-shadow: 0 12px 28px rgba(16, 185, 129, 0.38);
  }

  /* ---- Brand Watermark & Logo ---- */
  #brand-watermark {
    position: absolute;
    top: 22px;
    left: 24px;
    z-index: 6;
    display: none;
    align-items: center;
    gap: 10px;
    padding: 7px 14px;
    border-radius: 999px;
    background: rgba(9, 13, 24, 0.84);
    border: 1px solid rgba(255, 255, 255, 0.18);
    color: #f8fafc;
    font-size: 14px;
    font-weight: 700;
    letter-spacing: -0.01em;
    box-shadow: 0 8px 20px rgba(0, 0, 0, 0.28);
  }
  #brand-watermark img {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    object-fit: cover;
  }
  .card-logo {
    width: 68px;
    height: 68px;
    border-radius: 18px;
    object-fit: cover;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.22);
  }

  /* ---- Floating CapCut / TikTok Kinetic Captions ---- */
  .caption-pill {
    max-width: 88%;
    padding: 8px 18px;
    border-radius: 16px;
    color: #ffffff;
    font-weight: 800;
    text-align: center;
    line-height: 1.32;
    letter-spacing: -0.015em;
    text-shadow:
      0 2px 10px rgba(0, 0, 0, 0.85),
      0 1px 2px rgba(0, 0, 0, 0.95);
  }
  .caption-word {
    display: inline-block;
    padding: 2px 6px;
    margin: 0 1px;
    border-radius: 8px;
    transition: none;
  }
</style>
</head>
<body>
<div id="stage">
  <canvas id="bg-canvas" width="${payload.width}" height="${payload.height}"></canvas>
  <img id="bg-wallpaper" alt="" />
  <div id="bg-vignette"></div>
  <div id="scene-layer"></div>
  <div id="brand-watermark"></div>
  <div id="caption-layer"></div>
  <div id="progress-track"><div id="progress-fill"></div></div>
  <canvas id="fx-canvas" width="${payload.width}" height="${payload.height}"></canvas>
</div>

<script>
const PROJECT = ${safeJson};
const W = PROJECT.width;
const H = PROJECT.height;
const IS_PORTRAIT = PROJECT.aspectRatio === "9:16";

const THEMES = {
  dark: {
    bgA: "#070b16", bgB: "#111c36", orb1: "rgba(56,189,248,0.34)", orb2: "rgba(139,92,246,0.30)",
    accent: "#38bdf8", accentSoft: "rgba(56,189,248,0.22)", text: "#f8fafc", sub: "#cbd5e1",
    ctaBg: "linear-gradient(135deg,#38bdf8,#6366f1)", ctaText: "#ffffff", lightBar: false
  },
  sunset: {
    bgA: "#1c0b24", bgB: "#3b1138", orb1: "rgba(251,146,60,0.42)", orb2: "rgba(236,72,153,0.38)",
    accent: "#fb923c", accentSoft: "rgba(251,146,60,0.24)", text: "#fff7ed", sub: "#fed7aa",
    ctaBg: "linear-gradient(135deg,#f97316,#ec4899)", ctaText: "#ffffff", lightBar: false
  },
  aurora: {
    bgA: "#061523", bgB: "#0f2b3c", orb1: "rgba(45,212,191,0.38)", orb2: "rgba(129,140,248,0.36)",
    accent: "#2dd4bf", accentSoft: "rgba(45,212,191,0.22)", text: "#f0fdfa", sub: "#99f6e4",
    ctaBg: "linear-gradient(135deg,#14b8a6,#6366f1)", ctaText: "#ffffff", lightBar: false
  },
  light: {
    bgA: "#eef2ff", bgB: "#dbeafe", orb1: "rgba(59,130,246,0.26)", orb2: "rgba(168,85,247,0.22)",
    accent: "#2563eb", accentSoft: "rgba(37,99,235,0.16)", text: "#0f172a", sub: "#475569",
    ctaBg: "linear-gradient(135deg,#2563eb,#4f46e5)", ctaText: "#ffffff", lightBar: true
  },
  blue: {
    bgA: "#040d24", bgB: "#0f2557", orb1: "rgba(96,165,250,0.36)", orb2: "rgba(34,211,238,0.28)",
    accent: "#60a5fa", accentSoft: "rgba(96,165,250,0.24)", text: "#f8fafc", sub: "#bfdbfe",
    ctaBg: "linear-gradient(135deg,#3b82f6,#06b6d4)", ctaText: "#ffffff", lightBar: false
  },
  emerald: {
    bgA: "#031a14", bgB: "#0a362a", orb1: "rgba(52,211,153,0.34)", orb2: "rgba(45,212,191,0.26)",
    accent: "#34d399", accentSoft: "rgba(52,211,153,0.22)", text: "#ecfdf5", sub: "#a7f3d0",
    ctaBg: "linear-gradient(135deg,#10b981,#14b8a6)", ctaText: "#042f2e", lightBar: false
  }
};
const ADAPTIVE = PROJECT.adaptivePalette;
const THEME =
  PROJECT.theme === "adaptive" && ADAPTIVE
    ? {
        bgA: ADAPTIVE.bgA,
        bgB: ADAPTIVE.bgB,
        orb1: ADAPTIVE.orb1,
        orb2: ADAPTIVE.orb2,
        accent: ADAPTIVE.accent,
        accentSoft: ADAPTIVE.orb1,
        text: "#f8fafc",
        sub: "#cbd5e1",
        ctaBg: \`linear-gradient(135deg,\${ADAPTIVE.accent},#6366f1)\`,
        ctaText: "#ffffff",
        lightBar: !ADAPTIVE.isDarkPage,
      }
    : (THEMES[PROJECT.theme] || THEMES.dark);
const IS_DARK_PAGE = Boolean(ADAPTIVE?.isDarkPage);

const bgCanvas = document.getElementById("bg-canvas");
const bgCtx = bgCanvas.getContext("2d");
const bgWallpaper = document.getElementById("bg-wallpaper");
const bgVignette = document.getElementById("bg-vignette");
const fxCanvas = document.getElementById("fx-canvas");
const fxCtx = fxCanvas.getContext("2d");
const sceneLayer = document.getElementById("scene-layer");
const captionLayer = document.getElementById("caption-layer");
const brandWatermark = document.getElementById("brand-watermark");
const progressFill = document.getElementById("progress-fill");
progressFill.style.background = THEME.ctaBg;
captionLayer.style.bottom = IS_PORTRAIT ? "92px" : "22px";

if (PROJECT.backgroundImageDataUrl) {
  bgWallpaper.src = PROJECT.backgroundImageDataUrl;
  bgWallpaper.style.display = "block";
  bgVignette.style.display = "block";
  bgCanvas.style.display = "none";
}

if (PROJECT.brand && (PROJECT.brand.brandLogoDataUrl || PROJECT.brand.brandHandle || PROJECT.brand.brandName)) {
  brandWatermark.style.display = "flex";
  if (PROJECT.brand.brandLogoDataUrl) {
    const logoImg = document.createElement("img");
    logoImg.src = PROJECT.brand.brandLogoDataUrl;
    brandWatermark.appendChild(logoImg);
  }
  const label = PROJECT.brand.brandHandle || PROJECT.brand.brandName || "";
  if (label) {
    const span = document.createElement("span");
    span.textContent = label;
    brandWatermark.appendChild(span);
  }
}

// Easing helpers
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
const easeOutCubic = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
const easeInOutCubic = (t) => {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};
const easeOutBack = (t) => {
  const x = clamp(t, 0, 1);
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
};

// Deterministic PRNG for confetti
function seededRandom(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

const CONFETTI_COLORS = ["#38bdf8", "#a855f7", "#34d399", "#fbbf24", "#fb7185", "#f472b6", "#ffffff"];
function buildConfettiBurst(seed) {
  const rnd = seededRandom(seed);
  const particles = [];
  for (let i = 0; i < 95; i++) {
    const side = i % 2 === 0 ? 0.18 : 0.82;
    const angle = side < 0.5 ? lerp(-1.25, -0.35, rnd()) : lerp(-2.79, -1.89, rnd());
    const speed = lerp(420, 1020, rnd());
    particles.push({
      x0: W * side + lerp(-40, 40, rnd()),
      y0: H * 0.62 + lerp(-30, 30, rnd()),
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      w: lerp(8, 15, rnd()),
      h: lerp(5, 10, rnd()),
      rot0: rnd() * Math.PI * 2,
      vrot: lerp(-9, 9, rnd()),
      color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
    });
  }
  return particles;
}
const sceneConfettiMap = new Map();
PROJECT.scenes.forEach((sc, idx) => {
  if (sc.confetti || sc.action === "confetti" || sc.variant === "outro") {
    sceneConfettiMap.set(sc.id, buildConfettiBurst(1337 + idx * 97));
  }
});

// Pre-build DOM nodes for each scene so rendering frames is blazing fast
const sceneEls = new Map();
const cursorSvg = \`
<svg viewBox="0 0 32 32" width="34" height="34" xmlns="http://www.w3.org/2000/svg">
  <path d="M5 3.5 L5 26.5 L11.2 20.6 L15.4 29 L19.1 27.1 L14.9 18.8 L23.5 18.8 Z"
        fill="#0f172a" stroke="#ffffff" stroke-width="2.2" stroke-linejoin="round"/>
</svg>\`;

function computeSmartZoom(targetRect, userZoom, action) {
  if (typeof userZoom === "number" && isFinite(userZoom)) {
    return clamp(userZoom, 1.0, 2.4);
  }
  // Never zoom in on full-page scrolls, celebration screens, or scenes without a specific target
  if (!targetRect || action === "scroll" || action === "confetti") return 1.0;
  // Large elements / whole forms already fill the frame — keep zoom very gentle
  if (targetRect.width > 0.55 || targetRect.height > 0.42) {
    return IS_PORTRAIT ? 1.06 : 1.15;
  }
  // On 9:16 mobile the responsive UI is already large inside the phone frame, so zoom gently
  if (IS_PORTRAIT) {
    const desiredW = 0.62 / Math.max(0.14, targetRect.width);
    const desiredH = 0.48 / Math.max(0.10, targetRect.height);
    return clamp(Math.min(desiredW, desiredH), 1.18, 1.45);
  }
  // On 16:9 desktop, zoom cleanly onto small inputs/buttons without losing surrounding context
  const desiredW = 0.46 / Math.max(0.10, targetRect.width);
  const desiredH = 0.36 / Math.max(0.08, targetRect.height);
  return clamp(Math.min(desiredW, desiredH), 1.32, 1.95);
}

// Compute device frame geometry once
const DEVICE_W = IS_PORTRAIT ? Math.round(W * 0.78) : Math.round(W * 0.86);
const DEVICE_H = IS_PORTRAIT ? Math.round(H * 0.75) : Math.round(H * 0.78);
const BAR_H = IS_PORTRAIT ? 0 : 38;
const VIEW_W = IS_PORTRAIT ? DEVICE_W - 24 : DEVICE_W;
const VIEW_H = IS_PORTRAIT ? DEVICE_H - 24 : DEVICE_H - BAR_H;

PROJECT.scenes.forEach((sc) => {
  const node = document.createElement("div");
  node.className = "scene-node";
  node.style.opacity = "0";
  node.style.display = "none";

  if (sc.kind === "card") {
    const wrap = document.createElement("div");
    wrap.className = "card-wrap";
    wrap.dataset.role = "card-wrap";

    if (PROJECT.brand?.brandLogoDataUrl && (sc.variant === "intro" || sc.variant === "outro")) {
      const logo = document.createElement("img");
      logo.className = "card-logo";
      logo.src = PROJECT.brand.brandLogoDataUrl;
      wrap.appendChild(logo);
    }

    if (sc.label) {
      const badge = document.createElement("div");
      badge.className = "card-badge";
      badge.style.background = THEME.accentSoft;
      badge.style.color = THEME.accent;
      badge.textContent = sc.label;
      badge.dataset.role = "badge";
      wrap.appendChild(badge);
    }

    const h1 = document.createElement("div");
    h1.className = "card-headline";
    h1.style.color = THEME.text;
    h1.style.fontSize = IS_PORTRAIT ? "54px" : "68px";
    h1.textContent = sc.headline || "";
    h1.dataset.role = "headline";
    wrap.appendChild(h1);

    if (sc.subtitle) {
      const sub = document.createElement("div");
      sub.className = "card-subtitle";
      sub.style.color = THEME.sub;
      sub.style.fontSize = IS_PORTRAIT ? "24px" : "26px";
      sub.textContent = sc.subtitle;
      sub.dataset.role = "subtitle";
      wrap.appendChild(sub);
    }

    if (sc.cta) {
      const cta = document.createElement("div");
      cta.className = "card-cta";
      cta.style.background = THEME.ctaBg;
      cta.style.color = THEME.ctaText;
      cta.textContent = sc.cta;
      cta.dataset.role = "cta";
      wrap.appendChild(cta);
    }

    node.appendChild(wrap);
    sceneLayer.appendChild(node);
    sceneEls.set(sc.id, { node, kind: "card", wrap });
  } else {
    const shell = document.createElement("div");
    shell.className = IS_PORTRAIT ? "device-shell phone" : "device-shell";
    shell.style.width = DEVICE_W + "px";
    shell.style.height = DEVICE_H + "px";
    shell.style.boxShadow = \`0 32px 90px rgba(0,0,0,0.58), 0 0 68px \${THEME.orb1}, 0 0 0 1px rgba(255,255,255,0.16)\`;
    if (!IS_PORTRAIT) {
      shell.style.marginBottom = "42px";
    } else {
      shell.style.marginBottom = "66px";
    }

    let viewportClip;
    if (IS_PORTRAIT) {
      viewportClip = document.createElement("div");
      viewportClip.className = "phone-screen-clip";
      const island = document.createElement("div");
      island.className = "phone-island";
      const homeBar = document.createElement("div");
      homeBar.className = "phone-home-bar";
      viewportClip.appendChild(island);
      viewportClip.appendChild(homeBar);
      shell.appendChild(viewportClip);
    } else {
      const bar = document.createElement("div");
      bar.className = THEME.lightBar ? "browser-bar light" : "browser-bar";
      bar.innerHTML = '<span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>';
      const pill = document.createElement("div");
      pill.className = "url-pill";
      pill.textContent = sc.urlLabel || "app.preview";
      bar.appendChild(pill);
      shell.appendChild(bar);

      viewportClip = document.createElement("div");
      viewportClip.className = "viewport-clip";
      viewportClip.style.width = VIEW_W + "px";
      viewportClip.style.height = VIEW_H + "px";
      shell.appendChild(viewportClip);
    }

    const cameraPlane = document.createElement("div");
    cameraPlane.className = "camera-plane";
    viewportClip.appendChild(cameraPlane);

    const img = document.createElement("img");
    img.className = "page-img";
    img.src = sc.imageDataUrl || "";
    const imgW = sc.imageWidth || VIEW_W;
    const imgH = sc.imageHeight || VIEW_H;
    // Scale image to fill viewport width cleanly; if taller than viewport (mobile or fullPage), allow smooth scrolling
    const scaleToFillW = VIEW_W / imgW;
    const renderedW = VIEW_W;
    const renderedH = Math.round(imgH * scaleToFillW);
    const imgScale = renderedH < VIEW_H ? VIEW_H / imgH : scaleToFillW;
    const finalImgW = Math.round(imgW * imgScale);
    const finalImgH = Math.round(imgH * imgScale);
    const imgOffsetX = Math.round((VIEW_W - finalImgW) / 2);
    const imgOffsetY = renderedH < VIEW_H ? Math.round((VIEW_H - finalImgH) / 2) : 0;

    img.style.width = finalImgW + "px";
    img.style.height = finalImgH + "px";
    img.style.left = imgOffsetX + "px";
    img.style.top = imgOffsetY + "px";
    cameraPlane.appendChild(img);

    const targetRing = document.createElement("div");
    targetRing.className = "target-ring";
    targetRing.style.display = "none";
    cameraPlane.appendChild(targetRing);

    const typingBox = document.createElement("div");
    typingBox.className = "typing-overlay";
    typingBox.style.display = "none";
    cameraPlane.appendChild(typingBox);

    const ripple = document.createElement("div");
    ripple.className = "click-ripple";
    ripple.style.display = "none";
    cameraPlane.appendChild(ripple);

    const cursor = document.createElement("div");
    cursor.className = "demo-cursor";
    cursor.innerHTML = cursorSvg;
    cursor.style.display = "none";
    cameraPlane.appendChild(cursor);

    let successToast = null;
    if (sc.confetti || sc.action === "confetti") {
      successToast = document.createElement("div");
      successToast.className = "success-toast";
      successToast.innerHTML = "<span>✓</span><span>Done!</span>";
      successToast.style.opacity = "0";
      viewportClip.appendChild(successToast);
    }

    node.appendChild(shell);
    sceneLayer.appendChild(node);
    sceneEls.set(sc.id, {
      node,
      kind: "screen",
      shell,
      cameraPlane,
      img,
      targetRing,
      typingBox,
      ripple,
      cursor,
      successToast,
      finalImgW,
      finalImgH,
      imgOffsetX,
      imgOffsetY,
    });
  }
});

// Pre-render the subtle dot grid once onto an offscreen canvas (avoids ~800 fillRect calls per frame)
const dotGridCanvas = document.createElement("canvas");
dotGridCanvas.width = W;
dotGridCanvas.height = H;
const dotGridCtx = dotGridCanvas.getContext("2d");
dotGridCtx.fillStyle = THEME.lightBar ? "rgba(15,23,42,0.06)" : "rgba(255,255,255,0.045)";
for (let y = 18; y < H; y += 34) {
  for (let x = 18; x < W; x += 34) {
    dotGridCtx.fillRect(x, y, 2, 2);
  }
}

function drawBackground(t) {
  const grad = bgCtx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, THEME.bgA);
  grad.addColorStop(1, THEME.bgB);
  bgCtx.fillStyle = grad;
  bgCtx.fillRect(0, 0, W, H);

  // Slowly drifting mesh glow orbs
  const orb1X = W * (0.22 + 0.10 * Math.sin(t * 0.45));
  const orb1Y = H * (0.24 + 0.08 * Math.cos(t * 0.38));
  const g1 = bgCtx.createRadialGradient(orb1X, orb1Y, 10, orb1X, orb1Y, Math.max(W, H) * 0.52);
  g1.addColorStop(0, THEME.orb1);
  g1.addColorStop(1, "rgba(0,0,0,0)");
  bgCtx.fillStyle = g1;
  bgCtx.fillRect(0, 0, W, H);

  const orb2X = W * (0.78 + 0.09 * Math.cos(t * 0.35));
  const orb2Y = H * (0.76 + 0.09 * Math.sin(t * 0.42));
  const g2 = bgCtx.createRadialGradient(orb2X, orb2Y, 10, orb2X, orb2Y, Math.max(W, H) * 0.50);
  g2.addColorStop(0, THEME.orb2);
  g2.addColorStop(1, "rgba(0,0,0,0)");
  bgCtx.fillStyle = g2;
  bgCtx.fillRect(0, 0, W, H);

  bgCtx.drawImage(dotGridCanvas, 0, 0);
}

function drawConfetti(sceneId, localT) {
  const particles = sceneConfettiMap.get(sceneId);
  if (!particles) return;
  const burstStart = 0.45;
  const elapsed = localT - burstStart;
  if (elapsed < 0 || elapsed > 3.2) return;

  const gravity = 980;
  const drag = 0.85;
  const alpha = clamp(1 - Math.max(0, elapsed - 1.9) / 1.1, 0, 1);

  fxCtx.save();
  fxCtx.globalAlpha = alpha;
  for (const p of particles) {
    const dt = elapsed;
    const x = p.x0 + p.vx * dt * Math.pow(drag, dt);
    const y = p.y0 + p.vy * dt * Math.pow(drag, dt) + 0.5 * gravity * dt * dt;
    const rot = p.rot0 + p.vrot * dt;
    const flip = Math.cos(dt * 7 + p.rot0);
    fxCtx.save();
    fxCtx.translate(x, y);
    fxCtx.rotate(rot);
    fxCtx.scale(1, Math.max(0.25, Math.abs(flip)));
    fxCtx.fillStyle = p.color;
    fxCtx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
    fxCtx.restore();
  }
  fxCtx.restore();
}

function renderCardScene(sc, ref, localT) {
  const wrap = ref.wrap;
  const children = Array.from(wrap.children);
  children.forEach((child, idx) => {
    const delay = idx * 0.11;
    const p = easeOutBack((localT - delay) / 0.52);
    const op = easeOutCubic((localT - delay) / 0.35);
    const yOff = lerp(28, 0, p);
    child.style.opacity = String(op);
    child.style.transform = \`translateY(\${yOff.toFixed(1)}px) scale(\${lerp(0.95, 1, clamp(p, 0, 1.06)).toFixed(3)})\`;
  });
}

function renderScreenScene(sc, ref, localT) {
  const dur = Math.max(1.5, sc.durationSec);
  const {
    shell, cameraPlane, targetRing, typingBox, ripple, cursor, successToast,
    finalImgW, finalImgH, imgOffsetX, imgOffsetY
  } = ref;

  // Smooth scrolling for fullPage / tall scroll scenes
  const maxScrollY = Math.max(0, finalImgH - VIEW_H);
  let scrollY = 0;
  if ((sc.action === "scroll" || sc.fullPage) && maxScrollY > 40) {
    const scrollP = easeInOutCubic((localT - 0.35) / Math.max(1.2, dur - 0.85));
    scrollY = maxScrollY * scrollP;
  }

  // Camera zoom + pan toward targetRect
  const tr = sc.targetRect;
  const targetZoom = computeSmartZoom(tr, sc.zoom, sc.action);
  let zoom = 1;
  let focusX = VIEW_W / 2;
  let focusY = VIEW_H / 2;
  let tiltY = Math.sin(localT * 0.7) * 0.8;
  let tiltX = lerp(3.0, 0.5, easeOutCubic(localT / 0.45));

  if (tr && sc.action !== "scroll") {
    const tx = imgOffsetX + (tr.x + tr.width / 2) * finalImgW;
    const ty = imgOffsetY + (tr.y + tr.height / 2) * finalImgH;
    const zoomInP = easeInOutCubic((localT - 0.22) / 0.68);
    const zoomOutDur = 0.72;
    const zoomOutStart = Math.max(dur - zoomOutDur - 0.08, 1.35);
    const zoomOutP = dur > 1.8 ? easeInOutCubic((localT - zoomOutStart) / zoomOutDur) : 0;
    const zoomFactor = clamp(zoomInP * (1 - zoomOutP), 0, 1);

    zoom = lerp(1, targetZoom, zoomFactor);
    focusX = lerp(VIEW_W / 2, tx, zoomFactor);
    focusY = lerp(VIEW_H / 2, ty, zoomFactor);
    // Subtle cursor-reactive 3D tilt toward focus target
    tiltY = ((tx / VIEW_W) - 0.5) * -4.2 * zoomFactor;
    tiltX = ((ty / VIEW_H) - 0.5) * 3.0 * zoomFactor;

    // Target highlight ring + subtle spotlight cutout dimming around the target
    if (sc.highlight !== false) {
      const rx = imgOffsetX + tr.x * finalImgW - 5;
      const ry = imgOffsetY + tr.y * finalImgH - 5;
      const rw = tr.width * finalImgW + 10;
      const rh = tr.height * finalImgH + 10;
      const pulse = 0.5 + 0.5 * Math.sin(localT * 6.5);
      const dimAlpha = (0.30 * zoomFactor).toFixed(3);
      targetRing.style.display = "block";
      targetRing.style.left = rx + "px";
      targetRing.style.top = ry + "px";
      targetRing.style.width = rw + "px";
      targetRing.style.height = rh + "px";
      targetRing.style.border = \`2.5px solid \${THEME.accent}\`;
      targetRing.style.boxShadow = \`0 0 0 9999px rgba(4,8,18,\${dimAlpha}), 0 0 \${14 + pulse * 12}px \${THEME.accent}\`;
      targetRing.style.opacity = String(clamp(zoomFactor * 1.25, 0, 1));
    }

    // Animated demo cursor gliding continuously from previous target (or natural entry corner) onto target
    const startX = sc.prevTargetRect
      ? imgOffsetX + (sc.prevTargetRect.x + sc.prevTargetRect.width / 2) * finalImgW
      : tx > VIEW_W * 0.5 ? VIEW_W * 0.18 : VIEW_W * 0.82;
    const startY = sc.prevTargetRect
      ? imgOffsetY + (sc.prevTargetRect.y + sc.prevTargetRect.height / 2) * finalImgH
      : Math.min(VIEW_H * 0.86, ty + 140);
    const moveP = easeInOutCubic((localT - 0.15) / 0.72);
    const arcLift = Math.sin(moveP * Math.PI) * -42;
    const curX = lerp(startX, tx, moveP);
    const curY = lerp(startY, ty, moveP) + arcLift;

    const clickTime = 0.92;
    const clickElapsed = localT - clickTime;
    let curScale = 1;
    if (clickElapsed >= 0 && clickElapsed < 0.24) {
      curScale = clickElapsed < 0.11
        ? lerp(1, 0.78, clickElapsed / 0.11)
        : lerp(0.78, 1, (clickElapsed - 0.11) / 0.13);
    }

    cursor.style.display = "block";
    cursor.style.opacity = String(easeOutCubic(localT / 0.25));
    cursor.style.transform = \`translate(\${curX.toFixed(1)}px, \${curY.toFixed(1)}px) scale(\${curScale.toFixed(3)})\`;

    // Expanding click ripple burst
    if (clickElapsed >= 0 && clickElapsed <= 0.75) {
      const rp = easeOutCubic(clickElapsed / 0.75);
      const size = lerp(12, 92, rp);
      ripple.style.display = "block";
      ripple.style.left = tx + "px";
      ripple.style.top = ty + "px";
      ripple.style.width = size + "px";
      ripple.style.height = size + "px";
      ripple.style.border = \`3px solid \${THEME.accent}\`;
      ripple.style.background = THEME.accentSoft;
      ripple.style.opacity = String((1 - rp) * 0.9);
    } else {
      ripple.style.display = "none";
    }

    // Live typing animation inside target input
    if (sc.typedText && sc.typedText.length > 0) {
      const typeStart = 1.05;
      const typeDur = Math.max(0.8, Math.min(dur - 1.35, sc.typedText.length * 0.065));
      const typedP = clamp((localT - typeStart) / typeDur, 0, 1);
      if (localT >= typeStart - 0.05) {
        const chars = Math.floor(typedP * sc.typedText.length);
        const visibleText = sc.typedText.slice(0, chars);
        const blink = Math.floor(localT * 2.8) % 2 === 0 ? 1 : 0;
        const bx = imgOffsetX + tr.x * finalImgW;
        const by = imgOffsetY + tr.y * finalImgH;
        const bw = Math.max(120, tr.width * finalImgW);
        const bh = Math.max(28, tr.height * finalImgH);
        typingBox.style.display = "flex";
        typingBox.style.left = bx + "px";
        typingBox.style.top = by + "px";
        typingBox.style.minWidth = bw + "px";
        typingBox.style.height = bh + "px";
        typingBox.style.fontSize = Math.max(12, Math.min(18, Math.round(bh * 0.44))) + "px";
        typingBox.style.background = IS_DARK_PAGE ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 255, 255, 0.96)";
        typingBox.style.color = IS_DARK_PAGE ? "#f8fafc" : "#0f172a";
        typingBox.style.border = \`2px solid \${THEME.accent}\`;
        typingBox.innerHTML = \`<span>\${visibleText.replace(/</g, "&lt;")}</span><span class="typing-caret" style="background:\${THEME.accent};opacity:\${blink}"></span>\`;
      } else {
        typingBox.style.display = "none";
      }
    }
  } else {
    // Gentle cinematic Ken Burns push when no specific element is targeted
    zoom = lerp(1.0, 1.08, easeInOutCubic(localT / dur));
    targetRing.style.display = "none";
    cursor.style.display = "none";
    ripple.style.display = "none";
    typingBox.style.display = "none";
  }

  const floatY = Math.sin(localT * 1.2) * 2.5;
  shell.style.transform = \`translateY(\${floatY.toFixed(1)}px) rotateX(\${tiltX.toFixed(2)}deg) rotateY(\${tiltY.toFixed(2)}deg)\`;

  // Clamp camera translation so we never expose blank edges inside the device frame
  const rawTx = VIEW_W / 2 - focusX * zoom;
  const rawTy = VIEW_H / 2 - (focusY + scrollY) * zoom;
  const minTx = Math.min(0, VIEW_W - Math.max(VIEW_W, finalImgW) * zoom);
  const minTy = Math.min(0, VIEW_H - Math.max(VIEW_H, finalImgH) * zoom);
  const txClamped = clamp(rawTx, minTx, 0);
  const tyClamped = clamp(rawTy, minTy, 0);

  cameraPlane.style.transform = \`translate(\${txClamped.toFixed(2)}px, \${tyClamped.toFixed(2)}px) scale(\${zoom.toFixed(4)})\`;

  if (successToast) {
    const p = easeOutBack((localT - 0.55) / 0.45);
    successToast.style.opacity = String(clamp(p, 0, 1));
    successToast.style.transform = \`scale(\${lerp(0.6, 1, p).toFixed(3)})\`;
  }
}

function renderCaption(activeScene, localT) {
  if (!activeScene || activeScene.kind !== "screen") {
    captionLayer.innerHTML = "";
    return;
  }
  const text = (activeScene.caption || activeScene.narration || "").trim();
  if (!text) {
    captionLayer.innerHTML = "";
    return;
  }
  const words = text.split(/\\s+/).slice(0, 16);
  // Align word highlight directly to the measured voiceover MP3 window when present!
  const vStart = typeof activeScene.voiceStartOffsetSec === "number" ? activeScene.voiceStartOffsetSec : 0.25;
  const vDur = typeof activeScene.voiceDurSec === "number" && activeScene.voiceDurSec > 0.3
    ? activeScene.voiceDurSec
    : Math.max(0.8, activeScene.durationSec - 0.35);
  const prog = clamp((localT - vStart) / vDur, 0, 1);
  const activeIdx = Math.min(words.length - 1, Math.floor(prog * words.length));
  const op = easeOutCubic(localT / 0.28);

  const fontSize = IS_PORTRAIT ? "28px" : "24px";
  const html = words
    .map((w, idx) => {
      const isCurrent = idx === activeIdx;
      const bg = isCurrent ? THEME.accent : "transparent";
      const color = isCurrent ? "#060913" : idx < activeIdx ? "#ffffff" : "rgba(255,255,255,0.78)";
      const scale = isCurrent ? "scale(1.06)" : "scale(1)";
      const shadow = isCurrent ? "none" : "0 2px 8px rgba(0,0,0,0.9)";
      return \`<span class="caption-word" style="background:\${bg};color:\${color};transform:\${scale};text-shadow:\${shadow}">\${w.replace(/</g, "&lt;")}</span>\`;
    })
    .join(" ");

  captionLayer.innerHTML = \`<div class="caption-pill" style="font-size:\${fontSize};opacity:\${op.toFixed(3)}">\${html}</div>\`;
}

// Smooth transition blending between outgoing and incoming scenes
const TRANS_DUR = 0.42;

window.__renderAt = function(t) {
  if (!PROJECT.backgroundImageDataUrl) {
    drawBackground(t);
  }
  fxCtx.clearRect(0, 0, W, H);
  const totalPct = clamp((t / Math.max(0.1, PROJECT.totalDurationSec)) * 100, 0, 100);
  progressFill.style.width = totalPct.toFixed(2) + "%";

  let primaryScene = null;
  let primaryLocalT = 0;

  for (let i = 0; i < PROJECT.scenes.length; i++) {
    const sc = PROJECT.scenes[i];
    const ref = sceneEls.get(sc.id);
    if (!ref) continue;

    const start = sc.startSec;
    const end = sc.startSec + sc.durationSec;
    const localT = t - start;

    // Include slight overlap tail for smooth cross-transition into next scene
    const nextSc = PROJECT.scenes[i + 1];
    const inTail = nextSc && t >= end && t < end + TRANS_DUR;
    const isActive = t >= start && t < end;

    if (!isActive && !inTail) {
      ref.node.style.display = "none";
      continue;
    }

    ref.node.style.display = "flex";
    const clampedLocalT = clamp(localT, 0, sc.durationSec);

    if (sc.kind === "card") {
      renderCardScene(sc, ref, clampedLocalT);
    } else {
      renderScreenScene(sc, ref, clampedLocalT);
    }

    // Compute entrance / exit transform
    // Keep the device frame rock-steady (seamless continuous flow) when two consecutive screen scenes are on the same page!
    const prevSc = i > 0 ? PROJECT.scenes[i - 1] : null;
    const samePageIn = Boolean(
      prevSc &&
      prevSc.kind === "screen" &&
      sc.kind === "screen" &&
      prevSc.urlLabel &&
      sc.urlLabel &&
      prevSc.urlLabel === sc.urlLabel
    );
    const samePageOut = Boolean(
      nextSc &&
      nextSc.kind === "screen" &&
      sc.kind === "screen" &&
      nextSc.urlLabel &&
      sc.urlLabel &&
      nextSc.urlLabel === sc.urlLabel
    );

    let opacity = 1;
    let tx = 0;
    let ty = 0;
    let scale = 1;

    if (i > 0 && localT < TRANS_DUR) {
      const p = easeInOutCubic(localT / TRANS_DUR);
      opacity = p;
      if (!samePageIn) {
        const trName = sc.transition || "smoothleft";
        if (trName.includes("left")) {
          tx = lerp(W * 0.10, 0, p);
        } else if (trName.includes("up")) {
          ty = lerp(H * 0.08, 0, p);
        } else {
          scale = lerp(0.96, 1, p);
        }
      }
    }

    if (inTail) {
      const p = easeInOutCubic((t - end) / TRANS_DUR);
      opacity = 1 - p;
      if (!samePageOut) {
        scale = lerp(1, 0.96, p);
      }
    }

    ref.node.style.opacity = opacity.toFixed(3);
    ref.node.style.transform = \`translate(\${tx.toFixed(1)}px, \${ty.toFixed(1)}px) scale(\${scale.toFixed(4)})\`;

    if (isActive) {
      primaryScene = sc;
      primaryLocalT = clampedLocalT;
      if (sceneConfettiMap.has(sc.id)) {
        drawConfetti(sc.id, clampedLocalT);
      }
    }
  }

  renderCaption(primaryScene, primaryLocalT);
};

// Render frame 0 immediately so readiness check sees painted stage
window.__renderAt(0);
window.__motionReady = true;
</script>
</body>
</html>`;
}
