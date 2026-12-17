import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const SAMPLE_RATE = 44100;

/** Encodes mono Float32 samples (-1..1) into a standard 16-bit PCM WAV buffer. */
export function encodeMonoWav(samples: Float32Array, sampleRate = SAMPLE_RATE): Buffer {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

/** Crisp tactile UI mouse click (~55ms). */
export function synthClickWav(): Buffer {
  const dur = 0.055;
  const len = Math.floor(SAMPLE_RATE * dur);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / SAMPLE_RATE;
    const env = Math.exp(-t * 95);
    const freq = 1400 - t * 9000;
    const body = Math.sin(2 * Math.PI * Math.max(260, freq) * t);
    const snap = Math.sin(2 * Math.PI * 3200 * t) * Math.exp(-t * 240);
    out[i] = (body * 0.55 + snap * 0.45) * env * 0.65;
  }
  return encodeMonoWav(out);
}

/** Soft modern UI transition whoosh (~260ms). */
export function synthWhooshWav(): Buffer {
  const dur = 0.26;
  const len = Math.floor(SAMPLE_RATE * dur);
  const out = new Float32Array(len);
  let seed = 4219;
  let lp = 0;
  for (let i = 0; i < len; i++) {
    const t = i / SAMPLE_RATE;
    const p = t / dur;
    // Smooth bell envelope
    const env = Math.sin(Math.PI * p) ** 1.6;
    // Deterministic white noise passed through a sweeping low-pass filter
    seed = (seed * 16807) % 2147483647;
    const noise = ((seed - 1) / 2147483646) * 2 - 1;
    const cutoff = 0.04 + 0.22 * Math.sin(Math.PI * p);
    lp = lp + cutoff * (noise - lp);
    const tone = Math.sin(2 * Math.PI * (220 + 260 * p) * t) * 0.14;
    out[i] = (lp * 0.8 + tone) * env * 0.42;
  }
  return encodeMonoWav(out);
}

/** Celebratory ascending major chime for confetti / completion (~650ms). */
export function synthChimeWav(): Buffer {
  const dur = 0.65;
  const len = Math.floor(SAMPLE_RATE * dur);
  const out = new Float32Array(len);
  const notes = [
    { freq: 523.25, start: 0.0 },   // C5
    { freq: 659.25, start: 0.075 }, // E5
    { freq: 783.99, start: 0.15 },  // G5
    { freq: 1046.5, start: 0.22 },  // C6
  ];
  for (let i = 0; i < len; i++) {
    const t = i / SAMPLE_RATE;
    let sum = 0;
    for (const n of notes) {
      const nt = t - n.start;
      if (nt < 0) continue;
      const env = Math.min(1, nt / 0.012) * Math.exp(-nt * 6.5);
      sum += (Math.sin(2 * Math.PI * n.freq * nt) + 0.25 * Math.sin(2 * Math.PI * n.freq * 2 * nt)) * env;
    }
    out[i] = Math.max(-1, Math.min(1, sum * 0.28));
  }
  return encodeMonoWav(out);
}

export interface StudioSfxFiles {
  clickPath: string;
  whooshPath: string;
  chimePath: string;
}

/**
 * Generates a warm, clean procedural background music bed (upbeat promo or chill tech)
 * with zero external assets or copyright restrictions, smoothly faded in/out.
 */
export function synthMusicBedWav(preset: "upbeat" | "chill", durationSec: number): Buffer {
  const dur = Math.max(2, Math.min(100, durationSec));
  const len = Math.floor(SAMPLE_RATE * dur);
  const out = new Float32Array(len);

  const bpm = preset === "upbeat" ? 116 : 86;
  const beatSec = 60 / bpm;
  // Uplifting I - V - vi - IV pop/tech chord progression (C major / A minor warm voicings)
  const chords =
    preset === "upbeat"
      ? [
          [261.63, 329.63, 392.0, 523.25], // C
          [196.0, 293.66, 392.0, 493.88],  // G
          [220.0, 261.63, 329.63, 440.0],  // Am
          [174.61, 261.63, 349.23, 440.0], // F
        ]
      : [
          [220.0, 261.63, 329.63, 392.0],  // Am7
          [174.61, 220.0, 261.63, 329.63], // Fmaj7
          [261.63, 329.63, 392.0, 493.88], // Cmaj7
          [196.0, 246.94, 293.66, 392.0],  // G6
        ];

  const fadeIn = 0.8;
  const fadeOut = 1.2;

  for (let i = 0; i < len; i++) {
    const t = i / SAMPLE_RATE;
    const barIdx = Math.floor(t / (beatSec * 4)) % chords.length;
    const chord = chords[barIdx]!;
    const beatPos = (t % beatSec) / beatSec;
    const eighthPos = (t % (beatSec / 2)) / (beatSec / 2);

    // Warm electric-piano pad
    let pad = 0;
    for (let n = 0; n < chord.length; n++) {
      const f = chord[n]!;
      pad += Math.sin(2 * Math.PI * f * t) * 0.22;
    }
    const padPulse = preset === "upbeat" ? 0.72 + 0.28 * Math.exp(-beatPos * 3.5) : 0.82 + 0.18 * Math.sin(Math.PI * beatPos);
    pad *= padPulse;

    // Gentle sub bass following root
    const bassFreq = chord[0]! * 0.5;
    const bassEnv = Math.exp(-beatPos * (preset === "upbeat" ? 4.2 : 2.2));
    const bass = Math.sin(2 * Math.PI * bassFreq * t) * bassEnv * 0.28;

    // Subtle soft kick on beats 1 & 3 (upbeat) or beat 1 (chill)
    const beatInBar = Math.floor(t / beatSec) % 4;
    let kick = 0;
    if ((preset === "upbeat" && (beatInBar === 0 || beatInBar === 2)) || (preset === "chill" && beatInBar === 0)) {
      if (beatPos < 0.25) {
        const kt = beatPos * beatSec;
        const kFreq = 115 * Math.exp(-kt * 22) + 42;
        kick = Math.sin(2 * Math.PI * kFreq * kt) * Math.exp(-kt * 16) * 0.30;
      }
    }

    // Soft pluck arpeggio on eighth notes (upbeat only)
    let arp = 0;
    if (preset === "upbeat") {
      const arpNote = chord[Math.floor(t / (beatSec / 2)) % chord.length]! * 2;
      arp = Math.sin(2 * Math.PI * arpNote * t) * Math.exp(-eighthPos * 6.5) * 0.08;
    }

    const envIn = Math.min(1, t / fadeIn);
    const envOut = Math.min(1, (dur - t) / fadeOut);
    out[i] = Math.max(-1, Math.min(1, (pad + bass + kick + arp) * envIn * envOut * 0.48));
  }

  return encodeMonoWav(out);
}

export async function writeStudioSfxFiles(workDir: string): Promise<StudioSfxFiles> {
  const clickPath = join(workDir, "sfx_click.wav");
  const whooshPath = join(workDir, "sfx_whoosh.wav");
  const chimePath = join(workDir, "sfx_chime.wav");
  await Promise.all([
    writeFile(clickPath, synthClickWav()),
    writeFile(whooshPath, synthWhooshWav()),
    writeFile(chimePath, synthChimeWav()),
  ]);
  return { clickPath, whooshPath, chimePath };
}
