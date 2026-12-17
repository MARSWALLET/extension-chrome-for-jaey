import { desc } from "drizzle-orm";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { decryptSecret } from "../crypto/secret.js";

export type TtsProvider = "free" | "elevenlabs";
export type StudioMusicPreset = "off" | "upbeat" | "chill";

export interface StudioSettingsResolved {
  voiceoverEnabled: boolean;
  ttsProvider: TtsProvider;
  elevenlabsKeySet: boolean;
  elevenlabsApiKey: string;
  elevenlabsVoiceId: string;
  freeVoice: string;
  defaultAspectRatio: "16:9" | "9:16";
  defaultTheme: "adaptive" | "sunset" | "aurora" | "dark" | "light" | "blue" | "emerald";
  musicPreset: StudioMusicPreset;
  brandName: string;
  brandHandle: string;
  brandLogoFileId: string;
  maxDownloadMb: number;
  maxWorkspaceMb: number;
}

export const FREE_TTS_VOICES = [
  { id: "en-US-AriaNeural", label: "Aria (US Female · Natural)" },
  { id: "en-US-GuyNeural", label: "Guy (US Male · Energetic)" },
  { id: "en-US-AvaNeural", label: "Ava (US Female · Warm)" },
  { id: "en-GB-SoniaNeural", label: "Sonia (UK Female)" },
  { id: "en-GB-RyanNeural", label: "Ryan (UK Male)" },
  { id: "en-NG-EzinneNeural", label: "Ezinne (Nigerian Female)" },
  { id: "en-NG-AbeoNeural", label: "Abeo (Nigerian Male)" },
] as const;

export async function getStudioSettingsRow(db: Database) {
  const [row] = await db
    .select()
    .from(schema.studioSettings)
    .orderBy(desc(schema.studioSettings.updatedAt))
    .limit(1);
  return row ?? null;
}

export async function resolveStudioSettings(
  db: Database,
  config: ServerConfig,
): Promise<StudioSettingsResolved> {
  const row = await getStudioSettingsRow(db);
  const elevenlabsApiKey = row?.elevenlabsApiKeyEncrypted
    ? decryptSecret(row.elevenlabsApiKeyEncrypted, config.SESSION_SECRET).trim()
    : "";
  const ttsProvider: TtsProvider = row?.ttsProvider === "elevenlabs" ? "elevenlabs" : "free";
  const aspect: "16:9" | "9:16" = row?.defaultAspectRatio === "9:16" ? "9:16" : "16:9";
  const theme =
    row?.defaultTheme === "adaptive" ||
    row?.defaultTheme === "sunset" ||
    row?.defaultTheme === "aurora" ||
    row?.defaultTheme === "light" ||
    row?.defaultTheme === "blue" ||
    row?.defaultTheme === "emerald"
      ? row.defaultTheme
      : "dark";

  const musicPreset: StudioMusicPreset =
    row?.musicPreset === "upbeat" || row?.musicPreset === "chill" ? row.musicPreset : "off";

  return {
    voiceoverEnabled: row?.voiceoverEnabled ?? false,
    ttsProvider,
    elevenlabsKeySet: Boolean(elevenlabsApiKey),
    elevenlabsApiKey,
    elevenlabsVoiceId: row?.elevenlabsVoiceId?.trim() || "21m00Tcm4TlvDq8ikWAM",
    freeVoice: row?.freeVoice?.trim() || "en-US-AriaNeural",
    defaultAspectRatio: aspect,
    defaultTheme: theme,
    musicPreset,
    brandName: row?.brandName?.trim() || "",
    brandHandle: row?.brandHandle?.trim() || "",
    brandLogoFileId: row?.brandLogoFileId?.trim() || "",
    maxDownloadMb: Math.max(5, Math.min(5120, row?.maxDownloadMb ?? 100)),
    maxWorkspaceMb: Math.max(50, Math.min(10240, row?.maxWorkspaceMb ?? 512)),
  };
}

async function synthesizeWithEdgeTts(text: string, voice: string): Promise<Buffer> {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice || "en-US-AriaNeural", OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(text);
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Free TTS timed out")), 20_000);
    audioStream.on("data", (chunk: Buffer | Uint8Array) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    audioStream.on("end", () => {
      clearTimeout(timer);
      resolve();
    });
    audioStream.on("error", (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  const out = Buffer.concat(chunks);
  if (out.byteLength === 0) {
    throw new Error("Free TTS returned empty audio.");
  }
  return out;
}

async function synthesizeWithElevenLabs(
  text: string,
  apiKey: string,
  voiceId: string,
): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  const resp = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
    {
      method: "POST",
      headers: {
        "xi-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "audio/mpeg",
      },
      body: JSON.stringify({
        text: text.slice(0, 1200),
        model_id: "eleven_turbo_v2_5",
        voice_settings: {
          stability: 0.45,
          similarity_boost: 0.78,
        },
      }),
      signal: controller.signal,
    },
  ).finally(() => clearTimeout(timer));

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`ElevenLabs TTS failed (${resp.status}): ${errText.slice(0, 160)}`);
  }

  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.byteLength === 0) {
    throw new Error("ElevenLabs returned empty audio.");
  }
  return buf;
}

/** Cleans AI-written narration so TTS reads it naturally (no markdown, emojis, URLs or symbols). */
export function cleanNarration(raw: string): string {
  let text = raw
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[*_`#>~|]/g, "")
    .replace(/\[(.*?)\]\(.*?\)/g, "$1")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s*[–—]\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 600);
  if (text && !/[.!?]$/.test(text)) text = `${text}.`;
  return text;
}

export async function synthesizeNarrationMp3(params: {
  text: string;
  settings: StudioSettingsResolved;
}): Promise<{ buffer: Buffer; providerUsed: TtsProvider; fallbackNote?: string }> {
  const cleanText = cleanNarration(params.text);
  if (!cleanText) {
    throw new Error("Narration text is empty.");
  }

  if (params.settings.ttsProvider === "elevenlabs" && params.settings.elevenlabsApiKey) {
    try {
      const buffer = await synthesizeWithElevenLabs(
        cleanText,
        params.settings.elevenlabsApiKey,
        params.settings.elevenlabsVoiceId,
      );
      return { buffer, providerUsed: "elevenlabs" };
    } catch (err) {
      // Automatic fallback to free neural TTS so video rendering never breaks mid-export
      const fallbackBuf = await synthesizeWithEdgeTts(cleanText, params.settings.freeVoice);
      return {
        buffer: fallbackBuf,
        providerUsed: "free",
        fallbackNote: `ElevenLabs failed (${err instanceof Error ? err.message : "error"}); used Free Neural Speech fallback.`,
      };
    }
  }

  const buffer = await synthesizeWithEdgeTts(cleanText, params.settings.freeVoice);
  return { buffer, providerUsed: "free" };
}
