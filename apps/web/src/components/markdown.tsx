"use client";

import { memo, useMemo } from "react";
import { Marked } from "marked";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const safeHref = href && /^(https?:|mailto:|\/)/i.test(href) ? escapeHtml(href) : "#";
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${safeHref}"${titleAttr} target="_blank" rel="noopener noreferrer" class="font-medium text-primary underline decoration-primary/40 underline-offset-3 transition-colors hover:decoration-primary">${text}</a>`;
    },
    code({ text, lang }) {
      const label = lang ? `<div class="flex items-center justify-between border-b border-border/60 bg-muted/60 px-3.5 py-1.5 text-[11px] font-medium text-muted-foreground"><span>${escapeHtml(lang)}</span></div>` : "";
      return `<div class="my-3 overflow-hidden rounded-xl border border-border/70 bg-muted/40">${label}<pre class="overflow-x-auto p-3.5 text-xs leading-relaxed"><code class="font-mono">${escapeHtml(text)}</code></pre></div>`;
    },
    table(token) {
      let header = "";
      let body = "";
      let headerCells = "";
      for (const cell of token.header) {
        headerCells += this.tablecell(cell);
      }
      header = `<tr>${headerCells}</tr>`;
      for (const row of token.rows) {
        let rowCells = "";
        for (const cell of row) {
          rowCells += this.tablecell(cell);
        }
        body += `<tr>${rowCells}</tr>`;
      }
      return `<div class="my-3 w-full overflow-x-auto rounded-xl border border-border/80 bg-card"><table class="w-full border-collapse text-xs"><thead>${header}</thead>${body ? `<tbody>${body}</tbody>` : ""}</table></div>`;
    },
  },
});

export const Markdown = memo(function Markdown({ content }: { content: string }) {
  const html = useMemo(() => {
    const rendered = markedInstance.parse(content);
    return typeof rendered === "string" ? rendered : "";
  }, [content]);

  return (
    <div
      className="markdown-body text-[15px] leading-[1.7] tracking-[-0.005em] text-foreground/95 break-words [&>p]:my-2.5 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0 [&>ul]:my-2.5 [&>ul]:list-disc [&>ul]:pl-5 [&>ol]:my-2.5 [&>ol]:list-decimal [&>ol]:pl-5 [&_li]:my-1 [&>h1]:mt-5 [&>h1]:mb-2 [&>h1]:text-lg [&>h1]:font-semibold [&>h1]:tracking-[-0.02em] [&>h2]:mt-4 [&>h2]:mb-2 [&>h2]:text-base [&>h2]:font-semibold [&>h2]:tracking-[-0.015em] [&>h3]:mt-3.5 [&>h3]:mb-1.5 [&>h3]:text-[15px] [&>h3]:font-semibold [&_:not(pre)>code]:rounded-md [&_:not(pre)>code]:bg-muted [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[13px] [&>blockquote]:my-3 [&>blockquote]:border-l-2 [&>blockquote]:border-primary/40 [&>blockquote]:pl-3.5 [&>blockquote]:text-muted-foreground [&>hr]:my-4 [&>hr]:border-border/70 [&_th]:border-b [&_th]:border-border [&_th]:bg-muted/50 [&_th]:px-3 [&_th]:py-2 [&_th]:text-left [&_th]:font-semibold [&_td]:border-b [&_td]:border-border/60 [&_tr:last-child_td]:border-b-0 [&_td]:px-3 [&_td]:py-2"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
