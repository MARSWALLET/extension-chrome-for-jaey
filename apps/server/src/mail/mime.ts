export interface ParsedMimeEmail {
  plainBody: string;
  htmlBody: string | null;
}

/**
 * Decodes MIME quoted-printable encoding (=3D -> =, soft line breaks =\r\n removed,
 * UTF-8 hex sequences decoded properly).
 */
export function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    if (
      unfolded[i] === "=" &&
      i + 2 < unfolded.length &&
      /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))
    ) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = unfolded.charCodeAt(i);
      if (code < 128) {
        bytes.push(code);
      } else {
        for (const b of Buffer.from(unfolded[i]!, "utf8")) {
          bytes.push(b);
        }
      }
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodePartBody(body: string, transferEncoding: string): string {
  const enc = transferEncoding.trim().toLowerCase();
  if (enc === "base64") {
    try {
      return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {
      return body;
    }
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(body);
  }
  return body;
}

function parseHeaders(headerBlock: string): Record<string, string> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const headers: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key) headers[key] = val;
  }
  return headers;
}

function extractBoundary(contentType: string): string | null {
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  return match?.[1] ?? match?.[2] ?? null;
}

export function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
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
}

function walkMimeEntity(raw: string, out: { plain: string[]; html: string[] }, depth = 0) {
  if (depth > 6 || !raw.trim()) return;
  const splitMatch = /\r?\n\r?\n/.exec(raw);
  if (!splitMatch) {
    out.plain.push(raw.trim());
    return;
  }

  const headerText = raw.slice(0, splitMatch.index);
  const bodyText = raw.slice(splitMatch.index + splitMatch[0].length);
  const headers = parseHeaders(headerText);
  const contentType = (headers["content-type"] ?? "text/plain").toLowerCase();
  const encoding = headers["content-transfer-encoding"] ?? "";
  const disposition = (headers["content-disposition"] ?? "").toLowerCase();

  if (disposition.startsWith("attachment")) return;

  if (contentType.startsWith("multipart/")) {
    const boundary = extractBoundary(headers["content-type"] ?? "");
    if (!boundary) return;
    const delimiter = `--${boundary}`;
    const chunks = bodyText.split(delimiter);
    for (let i = 1; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      if (chunk.startsWith("--")) break;
      const trimmed = chunk.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      if (trimmed) walkMimeEntity(trimmed, out, depth + 1);
    }
    return;
  }

  const decoded = decodePartBody(bodyText, encoding).replace(/\u0000/g, "").trim();
  if (!decoded) return;

  if (contentType.includes("text/html") || (!contentType.includes("text/plain") && /<html[\s>]|<body[\s>]|<div[\s>]/i.test(decoded))) {
    out.html.push(decoded);
  } else if (contentType.includes("text/plain") || !headers["content-type"]) {
    // Handle mislabeled HTML sent without text/html header
    if (/^\s*(<!doctype\s+html|<html[\s>])/i.test(decoded)) {
      out.html.push(decoded);
    } else {
      out.plain.push(decoded);
    }
  }
}

export function parseRawMimeEmail(raw: string): ParsedMimeEmail {
  const out = { plain: [] as string[], html: [] as string[] };
  walkMimeEntity(raw, out);

  const htmlBody = out.html.length > 0 ? out.html.join("\n").slice(0, 100_000) : null;
  let plainBody = out.plain.join("\n\n").trim();
  if (!plainBody && htmlBody) {
    plainBody = htmlToPlainText(htmlBody);
  }

  return {
    plainBody: plainBody.slice(0, 30_000),
    htmlBody,
  };
}
