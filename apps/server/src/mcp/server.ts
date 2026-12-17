import { basename } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, desc, eq, ilike, isNull } from "drizzle-orm";
import { z } from "zod";
import type { BrowserToolName } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { extractFileExcerpt, formatReadPageForModel } from "../agent/token-opt.js";
import { getLibraryFile, saveLibraryFile, toLibraryFileDto } from "../files/library.js";
import {
  appendPdfPage,
  createPdfBuffer,
  ensurePdfName,
  extractPdfPages,
  fillPdfForm,
  getPdfPageCount,
  listPdfFormFields,
  mergePdfBuffers,
  removePdfPages,
  rotatePdfPages,
  stampPdfImage,
  stampPdfText,
} from "../files/pdf.js";
import { sendOutboundEmail } from "../mail/send.js";
import { decryptSecret } from "../crypto/secret.js";
import { generateTotpCode, type TotpAlgorithm } from "../auth/totp.js";
import {
  compressImageBuffer,
  compressPdfBuffer,
  createZipBuffer,
  ensureZipName,
  extractZipBuffer,
} from "../files/archive.js";
import { createSpreadsheetBuffer, fetchWebPageText } from "../files/office.js";
import { generateQrPngBuffer, scanQrFromImageBuffer } from "../files/qr.js";
import {
  MAX_STUDIO_SCENES,
  STUDIO_TRANSITIONS,
  ensureMp4Name,
  renderStudioVideo,
  type NormalizedRect,
  type StudioAspectRatio,
  type StudioScene,
  type StudioTheme,
  type StudioTransition,
} from "../studio/render.js";
import { resolveStudioSettings } from "../studio/tts.js";
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  runTerminalCommand,
  writeWorkspaceFile,
} from "../terminal/manager.js";
import type { WsHub } from "../ws/hub.js";

// Shared storyboard buffer across stateless MCP HTTP requests (cleared on render or explicit clear)
const mcpStudioScenes: StudioScene[] = [];

function okText(data: unknown) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text" as const, text }] };
}

function errText(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

export function createExposedMcpServer(deps: {
  config: ServerConfig;
  db: Database;
  hub: WsHub;
}): McpServer {
  const { config, db, hub } = deps;

  const server = new McpServer({
    name: "personal-browser-agent",
    version: "1.0.0",
  });

  async function resolveBrowser(requested?: string): Promise<
    { ok: true; id: string; name: string } | { ok: false; error: string }
  > {
    const rows = await db
      .select()
      .from(schema.browsers)
      .where(isNull(schema.browsers.revokedAt))
      .orderBy(desc(schema.browsers.createdAt));

    const online = rows.filter((b) => hub.isBrowserOnline(b.id));
    if (online.length === 0) {
      return { ok: false, error: "No paired Chrome browser is currently online." };
    }

    const req = requested?.trim();
    if (req) {
      const exactId = online.find((b) => b.id === req);
      if (exactId) return { ok: true, id: exactId.id, name: exactId.name };
      const byName = online.find((b) => b.name.trim().toLowerCase() === req.toLowerCase());
      if (byName) return { ok: true, id: byName.id, name: byName.name };
      return {
        ok: false,
        error: `Browser "${req}" is not online. Online browsers: ${online.map((b) => `${b.name} (${b.id})`).join(", ")}`,
      };
    }

    if (online.length === 1) {
      return { ok: true, id: online[0]!.id, name: online[0]!.name };
    }

    return {
      ok: false,
      error: `Multiple browsers are online. Pass browserId (UUID or name): ${online.map((b) => `${b.name} (${b.id})`).join(", ")}`,
    };
  }

  async function runBrowserTool(
    tool: BrowserToolName,
    args: Record<string, unknown>,
    browserId?: string,
  ) {
    const target = await resolveBrowser(browserId);
    if (!target.ok) return errText(target.error);
    const res = await hub.callBrowserTool(target.id, tool, args);
    if (!res.ok) return errText(res.error ?? `${tool} failed.`);
    return okText(res.data ?? { ok: true });
  }

  // --- Browser tools ---

  server.tool(
    "list_browsers",
    "List all paired Chrome browsers and whether each one is currently online.",
    {},
    async () => {
      const rows = await db
        .select()
        .from(schema.browsers)
        .where(isNull(schema.browsers.revokedAt))
        .orderBy(desc(schema.browsers.createdAt));
      return okText(
        rows.map((b) => ({
          id: b.id,
          name: b.name,
          online: hub.isBrowserOnline(b.id),
          lastSeenAt: b.lastSeenAt?.toISOString() ?? null,
        })),
      );
    },
  );

  server.tool(
    "list_tabs",
    "List open tabs in a paired Chrome browser.",
    { browserId: z.string().optional().describe("Browser UUID or exact name (optional if only 1 browser is online)") },
    async ({ browserId }) => runBrowserTool("list_tabs", {}, browserId),
  );

  server.tool(
    "open_tab",
    "Open a new tab in Chrome.",
    {
      url: z.string().optional().describe("Optional URL to open"),
      browserId: z.string().optional(),
    },
    async ({ url, browserId }) => runBrowserTool("open_tab", { ...(url ? { url } : {}) }, browserId),
  );

  server.tool(
    "switch_tab",
    "Switch to an open Chrome tab by tabId.",
    {
      tabId: z.number().int().positive(),
      browserId: z.string().optional(),
    },
    async ({ tabId, browserId }) => runBrowserTool("switch_tab", { tabId }, browserId),
  );

  server.tool(
    "close_tab",
    "Close a Chrome tab by tabId.",
    {
      tabId: z.number().int().positive(),
      browserId: z.string().optional(),
    },
    async ({ tabId, browserId }) => runBrowserTool("close_tab", { tabId }, browserId),
  );

  server.tool(
    "navigate",
    "Navigate a Chrome tab to a URL.",
    {
      url: z.string().min(1),
      tabId: z.number().int().positive().optional(),
      browserId: z.string().optional(),
    },
    async ({ url, tabId, browserId }) =>
      runBrowserTool("navigate", { url, ...(tabId ? { tabId } : {}) }, browserId),
  );

  server.tool(
    "read_page",
    "Read the active tab's URL, title, visible text, and interactive elements (with ref IDs like e1, e2). Defaults to compact mode; pass detail='full' for raw JSON + coordinates.",
    {
      tabId: z.number().int().positive().optional(),
      includeIframes: z.boolean().optional(),
      detail: z.enum(["compact", "full"]).optional(),
      browserId: z.string().optional(),
    },
    async ({ tabId, includeIframes, detail, browserId }) => {
      const target = await resolveBrowser(browserId);
      if (!target.ok) return errText(target.error);
      const res = await hub.callBrowserTool(target.id, "read_page", {
        ...(tabId ? { tabId } : {}),
        ...(includeIframes !== undefined ? { includeIframes } : {}),
      });
      if (!res.ok) return errText(res.error ?? "read_page failed.");
      return okText(formatReadPageForModel(res.data, detail ?? "compact"));
    },
  );

  server.tool(
    "screenshot",
    "Capture a PNG screenshot of the visible Chrome tab.",
    {
      tabId: z.number().int().positive().optional(),
      browserId: z.string().optional(),
    },
    async ({ tabId, browserId }) => {
      const target = await resolveBrowser(browserId);
      if (!target.ok) return errText(target.error);
      const res = await hub.callBrowserTool(target.id, "screenshot", {
        ...(tabId ? { tabId } : {}),
      });
      if (!res.ok) return errText(res.error ?? "screenshot failed.");
      if (res.screenshotBase64) {
        return {
          content: [
            { type: "image" as const, data: res.screenshotBase64, mimeType: "image/png" },
            { type: "text" as const, text: JSON.stringify(res.data ?? { ok: true }) },
          ],
        };
      }
      return okText(res.data ?? { ok: true });
    },
  );

  server.tool(
    "click",
    "Click an interactive element using its ref from read_page (e.g. e3).",
    {
      ref: z.string().min(1),
      tabId: z.number().int().positive().optional(),
      button: z.enum(["left", "right"]).optional(),
      doubleClick: z.boolean().optional(),
      browserId: z.string().optional(),
    },
    async ({ ref, tabId, button, doubleClick, browserId }) =>
      runBrowserTool(
        "click",
        {
          ref,
          ...(tabId ? { tabId } : {}),
          ...(button ? { button } : {}),
          ...(doubleClick !== undefined ? { doubleClick } : {}),
        },
        browserId,
      ),
  );

  server.tool(
    "type_text",
    "Type text into an input, textarea, or rich editor using its ref from read_page.",
    {
      ref: z.string().min(1),
      text: z.string(),
      clearFirst: z.boolean().optional(),
      submit: z.boolean().optional(),
      tabId: z.number().int().positive().optional(),
      browserId: z.string().optional(),
    },
    async ({ ref, text, clearFirst, submit, tabId, browserId }) =>
      runBrowserTool(
        "type_text",
        {
          ref,
          text,
          ...(clearFirst !== undefined ? { clearFirst } : {}),
          ...(submit !== undefined ? { submit } : {}),
          ...(tabId ? { tabId } : {}),
        },
        browserId,
      ),
  );

  server.tool(
    "press_key",
    "Press a keyboard key (e.g. Enter, Escape, Tab, ArrowDown).",
    {
      key: z.string().min(1),
      modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).optional(),
      tabId: z.number().int().positive().optional(),
      browserId: z.string().optional(),
    },
    async ({ key, modifiers, tabId, browserId }) =>
      runBrowserTool(
        "press_key",
        { key, ...(modifiers ? { modifiers } : {}), ...(tabId ? { tabId } : {}) },
        browserId,
      ),
  );

  server.tool(
    "select_option",
    "Select an option in a <select> dropdown using its ref from read_page.",
    {
      ref: z.string().min(1),
      value: z.string().min(1),
      tabId: z.number().int().positive().optional(),
      browserId: z.string().optional(),
    },
    async ({ ref, value, tabId, browserId }) =>
      runBrowserTool("select_option", { ref, value, ...(tabId ? { tabId } : {}) }, browserId),
  );

  server.tool(
    "scroll",
    "Scroll the page up, down, left, or right.",
    {
      direction: z.enum(["up", "down", "left", "right"]),
      amount: z.number().int().min(50).max(5000).optional(),
      tabId: z.number().int().positive().optional(),
      browserId: z.string().optional(),
    },
    async ({ direction, amount, tabId, browserId }) =>
      runBrowserTool("scroll", { direction, ...(amount ? { amount } : {}), ...(tabId ? { tabId } : {}) }, browserId),
  );

  server.tool(
    "wait_for",
    "Wait for a duration in ms or until specific text appears on the page.",
    {
      ms: z.number().int().min(100).max(30000).optional(),
      text: z.string().min(1).optional(),
      tabId: z.number().int().positive().optional(),
      browserId: z.string().optional(),
    },
    async ({ ms, text, tabId, browserId }) =>
      runBrowserTool("wait_for", { ...(ms ? { ms } : {}), ...(text ? { text } : {}), ...(tabId ? { tabId } : {}) }, browserId),
  );

  server.tool(
    "upload_library_file",
    "Upload a saved file or PDF from the File Library into a webpage <input type='file'> element ref.",
    {
      ref: z.string().min(1),
      libraryFileId: z.string().uuid(),
      tabId: z.number().int().positive().optional(),
      browserId: z.string().optional(),
    },
    async ({ ref, libraryFileId, tabId, browserId }) => {
      const file = await getLibraryFile(db, libraryFileId);
      if (!file) return errText(`Library file "${libraryFileId}" not found.`);
      return runBrowserTool(
        "upload_file",
        {
          ref,
          fileName: file.name,
          mimeType: file.mimeType,
          dataBase64: file.content.toString("base64"),
          ...(tabId ? { tabId } : {}),
        },
        browserId,
      );
    },
  );

  // --- Email tools ---

  server.tool(
    "list_emails",
    "List recent inbound and outbound emails in your mailbox.",
    {
      direction: z.enum(["all", "inbound", "outbound"]).optional(),
      toAddress: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    async ({ direction = "all", toAddress, limit = 15 }) => {
      const conditions = [];
      if (direction === "inbound" || direction === "outbound") {
        conditions.push(eq(schema.emails.direction, direction));
      }
      if (toAddress?.trim()) {
        conditions.push(ilike(schema.emails.toAddress, `%${toAddress.trim()}%`));
      }
      const rows = await db
        .select()
        .from(schema.emails)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(schema.emails.createdAt))
        .limit(limit);
      return okText(
        rows.map((e) => ({
          id: e.id,
          direction: e.direction,
          from: e.fromAddress,
          to: e.toAddress,
          subject: e.subject,
          preview: e.plainBody.slice(0, 200),
          createdAt: e.createdAt.toISOString(),
        })),
      );
    },
  );

  server.tool(
    "read_email",
    "Read the full body of an email by ID.",
    { id: z.string().uuid() },
    async ({ id }) => {
      const [row] = await db.select().from(schema.emails).where(eq(schema.emails.id, id)).limit(1);
      if (!row) return errText(`Email "${id}" not found.`);
      return okText({
        id: row.id,
        direction: row.direction,
        from: row.fromAddress,
        to: row.toAddress,
        subject: row.subject,
        plainBody: row.plainBody,
        htmlBody: row.htmlBody,
        createdAt: row.createdAt.toISOString(),
      });
    },
  );

  server.tool(
    "send_email",
    "Send an email via your configured SMTP/Postal mail server, optionally attaching saved library files/PDFs.",
    {
      to: z.string().min(3),
      subject: z.string().min(1),
      body: z.string().min(1),
      from: z.string().optional(),
      html: z.boolean().optional(),
      attachmentIds: z.array(z.string().uuid()).max(8).optional(),
    },
    async ({ to, subject, body, from, html, attachmentIds }) => {
      const attachments = [];
      for (const id of attachmentIds ?? []) {
        const file = await getLibraryFile(db, id);
        if (!file) return errText(`Library file "${id}" not found.`);
        attachments.push({ filename: file.name, content: file.content, contentType: file.mimeType });
      }
      const res = await sendOutboundEmail({ config, db, to, subject, body, from, html, attachments });
      if (!res.ok) return errText(res.error);
      return okText({ sent: true, emailId: res.email.id, to: res.email.toAddress, subject: res.email.subject });
    },
  );

  server.tool(
    "delete_email",
    "Delete an email by ID.",
    { id: z.string().uuid() },
    async ({ id }) => {
      const deleted = await db
        .delete(schema.emails)
        .where(eq(schema.emails.id, id))
        .returning({ id: schema.emails.id });
      if (deleted.length === 0) return errText(`Email "${id}" not found.`);
      return okText({ deleted: true, id });
    },
  );

  // --- File Library & PDF tools ---

  server.tool(
    "list_files",
    "List saved files and PDFs in the File Library.",
    {},
    async () => {
      const rows = await db
        .select({
          id: schema.libraryFiles.id,
          name: schema.libraryFiles.name,
          mimeType: schema.libraryFiles.mimeType,
          sizeBytes: schema.libraryFiles.sizeBytes,
          extractedText: schema.libraryFiles.extractedText,
          source: schema.libraryFiles.source,
          createdAt: schema.libraryFiles.createdAt,
          updatedAt: schema.libraryFiles.updatedAt,
        })
        .from(schema.libraryFiles)
        .orderBy(desc(schema.libraryFiles.updatedAt))
        .limit(50);
      return okText(rows.map((r) => toLibraryFileDto(r)));
    },
  );

  server.tool(
    "read_file",
    "Read extracted text (and PDF pageCount + formFields) from a saved library file. Supports keyword search (query) or pagination (offset/limit).",
    {
      id: z.string().uuid(),
      query: z.string().optional(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(500).max(12000).optional(),
    },
    async ({ id, query, offset, limit }) => {
      const file = await getLibraryFile(db, id);
      if (!file) return errText(`Library file "${id}" not found.`);
      const isPdf = file.mimeType === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
      const [pageCount, formFields] = isPdf
        ? await Promise.all([getPdfPageCount(file.content), listPdfFormFields(file.content)])
        : [null, []];
      const excerpt = extractFileExcerpt(file.extractedText, { query, offset, limit });
      return okText({
        ...toLibraryFileDto(file, false),
        extractedText: excerpt.excerpt,
        totalChars: excerpt.totalChars,
        offset: excerpt.offset,
        hasMore: excerpt.hasMore,
        ...(isPdf ? { pageCount, formFields } : {}),
      });
    },
  );

  server.tool(
    "create_pdf",
    "Create a richly formatted multi-page PDF (headings, lists, blockquotes, pipe tables, themes, metadata, embedded images, signature block) and save it to the File Library.",
    {
      name: z.string().min(1).max(160),
      title: z.string().min(1).max(200),
      subtitle: z.string().max(240).optional(),
      paragraphs: z.array(z.string().min(1)).min(1).max(120),
      meta: z.record(z.string(), z.string()).optional(),
      pageSize: z.enum(["letter", "a4"]).optional(),
      theme: z.string().max(40).optional(),
      footer: z.string().max(160).optional(),
      imageFileIds: z.array(z.string().uuid()).optional(),
      signature: z
        .object({
          libraryFileId: z.string().uuid().optional(),
          signerName: z.string().optional(),
          signerTitle: z.string().optional(),
          date: z.string().optional(),
        })
        .optional(),
    },
    async ({ name, title, subtitle, paragraphs, meta, pageSize, theme, footer, imageFileIds, signature }) => {
      const images: Array<{ buffer: Buffer; mimeType?: string }> = [];
      for (const imgId of imageFileIds ?? []) {
        const f = await getLibraryFile(db, imgId);
        if (f) images.push({ buffer: f.content, mimeType: f.mimeType });
      }
      let sigImageBuffer: Buffer | undefined;
      let sigImageMimeType: string | undefined;
      if (signature?.libraryFileId) {
        const sf = await getLibraryFile(db, signature.libraryFileId);
        if (sf) {
          sigImageBuffer = sf.content;
          sigImageMimeType = sf.mimeType;
        }
      }
      const buf = await createPdfBuffer(title, paragraphs, {
        subtitle,
        meta,
        pageSize,
        theme,
        footer,
        ...(images.length > 0 ? { images } : {}),
        ...(signature
          ? {
              signature: {
                imageBuffer: sigImageBuffer,
                imageMimeType: sigImageMimeType,
                signerName: signature.signerName,
                signerTitle: signature.signerTitle,
                date: signature.date,
              },
            }
          : {}),
      });
      const saved = await saveLibraryFile({
        db,
        name: ensurePdfName(name),
        mimeType: "application/pdf",
        content: buf,
        source: "agent",
      });
      return okText({ ...toLibraryFileDto(saved, true), pageCount: await getPdfPageCount(buf) });
    },
  );

  server.tool(
    "edit_pdf",
    "Edit a saved PDF (append_page, stamp_text, stamp_image, merge, extract_pages, remove_pages, rotate_pages, fill_form) and save the result to the File Library.",
    {
      id: z.string().uuid(),
      action: z.enum([
        "append_page",
        "stamp_text",
        "stamp_image",
        "merge",
        "extract_pages",
        "remove_pages",
        "rotate_pages",
        "fill_form",
      ]),
      outputName: z.string().optional(),
      paragraphs: z.array(z.string().min(1)).optional(),
      text: z.string().optional(),
      imageFileId: z.string().uuid().optional(),
      caption: z.string().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      page: z.number().int().optional(),
      pages: z.array(z.number().int().min(0)).optional(),
      angle: z.number().int().optional(),
      fields: z.record(z.string(), z.string()).optional(),
      flatten: z.boolean().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      fontSize: z.number().int().optional(),
      mergeIds: z.array(z.string().uuid()).optional(),
    },
    async (args) => {
      const source = await getLibraryFile(db, args.id);
      if (!source) return errText(`Library file "${args.id}" not found.`);
      try {
        let next: Buffer;
        if (args.action === "append_page") {
          if (!args.paragraphs?.length) return errText("append_page requires paragraphs.");
          next = await appendPdfPage(source.content, args.paragraphs);
        } else if (args.action === "stamp_text") {
          if (!args.text) return errText("stamp_text requires text.");
          next = await stampPdfText({
            existing: source.content,
            text: args.text,
            pageIndex: args.page ?? 0,
            x: args.x,
            y: args.y,
            fontSize: args.fontSize,
          });
        } else if (args.action === "stamp_image") {
          if (!args.imageFileId) return errText("stamp_image requires imageFileId.");
          const img = await getLibraryFile(db, args.imageFileId);
          if (!img) return errText(`Image library file "${args.imageFileId}" not found.`);
          next = await stampPdfImage({
            existing: source.content,
            imageBuffer: img.content,
            imageMimeType: img.mimeType,
            pageIndex: args.page,
            x: args.x,
            y: args.y,
            width: args.width,
            height: args.height,
            caption: args.caption,
          });
        } else if (args.action === "merge") {
          const extras: Buffer[] = [];
          for (const mid of args.mergeIds ?? []) {
            const extra = await getLibraryFile(db, mid);
            if (!extra) return errText(`Merge file "${mid}" not found.`);
            extras.push(extra.content);
          }
          next = await mergePdfBuffers([source.content, ...extras]);
        } else if (args.action === "extract_pages") {
          next = await extractPdfPages(source.content, args.pages ?? []);
        } else if (args.action === "remove_pages") {
          next = await removePdfPages(source.content, args.pages ?? []);
        } else if (args.action === "rotate_pages") {
          next = await rotatePdfPages(source.content, args.pages, args.angle ?? 90);
        } else {
          const filled = await fillPdfForm(source.content, args.fields ?? {}, Boolean(args.flatten));
          next = filled.buffer;
        }
        const saved = await saveLibraryFile({
          db,
          name: ensurePdfName(args.outputName ?? `${source.name.replace(/\.pdf$/i, "")}-edited`),
          mimeType: "application/pdf",
          content: next,
          source: "agent",
        });
        return okText({ ...toLibraryFileDto(saved, true), pageCount: await getPdfPageCount(next) });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "edit_pdf failed.");
      }
    },
  );

  // --- Memory tools ---

  server.tool("list_memories", "List saved long-term memories.", {}, async () => {
    const rows = await db
      .select()
      .from(schema.memories)
      .orderBy(desc(schema.memories.createdAt))
      .limit(100);
    return okText(
      rows.map((m) => ({
        id: m.id,
        content: m.content,
        source: m.source,
        createdAt: m.createdAt.toISOString(),
      })),
    );
  });

  server.tool(
    "save_memory",
    "Save a fact or preference to long-term memory.",
    { content: z.string().min(1).max(2000) },
    async ({ content }) => {
      const [row] = await db
        .insert(schema.memories)
        .values({ content: content.trim(), source: "agent" })
        .returning();
      if (!row) return errText("Failed to save memory.");
      return okText({ saved: true, id: row.id, content: row.content });
    },
  );

  server.tool(
    "delete_memory",
    "Delete a memory by ID or keyword match.",
    {
      id: z.string().uuid().optional(),
      match: z.string().min(1).max(200).optional(),
    },
    async ({ id, match }) => {
      if (id) {
        const deleted = await db
          .delete(schema.memories)
          .where(eq(schema.memories.id, id))
          .returning({ id: schema.memories.id });
        if (deleted.length === 0) return errText(`Memory "${id}" not found.`);
        return okText({ deleted: true, id });
      }
      if (match) {
        const deleted = await db
          .delete(schema.memories)
          .where(ilike(schema.memories.content, `%${match}%`))
          .returning({ id: schema.memories.id, content: schema.memories.content });
        return okText({ deletedCount: deleted.length, deleted: deleted.map((d) => d.content) });
      }
      return errText("Provide either id or match.");
    },
  );

  // --- Archive, Office, QR, 2FA, Schedule & Web Fetch tools ---

  server.tool(
    "rename_file",
    "Rename a saved file in the File Library.",
    { id: z.string().uuid(), name: z.string().min(1).max(200) },
    async ({ id, name }) => {
      const [updated] = await db
        .update(schema.libraryFiles)
        .set({ name: name.trim(), updatedAt: new Date() })
        .where(eq(schema.libraryFiles.id, id))
        .returning();
      if (!updated) return errText(`Library file "${id}" not found.`);
      return okText(toLibraryFileDto(updated, false));
    },
  );

  server.tool(
    "delete_file",
    "Delete a saved file from the File Library.",
    { id: z.string().uuid() },
    async ({ id }) => {
      const deleted = await db
        .delete(schema.libraryFiles)
        .where(eq(schema.libraryFiles.id, id))
        .returning({ id: schema.libraryFiles.id, name: schema.libraryFiles.name });
      if (deleted.length === 0) return errText(`Library file "${id}" not found.`);
      return okText({ deleted: true, file: deleted[0] });
    },
  );

  server.tool(
    "zip_files",
    "Bundle one or more saved library files into a .zip archive.",
    { name: z.string().min(1).max(160), fileIds: z.array(z.string().uuid()).min(1) },
    async ({ name, fileIds }) => {
      try {
        const entries: Array<{ name: string; content: Buffer }> = [];
        for (const fid of fileIds) {
          const f = await getLibraryFile(db, fid);
          if (!f) return errText(`Library file "${fid}" not found.`);
          entries.push({ name: f.name, content: f.content });
        }
        const zipBuf = createZipBuffer(entries);
        const saved = await saveLibraryFile({
          db,
          name: ensureZipName(name),
          mimeType: "application/zip",
          content: zipBuf,
          source: "agent",
        });
        return okText({ ...toLibraryFileDto(saved, false), fileCount: entries.length });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "zip_files failed.");
      }
    },
  );

  server.tool(
    "unzip_file",
    "Extract files from a saved .zip archive into the File Library.",
    { id: z.string().uuid() },
    async ({ id }) => {
      const src = await getLibraryFile(db, id);
      if (!src) return errText(`Library file "${id}" not found.`);
      try {
        const items = extractZipBuffer(src.content);
        const savedFiles = [];
        for (const item of items) {
          const saved = await saveLibraryFile({
            db,
            name: item.name,
            mimeType: item.mimeType,
            content: item.content,
            source: "agent",
          });
          savedFiles.push(toLibraryFileDto(saved, false));
        }
        return okText({ extractedCount: savedFiles.length, files: savedFiles });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "unzip_file failed.");
      }
    },
  );

  server.tool(
    "compress_image",
    "Resize/compress a saved image in the File Library.",
    {
      id: z.string().uuid(),
      format: z.enum(["jpeg", "png"]).optional(),
      quality: z.number().int().min(15).max(95).optional(),
      maxWidth: z.number().int().positive().optional(),
      maxHeight: z.number().int().positive().optional(),
      targetMaxKb: z.number().int().positive().optional(),
      outputName: z.string().optional(),
    },
    async ({ id, format, quality, maxWidth, maxHeight, targetMaxKb, outputName }) => {
      const src = await getLibraryFile(db, id);
      if (!src) return errText(`Library file "${id}" not found.`);
      try {
        const res = await compressImageBuffer(src.content, {
          format,
          quality,
          maxWidth,
          maxHeight,
          targetMaxBytes: targetMaxKb ? targetMaxKb * 1024 : undefined,
        });
        const ext = (format ?? "jpeg") === "png" ? ".png" : ".jpg";
        const saved = await saveLibraryFile({
          db,
          name: outputName?.trim() || `${src.name.replace(/\.[^.]+$/, "")}-compressed${ext}`,
          mimeType: res.mimeType,
          content: res.buffer,
          source: "agent",
        });
        return okText({ ...toLibraryFileDto(saved, false), width: res.width, height: res.height });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "compress_image failed.");
      }
    },
  );

  server.tool(
    "compress_pdf",
    "Optimize and compress a saved PDF in the File Library.",
    { id: z.string().uuid(), outputName: z.string().optional() },
    async ({ id, outputName }) => {
      const src = await getLibraryFile(db, id);
      if (!src) return errText(`Library file "${id}" not found.`);
      try {
        const res = await compressPdfBuffer(src.content);
        const saved = await saveLibraryFile({
          db,
          name: ensurePdfName(outputName?.trim() || `${src.name.replace(/\.pdf$/i, "")}-compressed`),
          mimeType: "application/pdf",
          content: res.buffer,
          source: "agent",
        });
        return okText({
          ...toLibraryFileDto(saved, false),
          originalBytes: res.originalBytes,
          compressedBytes: res.compressedBytes,
        });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "compress_pdf failed.");
      }
    },
  );

  server.tool(
    "create_spreadsheet",
    "Create an Excel (.xlsx) or CSV file and save it to the File Library.",
    {
      name: z.string().min(1).max(160),
      format: z.enum(["xlsx", "csv"]).optional(),
      sheets: z.array(
        z.object({
          name: z.string().optional(),
          rows: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))),
        }),
      ),
    },
    async ({ name, format, sheets }) => {
      try {
        const out = createSpreadsheetBuffer({ name, format, sheets });
        const saved = await saveLibraryFile({
          db,
          name: out.fileName,
          mimeType: out.mimeType,
          content: out.buffer,
          source: "agent",
        });
        return okText(toLibraryFileDto(saved, false));
      } catch (err) {
        return errText(err instanceof Error ? err.message : "create_spreadsheet failed.");
      }
    },
  );

  server.tool(
    "scan_qr",
    "Decode a QR code from a saved library image.",
    { libraryFileId: z.string().uuid() },
    async ({ libraryFileId }) => {
      const f = await getLibraryFile(db, libraryFileId);
      if (!f) return errText(`Library file "${libraryFileId}" not found.`);
      try {
        return okText(await scanQrFromImageBuffer(f.content));
      } catch (err) {
        return errText(err instanceof Error ? err.message : "scan_qr failed.");
      }
    },
  );

  server.tool(
    "generate_qr",
    "Generate a QR code PNG and save it to the File Library.",
    { text: z.string().min(1).max(2000), name: z.string().optional() },
    async ({ text, name }) => {
      try {
        const png = await generateQrPngBuffer(text, 360);
        const fileName = name?.trim()
          ? name.trim().toLowerCase().endsWith(".png")
            ? name.trim()
            : `${name.trim()}.png`
          : "qr-code.png";
        const saved = await saveLibraryFile({
          db,
          name: fileName,
          mimeType: "image/png",
          content: png,
          source: "agent",
        });
        return {
          content: [
            { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" },
            { type: "text" as const, text: JSON.stringify(toLibraryFileDto(saved, false)) },
          ],
        };
      } catch (err) {
        return errText(err instanceof Error ? err.message : "generate_qr failed.");
      }
    },
  );

  server.tool("list_authenticators", "List saved 2FA / TOTP authenticator accounts.", {}, async () => {
    const rows = await db
      .select({
        id: schema.totpAccounts.id,
        label: schema.totpAccounts.label,
        issuer: schema.totpAccounts.issuer,
        accountName: schema.totpAccounts.accountName,
      })
      .from(schema.totpAccounts)
      .orderBy(desc(schema.totpAccounts.createdAt))
      .limit(100);
    return okText(rows);
  });

  server.tool(
    "get_authenticator_code",
    "Generate a live 6/8-digit 2FA TOTP code for a saved authenticator.",
    { id: z.string().uuid().optional(), query: z.string().optional() },
    async ({ id, query }) => {
      let row: typeof schema.totpAccounts.$inferSelect | undefined;
      if (id) {
        const [found] = await db.select().from(schema.totpAccounts).where(eq(schema.totpAccounts.id, id)).limit(1);
        row = found;
      } else if (query) {
        const q = query.trim().toLowerCase();
        const all = await db.select().from(schema.totpAccounts).limit(100);
        row = all.find(
          (r) =>
            r.label.toLowerCase().includes(q) ||
            r.issuer.toLowerCase().includes(q) ||
            r.accountName.toLowerCase().includes(q),
        );
      }
      if (!row) return errText("Authenticator not found.");
      const secret = decryptSecret(row.secretEncrypted, config.SESSION_SECRET);
      const alg = (row.algorithm === "SHA256" || row.algorithm === "SHA512" ? row.algorithm : "SHA1") as TotpAlgorithm;
      const live = generateTotpCode({ secret, digits: row.digits, period: row.period, algorithm: alg });
      return okText({ id: row.id, label: row.label, ...live });
    },
  );

  server.tool(
    "fetch_url",
    "Fetch a public http(s) URL and return clean readable text without opening Chrome.",
    { url: z.string().url(), maxChars: z.number().int().min(500).max(20000).optional() },
    async ({ url, maxChars }) => {
      try {
        return okText(await fetchWebPageText(url, maxChars ?? 10_000));
      } catch (err) {
        return errText(err instanceof Error ? err.message : "fetch_url failed.");
      }
    },
  );

  server.tool(
    "schedule_task",
    "Schedule a future one-shot or recurring autonomous task.",
    {
      name: z.string().min(1).max(120),
      prompt: z.string().min(1).max(4000),
      runAt: z.string().optional(),
      runOnce: z.boolean().optional(),
      intervalMinutes: z.number().int().min(5).max(43200).optional(),
    },
    async ({ name, prompt, runAt, runOnce, intervalMinutes }) => {
      const nextRunAt = runAt ? new Date(runAt) : new Date(Date.now() + (intervalMinutes ?? 60) * 60_000);
      if (Number.isNaN(nextRunAt.getTime())) return errText("Invalid runAt timestamp.");
      const [created] = await db
        .insert(schema.scheduledTasks)
        .values({
          name: name.trim(),
          prompt: prompt.trim(),
          intervalMinutes: intervalMinutes ?? 60,
          runOnce: runOnce ?? Boolean(runAt && !intervalMinutes),
          enabled: true,
          nextRunAt,
        })
        .returning();
      return okText(created ? { id: created.id, name: created.name, nextRunAt: created.nextRunAt.toISOString() } : { ok: false });
    },
  );

  server.tool("list_schedules", "List scheduled tasks.", {}, async () => {
    const rows = await db.select().from(schema.scheduledTasks).orderBy(desc(schema.scheduledTasks.createdAt)).limit(50);
    return okText(
      rows.map((s) => ({
        id: s.id,
        name: s.name,
        enabled: s.enabled,
        runOnce: s.runOnce,
        intervalMinutes: s.intervalMinutes,
        nextRunAt: s.nextRunAt.toISOString(),
        lastStatus: s.lastStatus,
      })),
    );
  });

  // --- Ads Studio (Animated MP4 Product Demos & Ads) ---

  server.tool(
    "studio_add_card",
    "Add an animated title card (intro, step divider, or outro) to the Ads Studio storyboard (max 12 scenes).",
    {
      variant: z.enum(["intro", "step", "outro"]).optional(),
      label: z.string().max(24).optional(),
      headline: z.string().min(1).max(72),
      subtitle: z.string().max(140).optional(),
      cta: z.string().max(48).optional(),
      narration: z.string().max(400).optional(),
      durationSec: z.number().min(1).max(20).optional(),
      transition: z.enum(STUDIO_TRANSITIONS).optional(),
      confetti: z.boolean().optional(),
    },
    async (args) => {
      if (mcpStudioScenes.length >= MAX_STUDIO_SCENES) {
        return errText(`Maximum ${MAX_STUDIO_SCENES} scenes reached. Call studio_render_video or studio_list_scenes({ clear: true }).`);
      }
      const id = `scene_${mcpStudioScenes.length + 1}`;
      mcpStudioScenes.push({
        id,
        kind: "card",
        variant: args.variant ?? "intro",
        label: args.label?.trim(),
        headline: args.headline.trim(),
        subtitle: args.subtitle?.trim(),
        cta: args.cta?.trim(),
        narration: args.narration?.trim(),
        durationSec: args.durationSec,
        transition: args.transition as StudioTransition | undefined,
        confetti: args.confetti,
      });
      return okText({ sceneId: id, totalScenes: mcpStudioScenes.length, kind: "card", headline: args.headline.trim() });
    },
  );

  server.tool(
    "studio_capture_scene",
    "Capture the live Chrome tab (or a library image) as an animated Ads Studio scene with demo cursor, click ripple, zoom, smooth scroll, live typing, or confetti. Pass viewport:'mobile' for 9:16 TikTok/Reels videos. When ref + typedText are provided, captures the empty input then automatically types into the live browser.",
    {
      browserId: z.string().optional(),
      ref: z.string().optional(),
      viewport: z.enum(["desktop", "mobile"]).optional(),
      action: z.enum(["click", "type", "scroll", "highlight", "confetti"]).optional(),
      fullPage: z.boolean().optional(),
      confetti: z.boolean().optional(),
      libraryFileId: z.uuid().optional(),
      caption: z.string().max(92).optional(),
      narration: z.string().max(400).optional(),
      typedText: z.string().max(80).optional(),
      zoom: z.number().min(1).max(2.4).optional(),
      highlight: z.boolean().optional(),
      durationSec: z.number().min(1).max(20).optional(),
      transition: z.enum(STUDIO_TRANSITIONS).optional(),
      tabId: z.number().int().optional(),
    },
    async (args) => {
      if (mcpStudioScenes.length >= MAX_STUDIO_SCENES) {
        return errText(`Maximum ${MAX_STUDIO_SCENES} scenes reached. Call studio_render_video now.`);
      }
      const viewportMode = args.viewport === "mobile" ? "mobile" : "desktop";
      const fullPage = Boolean(args.fullPage) || args.action === "scroll";
      let imgBuf: Buffer | null = null;
      let targetRect: NormalizedRect | null = null;
      let urlLabel: string | undefined;
      let autoTyped = false;

      if (args.libraryFileId) {
        const f = await getLibraryFile(db, args.libraryFileId);
        if (!f) return errText(`Library image "${args.libraryFileId}" not found.`);
        imgBuf = f.content;
      } else {
        const target = await resolveBrowser(args.browserId);
        if (!target.ok) return errText(target.error);
        const shot = await hub.callBrowserTool(target.id, "screenshot", {
          ...(args.tabId !== undefined ? { tabId: args.tabId } : {}),
          ...(args.ref ? { highlightRef: args.ref } : {}),
          viewport: viewportMode,
          ...(fullPage ? { fullPage: true } : {}),
        });
        if (!shot.ok || !shot.screenshotBase64) {
          return errText(shot.error ?? "Failed to capture tab screenshot.");
        }
        imgBuf = Buffer.from(shot.screenshotBase64, "base64");
        const dataObj = shot.data as { targetRect?: NormalizedRect; url?: string } | undefined;
        if (dataObj?.targetRect) targetRect = dataObj.targetRect;
        if (typeof dataObj?.url === "string") {
          try {
            urlLabel = new URL(dataObj.url).host;
          } catch {
            urlLabel = undefined;
          }
        }
        if (args.ref && args.typedText) {
          const typeRes = await hub
            .callBrowserTool(target.id, "type_text", {
              ref: args.ref,
              text: args.typedText,
              clearFirst: true,
              submit: false,
              ...(args.tabId !== undefined ? { tabId: args.tabId } : {}),
            })
            .catch(() => ({ ok: false }));
          autoTyped = Boolean(typeRes.ok);
        }
      }

      const id = `scene_${mcpStudioScenes.length + 1}`;
      mcpStudioScenes.push({
        id,
        kind: "screen",
        imageBuffer: imgBuf,
        caption: args.caption?.trim(),
        narration: args.narration?.trim(),
        typedText: args.typedText,
        targetRect,
        action: args.action,
        confetti: args.confetti ?? args.action === "confetti",
        fullPage,
        urlLabel,
        zoom: args.zoom,
        highlight: args.highlight !== false,
        durationSec: args.durationSec,
        transition: args.transition as StudioTransition | undefined,
      });

      return okText({
        sceneId: id,
        totalScenes: mcpStudioScenes.length,
        viewport: viewportMode,
        targetFound: Boolean(targetRect),
        ...(autoTyped ? { autoTyped: true } : {}),
      });
    },
  );

  server.tool(
    "studio_list_scenes",
    "List the queued Ads Studio scenes, or pass clear: true to reset the storyboard.",
    { clear: z.boolean().optional() },
    async ({ clear }) => {
      if (clear) {
        mcpStudioScenes.length = 0;
        return okText({ cleared: true, totalScenes: 0 });
      }
      return okText({
        totalScenes: mcpStudioScenes.length,
        scenes: mcpStudioScenes.map((s, idx) =>
          s.kind === "card"
            ? { index: idx + 1, id: s.id, kind: "card", headline: s.headline }
            : { index: idx + 1, id: s.id, kind: "screen", caption: s.caption ?? "", hasTarget: Boolean(s.targetRect) },
        ),
      });
    },
  );

  server.tool(
    "studio_render_video",
    "Render all queued Ads Studio scenes into a polished H.264 MP4 video (with motion graphics, cursor, click ripples, confetti, SFX, voiceover, and optional background music) and save it to the File Library.",
    {
      name: z.string().min(1).max(160),
      aspectRatio: z.enum(["16:9", "9:16"]).optional(),
      theme: z.enum(["adaptive", "sunset", "aurora", "dark", "light", "blue", "emerald"]).optional(),
      backgroundImageFileId: z.uuid().optional(),
      voiceover: z.boolean().optional(),
      music: z.enum(["off", "upbeat", "chill"]).optional(),
    },
    async (args) => {
      if (mcpStudioScenes.length === 0) {
        return errText("No scenes queued. Call studio_add_card or studio_capture_scene first.");
      }
      try {
        const studioCfg = await resolveStudioSettings(db, config);
        const aspectRatio: StudioAspectRatio = args.aspectRatio ?? studioCfg.defaultAspectRatio;
        const theme: StudioTheme = args.theme ?? studioCfg.defaultTheme;
        const voiceover = typeof args.voiceover === "boolean" ? args.voiceover : studioCfg.voiceoverEnabled;
        const musicPreset = args.music ?? studioCfg.musicPreset;

        let brandLogoDataUrl: string | undefined;
        if (studioCfg.brandLogoFileId) {
          const logoFile = await getLibraryFile(db, studioCfg.brandLogoFileId).catch(() => null);
          if (logoFile && logoFile.mimeType.startsWith("image/")) {
            brandLogoDataUrl = `data:${logoFile.mimeType};base64,${logoFile.content.toString("base64")}`;
          }
        }

        let backgroundImageDataUrl: string | undefined;
        if (args.backgroundImageFileId) {
          const bgFile = await getLibraryFile(db, args.backgroundImageFileId).catch(() => null);
          if (bgFile && bgFile.mimeType.startsWith("image/")) {
            backgroundImageDataUrl = `data:${bgFile.mimeType};base64,${bgFile.content.toString("base64")}`;
          }
        }

        const rendered = await renderStudioVideo({
          scenes: [...mcpStudioScenes],
          aspectRatio,
          theme,
          voiceover,
          musicPreset,
          backgroundImageDataUrl,
          brand:
            studioCfg.brandName || studioCfg.brandHandle || brandLogoDataUrl
              ? {
                  brandName: studioCfg.brandName || undefined,
                  brandHandle: studioCfg.brandHandle || undefined,
                  brandLogoDataUrl,
                }
              : undefined,
          ttsSettings: studioCfg,
        });

        const outName = ensureMp4Name(args.name);
        const saved = await saveLibraryFile({
          db,
          name: outName,
          mimeType: "video/mp4",
          content: rendered.mp4Buffer,
          source: "agent",
        });
        hub.broadcastToWeb({
          type: "library_file_saved",
          fileId: saved.id,
          name: saved.name,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
        });
        mcpStudioScenes.length = 0;

        return okText({
          ...toLibraryFileDto(saved, false),
          durationSec: rendered.durationSec,
          sceneCount: rendered.sceneCount,
          aspectRatio,
          resolution: `${rendered.width}x${rendered.height}`,
          voiceover,
          ...(rendered.ttsNotes.length > 0 ? { ttsNotes: rendered.ttsNotes } : {}),
        });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "Failed to render Ads Studio video.");
      }
    },
  );

  // --- Live Workspace Terminal (SSH, Python, Node, Bash, FFmpeg + Workspace Files) ---

  server.tool(
    "terminal_run",
    "Run a shell command (ssh, scp, sshpass, bash, node, python3, ffmpeg, curl, wget, git) inside the Live Workspace Terminal. Output streams live to the /terminal UI and the user can cancel anytime.",
    {
      command: z.string().min(1).max(4000),
      cwd: z.string().max(300).optional(),
      timeoutSec: z.number().int().min(5).max(600).optional(),
    },
    async ({ command, cwd, timeoutSec }) => {
      try {
        const studioCfg = await resolveStudioSettings(db, config);
        const job = await runTerminalCommand({
          command,
          cwdRel: cwd,
          timeoutSec,
          maxWorkspaceMb: studioCfg.maxWorkspaceMb,
          hub,
        });
        const outTail = job.output.length > 8000 ? `...(truncated)\n${job.output.slice(-8000)}` : job.output;
        if (job.status !== "completed") {
          return errText(`Command ${job.status} (exit ${job.exitCode ?? "?"}):\n${outTail}`);
        }
        return okText({
          jobId: job.jobId,
          status: job.status,
          exitCode: job.exitCode,
          durationMs: job.durationMs,
          cwd: job.cwd,
          output: outTail,
        });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "terminal_run failed.");
      }
    },
  );

  server.tool(
    "terminal_write_file",
    "Create or overwrite a file of any format (.py, .js, .sh, .json, .pem, .html, etc.) inside the Terminal Workspace.",
    {
      path: z.string().min(1).max(300),
      content: z.string().max(5_000_000),
      encoding: z.enum(["utf8", "base64"]).optional(),
    },
    async ({ path, content, encoding }) => {
      try {
        return okText(await writeWorkspaceFile({ path, content, encoding: encoding ?? "utf8" }));
      } catch (err) {
        return errText(err instanceof Error ? err.message : "terminal_write_file failed.");
      }
    },
  );

  server.tool(
    "terminal_read_file",
    "Read a file from the Terminal Workspace.",
    {
      path: z.string().min(1).max(300),
      maxChars: z.number().int().min(500).max(24000).optional(),
    },
    async ({ path, maxChars }) => {
      try {
        const { path: rel, buffer, mimeType } = await readWorkspaceFile(path);
        const limit = maxChars ?? 8000;
        const text = buffer.toString("utf8");
        return okText({
          path: rel,
          mimeType,
          sizeBytes: buffer.byteLength,
          content: text.length > limit ? `${text.slice(0, limit)}\n...(truncated)` : text,
        });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "terminal_read_file failed.");
      }
    },
  );

  server.tool(
    "terminal_list_files",
    "List files and folders in the Terminal Workspace.",
    { dir: z.string().max(300).optional() },
    async ({ dir }) => {
      try {
        const files = await listWorkspaceFiles(dir ?? "");
        return okText({ count: files.length, files });
      } catch (err) {
        return errText(err instanceof Error ? err.message : "terminal_list_files failed.");
      }
    },
  );

  server.tool(
    "terminal_export_file",
    "Save a file from the Terminal Workspace into the persistent File Library.",
    {
      path: z.string().min(1).max(300),
      name: z.string().max(180).optional(),
    },
    async ({ path, name }) => {
      try {
        const { path: rel, buffer, mimeType } = await readWorkspaceFile(path);
        const saved = await saveLibraryFile({
          db,
          name: name?.trim() || basename(rel),
          mimeType,
          content: buffer,
          source: "agent",
        });
        hub.broadcastToWeb({
          type: "library_file_saved",
          fileId: saved.id,
          name: saved.name,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
        });
        return okText(toLibraryFileDto(saved, false));
      } catch (err) {
        return errText(err instanceof Error ? err.message : "terminal_export_file failed.");
      }
    },
  );

  return server;
}
