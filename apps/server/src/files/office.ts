import * as XLSX from "xlsx";

export function createSpreadsheetBuffer(params: {
  name: string;
  format?: "xlsx" | "csv";
  sheets: Array<{ name?: string; rows: Array<Array<string | number | boolean | null>> }>;
}): { buffer: Buffer; mimeType: string; fileName: string } {
  const format = params.format === "csv" || params.name.toLowerCase().endsWith(".csv") ? "csv" : "xlsx";
  if (!params.sheets.length || !params.sheets[0]?.rows?.length) {
    throw new Error("At least one sheet with rows is required.");
  }

  const wb = XLSX.utils.book_new();
  params.sheets.forEach((sheet, idx) => {
    const safeName = (sheet.name?.trim() || `Sheet${idx + 1}`).replace(/[\\/?*[\]:]/g, "_").slice(0, 31);
    const ws = XLSX.utils.aoa_to_sheet(sheet.rows);
    XLSX.utils.book_append_sheet(wb, ws, safeName);
  });

  if (format === "csv") {
    const firstSheet = wb.Sheets[wb.SheetNames[0]!]!;
    const csv = XLSX.utils.sheet_to_csv(firstSheet);
    const fileName = params.name.toLowerCase().endsWith(".csv") ? params.name : `${params.name}.csv`;
    return {
      buffer: Buffer.from(csv, "utf8"),
      mimeType: "text/csv",
      fileName,
    };
  }

  const out = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const fileName = params.name.toLowerCase().endsWith(".xlsx") ? params.name : `${params.name}.xlsx`;
  return {
    buffer: Buffer.from(out),
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    fileName,
  };
}

export async function fetchWebPageText(rawUrl: string, maxChars = 12_000): Promise<{
  url: string;
  status: number;
  contentType: string;
  title: string | null;
  text: string;
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http(s) URLs are allowed.");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host === "server" ||
    host === "postgres" ||
    host === "chrome" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === "::1"
  ) {
    throw new Error("Blocked private or internal host URL.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  const resp = await fetch(parsed.toString(), {
    signal: controller.signal,
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; PersonalBrowserAgent/1.0)",
      Accept: "text/html,application/json,text/plain,*/*",
    },
  }).finally(() => clearTimeout(timeout));

  const contentType = (resp.headers.get("content-type") ?? "text/plain").split(";")[0]!.trim().toLowerCase();
  const raw = await resp.text();
  const safeMax = Math.min(20_000, Math.max(500, maxChars));

  if (contentType.includes("html")) {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
    const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim() || null;
    const cleaned = raw
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<(br|p|div|li|tr|h[1-6])[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .replace(/[ \t]{2,}/g, " ")
      .trim();

    return {
      url: resp.url || parsed.toString(),
      status: resp.status,
      contentType,
      title,
      text: cleaned.slice(0, safeMax),
    };
  }

  return {
    url: resp.url || parsed.toString(),
    status: resp.status,
    contentType,
    title: null,
    text: raw.trim().slice(0, safeMax),
  };
}
