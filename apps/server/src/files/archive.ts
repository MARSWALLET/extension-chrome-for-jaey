import { zipSync, unzipSync } from "fflate";
import { Jimp, JimpMime } from "jimp";
import { PDFDocument } from "pdf-lib";

const MAX_UNZIP_FILES = 40;
const MAX_UNZIP_TOTAL_BYTES = 40 * 1024 * 1024;

export function guessMimeTypeFromName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".txt") || lower.endsWith(".log")) return "text/plain";
  if (lower.endsWith(".md")) return "text/markdown";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".xml")) return "application/xml";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  return "application/octet-stream";
}

function sanitizeZipEntryName(raw: string): string {
  const cleaned = raw
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
  return cleaned || "file.bin";
}

export function ensureZipName(raw: string): string {
  const trimmed = raw.trim().replace(/[<>:"/\\|?*]+/g, "_") || "archive.zip";
  return trimmed.toLowerCase().endsWith(".zip") ? trimmed : `${trimmed}.zip`;
}

export function createZipBuffer(
  entries: Array<{ name: string; content: Buffer }>,
  level: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 6,
): Buffer {
  if (entries.length === 0) {
    throw new Error("At least one file is required to create a ZIP archive.");
  }
  const files: Record<string, Uint8Array> = {};
  const usedNames = new Set<string>();

  for (const entry of entries) {
    let base = sanitizeZipEntryName(entry.name);
    if (usedNames.has(base)) {
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : "";
      let n = 2;
      while (usedNames.has(`${stem}-${n}${ext}`)) n += 1;
      base = `${stem}-${n}${ext}`;
    }
    usedNames.add(base);
    files[base] = new Uint8Array(entry.content);
  }

  const zipped = zipSync(files, { level });
  return Buffer.from(zipped);
}

export function extractZipBuffer(
  zipBuffer: Buffer,
  maxFiles = MAX_UNZIP_FILES,
  maxTotalBytes = MAX_UNZIP_TOTAL_BYTES,
): Array<{ name: string; mimeType: string; content: Buffer }> {
  const unzipped = unzipSync(new Uint8Array(zipBuffer));
  const results: Array<{ name: string; mimeType: string; content: Buffer }> = [];
  let totalBytes = 0;

  for (const [rawPath, bytes] of Object.entries(unzipped)) {
    if (rawPath.endsWith("/") || rawPath.startsWith("__MACOSX/") || rawPath.includes("/.DS_Store")) {
      continue;
    }
    if (bytes.byteLength === 0) continue;
    if (results.length >= maxFiles) break;
    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`ZIP contents exceed ${Math.round(maxTotalBytes / (1024 * 1024))} MB safety limit.`);
    }
    const cleanPath = sanitizeZipEntryName(rawPath);
    const fileName = cleanPath.split("/").pop() || cleanPath;
    results.push({
      name: fileName,
      mimeType: guessMimeTypeFromName(fileName),
      content: Buffer.from(bytes),
    });
  }

  if (results.length === 0) {
    throw new Error("ZIP archive contained no extractable files.");
  }
  return results;
}

export async function compressImageBuffer(
  input: Buffer,
  options: {
    format?: "jpeg" | "png";
    quality?: number;
    maxWidth?: number;
    maxHeight?: number;
    targetMaxBytes?: number;
  } = {},
): Promise<{
  buffer: Buffer;
  mimeType: string;
  width: number;
  height: number;
  originalBytes: number;
  compressedBytes: number;
}> {
  const originalBytes = input.byteLength;
  const img = await Jimp.fromBuffer(input);

  const maxW = options.maxWidth && options.maxWidth > 0 ? Math.min(options.maxWidth, 6000) : null;
  const maxH = options.maxHeight && options.maxHeight > 0 ? Math.min(options.maxHeight, 6000) : null;
  if (maxW || maxH) {
    const scaleW = maxW && img.width > maxW ? maxW / img.width : 1;
    const scaleH = maxH && img.height > maxH ? maxH / img.height : 1;
    const scale = Math.min(scaleW, scaleH);
    if (scale < 1) {
      img.resize({
        w: Math.max(1, Math.round(img.width * scale)),
        h: Math.max(1, Math.round(img.height * scale)),
      });
    }
  }

  const format = options.format ?? "jpeg";
  if (format === "png") {
    const out = await img.getBuffer(JimpMime.png);
    return {
      buffer: Buffer.from(out),
      mimeType: "image/png",
      width: img.width,
      height: img.height,
      originalBytes,
      compressedBytes: out.byteLength,
    };
  }

  let quality = Math.min(95, Math.max(15, Math.round(options.quality ?? 78)));
  let out = await img.getBuffer(JimpMime.jpeg, { quality });

  if (options.targetMaxBytes && options.targetMaxBytes > 1024) {
    while (out.byteLength > options.targetMaxBytes && quality > 25) {
      quality = Math.max(25, quality - 12);
      out = await img.getBuffer(JimpMime.jpeg, { quality });
    }
    // If still larger than target, scale dimensions down gradually
    let attempts = 0;
    while (out.byteLength > options.targetMaxBytes && img.width > 320 && attempts < 4) {
      attempts += 1;
      img.resize({
        w: Math.max(240, Math.round(img.width * 0.78)),
        h: Math.max(240, Math.round(img.height * 0.78)),
      });
      out = await img.getBuffer(JimpMime.jpeg, { quality });
    }
  }

  return {
    buffer: Buffer.from(out),
    mimeType: "image/jpeg",
    width: img.width,
    height: img.height,
    originalBytes,
    compressedBytes: out.byteLength,
  };
}

export async function compressPdfBuffer(input: Buffer): Promise<{
  buffer: Buffer;
  originalBytes: number;
  compressedBytes: number;
  pageCount: number;
}> {
  const originalBytes = input.byteLength;
  const src = await PDFDocument.load(input, { ignoreEncryption: true });
  const fresh = await PDFDocument.create();
  const indices = src.getPageIndices();
  const copied = await fresh.copyPages(src, indices);
  for (const page of copied) {
    fresh.addPage(page);
  }
  fresh.setTitle("");
  fresh.setAuthor("");
  fresh.setSubject("");
  fresh.setKeywords([]);
  fresh.setProducer("");
  fresh.setCreator("");

  const saved = Buffer.from(await fresh.save({ useObjectStreams: true, addDefaultPage: false }));
  const best = saved.byteLength < originalBytes ? saved : input;
  return {
    buffer: best,
    originalBytes,
    compressedBytes: best.byteLength,
    pageCount: indices.length,
  };
}
