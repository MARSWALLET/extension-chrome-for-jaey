import { eq } from "drizzle-orm";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import { extractText } from "unpdf";
import type { LibraryFileDto } from "@agent/shared";
import { schema, type Database } from "../db/index.js";

export const MAX_LIBRARY_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_LIBRARY_BODY_LIMIT = 40 * 1024 * 1024;
export const EXTRACT_TEXT_LIMIT = 50_000;

type LibraryFileMeta = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  source: "user" | "agent";
  extractedText: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export function toLibraryFileDto(row: LibraryFileMeta, includeText = false): LibraryFileDto {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    source: row.source,
    extractedText: includeText ? row.extractedText : row.extractedText ? row.extractedText.slice(0, 400) : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function decodeBase64Payload(dataBase64: string): Buffer {
  const cleaned = dataBase64.includes(",") ? dataBase64.slice(dataBase64.indexOf(",") + 1) : dataBase64;
  return Buffer.from(cleaned, "base64");
}

export async function extractFileText(name: string, mimeType: string, content: Buffer): Promise<string | null> {
  const lower = name.toLowerCase();
  const isText =
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    /\.(txt|md|csv|json|xml|html|log)$/.test(lower);

  if (isText) {
    return content.toString("utf8").replace(/\u0000/g, "").slice(0, EXTRACT_TEXT_LIMIT);
  }

  const isDocx =
    lower.endsWith(".docx") ||
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (isDocx) {
    try {
      const res = await mammoth.extractRawText({ buffer: content });
      const trimmed = (res.value ?? "").replace(/\u0000/g, "").trim();
      return trimmed ? trimmed.slice(0, EXTRACT_TEXT_LIMIT) : null;
    } catch {
      return null;
    }
  }

  const isSpreadsheet =
    lower.endsWith(".xlsx") ||
    lower.endsWith(".xls") ||
    mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    mimeType === "application/vnd.ms-excel";
  if (isSpreadsheet) {
    try {
      const wb = XLSX.read(content, { type: "buffer" });
      const parts: string[] = [];
      for (const sheetName of wb.SheetNames.slice(0, 10)) {
        const ws = wb.Sheets[sheetName];
        if (!ws) continue;
        const csv = XLSX.utils.sheet_to_csv(ws).trim();
        if (csv) parts.push(`## Sheet: ${sheetName}\n${csv}`);
      }
      const joined = parts.join("\n\n").replace(/\u0000/g, "").trim();
      return joined ? joined.slice(0, EXTRACT_TEXT_LIMIT) : null;
    } catch {
      return null;
    }
  }

  const isPdf = mimeType === "application/pdf" || lower.endsWith(".pdf");
  if (!isPdf) return null;

  try {
    const result = await extractText(new Uint8Array(content), { mergePages: true });
    const text = Array.isArray(result.text) ? result.text.join("\n") : String(result.text ?? "");
    const trimmed = text.replace(/\u0000/g, "").trim();
    return trimmed ? trimmed.slice(0, EXTRACT_TEXT_LIMIT) : null;
  } catch {
    return null;
  }
}

export async function saveLibraryFile(params: {
  db: Database;
  name: string;
  mimeType: string;
  content: Buffer;
  source: "user" | "agent";
  extractedTextOverride?: string | null;
}): Promise<typeof schema.libraryFiles.$inferSelect> {
  const { db, name, mimeType, content, source, extractedTextOverride } = params;
  if (content.byteLength === 0) {
    throw new Error("File is empty.");
  }
  if (content.byteLength > MAX_LIBRARY_FILE_BYTES) {
    throw new Error(`File is larger than ${Math.round(MAX_LIBRARY_FILE_BYTES / (1024 * 1024))} MB.`);
  }

  const extractedText =
    extractedTextOverride !== undefined
      ? extractedTextOverride
      : await extractFileText(name, mimeType, content);
  const [created] = await db
    .insert(schema.libraryFiles)
    .values({
      name,
      mimeType: mimeType || "application/octet-stream",
      sizeBytes: content.byteLength,
      content,
      extractedText,
      source,
    })
    .returning();

  if (!created) {
    throw new Error("Failed to save file.");
  }
  return created;
}

export async function getLibraryFile(db: Database, id: string) {
  const [row] = await db.select().from(schema.libraryFiles).where(eq(schema.libraryFiles.id, id)).limit(1);
  return row ?? null;
}
