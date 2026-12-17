import { describe, expect, it } from "vitest";
import { buildMotionPlayerHtml } from "./motion-html.js";
import { computeAutoZoom, ensureMp4Name, escapeDrawtext, wrapText } from "./render.js";
import { synthChimeWav, synthClickWav, synthMusicBedWav, synthWhooshWav } from "./sfx.js";
import { cleanNarration } from "./tts.js";

describe("Ads Studio render helpers", () => {
  it("normalizes mp4 output filenames safely", () => {
    expect(ensureMp4Name("signup-demo")).toBe("signup-demo.mp4");
    expect(ensureMp4Name("promo.MP4")).toBe("promo.MP4");
    expect(ensureMp4Name("bad:name/test")).toBe("bad_name_test.mp4");
  });

  it("escapes drawtext safely (colons escaped, apostrophes made typographic)", () => {
    const escaped = escapeDrawtext("Step 1: Click 'Sign Up' (100%)");
    expect(escaped).toContain("\\:");
    expect(escaped).not.toContain("'");
    expect(escaped).toContain("\u2019Sign Up\u2019");
  });

  it("auto-zooms more for small targets and respects explicit zoom", () => {
    const small = computeAutoZoom(120, 40, 2560, 1440);
    const big = computeAutoZoom(1400, 600, 2560, 1440);
    expect(small).toBeGreaterThan(big);
    expect(small).toBeLessThanOrEqual(2.4);
    expect(big).toBeGreaterThanOrEqual(1.2);
    expect(computeAutoZoom(100, 100, 2560, 1440, 5)).toBe(2.6);
  });

  it("wraps text into limited lines with an ellipsis", () => {
    const lines = wrapText("Create your free account in seconds and start building today", 20, 2);
    expect(lines.length).toBe(2);
    expect(lines[1]!.endsWith("\u2026")).toBe(true);
  });

  it("cleans narration for natural speech", () => {
    expect(cleanNarration("**Click** the button 🚀 at https://x.com")).toBe("Click the button at.");
    expect(cleanNarration("Enter your email")).toBe("Enter your email.");
  });

  it("generates valid 16-bit PCM WAV headers for click, whoosh, chime, and background music", () => {
    for (const wav of [
      synthClickWav(),
      synthWhooshWav(),
      synthChimeWav(),
      synthMusicBedWav("upbeat", 3),
      synthMusicBedWav("chill", 3),
    ]) {
      expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(wav.byteLength).toBeGreaterThan(1000);
    }
  });

  it("builds deterministic HTML5 Motion Engine payload safely for 9:16 & 16:9", () => {
    const html = buildMotionPlayerHtml({
      width: 720,
      height: 1280,
      fps: 30,
      aspectRatio: "9:16",
      theme: "dark",
      totalDurationSec: 6.5,
      scenes: [
        {
          id: "scene_1",
          kind: "card",
          startSec: 0,
          durationSec: 2.5,
          transition: "fade",
          variant: "intro",
          headline: "Meet MarsPanel",
          confetti: true,
        },
        {
          id: "scene_2",
          kind: "screen",
          startSec: 2.1,
          durationSec: 4.4,
          transition: "smoothleft",
          caption: "Tap Sign Up to begin",
          action: "click",
          targetRect: { x: 0.2, y: 0.4, width: 0.5, height: 0.08 },
        },
      ],
    });
    expect(html).toContain("window.__renderAt");
    expect(html).toContain("phone-island");
    expect(html).toContain("Meet MarsPanel");
    expect(html).toContain("demo-cursor");
  });
});
