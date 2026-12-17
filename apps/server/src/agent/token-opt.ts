export interface ReadPageElementLike {
  ref?: string;
  tag?: string;
  role?: string;
  type?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  value?: string;
  href?: string;
  disabled?: boolean;
  isSensitive?: boolean;
  framePath?: number[];
}

export interface ReadPageLike {
  tabId?: number;
  url?: string;
  title?: string;
  textContent?: string;
  elements?: ReadPageElementLike[];
  _browser?: { id?: string; name?: string };
}

export function truncateJsonOutput(data: unknown, maxChars = 6_000): string {
  const json = JSON.stringify(data);
  if (json.length <= maxChars) return json;
  return `${json.slice(0, maxChars)}... [truncated ${json.length - maxChars} chars]`;
}

function quoteShort(value: string, maxLen: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  const clipped = clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
  return JSON.stringify(clipped);
}

/**
 * Formats read_page results for the LLM:
 * - "compact" (default): concise text lines omitting bounding rects & empty fields (~50% fewer tokens).
 * - "full": full JSON payload (same as legacy behavior) when the model explicitly requests detail="full".
 */
export function formatReadPageForModel(
  data: unknown,
  detail: "compact" | "full" = "compact",
): string {
  if (detail === "full" || !data || typeof data !== "object") {
    return truncateJsonOutput(data, 14_000);
  }

  const page = data as ReadPageLike;
  const headerParts: string[] = [];
  if (page._browser?.name) headerParts.push(`Browser: ${page._browser.name}`);
  if (typeof page.tabId === "number") headerParts.push(`Tab: ${page.tabId}`);
  if (page.url) headerParts.push(`URL: ${page.url}`);
  if (page.title) headerParts.push(`Title: ${page.title.slice(0, 120)}`);

  const lines: string[] = [];
  if (headerParts.length > 0) lines.push(headerParts.join(" | "));

  const elements = Array.isArray(page.elements) ? page.elements : [];
  if (elements.length > 0) {
    lines.push(`ELEMENTS (${elements.length}):`);
    const maxElements = 75;
    for (const el of elements.slice(0, maxElements)) {
      const ref = el.ref ? `[${el.ref}]` : "[-]";
      const tagPart = el.type ? `${el.tag ?? "el"}(${el.type})` : (el.tag ?? "el");
      const rolePart = el.role && el.role !== el.tag ? ` role=${el.role}` : "";
      const parts: string[] = [`${ref} ${tagPart}${rolePart}`];

      const primaryText = el.text?.trim() || el.label?.trim();
      if (primaryText) parts.push(quoteShort(primaryText, 70));
      else if (el.label?.trim()) parts.push(`label=${quoteShort(el.label, 50)}`);

      if (el.placeholder?.trim()) parts.push(`ph=${quoteShort(el.placeholder, 40)}`);
      if (el.value !== undefined && el.value !== "") {
        parts.push(`val=${el.isSensitive ? '"[MASKED]"' : quoteShort(el.value, 50)}`);
      }
      if (el.href?.trim()) parts.push(`-> ${el.href.slice(0, 90)}`);
      if (el.disabled) parts.push("[disabled]");
      if (el.framePath && el.framePath.length > 0) parts.push(`[frame:${el.framePath.join(".")}]`);

      lines.push(parts.join(" "));
    }
    if (elements.length > maxElements) {
      lines.push(`... (${elements.length - maxElements} more elements omitted; call read_page with detail:"full" if needed)`);
    }
  }

  const rawText = typeof page.textContent === "string" ? page.textContent.replace(/\s+\n/g, "\n").trim() : "";
  if (rawText) {
    const maxTextChars = 2_800;
    const clippedText =
      rawText.length > maxTextChars
        ? `${rawText.slice(0, maxTextChars)}\n... [truncated ${rawText.length - maxTextChars} chars; use scroll or detail:"full"]`
        : rawText;
    lines.push("TEXT:");
    lines.push(clippedText);
  }

  const output = lines.join("\n");
  return output.length <= 5_500 ? output : `${output.slice(0, 5_500)}\n... [truncated]`;
}

export interface CompactableMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
}

/**
 * Replaces older superseded `read_page` tool results with a tiny 1-line stub so
 * multi-step runs don't re-send stale DOM trees or click outdated refs.
 * Keeps the latest `read_page` per target key in full.
 */
export function compactSupersededReadPages<T extends CompactableMessage>(
  messages: T[],
  readPageMetaByToolCallId: Map<string, { key: string; url: string; title: string }>,
): T[] {
  if (readPageMetaByToolCallId.size <= 1) return messages;

  const latestByKey = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === "tool" && msg.tool_call_id) {
      const meta = readPageMetaByToolCallId.get(msg.tool_call_id);
      if (meta) latestByKey.set(meta.key, msg.tool_call_id);
    }
  }

  return messages.map((msg) => {
    if (msg.role !== "tool" || !msg.tool_call_id) return msg;
    const meta = readPageMetaByToolCallId.get(msg.tool_call_id);
    if (!meta) return msg;
    if (latestByKey.get(meta.key) === msg.tool_call_id) return msg;
    return {
      ...msg,
      content: JSON.stringify({
        ok: true,
        url: meta.url,
        title: meta.title,
        note: "[superseded by newer read_page]",
      }),
    };
  });
}

/**
 * Compacts older large tool outputs (e.g. read_file, read_email, fetch_url, big MCP blobs)
 * once the conversation has moved past them, keeping the most recent tool messages intact.
 */
export function compactOldLargeToolOutputs<T extends CompactableMessage>(
  messages: T[],
  keepTailMessages = 5,
  minCharsToCompact = 1_800,
): T[] {
  const cutoff = Math.max(0, messages.length - keepTailMessages);
  return messages.map((msg, idx) => {
    if (idx >= cutoff || msg.role !== "tool" || !msg.content) return msg;
    if (msg.content.length <= minCharsToCompact) return msg;
    return {
      ...msg,
      content: `${msg.content.slice(0, 320)}... [compacted ${msg.content.length - 320} chars of older tool output]`,
    };
  });
}

/**
 * Keeps the most recent messages in full and trims very long older turns
 * so long-running chats stay cheap without losing recent context.
 */
export function trimChatHistory<T extends { role: "user" | "assistant"; content: string }>(
  rows: T[],
  maxMessages = 16,
  fullTailCount = 6,
  olderMaxChars = 1_200,
): Array<{ role: "user" | "assistant"; content: string }> {
  const recent = rows.slice(-maxMessages);
  const cutoff = Math.max(0, recent.length - fullTailCount);
  return recent.map((m, idx) => {
    if (idx >= cutoff || m.content.length <= olderMaxChars) {
      return { role: m.role, content: m.content };
    }
    return {
      role: m.role,
      content: `${m.content.slice(0, olderMaxChars)}\n... [earlier message trimmed]`,
    };
  });
}

/**
 * Supports keyword search or paginated reading for `read_file` so large PDFs
 * don't dump 12k chars into context unnecessarily.
 */
export function extractFileExcerpt(
  fullText: string | null,
  options: { query?: string; offset?: number; limit?: number } = {},
): {
  excerpt: string | null;
  totalChars: number;
  offset: number;
  hasMore: boolean;
  matchedSnippets?: number;
} {
  if (!fullText) {
    return { excerpt: null, totalChars: 0, offset: 0, hasMore: false };
  }

  const totalChars = fullText.length;
  const limit = Math.min(12_000, Math.max(500, options.limit ?? 4_000));
  const query = options.query?.trim();

  if (query) {
    const lower = fullText.toLowerCase();
    const qLower = query.toLowerCase();
    const snippets: string[] = [];
    let pos = 0;
    const windowRadius = 260;

    while (snippets.length < 8) {
      const idx = lower.indexOf(qLower, pos);
      if (idx === -1) break;
      const start = Math.max(0, idx - windowRadius);
      const end = Math.min(totalChars, idx + query.length + windowRadius);
      const prefix = start > 0 ? "…" : "";
      const suffix = end < totalChars ? "…" : "";
      snippets.push(`[char ${idx}] ${prefix}${fullText.slice(start, end).trim()}${suffix}`);
      pos = end;
    }

    if (snippets.length === 0) {
      return {
        excerpt: `No matches found for "${query}" in ${totalChars} chars.`,
        totalChars,
        offset: 0,
        hasMore: false,
        matchedSnippets: 0,
      };
    }

    const joined = snippets.join("\n---\n").slice(0, limit);
    return {
      excerpt: joined,
      totalChars,
      offset: 0,
      hasMore: false,
      matchedSnippets: snippets.length,
    };
  }

  const offset = Math.max(0, Math.min(totalChars, options.offset ?? 0));
  const excerpt = fullText.slice(offset, offset + limit);
  return {
    excerpt,
    totalChars,
    offset,
    hasMore: offset + limit < totalChars,
  };
}

/**
 * DeepSeek pricing with automatic context cache accounting:
 * - Cache hit input: ~$0.07 / 1M tokens
 * - Cache miss input: ~$0.27 / 1M tokens
 * - Output: ~$1.10 / 1M tokens
 */
export function estimateDeepSeekCostUsd(params: {
  inputTokens: number;
  cacheHitTokens?: number;
  outputTokens: number;
}): number {
  const hit = Math.min(params.inputTokens, Math.max(0, params.cacheHitTokens ?? 0));
  const miss = Math.max(0, params.inputTokens - hit);
  return (hit / 1_000_000) * 0.07 + (miss / 1_000_000) * 0.27 + (params.outputTokens / 1_000_000) * 1.1;
}
