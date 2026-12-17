import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";

const PAGE_SIZES = {
  letter: { width: 612, height: 792 },
  a4: { width: 595.28, height: 841.89 },
} as const;

const MARGIN = 52;

const THEME_ACCENTS: Record<string, ReturnType<typeof rgb>> = {
  slate: rgb(0.18, 0.22, 0.3),
  blue: rgb(0.15, 0.39, 0.85),
  emerald: rgb(0.06, 0.55, 0.39),
  amber: rgb(0.78, 0.45, 0.05),
  rose: rgb(0.78, 0.16, 0.32),
};

const TEXT_COLOR = rgb(0.15, 0.16, 0.2);
const HEADING_COLOR = rgb(0.09, 0.11, 0.17);
const MUTED_COLOR = rgb(0.45, 0.47, 0.52);
const BORDER_COLOR = rgb(0.84, 0.86, 0.9);
const SURFACE_COLOR = rgb(0.96, 0.97, 0.985);

function resolveAccentColor(theme?: string): ReturnType<typeof rgb> {
  if (!theme) return THEME_ACCENTS.slate!;
  const key = theme.trim().toLowerCase();
  if (THEME_ACCENTS[key]) return THEME_ACCENTS[key]!;
  const hex = /^#?([0-9a-f]{6})$/i.exec(key);
  if (hex?.[1]) {
    const n = parseInt(hex[1], 16);
    return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
  }
  return THEME_ACCENTS.slate!;
}

/**
 * Standard PDF fonts only support WinAnsi characters. Replace common "smart" characters
 * and strip anything else so pdf-lib never throws while encoding text.
 */
export function sanitizePdfText(font: PDFFont, text: string): string {
  const normalized = text
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[\u00A0\u2007\u202F]/g, " ")
    .replace(/\t/g, "    ");
  const supported = new Set(font.getCharacterSet());
  let out = "";
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n" || supported.has(code)) out += ch;
    else out += "?";
  }
  return out;
}

function wrapByWidth(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    let rest = word;
    while (font.widthOfTextAtSize(rest, size) > maxWidth && rest.length > 1) {
      let cut = rest.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut--;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    current = rest;
  }
  if (current) lines.push(current);
  return lines;
}

async function embedImageBuffer(pdf: PDFDocument, buf: Buffer, mimeType?: string): Promise<PDFImage> {
  const lower = (mimeType ?? "").toLowerCase();
  const isPng =
    lower.includes("png") ||
    (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47);
  if (isPng) return pdf.embedPng(buf);
  try {
    return await pdf.embedJpg(buf);
  } catch {
    return pdf.embedPng(buf);
  }
}

type Block =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "bullet"; text: string; marker: string }
  | { kind: "quote"; text: string }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "paragraph"; text: string }
  | { kind: "rule" };

function parseTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim().replace(/\*\*/g, ""));
}

/** Rich light markdown: headings, lists, blockquotes, pipe tables, horizontal rules. */
function parseBlocks(paragraphs: string[]): Block[] {
  const blocks: Block[] = [];
  for (const raw of paragraphs) {
    const lines = raw.replace(/\r\n/g, "\n").split("\n");
    let buffer: string[] = [];
    const flush = () => {
      const text = buffer.join(" ").trim();
      if (text) blocks.push({ kind: "paragraph", text });
      buffer = [];
    };

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();

      // Detect Markdown pipe table
      if (
        trimmed.includes("|") &&
        i + 1 < lines.length &&
        /^\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1]!.trim())
      ) {
        flush();
        const headers = parseTableCells(trimmed);
        i += 1; // skip separator row
        const rows: string[][] = [];
        while (i + 1 < lines.length && lines[i + 1]!.trim().includes("|")) {
          i += 1;
          rows.push(parseTableCells(lines[i]!));
        }
        if (headers.length > 0) {
          blocks.push({ kind: "table", headers, rows });
        }
        continue;
      }

      const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
      const bullet = /^[-*\u2022]\s+(.*)$/.exec(trimmed);
      const numbered = /^(\d+[.)])\s+(.*)$/.exec(trimmed);
      const quote = /^>\s?(.*)$/.exec(trimmed);

      if (!trimmed) {
        flush();
      } else if (/^(-{3,}|_{3,}|\*{3,})$/.test(trimmed)) {
        flush();
        blocks.push({ kind: "rule" });
      } else if (heading) {
        flush();
        blocks.push({
          kind: "heading",
          level: Math.min(3, heading[1]!.length) as 1 | 2 | 3,
          text: heading[2]!.replace(/\*\*/g, ""),
        });
      } else if (bullet) {
        flush();
        blocks.push({ kind: "bullet", marker: "\u2022", text: bullet[1]!.replace(/\*\*/g, "") });
      } else if (numbered) {
        flush();
        blocks.push({ kind: "bullet", marker: numbered[1]!, text: numbered[2]!.replace(/\*\*/g, "") });
      } else if (quote) {
        flush();
        blocks.push({ kind: "quote", text: quote[1]!.replace(/\*\*/g, "") });
      } else {
        buffer.push(trimmed.replace(/\*\*/g, ""));
      }
    }
    flush();
  }
  return blocks;
}

export interface CreatePdfOptions {
  subtitle?: string;
  meta?: Record<string, string>;
  pageSize?: "letter" | "a4";
  theme?: string;
  footer?: string;
  images?: Array<{ buffer: Buffer; mimeType?: string; caption?: string; width?: number }>;
  signature?: {
    imageBuffer?: Buffer;
    imageMimeType?: string;
    signerName?: string;
    signerTitle?: string;
    date?: string;
  };
}

async function drawDocument(
  pdf: PDFDocument,
  title: string | null,
  paragraphs: string[],
  options: CreatePdfOptions = {},
) {
  const { width: pageWidth, height: pageHeight } = PAGE_SIZES[options.pageSize ?? "letter"];
  const contentWidth = pageWidth - MARGIN * 2;
  const accent = resolveAccentColor(options.theme);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page: PDFPage = pdf.addPage([pageWidth, pageHeight]);
  let y = pageHeight - MARGIN;

  const ensureSpace = (needed: number) => {
    if (y - needed < MARGIN + 18) {
      page = pdf.addPage([pageWidth, pageHeight]);
      y = pageHeight - MARGIN;
    }
  };

  const drawLines = (
    text: string,
    opts: { f: PDFFont; size: number; color: ReturnType<typeof rgb>; indent?: number; gapAfter: number },
  ) => {
    const indent = opts.indent ?? 0;
    const lineHeight = opts.size * 1.45;
    const safe = sanitizePdfText(opts.f, text);
    for (const line of wrapByWidth(safe, opts.f, opts.size, contentWidth - indent)) {
      ensureSpace(lineHeight);
      page.drawText(line, { x: MARGIN + indent, y: y - opts.size, size: opts.size, font: opts.f, color: opts.color });
      y -= lineHeight;
    }
    y -= opts.gapAfter;
  };

  if (title) {
    // Accent bar at top of first page
    page.drawRectangle({
      x: MARGIN,
      y: y + 12,
      width: 44,
      height: 3.5,
      color: accent,
    });
    drawLines(title, { f: bold, size: 21, color: HEADING_COLOR, gapAfter: options.subtitle ? 2 : 6 });

    if (options.subtitle) {
      drawLines(options.subtitle, { f: font, size: 11.5, color: MUTED_COLOR, gapAfter: 8 });
    }

    const metaEntries = Object.entries(options.meta ?? {}).filter(([, v]) => Boolean(v?.trim()));
    if (metaEntries.length > 0) {
      const boxHeight = Math.ceil(metaEntries.length / 2) * 18 + 14;
      ensureSpace(boxHeight + 10);
      page.drawRectangle({
        x: MARGIN,
        y: y - boxHeight,
        width: contentWidth,
        height: boxHeight,
        color: SURFACE_COLOR,
        borderColor: BORDER_COLOR,
        borderWidth: 0.6,
      });
      const colWidth = contentWidth / 2;
      metaEntries.forEach(([k, v], idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        const mx = MARGIN + 12 + col * colWidth;
        const my = y - 16 - row * 18;
        const label = `${sanitizePdfText(bold, k)}: `;
        page.drawText(label, { x: mx, y: my, size: 9.5, font: bold, color: MUTED_COLOR });
        const lw = bold.widthOfTextAtSize(label, 9.5);
        page.drawText(sanitizePdfText(font, v).slice(0, 44), {
          x: mx + lw,
          y: my,
          size: 9.5,
          font,
          color: HEADING_COLOR,
        });
      });
      y -= boxHeight + 14;
    } else {
      ensureSpace(12);
      page.drawLine({
        start: { x: MARGIN, y: y - 2 },
        end: { x: pageWidth - MARGIN, y: y - 2 },
        thickness: 0.8,
        color: BORDER_COLOR,
      });
      y -= 16;
    }
  }

  for (const block of parseBlocks(paragraphs)) {
    if (block.kind === "heading") {
      const size = block.level === 1 ? 15.5 : block.level === 2 ? 13 : 11.5;
      y -= 6;
      drawLines(block.text, {
        f: bold,
        size,
        color: block.level === 1 ? accent : HEADING_COLOR,
        gapAfter: 4,
      });
    } else if (block.kind === "bullet") {
      const size = 10.5;
      ensureSpace(size * 1.45);
      const marker = sanitizePdfText(font, block.marker);
      page.drawText(marker, { x: MARGIN + 6, y: y - size, size, font: bold, color: accent });
      drawLines(block.text, { f: font, size, color: TEXT_COLOR, indent: 22, gapAfter: 3 });
    } else if (block.kind === "quote") {
      const size = 10.5;
      const safe = sanitizePdfText(font, block.text);
      const lines = wrapByWidth(safe, font, size, contentWidth - 26);
      const boxH = lines.length * (size * 1.45) + 14;
      ensureSpace(boxH + 8);
      page.drawRectangle({
        x: MARGIN,
        y: y - boxH,
        width: contentWidth,
        height: boxH,
        color: SURFACE_COLOR,
      });
      page.drawRectangle({
        x: MARGIN,
        y: y - boxH,
        width: 3,
        height: boxH,
        color: accent,
      });
      let qy = y - 8;
      for (const line of lines) {
        page.drawText(line, { x: MARGIN + 14, y: qy - size, size, font, color: MUTED_COLOR });
        qy -= size * 1.45;
      }
      y -= boxH + 10;
    } else if (block.kind === "table") {
      const cols = Math.max(1, block.headers.length);
      const colW = contentWidth / cols;
      const rowH = 22;
      ensureSpace(rowH * 2 + 12);

      // Header row
      page.drawRectangle({
        x: MARGIN,
        y: y - rowH,
        width: contentWidth,
        height: rowH,
        color: accent,
      });
      block.headers.forEach((h, cIdx) => {
        const text = sanitizePdfText(bold, h).slice(0, 30);
        page.drawText(text, {
          x: MARGIN + cIdx * colW + 8,
          y: y - 14.5,
          size: 9.5,
          font: bold,
          color: rgb(1, 1, 1),
        });
      });
      y -= rowH;

      // Data rows
      block.rows.forEach((row, rIdx) => {
        ensureSpace(rowH + 4);
        if (rIdx % 2 === 1) {
          page.drawRectangle({
            x: MARGIN,
            y: y - rowH,
            width: contentWidth,
            height: rowH,
            color: SURFACE_COLOR,
          });
        }
        page.drawLine({
          start: { x: MARGIN, y: y - rowH },
          end: { x: pageWidth - MARGIN, y: y - rowH },
          thickness: 0.5,
          color: BORDER_COLOR,
        });
        for (let cIdx = 0; cIdx < cols; cIdx += 1) {
          const val = sanitizePdfText(font, row[cIdx] ?? "").slice(0, 34);
          page.drawText(val, {
            x: MARGIN + cIdx * colW + 8,
            y: y - 14.5,
            size: 9.5,
            font,
            color: TEXT_COLOR,
          });
        }
        y -= rowH;
      });
      y -= 12;
    } else if (block.kind === "rule") {
      ensureSpace(14);
      page.drawLine({
        start: { x: MARGIN, y: y - 6 },
        end: { x: pageWidth - MARGIN, y: y - 6 },
        thickness: 0.6,
        color: BORDER_COLOR,
      });
      y -= 16;
    } else {
      drawLines(block.text, { f: font, size: 10.5, color: TEXT_COLOR, gapAfter: 8 });
    }
  }

  // Embedded images (logos, charts, photos)
  for (const imgSpec of options.images ?? []) {
    try {
      const embedded = await embedImageBuffer(pdf, imgSpec.buffer, imgSpec.mimeType);
      const maxW = Math.min(contentWidth, imgSpec.width ?? contentWidth * 0.72);
      const scale = Math.min(1, maxW / embedded.width, 280 / embedded.height);
      const drawW = embedded.width * scale;
      const drawH = embedded.height * scale;
      ensureSpace(drawH + (imgSpec.caption ? 26 : 14));
      page.drawImage(embedded, { x: MARGIN, y: y - drawH, width: drawW, height: drawH });
      y -= drawH + 6;
      if (imgSpec.caption) {
        drawLines(imgSpec.caption, { f: font, size: 9, color: MUTED_COLOR, gapAfter: 10 });
      } else {
        y -= 8;
      }
    } catch {
      // skip invalid image
    }
  }

  // Optional signature block at the bottom of the document
  if (options.signature) {
    const sig = options.signature;
    const blockH = 96;
    ensureSpace(blockH + 12);
    y -= 10;

    if (sig.imageBuffer) {
      try {
        const embedded = await embedImageBuffer(pdf, sig.imageBuffer, sig.imageMimeType);
        const scale = Math.min(160 / embedded.width, 48 / embedded.height, 1);
        const w = embedded.width * scale;
        const h = embedded.height * scale;
        page.drawImage(embedded, { x: MARGIN, y: y - h, width: w, height: h });
      } catch {
        // ignore
      }
    }

    const lineY = y - 52;
    page.drawLine({
      start: { x: MARGIN, y: lineY },
      end: { x: MARGIN + 210, y: lineY },
      thickness: 0.8,
      color: MUTED_COLOR,
    });

    let labelY = lineY - 14;
    if (sig.signerName) {
      page.drawText(sanitizePdfText(bold, sig.signerName), {
        x: MARGIN,
        y: labelY,
        size: 10,
        font: bold,
        color: HEADING_COLOR,
      });
      labelY -= 13;
    }
    const metaLine = [sig.signerTitle, sig.date].filter(Boolean).join(" · ");
    if (metaLine) {
      page.drawText(sanitizePdfText(font, metaLine), {
        x: MARGIN,
        y: labelY,
        size: 9,
        font,
        color: MUTED_COLOR,
      });
    }
  }
}

function addFooterAndPageNumbers(pdf: PDFDocument, font: PDFFont, footer?: string) {
  const pages = pdf.getPages();
  pages.forEach((p, i) => {
    if (footer) {
      p.drawText(sanitizePdfText(font, footer).slice(0, 90), {
        x: MARGIN,
        y: 26,
        size: 8.5,
        font,
        color: MUTED_COLOR,
      });
    }
    const label = `${i + 1} / ${pages.length}`;
    const width = font.widthOfTextAtSize(label, 8.5);
    p.drawText(label, {
      x: footer ? p.getWidth() - MARGIN - width : (p.getWidth() - width) / 2,
      y: 26,
      size: 8.5,
      font,
      color: MUTED_COLOR,
    });
  });
}

export async function createPdfBuffer(
  title: string,
  paragraphs: string[],
  options: CreatePdfOptions = {},
): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setCreator("Personal Browser Agent");
  await drawDocument(pdf, title, paragraphs, options);
  addFooterAndPageNumbers(pdf, await pdf.embedFont(StandardFonts.Helvetica), options.footer);
  return Buffer.from(await pdf.save());
}

export async function appendPdfPage(existing: Buffer, paragraphs: string[]): Promise<Buffer> {
  const pdf = await PDFDocument.load(existing, { ignoreEncryption: true });
  await drawDocument(pdf, null, paragraphs);
  return Buffer.from(await pdf.save());
}

export async function stampPdfText(params: {
  existing: Buffer;
  text: string;
  pageIndex?: number;
  x?: number;
  y?: number;
  fontSize?: number;
}): Promise<Buffer> {
  const pdf = await PDFDocument.load(params.existing, { ignoreEncryption: true });
  const pages = pdf.getPages();
  const page = pages[params.pageIndex ?? 0] ?? pages[0];
  if (!page) {
    throw new Error("PDF has no pages to stamp.");
  }
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText(sanitizePdfText(font, params.text.slice(0, 240)), {
    x: params.x ?? MARGIN,
    y: params.y ?? 36,
    size: params.fontSize ?? 12,
    font,
    color: TEXT_COLOR,
  });
  return Buffer.from(await pdf.save());
}

export async function stampPdfImage(params: {
  existing: Buffer;
  imageBuffer: Buffer;
  imageMimeType?: string;
  pageIndex?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  caption?: string;
}): Promise<Buffer> {
  const pdf = await PDFDocument.load(params.existing, { ignoreEncryption: true });
  const pages = pdf.getPages();
  const targetIdx =
    params.pageIndex !== undefined
      ? params.pageIndex < 0
        ? Math.max(0, pages.length + params.pageIndex)
        : params.pageIndex
      : pages.length - 1;
  const page = pages[targetIdx] ?? pages[pages.length - 1];
  if (!page) {
    throw new Error("PDF has no pages to stamp.");
  }

  const embedded = await embedImageBuffer(pdf, params.imageBuffer, params.imageMimeType);
  const defaultWidth = 150;
  const width = params.width ?? defaultWidth;
  const height = params.height ?? (embedded.height / embedded.width) * width;
  const x = params.x ?? MARGIN;
  const y = params.y ?? 72;

  page.drawImage(embedded, { x, y, width, height });

  if (params.caption?.trim()) {
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    page.drawText(sanitizePdfText(font, params.caption.trim()).slice(0, 120), {
      x,
      y: Math.max(18, y - 14),
      size: 9,
      font,
      color: MUTED_COLOR,
    });
  }

  return Buffer.from(await pdf.save());
}

export async function mergePdfBuffers(buffers: Buffer[]): Promise<Buffer> {
  const out = await PDFDocument.create();
  for (const buf of buffers) {
    const src = await PDFDocument.load(buf, { ignoreEncryption: true });
    const copied = await out.copyPages(src, src.getPageIndices());
    for (const page of copied) out.addPage(page);
  }
  return Buffer.from(await out.save());
}

function normalizePageIndices(pages: number[], total: number): number[] {
  const set = new Set<number>();
  for (const p of pages) {
    if (Number.isInteger(p) && p >= 0 && p < total) set.add(p);
  }
  return [...set].sort((a, b) => a - b);
}

/** Keep only the listed 0-based pages, in the order given. */
export async function extractPdfPages(existing: Buffer, pages: number[]): Promise<Buffer> {
  const src = await PDFDocument.load(existing, { ignoreEncryption: true });
  const valid = pages.filter((p) => Number.isInteger(p) && p >= 0 && p < src.getPageCount());
  if (valid.length === 0) throw new Error(`No valid pages. The PDF has ${src.getPageCount()} pages (0-based).`);
  const out = await PDFDocument.create();
  const copied = await out.copyPages(src, valid);
  for (const page of copied) out.addPage(page);
  return Buffer.from(await out.save());
}

export async function removePdfPages(existing: Buffer, pages: number[]): Promise<Buffer> {
  const pdf = await PDFDocument.load(existing, { ignoreEncryption: true });
  const indices = normalizePageIndices(pages, pdf.getPageCount());
  if (indices.length === 0) throw new Error(`No valid pages. The PDF has ${pdf.getPageCount()} pages (0-based).`);
  if (indices.length >= pdf.getPageCount()) throw new Error("Cannot remove every page from a PDF.");
  for (const idx of indices.reverse()) pdf.removePage(idx);
  return Buffer.from(await pdf.save());
}

export async function rotatePdfPages(existing: Buffer, pages: number[] | undefined, angle: number): Promise<Buffer> {
  if (![90, 180, 270, -90].includes(angle)) throw new Error("Rotation must be 90, 180, or 270 degrees.");
  const pdf = await PDFDocument.load(existing, { ignoreEncryption: true });
  const all = pdf.getPages();
  const targets = pages && pages.length > 0 ? normalizePageIndices(pages, all.length) : all.map((_, i) => i);
  for (const idx of targets) {
    const page = all[idx]!;
    page.setRotation(degrees((page.getRotation().angle + angle + 360) % 360));
  }
  return Buffer.from(await pdf.save());
}

export interface PdfFormField {
  name: string;
  type: string;
  value: string | boolean | null;
  options?: string[];
}

export async function listPdfFormFields(existing: Buffer): Promise<PdfFormField[]> {
  try {
    const pdf = await PDFDocument.load(existing, { ignoreEncryption: true });
    return pdf
      .getForm()
      .getFields()
      .map((field) => {
        const type = field.constructor.name.replace(/^PDF/, "");
        const f = field as unknown as {
          getText?: () => string | undefined;
          isChecked?: () => boolean;
          getSelected?: () => string[] | string | undefined;
          getOptions?: () => string[];
        };
        let value: string | boolean | null = null;
        if (f.getText) value = f.getText() ?? "";
        else if (f.isChecked) value = f.isChecked();
        else if (f.getSelected) {
          const sel = f.getSelected();
          value = Array.isArray(sel) ? sel.join(", ") : (sel ?? null);
        }
        return {
          name: field.getName(),
          type,
          value,
          ...(f.getOptions ? { options: f.getOptions() } : {}),
        };
      });
  } catch {
    return [];
  }
}

export async function fillPdfForm(
  existing: Buffer,
  values: Record<string, string>,
  flatten = false,
): Promise<{ buffer: Buffer; filled: string[]; missing: string[] }> {
  const pdf = await PDFDocument.load(existing, { ignoreEncryption: true });
  const form = pdf.getForm();
  const fields = new Map(form.getFields().map((f) => [f.getName(), f]));
  if (fields.size === 0) throw new Error("This PDF has no fillable form fields. Use stamp_text or stamp_image instead.");
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const filled: string[] = [];
  const missing: string[] = [];

  for (const [name, raw] of Object.entries(values)) {
    const field = fields.get(name);
    if (!field) {
      missing.push(name);
      continue;
    }
    const f = field as unknown as {
      setText?: (v: string) => void;
      check?: () => void;
      uncheck?: () => void;
      select?: (v: string) => void;
    };
    if (f.setText) f.setText(sanitizePdfText(font, raw));
    else if (f.check && f.uncheck) (/^(true|yes|1|on|x|checked)$/i.test(raw.trim()) ? f.check() : f.uncheck());
    else if (f.select) f.select(raw);
    else {
      missing.push(name);
      continue;
    }
    filled.push(name);
  }

  form.updateFieldAppearances(font);
  if (flatten) form.flatten();
  return { buffer: Buffer.from(await pdf.save()), filled, missing };
}

export async function getPdfPageCount(existing: Buffer): Promise<number | null> {
  try {
    const pdf = await PDFDocument.load(existing, { ignoreEncryption: true });
    return pdf.getPageCount();
  } catch {
    return null;
  }
}

export function ensurePdfName(name: string): string {
  const trimmed = name.trim() || "document";
  return trimmed.toLowerCase().endsWith(".pdf") ? trimmed : `${trimmed}.pdf`;
}
