"use client";

import { memo, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { getApiUrl } from "@/lib/api";
import {
  ArrowUpDown,
  Bookmark,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  Eye,
  FileArchive,
  FileText,
  FolderOpen,
  Globe,
  HelpCircle,
  ImagePlus,
  KeyRound,
  Keyboard,
  Layers,
  ListChecks,
  Loader2,
  Mail,
  Maximize2,
  MousePointerClick,
  PackagePlus,
  PenTool,
  Plug,
  QrCode,
  Send,
  Upload,
  Video,
  Wrench,
  X,
  XCircle,
} from "lucide-react";

export interface ToolStepItem {
  id: string;
  runId: string;
  stepIndex: number;
  toolName: string;
  args: Record<string, unknown>;
  status?: "started" | "completed" | "failed" | "awaiting_approval";
  result?: unknown;
  screenshotDataUrl?: string | null;
  screenshotUrl?: string | null;
  error?: string | null;
  createdAt?: string;
}

function resolveScreenshotSrc(step: ToolStepItem): string | null {
  if (step.screenshotDataUrl) return step.screenshotDataUrl;
  if (step.screenshotUrl) return `${getApiUrl().replace(/\/$/, "")}${step.screenshotUrl}`;
  return null;
}

function getToolIcon(toolName: string) {
  switch (toolName) {
    case "navigate":
    case "fetch_url":
      return Globe;
    case "read_page":
      return Eye;
    case "click":
      return MousePointerClick;
    case "type_text":
    case "press_key":
      return Keyboard;
    case "screenshot":
    case "open_live_view":
      return Camera;
    case "studio_add_card":
    case "studio_capture_scene":
    case "studio_list_scenes":
    case "studio_render_video":
      return Video;
    case "list_tabs":
    case "open_tab":
    case "switch_tab":
    case "close_tab":
      return Layers;
    case "select_option":
      return ListChecks;
    case "scroll":
      return ArrowUpDown;
    case "wait_for":
      return Clock;
    case "request_image":
      return ImagePlus;
    case "request_signature":
    case "draw_signature":
      return PenTool;
    case "request_file":
    case "read_file":
    case "read_reference_doc":
    case "create_spreadsheet":
    case "rename_file":
    case "delete_file":
    case "create_pdf":
    case "edit_pdf":
    case "compress_pdf":
      return FileText;
    case "zip_files":
    case "unzip_file":
      return FileArchive;
    case "compress_image":
      return ImagePlus;
    case "scan_qr":
    case "generate_qr":
    case "export_authenticator_qr":
      return QrCode;
    case "add_authenticator":
    case "list_authenticators":
    case "get_authenticator_code":
    case "delete_authenticator":
    case "list_vault_items":
    case "fill_vault_secret":
      return KeyRound;
    case "load_tools":
      return PackagePlus;
    case "list_files":
      return FolderOpen;
    case "upload_file":
      return Upload;
    case "download_url":
      return Download;
    case "list_emails":
    case "read_email":
    case "delete_email":
    case "create_email_watcher":
    case "list_email_watchers":
    case "update_email_watcher":
    case "delete_email_watcher":
      return Mail;
    case "schedule_task":
    case "list_schedules":
    case "update_schedule":
    case "delete_schedule":
      return Clock;
    case "send_email":
    case "send_notification":
      return Send;
    case "ask_user":
      return HelpCircle;
    case "save_memory":
    case "list_memories":
    case "search_memories":
    case "update_memory":
    case "delete_memory":
      return Bookmark;
    case "list_mcp_servers":
    case "add_mcp_server":
    case "sync_mcp_server":
    case "remove_mcp_server":
    case "list_mcp_resources":
    case "read_mcp_resource":
      return Plug;
    default:
      return toolName.startsWith("mcp__") ? Plug : Wrench;
  }
}

function formatHost(raw: unknown): string {
  if (typeof raw !== "string" || !raw) return "";
  try {
    const url = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    return url.hostname + (url.pathname !== "/" ? url.pathname.slice(0, 28) : "");
  } catch {
    return raw.slice(0, 40);
  }
}

function describeTool(toolName: string, args: Record<string, unknown>): { title: string; detail?: string } {
  switch (toolName) {
    case "list_tabs":
      return { title: "Listed open tabs" };
    case "open_tab":
      return {
        title: args.url ? "Opened tab" : "Opened new tab",
        detail: args.url ? formatHost(args.url) : undefined,
      };
    case "switch_tab":
      return { title: "Switched tab", detail: args.tabId ? `#${args.tabId}` : undefined };
    case "close_tab":
      return { title: "Closed tab", detail: args.tabId ? `#${args.tabId}` : undefined };
    case "navigate":
      return { title: "Navigated", detail: formatHost(args.url) };
    case "read_page":
      return { title: "Read page content" };
    case "screenshot":
      return { title: "Captured screenshot" };
    case "click":
      return {
        title: args.doubleClick ? "Double-clicked element" : args.button === "right" ? "Right-clicked element" : "Clicked element",
        detail: typeof args.ref === "string" ? args.ref : undefined,
      };
    case "type_text": {
      const text = typeof args.text === "string" ? args.text : "";
      const preview = text.length > 32 ? `${text.slice(0, 32)}…` : text;
      return {
        title: "Typed text",
        detail: `"${preview}"${typeof args.ref === "string" ? ` → ${args.ref}` : ""}`,
      };
    }
    case "press_key":
      return {
        title: "Pressed key",
        detail: typeof args.key === "string" ? args.key : undefined,
      };
    case "select_option":
      return {
        title: "Selected option",
        detail: typeof args.value === "string" ? args.value : undefined,
      };
    case "scroll":
      return {
        title: `Scrolled ${String(args.direction ?? "down")}`,
        detail: args.amount ? `${args.amount}px` : undefined,
      };
    case "wait_for":
      return {
        title: args.text ? "Waited for text" : "Waited",
        detail: args.text ? `"${String(args.text)}"` : args.ms ? `${args.ms}ms` : undefined,
      };
    case "request_image":
      return {
        title: "Asked for image",
        detail: typeof args.prompt === "string" ? args.prompt.slice(0, 48) : undefined,
      };
    case "request_file":
      return {
        title: "Requested file",
        detail: typeof args.prompt === "string" ? args.prompt.slice(0, 48) : undefined,
      };
    case "request_signature":
      return {
        title: "Requested signature",
        detail: typeof args.prompt === "string" ? args.prompt.slice(0, 48) : undefined,
      };
    case "draw_signature":
      return {
        title: "Signed on page",
        detail: typeof args.ref === "string" ? args.ref : undefined,
      };
    case "list_mcp_resources":
      return {
        title: "Listed MCP resources",
        detail: typeof args.server === "string" ? args.server : undefined,
      };
    case "read_mcp_resource":
      return {
        title: "Read MCP resource",
        detail: typeof args.uri === "string" ? args.uri.slice(0, 48) : undefined,
      };
    case "load_tools": {
      const tks = Array.isArray(args.toolkits) ? args.toolkits.join(", ") : "";
      return {
        title: "Loaded toolkits",
        detail: tks || undefined,
      };
    }
    case "zip_files":
      return {
        title: "Created ZIP archive",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "unzip_file":
      return { title: "Extracted ZIP archive" };
    case "compress_image":
      return {
        title: "Compressed image",
        detail: args.targetMaxKb ? `≤ ${args.targetMaxKb} KB` : args.format ? String(args.format) : undefined,
      };
    case "compress_pdf":
      return { title: "Compressed PDF" };
    case "schedule_task":
      return {
        title: "Scheduled task",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "list_schedules":
      return { title: "Listed scheduled tasks" };
    case "update_schedule":
      return { title: "Updated scheduled task", detail: typeof args.name === "string" ? args.name : undefined };
    case "delete_schedule":
      return { title: "Deleted scheduled task" };
    case "create_email_watcher":
      return {
        title: "Created email watcher",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "list_email_watchers":
      return { title: "Listed email watchers" };
    case "update_email_watcher":
      return { title: "Updated email watcher", detail: typeof args.name === "string" ? args.name : undefined };
    case "delete_email_watcher":
      return { title: "Removed email watcher" };
    case "search_memories":
      return { title: "Searched memories", detail: typeof args.query === "string" ? args.query : undefined };
    case "update_memory":
      return { title: "Updated memory" };
    case "scan_qr":
      return { title: "Scanned QR code" };
    case "generate_qr":
      return { title: "Generated QR code", detail: typeof args.name === "string" ? args.name : undefined };
    case "add_authenticator":
      return { title: "Added 2FA authenticator", detail: typeof args.issuer === "string" ? args.issuer : typeof args.label === "string" ? args.label : undefined };
    case "list_authenticators":
      return { title: "Listed 2FA authenticators" };
    case "get_authenticator_code":
      return { title: "Generated 2FA code", detail: typeof args.query === "string" ? args.query : undefined };
    case "export_authenticator_qr":
      return { title: "Exported Google Auth QR", detail: typeof args.query === "string" ? args.query : undefined };
    case "delete_authenticator":
      return { title: "Deleted 2FA authenticator" };
    case "open_live_view":
      return {
        title: "Opened Live View",
        detail: typeof args.reason === "string" ? args.reason.slice(0, 48) : undefined,
      };
    case "read_reference_doc":
      return {
        title: "Read reference doc",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "create_spreadsheet":
      return {
        title: "Created spreadsheet",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "fetch_url":
      return {
        title: "Fetched webpage",
        detail: formatHost(args.url),
      };
    case "send_notification":
      return {
        title: "Sent phone alert",
        detail: typeof args.title === "string" ? args.title : undefined,
      };
    case "list_vault_items":
      return { title: "Checked encrypted Vault" };
    case "fill_vault_secret":
      return {
        title: "Filled secret from Vault",
        detail: typeof args.vaultName === "string" ? args.vaultName : typeof args.ref === "string" ? args.ref : undefined,
      };
    case "studio_add_card":
      return {
        title: "Added title card",
        detail: typeof args.headline === "string" ? args.headline.slice(0, 42) : undefined,
      };
    case "studio_capture_scene":
      return {
        title: "Captured video scene",
        detail: typeof args.caption === "string" ? args.caption.slice(0, 42) : typeof args.ref === "string" ? args.ref : undefined,
      };
    case "studio_list_scenes":
      return { title: args.clear ? "Cleared studio scenes" : "Checked studio storyboard" };
    case "studio_render_video":
      return {
        title: "Rendered MP4 video",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "terminal_run":
      return {
        title: "Ran terminal command",
        detail: typeof args.command === "string" ? args.command.slice(0, 48) : undefined,
      };
    case "terminal_write_file":
      return {
        title: "Saved workspace file",
        detail: typeof args.path === "string" ? args.path : undefined,
      };
    case "terminal_read_file":
      return {
        title: "Read workspace file",
        detail: typeof args.path === "string" ? args.path : undefined,
      };
    case "terminal_list_files":
      return { title: "Listed workspace files" };
    case "terminal_export_file":
      return {
        title: "Exported file to Library",
        detail: typeof args.name === "string" ? args.name : typeof args.path === "string" ? args.path : undefined,
      };
    case "list_files":
      return { title: "Listed saved files" };
    case "read_file":
      return { title: "Read saved file" };
    case "download_url":
      return {
        title: "Downloaded file from URL",
        detail: typeof args.name === "string" ? args.name : formatHost(args.url),
      };
    case "rename_file":
      return {
        title: "Renamed file",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "delete_file":
      return { title: "Deleted file" };
    case "create_pdf":
      return {
        title: "Created PDF",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "edit_pdf":
      return {
        title: "Edited PDF",
        detail: typeof args.action === "string" ? args.action.replace(/_/g, " ") : undefined,
      };
    case "upload_file":
      return {
        title: "Uploaded file",
        detail: [
          typeof args.fileName === "string" ? args.fileName : undefined,
          typeof args.ref === "string" ? `→ ${args.ref}` : undefined,
        ]
          .filter(Boolean)
          .join(" "),
      };
    case "list_emails":
      return { title: "Checked email inbox" };
    case "read_email":
      return { title: "Read email" };
    case "delete_email":
      return {
        title: args.deleteAll ? "Cleared emails" : "Deleted email",
        detail: typeof args.id === "string" ? args.id.slice(0, 8) : undefined,
      };
    case "send_email":
      return {
        title: "Sent email",
        detail: typeof args.to === "string" ? args.to : undefined,
      };
    case "ask_user":
      return {
        title: "Asked user",
        detail: typeof args.question === "string" ? args.question.slice(0, 48) : undefined,
      };
    case "save_memory":
      return {
        title: "Saved memory",
        detail: typeof args.content === "string" ? args.content.slice(0, 48) : undefined,
      };
    case "list_memories":
      return { title: "Checked memories" };
    case "delete_memory":
      return {
        title: args.deleteAll ? "Cleared memories" : "Removed memory",
        detail: typeof args.match === "string" ? `"${args.match}"` : undefined,
      };
    case "list_mcp_servers":
      return { title: "Listed MCP servers" };
    case "add_mcp_server":
      return {
        title: "Added MCP server",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "sync_mcp_server":
      return {
        title: "Synced MCP server",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    case "remove_mcp_server":
      return {
        title: "Removed MCP server",
        detail: typeof args.name === "string" ? args.name : undefined,
      };
    default:
      if (toolName.startsWith("mcp__")) {
        const parts = toolName.split("__");
        return {
          title: `MCP · ${parts[1] ?? "server"}`,
          detail: parts.slice(2).join("__") || undefined,
        };
      }
      return { title: toolName };
  }
}

export const ToolCallGroup = memo(function ToolCallGroup({
  steps,
  isRunning = false,
  defaultExpanded = false,
}: {
  steps: ToolStepItem[];
  isRunning?: boolean;
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded || isRunning);
  const [openStepId, setOpenStepId] = useState<string | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [previewDoc, setPreviewDoc] = useState<{ id: string; name: string; mimeType?: string } | null>(null);

  useEffect(() => {
    if (!lightboxSrc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxSrc(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxSrc]);

  if (steps.length === 0) return null;

  const activeStep = steps.find((s) => s.status === "started");
  const failedCount = steps.filter((s) => s.status === "failed" || Boolean(s.error)).length;
  const activeDesc = activeStep ? describeTool(activeStep.toolName, activeStep.args) : null;
  const screenshotSteps = steps
    .map((s) => ({ step: s, src: resolveScreenshotSrc(s) }))
    .filter((item): item is { step: ToolStepItem; src: string } => Boolean(item.src));

  return (
    <div className="my-2">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="group inline-flex max-w-full items-center gap-2 rounded-full border border-border/80 bg-card/85 px-3 py-1.5 text-xs font-medium text-foreground/90 shadow-2xs transition-all hover:border-primary/40 hover:bg-card hover:shadow-xs cursor-pointer"
      >
        {isRunning || activeStep ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
        ) : failedCount > 0 ? (
          <XCircle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
        ) : (
          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
        )}
        <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary/12 px-1.5 font-mono text-[11px] font-semibold text-primary">
          {steps.length}
        </span>
        <span className="truncate text-[12px]">
          {activeDesc
            ? `${activeDesc.title}${activeDesc.detail ? ` · ${activeDesc.detail}` : ""}…`
            : `${steps.length === 1 ? "tool call" : "tool calls"}${
                screenshotSteps.length > 0
                  ? ` · ${screenshotSteps.length} ${screenshotSteps.length === 1 ? "screenshot" : "screenshots"}`
                  : ""
              }`}
        </span>
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
        )}
      </button>

      {expanded && (
        <div className="mt-2 ml-2.5 space-y-2 border-l-2 border-border/70 pl-3.5">
          {steps.map((step) => {
            const Icon = getToolIcon(step.toolName);
            const desc = describeTool(step.toolName, step.args);
            const browserTag = typeof step.args._browser === "string" ? step.args._browser : null;
            const thought = typeof step.args._thought === "string" && step.args._thought.trim() ? step.args._thought.trim() : null;
            const inlineShotSrc = resolveScreenshotSrc(step);
            const shotMeta =
              step.result && typeof step.result === "object"
                ? (step.result as { title?: string; url?: string })
                : null;
            const shotCaption = shotMeta?.title || shotMeta?.url || browserTag || "Browser screenshot";
            const isStepRunning = step.status === "started";
            const isStepFailed = step.status === "failed" || Boolean(step.error);
            const isDetailOpen = openStepId === step.id;

            const cleanArgs = { ...step.args };
            delete cleanArgs._browser;
            delete cleanArgs._thought;

            return (
              <div key={step.id} className="space-y-1.5">
                {thought && (
                  <p className="rounded-xl bg-muted/40 px-3 py-2 text-[13px] leading-relaxed text-foreground/90">
                    {thought}
                  </p>
                )}

                <div className="rounded-lg">
                  <button
                    type="button"
                    onClick={() => setOpenStepId(isDetailOpen ? null : step.id)}
                    className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs transition-colors hover:bg-muted/50 cursor-pointer"
                  >
                    {isDetailOpen ? (
                      <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
                    )}
                    {isStepRunning ? (
                      <Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />
                    ) : isStepFailed ? (
                      <X className="h-3 w-3 shrink-0 text-destructive" />
                    ) : (
                      <Check className="h-3 w-3 shrink-0 text-emerald-600" />
                    )}
                    <Icon className="h-3 w-3 shrink-0 text-muted-foreground" />
                    <span className="font-medium text-foreground/90">{desc.title}</span>
                    {desc.detail && (
                      <span className="truncate font-mono text-[11px] text-muted-foreground">
                        {desc.detail}
                      </span>
                    )}
                    {browserTag && (
                      <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                        {browserTag}
                      </span>
                    )}
                  </button>

                  {step.error && (
                    <p className="mt-0.5 ml-6 rounded bg-destructive/10 px-2 py-1 text-[11px] text-destructive">
                      {step.error}
                    </p>
                  )}

                  {inlineShotSrc && (
                    <div className="mt-1.5 ml-5 max-w-md">
                      <button
                        type="button"
                        onClick={() => setLightboxSrc(inlineShotSrc)}
                        className="group relative flex w-full flex-col overflow-hidden rounded-xl border border-border/80 bg-card text-left shadow-xs transition-all hover:border-primary/40 hover:shadow-sm cursor-pointer"
                      >
                        <div className="relative aspect-[16/10] w-full overflow-hidden bg-muted/40">
                          <img
                            src={inlineShotSrc}
                            alt={shotCaption}
                            loading="lazy"
                            draggable={false}
                            className="h-full w-full object-cover object-top transition-transform duration-300 group-hover:scale-[1.02]"
                          />
                          <span className="absolute top-2 right-2 flex h-6 w-6 items-center justify-center rounded-full bg-black/55 text-white opacity-80 transition-opacity group-hover:opacity-100">
                            <Maximize2 className="h-3 w-3" />
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                          <span className="truncate font-medium text-foreground/85">{shotCaption}</span>
                          {browserTag && (
                            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px]">
                              {browserTag}
                            </span>
                          )}
                        </div>
                      </button>
                    </div>
                  )}

                  {isDetailOpen && (
                    <div className="mt-1 ml-5 space-y-1.5 border-l border-border/70 pl-3">
                      {Object.keys(cleanArgs).length > 0 && (
                        <div className="rounded-md bg-muted/50 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                          <span className="font-semibold text-foreground/80">input: </span>
                          <span className="break-all">{JSON.stringify(cleanArgs)}</span>
                        </div>
                      )}
                      {step.result !== undefined && step.result !== null && (
                        <div className="rounded-md bg-muted/50 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                          <span className="font-semibold text-foreground/80">output: </span>
                          <span className="break-all">
                            {JSON.stringify(step.result).slice(0, 600)}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {(() => {
        const FILE_TOOLS = new Set([
          "create_pdf",
          "edit_pdf",
          "compress_pdf",
          "compress_image",
          "zip_files",
          "create_spreadsheet",
          "download_url",
          "generate_qr",
          "export_authenticator_qr",
          "unzip_file",
          "studio_render_video",
          "terminal_export_file",
          "read_file",
        ]);
        const createdFiles: Array<{
          id: string;
          name: string;
          mimeType?: string;
          sizeBytes?: number;
          pageCount?: number;
          durationSec?: number;
          resolution?: string;
        }> = [];
        const seenIds = new Set<string>();
        const pushFile = (f: {
          id?: string;
          libraryFileId?: string;
          name?: string;
          qrFileName?: string;
          mimeType?: string;
          sizeBytes?: number;
          pageCount?: number;
          durationSec?: number;
          resolution?: string;
        }) => {
          const id = f.id || f.libraryFileId;
          const name = f.name || f.qrFileName;
          if (!id || !name || seenIds.has(id)) return;
          seenIds.add(id);
          createdFiles.push({
            id,
            name,
            mimeType: f.mimeType,
            sizeBytes: f.sizeBytes,
            pageCount: f.pageCount,
            durationSec: f.durationSec,
            resolution: f.resolution,
          });
        };

        for (const s of steps) {
          if (s.error || !s.result || typeof s.result !== "object") continue;
          const res = s.result as Record<string, unknown>;
          if (FILE_TOOLS.has(s.toolName)) {
            pushFile(
              res as {
                id?: string;
                libraryFileId?: string;
                name?: string;
                qrFileName?: string;
                mimeType?: string;
                sizeBytes?: number;
                pageCount?: number;
                durationSec?: number;
                resolution?: string;
              },
            );
            if (Array.isArray(res.files)) {
              for (const item of res.files) {
                if (item && typeof item === "object") pushFile(item as { id?: string; name?: string; mimeType?: string; sizeBytes?: number });
              }
            }
          }
          if (Array.isArray(res.savedFiles)) {
            for (const item of res.savedFiles) {
              if (item && typeof item === "object") pushFile(item as { libraryFileId?: string; name?: string; mimeType?: string; sizeBytes?: number });
            }
          }
        }

        if (createdFiles.length === 0) return null;
        const videoFiles = createdFiles.filter(
          (f) => f.mimeType?.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(f.name),
        );
        const nonVideoFiles = createdFiles.filter((f) => !videoFiles.includes(f));

        return (
          <div className="mt-2.5 space-y-2.5">
            {videoFiles.map((vid) => {
              const inlineSrc = `${getApiUrl().replace(/\/$/, "")}/api/library/${vid.id}/download?inline=1`;
              const downloadHref = `${getApiUrl().replace(/\/$/, "")}/api/library/${vid.id}/download`;
              return (
                <div
                  key={vid.id}
                  className="magic-portal max-w-xl overflow-hidden rounded-2xl border border-border bg-card shadow-sm"
                >
                  <video
                    controls
                    playsInline
                    preload="metadata"
                    src={inlineSrc}
                    className="max-h-[420px] w-full bg-black"
                  />
                  <div className="flex items-center justify-between gap-2 px-3.5 py-2 text-xs">
                    <div className="flex min-w-0 items-center gap-2">
                      <Video className="h-3.5 w-3.5 shrink-0 text-primary" />
                      <span className="truncate font-medium text-foreground">{vid.name}</span>
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {[
                          vid.durationSec ? `${vid.durationSec}s` : null,
                          vid.resolution ?? null,
                          vid.sizeBytes ? `${(vid.sizeBytes / (1024 * 1024)).toFixed(2)} MB` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    <a
                      href={downloadHref}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-border px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted"
                    >
                      <Download className="h-3 w-3" />
                      <span>Download MP4</span>
                    </a>
                  </div>
                </div>
              );
            })}
            {nonVideoFiles.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {nonVideoFiles.map((file) => {
              const lower = file.name.toLowerCase();
              const isPdf = file.mimeType === "application/pdf" || lower.endsWith(".pdf");
              const isImg = Boolean(file.mimeType?.startsWith("image/")) || /\.(png|jpe?g|webp|gif)$/.test(lower);
              const isZip = lower.endsWith(".zip");
              const canPreview = isPdf || isImg;
              const downloadHref = `${getApiUrl().replace(/\/$/, "")}/api/library/${file.id}/download`;
              const kindLabel = isPdf
                ? `PDF${file.pageCount ? ` · ${file.pageCount}p` : ""}`
                : isImg
                  ? "Image"
                  : isZip
                    ? "ZIP"
                    : lower.endsWith(".xlsx")
                      ? "Excel"
                      : lower.endsWith(".csv")
                        ? "CSV"
                        : "File";
              return (
                <div
                  key={file.id}
                  className="inline-flex items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2 text-xs shadow-xs"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    {isZip ? <FileArchive className="h-4 w-4" /> : isImg ? <ImagePlus className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
                  </span>
                  <span className="min-w-0 leading-tight">
                    <span className="block max-w-44 truncate font-medium text-foreground">{file.name}</span>
                    <span className="block text-[10px] text-muted-foreground">
                      {kindLabel}
                      {file.sizeBytes ? ` · ${file.sizeBytes < 1024 ? `${file.sizeBytes} B` : `${(file.sizeBytes / 1024).toFixed(1)} KB`}` : ""}
                    </span>
                  </span>
                  <div className="flex items-center gap-1 pl-1">
                    {canPreview && (
                      <button
                        type="button"
                        onClick={() => setPreviewDoc({ id: file.id, name: file.name, mimeType: file.mimeType })}
                        title="Preview in chat"
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <a
                      href={downloadHref}
                      target="_blank"
                      rel="noreferrer"
                      title="Download"
                      className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <Download className="h-3.5 w-3.5" />
                    </a>
                  </div>
                </div>
              );
            })}
              </div>
            )}
          </div>
        );
      })()}

      {previewDoc &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
            onClick={() => setPreviewDoc(null)}
          >
            <div
              className="flex h-[84vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
                <span className="truncate text-xs font-semibold text-foreground">{previewDoc.name}</span>
                <div className="flex items-center gap-1.5">
                  <a
                    href={`${getApiUrl().replace(/\/$/, "")}/api/library/${previewDoc.id}/download`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-border px-2.5 text-xs font-medium text-foreground hover:bg-muted"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Download
                  </a>
                  <button
                    type="button"
                    onClick={() => setPreviewDoc(null)}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-auto bg-muted/20">
                {previewDoc.mimeType?.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(previewDoc.name) ? (
                  <div className="flex h-full items-center justify-center p-4">
                    <img
                      src={`${getApiUrl().replace(/\/$/, "")}/api/library/${previewDoc.id}/download?inline=1`}
                      alt={previewDoc.name}
                      className="max-h-full max-w-full rounded-lg object-contain"
                    />
                  </div>
                ) : (
                  <iframe
                    src={`${getApiUrl().replace(/\/$/, "")}/api/library/${previewDoc.id}/download?inline=1`}
                    title={previewDoc.name}
                    className="h-full w-full border-0"
                  />
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {lightboxSrc &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            className="fixed inset-0 z-[100] flex flex-col bg-black/92"
            style={{ height: "100dvh", width: "100%" }}
            onClick={() => setLightboxSrc(null)}
          >
            <div
              className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 px-4 py-3 text-white"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="text-xs font-medium text-white/80">Screenshot</span>
              <div className="flex items-center gap-2">
                <a
                  href={lightboxSrc}
                  download={`screenshot-${Date.now()}.png`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full bg-white/15 px-3.5 text-xs font-medium text-white hover:bg-white/25"
                >
                  <Download className="h-4 w-4" />
                  <span>Save</span>
                </a>
                <button
                  type="button"
                  aria-label="Close screenshot"
                  onClick={() => setLightboxSrc(null)}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25 cursor-pointer"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            <div
              className="flex flex-1 overflow-auto p-3 sm:p-6"
              style={{ touchAction: "pinch-zoom pan-x pan-y" }}
            >
              <img
                src={lightboxSrc}
                alt="Full screenshot"
                onClick={(e) => e.stopPropagation()}
                className="m-auto max-h-[calc(100dvh-5.5rem)] max-w-full rounded-lg border border-white/15 object-contain shadow-2xl"
              />
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
});
