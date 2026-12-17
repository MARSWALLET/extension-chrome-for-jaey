import { createHmac } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512";

export function normalizeBase32Secret(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z2-7]/g, "");
  if (cleaned.length < 8) {
    throw new Error("Invalid Base32 TOTP secret (too short).");
  }
  return cleaned;
}

export function decodeBase32(secret: string): Buffer {
  const clean = normalizeBase32Secret(secret);
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpCode(params: {
  secret: string;
  digits?: number;
  period?: number;
  algorithm?: TotpAlgorithm;
  nowMs?: number;
}): { code: string; secondsRemaining: number; period: number } {
  const digits = params.digits === 8 ? 8 : 6;
  const period = params.period && params.period >= 10 && params.period <= 120 ? Math.floor(params.period) : 30;
  const algorithm: TotpAlgorithm =
    params.algorithm === "SHA256" || params.algorithm === "SHA512" ? params.algorithm : "SHA1";

  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const counter = Math.floor(nowSec / period);
  const secondsRemaining = period - (nowSec % period);

  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));

  const key = decodeBase32(params.secret);
  const hmacAlg = algorithm === "SHA256" ? "sha256" : algorithm === "SHA512" ? "sha512" : "sha1";
  const digest = createHmac(hmacAlg, key).update(counterBuf).digest();

  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);

  const mod = 10 ** digits;
  const code = String(binary % mod).padStart(digits, "0");
  return { code, secondsRemaining, period };
}

export interface ParsedOtpAuth {
  issuer: string;
  accountName: string;
  label: string;
  secret: string;
  digits: number;
  period: number;
  algorithm: TotpAlgorithm;
}

export function parseOtpAuthUri(uri: string): ParsedOtpAuth {
  let url: URL;
  try {
    url = new URL(uri.trim());
  } catch {
    throw new Error("Invalid otpauth:// URI.");
  }
  if (url.protocol !== "otpauth:" || url.hostname.toLowerCase() !== "totp") {
    throw new Error("Only otpauth://totp/ URIs are supported.");
  }

  const secretRaw = url.searchParams.get("secret") ?? "";
  const secret = normalizeBase32Secret(secretRaw);

  const rawPath = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  let pathIssuer = "";
  let accountName = rawPath;
  const colonIdx = rawPath.indexOf(":");
  if (colonIdx !== -1) {
    pathIssuer = rawPath.slice(0, colonIdx).trim();
    accountName = rawPath.slice(colonIdx + 1).trim();
  }

  const issuer = (url.searchParams.get("issuer") ?? pathIssuer).trim() || "Account";
  const cleanAccount = accountName.trim() || issuer;
  const label = issuer && cleanAccount && issuer.toLowerCase() !== cleanAccount.toLowerCase()
    ? `${issuer} (${cleanAccount})`
    : issuer || cleanAccount;

  const digitsParam = Number(url.searchParams.get("digits") ?? "6");
  const digits = digitsParam === 8 ? 8 : 6;
  const periodParam = Number(url.searchParams.get("period") ?? "30");
  const period = Number.isFinite(periodParam) && periodParam >= 10 && periodParam <= 120 ? Math.floor(periodParam) : 30;
  const algRaw = (url.searchParams.get("algorithm") ?? "SHA1").toUpperCase();
  const algorithm: TotpAlgorithm = algRaw === "SHA256" || algRaw === "SHA512" ? algRaw : "SHA1";

  return {
    issuer,
    accountName: cleanAccount,
    label,
    secret,
    digits,
    period,
    algorithm,
  };
}

export function buildOtpAuthUri(params: {
  issuer: string;
  accountName: string;
  secret: string;
  digits?: number;
  period?: number;
  algorithm?: TotpAlgorithm;
}): string {
  const issuer = params.issuer.trim() || "Account";
  const account = params.accountName.trim() || issuer;
  const secret = normalizeBase32Secret(params.secret);
  const labelPath = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const search = new URLSearchParams({
    secret,
    issuer,
    algorithm: params.algorithm ?? "SHA1",
    digits: String(params.digits === 8 ? 8 : 6),
    period: String(params.period ?? 30),
  });
  return `otpauth://totp/${labelPath}?${search.toString()}`;
}
