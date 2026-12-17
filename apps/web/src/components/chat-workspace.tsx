"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Bookmark,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Film,
  FolderOpen,
  HelpCircle,
  History,
  ImagePlus,
  Loader2,
  Mail,
  MessageSquarePlus,
  Monitor,
  Pencil,
  PenTool,
  Plug,
  RotateCcw,
  Search,
  Settings,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type {
  BrowserDto,
  ChatDto,
  LibraryFileDto,
  ServerToWebMessage,
} from "@agent/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Markdown } from "@/components/markdown";
import {
  ALL_BROWSERS_VALUE,
  NO_BROWSER_VALUE,
  PromptComposer,
  fileToBase64,
} from "@/components/prompt-composer";
import { ThemeToggle } from "@/components/theme-toggle";
import { LiveVncViewer } from "@/components/live-vnc-viewer";
import { SignaturePad, type SignatureCaptureResult } from "@/components/signature-pad";
import { ToolCallGroup, type ToolStepItem } from "@/components/tool-call-group";
import { apiFetch, getApiUrl } from "@/lib/api";
import { getInbuiltVncUrl } from "@/lib/vnc";
import { getWsUrl } from "@/lib/ws";

interface MessageDto {
  id: string;
  chatId: string;
  role: "user" | "assistant";
  content: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  createdAt: string;
}

interface PendingImageUploadRequest {
  chatId: string;
  requestId: string;
  prompt: string;
  accept: string;
}

interface PendingFileUploadRequest {
  chatId: string;
  requestId: string;
  prompt: string;
  accept: string;
}

interface PendingSignatureRequest {
  chatId: string;
  requestId: string;
  prompt: string;
}

interface PendingUserQuestionRequest {
  chatId: string;
  requestId: string;
  question: string;
  options?: string[];
  allowCustom?: boolean;
}

interface ChatLiveStateDto {
  activeRun: { runId: string; paused: boolean } | null;
  pendingQuestion: PendingUserQuestionRequest | null;
  pendingApproval: PendingApprovalRequest | null;
  pendingImageReq: PendingImageUploadRequest | null;
  pendingFileReq: PendingFileUploadRequest | null;
  pendingSignatureReq: PendingSignatureRequest | null;
  liveTerminalJob: {
    jobId: string;
    command: string;
    cwd: string;
    status: "running" | "completed" | "cancelled" | "failed";
    output: string;
    exitCode?: number | null;
    durationMs?: number;
  } | null;
}

interface ChatDetailResponse {
  chat: ChatDto;
  messages: MessageDto[];
  steps: ToolStepItem[];
  liveState?: ChatLiveStateDto;
}

interface PendingApprovalRequest {
  chatId: string;
  requestId: string;
  stepId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
}

interface PendingMcpOAuthRequest {
  chatId?: string;
  serverId: string;
  serverName: string;
  authorizationUrl: string;
  completed?: boolean;
  toolCount?: number;
}

interface BootstrapResponse {
  authenticated: boolean;
  browsers: BrowserDto[];
  chats: ChatDto[];
  activeRefCount: number;
  emailCount: number;
  activeScheduleCount: number;
  libraryFileCount?: number;
}

interface ParsedUserAttachments {
  files: Array<{ id: string; name: string; mimeType: string }>;
  images: string[];
  text: string;
}

function parseUserMessageAttachments(raw: string): ParsedUserAttachments {
  const match = /^\[\[attachments:(\{[\s\S]*?\})\]\]\n?([\s\S]*)$/.exec(raw);
  if (!match) {
    return { files: [], images: [], text: raw };
  }
  try {
    const parsed = JSON.parse(match[1]!) as {
      files?: Array<{ id: string; name: string; mimeType: string }>;
      images?: string[];
    };
    return {
      files: Array.isArray(parsed.files) ? parsed.files : [],
      images: Array.isArray(parsed.images) ? parsed.images : [],
      text: match[2] ?? "",
    };
  } catch {
    return { files: [], images: [], text: raw };
  }
}

const ChatMessageRow = memo(function ChatMessageRow({
  msg,
  attachedSteps,
  canRetry,
  canEdit,
  onRetry,
  onEditResend,
}: {
  msg: MessageDto;
  attachedSteps?: ToolStepItem[];
  canRetry?: boolean;
  canEdit?: boolean;
  onRetry?: () => void;
  onEditResend?: (nextContent: string) => void;
}) {
  const parsedUser = useMemo(
    () => (msg.role === "user" ? parseUserMessageAttachments(msg.content) : null),
    [msg.content, msg.role],
  );
  const displayUserText = parsedUser ? parsedUser.text : msg.content;
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(displayUserText);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  }

  function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = editDraft.trim();
    if (!trimmed || !onEditResend) return;
    setEditing(false);
    onEditResend(trimmed);
  }

  return (
    <div className="msg-enter space-y-3">
      {msg.role === "user" ? (
        editing ? (
          <form onSubmit={handleSaveEdit} className="ml-auto w-full max-w-[85%] space-y-2 rounded-2xl border border-border bg-card p-3 shadow-sm">
            <textarea
              rows={3}
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              className="w-full resize-none bg-transparent text-sm leading-relaxed text-foreground focus:outline-none"
              autoFocus
            />
            <div className="flex justify-end gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setEditDraft(displayUserText);
                  setEditing(false);
                }}
                className="h-7 rounded-full px-3 text-xs"
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!editDraft.trim()} className="h-7 rounded-full px-3 text-xs">
                Save &amp; Resend
              </Button>
            </div>
          </form>
        ) : (
          <div className="group flex flex-col items-end gap-1.5">
            {parsedUser && (parsedUser.files.length > 0 || parsedUser.images.length > 0) && (
              <div className="flex max-w-[84%] flex-wrap justify-end gap-1.5">
                {parsedUser.files.map((f) => (
                  <a
                    key={f.id}
                    href={`${getApiUrl()}/api/library/${f.id}/download`}
                    target="_blank"
                    rel="noreferrer"
                    title={`Download ${f.name}`}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground shadow-2xs transition-colors hover:border-primary/40 hover:bg-muted/60"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-primary" />
                    <span className="max-w-48 truncate">{f.name}</span>
                  </a>
                ))}
                {parsedUser.images.map((imgName, idx) => (
                  <span
                    key={`${imgName}-${idx}`}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground shadow-2xs"
                  >
                    <ImagePlus className="h-3.5 w-3.5 shrink-0 text-primary" />
                    <span className="max-w-44 truncate">{imgName}</span>
                  </span>
                ))}
              </div>
            )}
            {displayUserText && (
              <div className="max-w-[84%] rounded-[22px] rounded-br-md bg-secondary/90 px-4 py-2.5 text-[15px] leading-relaxed text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
                <p className="whitespace-pre-wrap break-words">{displayUserText}</p>
              </div>
            )}
            {canEdit && onEditResend && (
              <button
                type="button"
                onClick={() => {
                  setEditDraft(displayUserText);
                  setEditing(true);
                }}
                title="Edit & resend"
                className="inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] text-muted-foreground opacity-70 transition-opacity hover:bg-muted hover:text-foreground sm:opacity-0 sm:group-hover:opacity-100 cursor-pointer"
              >
                <Pencil className="h-3 w-3" />
                <span>Edit</span>
              </button>
            )}
          </div>
        )
      ) : (
        <div className="space-y-3">
          {attachedSteps && attachedSteps.length > 0 && <ToolCallGroup steps={attachedSteps} />}
          <div className="px-0.5">
            <Markdown content={msg.content} />
          </div>
          <div className="flex items-center gap-1 pt-0.5 text-muted-foreground">
            <button
              type="button"
              onClick={() => void handleCopy()}
              title="Copy reply"
              className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
            >
              {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
            {canRetry && onRetry && (
              <button
                type="button"
                onClick={onRetry}
                title="Retry last prompt"
                className="inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
              >
                <RotateCcw className="h-3 w-3" />
                <span>Retry</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

export function ChatWorkspace({ initialChatId }: { initialChatId?: string }) {
  const router = useRouter();
  const [status, setStatus] = useState<"loading" | "authenticated">("loading");
  const [loadingChat, setLoadingChat] = useState(Boolean(initialChatId));
  const [wsConnected, setWsConnected] = useState(false);

  // Minimal history drawer
  const [historyOpen, setHistoryOpen] = useState(false);
  const [chatSearch, setChatSearch] = useState("");
  const [editingChatId, setEditingChatId] = useState<string | null>(null);
  const [editingChatTitle, setEditingChatTitle] = useState("");
  const [confirmClearChats, setConfirmClearChats] = useState(false);
  const [confirmDeleteActive, setConfirmDeleteActive] = useState(false);
  const [savedMemoryToast, setSavedMemoryToast] = useState<{ id: string; content: string } | null>(null);

  // Data state
  const [browsers, setBrowsers] = useState<BrowserDto[]>([]);
  const [libraryFiles, setLibraryFiles] = useState<LibraryFileDto[]>([]);
  const [activeRefCountHint, setActiveRefCountHint] = useState(0);
  const [emailCountHint, setEmailCountHint] = useState(0);
  const [hasNewEmail, setHasNewEmail] = useState(false);
  const [activeScheduleCountHint, setActiveScheduleCountHint] = useState(0);

  // Chat state
  const [chats, setChats] = useState<ChatDto[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(initialChatId ?? null);
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [steps, setSteps] = useState<ToolStepItem[]>([]);
  const [browserTarget, setBrowserTarget] = useState<string>(ALL_BROWSERS_VALUE);
  const [approvalMode, setApprovalMode] = useState<"auto" | "ask_first">("auto");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [paused, setPaused] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [activeRunSteps, setActiveRunSteps] = useState<ToolStepItem[]>([]);
  const [pendingImageReq, setPendingImageReq] = useState<PendingImageUploadRequest | null>(null);
  const [submittingImageResp, setSubmittingImageResp] = useState(false);
  const [pendingFileReq, setPendingFileReq] = useState<PendingFileUploadRequest | null>(null);
  const [submittingFileResp, setSubmittingFileResp] = useState(false);
  const [pendingSignatureReq, setPendingSignatureReq] = useState<PendingSignatureRequest | null>(null);
  const [submittingSignatureResp, setSubmittingSignatureResp] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState<PendingUserQuestionRequest | null>(null);
  const [questionReply, setQuestionReply] = useState("");
  const [submittingQuestionResp, setSubmittingQuestionResp] = useState(false);
  const [pendingApproval, setPendingApproval] = useState<PendingApprovalRequest | null>(null);
  const [submittingApproval, setSubmittingApproval] = useState(false);
  const [pendingMcpOAuth, setPendingMcpOAuth] = useState<PendingMcpOAuthRequest | null>(null);
  const [inbuiltVncUrl, setInbuiltVncUrl] = useState("");
  const [showLiveVnc, setShowLiveVnc] = useState(false);
  const [liveVncSubtitle, setLiveVncSubtitle] = useState<string | undefined>(undefined);
  const [studioProgress, setStudioProgress] = useState<{ stage: string; percent: number } | null>(null);
  const [liveTerminalJob, setLiveTerminalJob] = useState<{
    jobId: string;
    command: string;
    cwd: string;
    status: "running" | "completed" | "cancelled" | "failed";
    output: string;
    exitCode?: number | null;
    durationMs?: number;
  } | null>(null);
  const [cancellingTerm, setCancellingTerm] = useState(false);

  useEffect(() => {
    setInbuiltVncUrl(getInbuiltVncUrl());
  }, []);

  const [error, setError] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const activeChatIdRef = useRef<string | null>(initialChatId ?? null);
  const browsersRef = useRef<BrowserDto[]>([]);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const midRunImgInputRef = useRef<HTMLInputElement | null>(null);
  const midRunFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    browsersRef.current = browsers;
  }, [browsers]);

  const streamBufferRef = useRef("");
  const streamFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearStreamBuffer = useCallback(() => {
    streamBufferRef.current = "";
    if (streamFlushTimerRef.current) {
      clearTimeout(streamFlushTimerRef.current);
      streamFlushTimerRef.current = null;
    }
    setStreamingText("");
  }, []);

  useEffect(() => {
    activeChatIdRef.current = activeChatId;
    setShowLiveVnc(false);
    setLiveVncSubtitle(undefined);
    setStudioProgress(null);
    setLiveTerminalJob(null);
  }, [activeChatId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  useEffect(() => {
    const distanceFromBottom =
      document.documentElement.scrollHeight - (window.scrollY + window.innerHeight);
    if (distanceFromBottom < 260) {
      messagesEndRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [streamingText, activeRunSteps.length, pendingQuestion, pendingApproval, pendingImageReq, pendingFileReq, pendingSignatureReq]);

  const loadBrowsers = useCallback(async () => {
    const res = await apiFetch<{ browsers: BrowserDto[] }>("/api/browsers");
    if (res.ok && res.data) {
      setBrowsers(res.data.browsers);
    }
  }, []);

  const loadLibraryFiles = useCallback(async () => {
    const res = await apiFetch<{ files: LibraryFileDto[] }>("/api/library");
    if (res.ok && res.data) {
      setLibraryFiles(res.data.files);
    }
  }, []);

  const applyLiveState = useCallback(
    (liveState: ChatLiveStateDto | undefined, allSteps: ToolStepItem[]) => {
      if (!liveState) {
        setActiveRunSteps([]);
        return;
      }
      if (liveState.activeRun) {
        setSending(true);
        setPaused(liveState.activeRun.paused);
        const runSteps = allSteps.filter((s) => s.runId === liveState.activeRun!.runId);
        setActiveRunSteps(runSteps);
      } else {
        setSending(false);
        setPaused(false);
        setActiveRunSteps([]);
      }
      setPendingQuestion(liveState.pendingQuestion ?? null);
      setPendingApproval(liveState.pendingApproval ?? null);
      setPendingImageReq(liveState.pendingImageReq ?? null);
      setPendingFileReq(liveState.pendingFileReq ?? null);
      setPendingSignatureReq(liveState.pendingSignatureReq ?? null);
      setLiveTerminalJob(liveState.liveTerminalJob ?? null);
    },
    [],
  );

  const loadChatDetails = useCallback(
    async (chatId: string) => {
      setLoadingChat(true);
      try {
        const res = await apiFetch<ChatDetailResponse>(`/api/chats/${chatId}`);
        if (!res.ok) {
          setError(res.error ?? "Chat not found");
          return;
        }
        if (res.data) {
          const normalizedSteps: ToolStepItem[] = res.data.steps.map((s) => ({
            ...s,
            status: s.error ? "failed" : "completed",
          }));
          setMessages(res.data.messages);
          setSteps(normalizedSteps);
          setApprovalMode(res.data.chat.approvalMode);
          const chatBrowserId = res.data.chat.browserId;
          if (chatBrowserId && browsersRef.current.some((b) => b.id === chatBrowserId && !b.revokedAt)) {
            setBrowserTarget(chatBrowserId);
          } else if (chatBrowserId === null) {
            setBrowserTarget(ALL_BROWSERS_VALUE);
          }
          applyLiveState(res.data.liveState, normalizedSteps);
          clearStreamBuffer();
        }
      } finally {
        setLoadingChat(false);
      }
    },
    [applyLiveState, clearStreamBuffer],
  );

  // Fast single-round-trip bootstrap (+ library & chat details in parallel if initialChatId is present)
  useEffect(() => {
    let active = true;
    (async () => {
      const [bootRes, libRes, chatRes] = await Promise.all([
        apiFetch<BootstrapResponse>("/api/bootstrap"),
        apiFetch<{ files: LibraryFileDto[] }>("/api/library"),
        initialChatId ? apiFetch<ChatDetailResponse>(`/api/chats/${initialChatId}`) : Promise.resolve(null),
      ]);
      if (!active) return;

      if (!bootRes.ok || !bootRes.data) {
        router.replace("/login");
        return;
      }

      const boot = bootRes.data;
      setBrowsers(boot.browsers);
      setChats(boot.chats);
      setActiveRefCountHint(boot.activeRefCount);
      setEmailCountHint(boot.emailCount);
      setActiveScheduleCountHint(boot.activeScheduleCount);
      if (libRes.ok && libRes.data) {
        setLibraryFiles(libRes.data.files);
      }

      const online = boot.browsers.filter((b) => !b.revokedAt && b.online);
      const loadedChat = chatRes?.ok ? chatRes.data?.chat : null;
      const loadedChatBrowserId = loadedChat?.browserId ?? null;
      setBrowserTarget((cur) => {
        if (loadedChat) {
          if (
            loadedChatBrowserId &&
            boot.browsers.some((b) => b.id === loadedChatBrowserId && !b.revokedAt)
          ) {
            return loadedChatBrowserId;
          }
          if (loadedChatBrowserId === null) {
            return ALL_BROWSERS_VALUE;
          }
        }
        if (cur !== ALL_BROWSERS_VALUE && cur !== NO_BROWSER_VALUE) {
          if (boot.browsers.some((b) => b.id === cur && !b.revokedAt)) return cur;
        }
        if (online.length > 1) return ALL_BROWSERS_VALUE;
        if (online.length === 1) return online[0]!.id;
        return ALL_BROWSERS_VALUE;
      });

      if (chatRes) {
        if (chatRes.ok && chatRes.data) {
          const normalizedSteps: ToolStepItem[] = chatRes.data.steps.map((s) => ({
            ...s,
            status: s.error ? "failed" : "completed",
          }));
          setMessages(chatRes.data.messages);
          setSteps(normalizedSteps);
          setApprovalMode(chatRes.data.chat.approvalMode);
          applyLiveState(chatRes.data.liveState, normalizedSteps);
        } else {
          setError(chatRes.error ?? "Chat not found");
        }
        setLoadingChat(false);
      }

      setStatus("authenticated");
    })();
    return () => {
      active = false;
    };
  }, [initialChatId, router]);

  useEffect(() => {
    if (status !== "authenticated") return;
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;

    const connect = () => {
      if (closed) return;
      const ws = new WebSocket(`${getWsUrl()}/ws/web`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (closed) return;
        setWsConnected(true);
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          }
        }, 25_000);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as ServerToWebMessage;
          if (msg.type === "browser_status") {
            setBrowsers((prev) => {
              const exists = prev.some((b) => b.id === msg.browserId);
              if (!exists) {
                void loadBrowsers();
                return prev;
              }
              return prev.map((b) =>
                b.id === msg.browserId
                  ? { ...b, name: msg.name, online: msg.online, lastSeenAt: msg.lastSeenAt }
                  : b,
              );
            });
          } else if (msg.type === "step_event" && msg.chatId === activeChatIdRef.current) {
            const nextItem: ToolStepItem = {
              id: msg.stepId,
              runId: msg.runId,
              stepIndex: msg.stepIndex,
              toolName: msg.toolName,
              args: msg.args,
              status: msg.status,
              result: msg.result,
              error: msg.error ?? null,
              screenshotDataUrl: msg.screenshotDataUrl ?? null,
            };
            setSending(true);
            setActiveRunSteps((prev) => {
              const idx = prev.findIndex((s) => s.id === msg.stepId);
              if (idx >= 0) {
                const copy = [...prev];
                copy[idx] = nextItem;
                return copy;
              }
              return [...prev, nextItem];
            });
          } else if (msg.type === "chat_stream_delta" && msg.chatId === activeChatIdRef.current) {
            if (msg.done) {
              clearStreamBuffer();
            } else if (msg.delta) {
              streamBufferRef.current += msg.delta;
              if (!streamFlushTimerRef.current) {
                streamFlushTimerRef.current = setTimeout(() => {
                  streamFlushTimerRef.current = null;
                  setStreamingText(streamBufferRef.current);
                }, 80);
              }
            }
          } else if (msg.type === "image_upload_required" && msg.chatId === activeChatIdRef.current) {
            setPendingImageReq({
              chatId: msg.chatId,
              requestId: msg.requestId,
              prompt: msg.prompt,
              accept: msg.accept ?? "image/*",
            });
          } else if (msg.type === "file_upload_required" && msg.chatId === activeChatIdRef.current) {
            setPendingFileReq({
              chatId: msg.chatId,
              requestId: msg.requestId,
              prompt: msg.prompt,
              accept: msg.accept ?? "*/*",
            });
          } else if (msg.type === "signature_required" && msg.chatId === activeChatIdRef.current) {
            setPendingSignatureReq({
              chatId: msg.chatId,
              requestId: msg.requestId,
              prompt: msg.prompt,
            });
          } else if (msg.type === "run_status" && msg.chatId === activeChatIdRef.current) {
            if (msg.status === "paused") {
              setSending(true);
              setPaused(true);
            } else if (msg.status === "running") {
              setSending(true);
              setPaused(false);
              setPendingQuestion(null);
              setPendingApproval(null);
            } else if (msg.status === "awaiting_user") {
              setSending(true);
              setPaused(false);
            } else if (msg.status === "completed" || msg.status === "failed" || msg.status === "stopped") {
              setSending(false);
              setPaused(false);
              setPendingQuestion(null);
              setPendingApproval(null);
              void loadChatDetails(msg.chatId);
            }
          } else if (msg.type === "library_file_saved") {
            void loadLibraryFiles();
          } else if (msg.type === "ask_user_required" && msg.chatId === activeChatIdRef.current) {
            setQuestionReply("");
            setPendingQuestion({
              chatId: msg.chatId,
              requestId: msg.requestId,
              question: msg.question,
              options: msg.options,
              allowCustom: msg.allowCustom,
            });
          } else if (msg.type === "live_view_requested" && msg.chatId === activeChatIdRef.current) {
            setLiveVncSubtitle(msg.reason);
            setShowLiveVnc(true);
          } else if (msg.type === "approval_required" && msg.chatId === activeChatIdRef.current) {
            setPendingApproval({
              chatId: msg.chatId,
              requestId: msg.requestId,
              stepId: msg.stepId,
              toolName: msg.toolName,
              args: msg.args,
              reason: msg.reason,
            });
          } else if (msg.type === "memory_saved" && msg.chatId === activeChatIdRef.current) {
            setSavedMemoryToast({ id: msg.memoryId, content: msg.content });
          } else if (msg.type === "mcp_oauth_required" && (!msg.chatId || msg.chatId === activeChatIdRef.current)) {
            setPendingMcpOAuth({
              chatId: msg.chatId,
              serverId: msg.serverId,
              serverName: msg.serverName,
              authorizationUrl: msg.authorizationUrl,
              completed: false,
            });
          } else if (msg.type === "mcp_oauth_completed") {
            setPendingMcpOAuth((prev) =>
              prev && prev.serverId === msg.serverId
                ? { ...prev, completed: true, toolCount: msg.toolCount }
                : prev,
            );
          } else if (msg.type === "email_received") {
            setHasNewEmail(true);
            setEmailCountHint((c) => c + 1);
          } else if (msg.type === "studio_progress" && msg.chatId === activeChatIdRef.current) {
            if (msg.percent >= 100) {
              setStudioProgress({ stage: msg.stage, percent: 100 });
              setTimeout(() => setStudioProgress(null), 1500);
            } else {
              setStudioProgress({ stage: msg.stage, percent: msg.percent });
            }
          } else if (msg.type === "terminal_event" && (!msg.chatId || msg.chatId === activeChatIdRef.current)) {
            setLiveTerminalJob((prev) => {
              if (msg.status === "started") {
                return {
                  jobId: msg.jobId,
                  command: msg.command,
                  cwd: msg.cwd,
                  status: "running",
                  output: "",
                };
              }
              if (msg.status === "chunk") {
                const base =
                  prev && prev.jobId === msg.jobId
                    ? prev
                    : { jobId: msg.jobId, command: msg.command, cwd: msg.cwd, status: "running" as const, output: "" };
                return {
                  ...base,
                  output: (base.output + (msg.chunk ?? "")).slice(-24_000),
                };
              }
              const base =
                prev && prev.jobId === msg.jobId
                  ? prev
                  : { jobId: msg.jobId, command: msg.command, cwd: msg.cwd, status: "running" as const, output: "" };
              return {
                ...base,
                status: msg.status,
                exitCode: msg.exitCode,
                durationMs: msg.durationMs,
              };
            });
          }
        } catch {
          // Ignore invalid payloads
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (!closed) {
          reconnectTimer = setTimeout(connect, 3000);
        }
      };

      ws.onerror = () => ws.close();
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (streamFlushTimerRef.current) clearTimeout(streamFlushTimerRef.current);
      wsRef.current?.close();
    };
  }, [status, loadBrowsers, loadLibraryFiles, clearStreamBuffer]);

  const handleOpenRefs = useCallback(() => {
    router.push("/settings?tab=refs");
  }, [router]);
  const handleToggleApproval = useCallback(
    () => setApprovalMode((m) => (m === "auto" ? "ask_first" : "auto")),
    [],
  );
  const handleLibraryFileAdded = useCallback((file: LibraryFileDto) => {
    setLibraryFiles((prev) => [file, ...prev.filter((f) => f.id !== file.id)]);
  }, []);

  function handleNewChat() {
    setActiveChatId(null);
    activeChatIdRef.current = null;
    setMessages([]);
    setSteps([]);
    setActiveRunSteps([]);
    clearStreamBuffer();
    setError(null);
    setHistoryOpen(false);
    if (window.location.pathname !== "/") {
      router.push("/");
    }
  }

  async function handleSelectChat(chatId: string) {
    setHistoryOpen(false);
    if (window.location.pathname !== `/${chatId}`) {
      router.push(`/${chatId}`);
      return;
    }
    setActiveChatId(chatId);
    setError(null);
    await loadChatDetails(chatId);
  }

  async function handleDeleteChat(chatId: string) {
    const res = await apiFetch(`/api/chats/${chatId}`, { method: "DELETE" });
    if (!res.ok) {
      setError(res.error ?? "Failed to delete chat");
      return;
    }
    setChats((prev) => prev.filter((c) => c.id !== chatId));
    setConfirmDeleteActive(false);
    if (activeChatId === chatId) handleNewChat();
  }

  async function handleRenameChat(chatId: string) {
    const trimmed = editingChatTitle.trim();
    if (!trimmed) return;
    const res = await apiFetch<{ chat: ChatDto }>(`/api/chats/${chatId}`, {
      method: "PATCH",
      body: JSON.stringify({ title: trimmed }),
    });
    if (!res.ok || !res.data) {
      setError(res.error ?? "Failed to rename chat");
      return;
    }
    setChats((prev) => prev.map((c) => (c.id === chatId ? res.data!.chat : c)));
    setEditingChatId(null);
    setEditingChatTitle("");
  }

  async function handleClearAllChats() {
    const res = await apiFetch("/api/chats", { method: "DELETE" });
    if (!res.ok) {
      setError(res.error ?? "Failed to clear chats");
      return;
    }
    setChats([]);
    setConfirmClearChats(false);
    handleNewChat();
  }

  async function handleUndoSavedMemory(id: string) {
    const res = await apiFetch(`/api/memories/${id}`, { method: "DELETE" });
    if (res.ok) {
      setSavedMemoryToast(null);
    } else {
      setError(res.error ?? "Failed to remove memory");
    }
  }

  const handleSendMessage = useCallback(
    async (
      content: string,
      imagesToSend: Array<{ fileName: string; mimeType: string; dataBase64: string }>,
      libraryFileIds: string[],
      replaceFromMessageId?: string,
    ): Promise<boolean> => {
      if (!content || sending) return false;

      setError(null);
      setSending(true);
      clearStreamBuffer();
      setActiveRunSteps([]);
      setPendingImageReq(null);
      setPendingFileReq(null);
      setPendingQuestion(null);
      setPendingApproval(null);

      const browserMode = browserTarget === ALL_BROWSERS_VALUE ? "all" : "single";
      const browserId =
        browserTarget === ALL_BROWSERS_VALUE || browserTarget === NO_BROWSER_VALUE
          ? null
          : browserTarget;

      let chatId = activeChatIdRef.current;
      if (!chatId) {
        const createdRes = await apiFetch<{ chat: ChatDto }>("/api/chats", {
          method: "POST",
          body: JSON.stringify({ browserId, approvalMode }),
        });
        if (!createdRes.ok || !createdRes.data) {
          setError(createdRes.error ?? "Failed to start chat");
          setSending(false);
          return false;
        }
        chatId = createdRes.data.chat.id;
        activeChatIdRef.current = chatId;
        setActiveChatId(chatId);
        setChats((prev) => [createdRes.data!.chat, ...prev]);
        // Update browser URL to /<chatId> seamlessly without unmounting in-flight request
        window.history.replaceState(null, "", `/${chatId}`);
      }

      const optimisticAttachFiles = libraryFileIds
        .map((fid) => libraryFiles.find((f) => f.id === fid))
        .filter((f): f is LibraryFileDto => Boolean(f))
        .map((f) => ({ id: f.id, name: f.name, mimeType: f.mimeType }));
      const optimisticAttachImages = imagesToSend.map((img) => img.fileName);
      const optimisticPrefix =
        optimisticAttachFiles.length > 0 || optimisticAttachImages.length > 0
          ? `[[attachments:${JSON.stringify({
              ...(optimisticAttachFiles.length > 0 ? { files: optimisticAttachFiles } : {}),
              ...(optimisticAttachImages.length > 0 ? { images: optimisticAttachImages } : {}),
            })}]]\n`
          : "";

      const optimisticUser: MessageDto = {
        id: `temp-${Date.now()}`,
        chatId,
        role: "user",
        content: `${optimisticPrefix}${content}`,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
        createdAt: new Date().toISOString(),
      };
      if (replaceFromMessageId) {
        let cutoffMs: number | null = null;
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === replaceFromMessageId);
          if (idx < 0) return [...prev, optimisticUser];
          cutoffMs = new Date(prev[idx]!.createdAt).getTime();
          return [...prev.slice(0, idx), optimisticUser];
        });
        setSteps((prev) =>
          cutoffMs !== null
            ? prev.filter((s) => !s.createdAt || new Date(s.createdAt).getTime() < cutoffMs!)
            : prev,
        );
      } else {
        setMessages((prev) => [...prev, optimisticUser]);
      }

      try {
        const res = await apiFetch<{
          chatTitle: string;
          userMessage: MessageDto | null;
          assistantMessage: MessageDto;
          steps?: ToolStepItem[];
        }>(`/api/chats/${chatId}/messages`, {
          method: "POST",
          body: JSON.stringify({
            content,
            browserId,
            browserMode,
            approvalMode,
            ...(imagesToSend.length > 0 ? { images: imagesToSend } : {}),
            ...(libraryFileIds.length > 0 ? { libraryFileIds } : {}),
            ...(replaceFromMessageId && !replaceFromMessageId.startsWith("temp-")
              ? { replaceFromMessageId }
              : {}),
          }),
        });

        if (!res.ok || !res.data) {
          setError(res.error ?? "Failed to get AI response");
          return true;
        }

        const returnedSteps = (res.data.steps ?? []).map((s) => ({
          ...s,
          status: (s.error ? "failed" : "completed") as "failed" | "completed",
        }));

        setMessages((prev) => [
          ...prev.filter((m) => m.id !== optimisticUser.id),
          ...(res.data!.userMessage ? [res.data!.userMessage] : [optimisticUser]),
          res.data!.assistantMessage,
        ]);
        clearStreamBuffer();

        if (returnedSteps.length > 0) {
          setSteps((prev) => [...prev, ...returnedSteps]);
        }
        setActiveRunSteps([]);

        setChats((prev) =>
          prev.map((c) => (c.id === chatId ? { ...c, title: res.data!.chatTitle } : c)),
        );
        if (returnedSteps.some((s) => s.toolName === "create_pdf" || s.toolName === "edit_pdf" || s.toolName === "request_file")) {
          void loadLibraryFiles();
        }
        return true;
      } finally {
        setSending(false);
        setStopping(false);
        setPaused(false);
        clearStreamBuffer();
        setPendingImageReq(null);
        setPendingFileReq(null);
        setPendingSignatureReq(null);
        setPendingQuestion(null);
        setPendingApproval(null);
      }
    },
    [approvalMode, browserTarget, clearStreamBuffer, libraryFiles, loadLibraryFiles, sending],
  );

  const handleStopRun = useCallback(async () => {
    const chatId = activeChatIdRef.current;
    if (!chatId || stopping) return;
    setStopping(true);
    setPaused(false);
    try {
      await apiFetch(`/api/chats/${chatId}/stop`, { method: "POST" });
      setPendingImageReq(null);
      setPendingFileReq(null);
      setPendingSignatureReq(null);
      setPendingQuestion(null);
      setPendingApproval(null);
    } catch {
      // ignore
    }
  }, [stopping]);

  const handlePauseRun = useCallback(async () => {
    const chatId = activeChatIdRef.current;
    if (!chatId) return;
    const res = await apiFetch(`/api/chats/${chatId}/pause`, { method: "POST" });
    if (res.ok) setPaused(true);
  }, []);

  const handleResumeRun = useCallback(async () => {
    const chatId = activeChatIdRef.current;
    if (!chatId) return;
    const res = await apiFetch(`/api/chats/${chatId}/resume`, { method: "POST" });
    if (res.ok) setPaused(false);
  }, []);

  async function handleMidRunSignatureSave(result: SignatureCaptureResult) {
    if (!pendingSignatureReq) return;
    setSubmittingSignatureResp(true);
    try {
      const res = await apiFetch(`/api/chats/${pendingSignatureReq.chatId}/signature-response`, {
        method: "POST",
        body: JSON.stringify({
          requestId: pendingSignatureReq.requestId,
          skipped: false,
          fileName: result.fileName,
          dataBase64: result.dataBase64,
          strokes: result.strokes,
        }),
      });
      if (!res.ok) setError(res.error ?? "Failed to submit signature");
      else {
        setPendingSignatureReq(null);
        void loadLibraryFiles();
      }
    } finally {
      setSubmittingSignatureResp(false);
    }
  }

  async function handleMidRunPickSignature(libraryFileId: string) {
    if (!pendingSignatureReq) return;
    setSubmittingSignatureResp(true);
    try {
      const res = await apiFetch(`/api/chats/${pendingSignatureReq.chatId}/signature-response`, {
        method: "POST",
        body: JSON.stringify({
          requestId: pendingSignatureReq.requestId,
          skipped: false,
          libraryFileId,
        }),
      });
      if (!res.ok) setError(res.error ?? "Failed to use saved signature");
      else setPendingSignatureReq(null);
    } finally {
      setSubmittingSignatureResp(false);
    }
  }

  async function handleSkipMidRunSignature() {
    if (!pendingSignatureReq) return;
    setSubmittingSignatureResp(true);
    try {
      await apiFetch(`/api/chats/${pendingSignatureReq.chatId}/signature-response`, {
        method: "POST",
        body: JSON.stringify({ requestId: pendingSignatureReq.requestId, skipped: true }),
      });
      setPendingSignatureReq(null);
    } finally {
      setSubmittingSignatureResp(false);
    }
  }

  async function compressImageIfLarge(file: File): Promise<{
    fileName: string;
    mimeType: string;
    dataBase64: string;
  }> {
    const canOptimize =
      file.size > 1_200_000 &&
      /^image\/(jpeg|jpg|png|webp)$/i.test(file.type || "");
    if (!canOptimize) {
      const { dataBase64 } = await fileToBase64(file);
      return { fileName: file.name, mimeType: file.type || "image/png", dataBase64 };
    }
    try {
      const bitmap = await createImageBitmap(file);
      const maxDim = 1920;
      const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("no ctx");
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close();
      const outMime = file.type === "image/png" && file.size < 3_000_000 ? "image/png" : "image/jpeg";
      const dataUrl = canvas.toDataURL(outMime, 0.85);
      const dataBase64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      const outName =
        outMime === "image/jpeg" ? file.name.replace(/\.[^.]+$/, ".jpg") : file.name;
      return { fileName: outName, mimeType: outMime, dataBase64 };
    } catch {
      const { dataBase64 } = await fileToBase64(file);
      return { fileName: file.name, mimeType: file.type || "image/png", dataBase64 };
    }
  }

  async function handleMidRunImageUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !pendingImageReq) return;
    setSubmittingImageResp(true);
    try {
      const prepared = await compressImageIfLarge(file);
      const res = await apiFetch(`/api/chats/${pendingImageReq.chatId}/image-response`, {
        method: "POST",
        body: JSON.stringify({
          requestId: pendingImageReq.requestId,
          skipped: false,
          fileName: prepared.fileName,
          mimeType: prepared.mimeType,
          dataBase64: prepared.dataBase64,
        }),
      });
      if (!res.ok) setError(res.error ?? "Failed to send image");
      else {
        setPendingImageReq(null);
        void loadLibraryFiles();
      }
    } finally {
      setSubmittingImageResp(false);
      if (midRunImgInputRef.current) midRunImgInputRef.current.value = "";
    }
  }

  async function handleMidRunPickImageLibraryFile(libraryFileId: string) {
    if (!pendingImageReq) return;
    setSubmittingImageResp(true);
    try {
      const res = await apiFetch(`/api/chats/${pendingImageReq.chatId}/image-response`, {
        method: "POST",
        body: JSON.stringify({
          requestId: pendingImageReq.requestId,
          skipped: false,
          libraryFileId,
        }),
      });
      if (!res.ok) setError(res.error ?? "Failed to attach saved image");
      else setPendingImageReq(null);
    } finally {
      setSubmittingImageResp(false);
    }
  }

  async function handleSkipMidRunImage() {
    if (!pendingImageReq) return;
    setSubmittingImageResp(true);
    try {
      await apiFetch(`/api/chats/${pendingImageReq.chatId}/image-response`, {
        method: "POST",
        body: JSON.stringify({ requestId: pendingImageReq.requestId, skipped: true }),
      });
      setPendingImageReq(null);
    } finally {
      setSubmittingImageResp(false);
    }
  }

  async function handleMidRunFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !pendingFileReq) return;
    setSubmittingFileResp(true);
    try {
      const { dataBase64 } = await fileToBase64(file);
      const res = await apiFetch(`/api/chats/${pendingFileReq.chatId}/file-response`, {
        method: "POST",
        body: JSON.stringify({
          requestId: pendingFileReq.requestId,
          skipped: false,
          fileName: file.name,
          mimeType: file.type || "application/octet-stream",
          dataBase64,
        }),
      });
      if (!res.ok) setError(res.error ?? "Failed to upload file");
      else {
        setPendingFileReq(null);
        void loadLibraryFiles();
      }
    } finally {
      setSubmittingFileResp(false);
      if (midRunFileInputRef.current) midRunFileInputRef.current.value = "";
    }
  }

  async function handleMidRunPickLibraryFile(libraryFileId: string) {
    if (!pendingFileReq) return;
    setSubmittingFileResp(true);
    try {
      const res = await apiFetch(`/api/chats/${pendingFileReq.chatId}/file-response`, {
        method: "POST",
        body: JSON.stringify({
          requestId: pendingFileReq.requestId,
          skipped: false,
          libraryFileId,
        }),
      });
      if (!res.ok) setError(res.error ?? "Failed to attach saved file");
      else setPendingFileReq(null);
    } finally {
      setSubmittingFileResp(false);
    }
  }

  async function handleSkipMidRunFile() {
    if (!pendingFileReq) return;
    setSubmittingFileResp(true);
    try {
      await apiFetch(`/api/chats/${pendingFileReq.chatId}/file-response`, {
        method: "POST",
        body: JSON.stringify({ requestId: pendingFileReq.requestId, skipped: true }),
      });
      setPendingFileReq(null);
    } finally {
      setSubmittingFileResp(false);
    }
  }

  async function handleSendUserReply(skipped: boolean, explicitAnswer?: string) {
    if (!pendingQuestion) return;
    const answerText = skipped ? "" : (explicitAnswer ?? questionReply).trim();
    if (!skipped && !answerText) return;
    setSubmittingQuestionResp(true);
    try {
      await apiFetch(`/api/chats/${pendingQuestion.chatId}/user-reply`, {
        method: "POST",
        body: JSON.stringify({
          requestId: pendingQuestion.requestId,
          skipped,
          answer: answerText,
        }),
      });
      setPendingQuestion(null);
      setQuestionReply("");
    } finally {
      setSubmittingQuestionResp(false);
    }
  }

  async function handleApprovalDecision(approved: boolean) {
    if (!pendingApproval) return;
    setSubmittingApproval(true);
    try {
      await apiFetch(`/api/chats/${pendingApproval.chatId}/approval`, {
        method: "POST",
        body: JSON.stringify({ requestId: pendingApproval.requestId, approved }),
      });
      setPendingApproval(null);
    } finally {
      setSubmittingApproval(false);
    }
  }

  function handleExportChat() {
    if (messages.length === 0) return;
    const title = chats.find((c) => c.id === activeChatId)?.title || "chat-export";
    const lines: string[] = [`# ${title}`, ""];
    for (const m of messages) {
      lines.push(`## ${m.role === "user" ? "User" : "Assistant"}`, "", m.content, "");
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${title.replace(/[^a-z0-9-_]+/gi, "-").toLowerCase()}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const { stepsByAssistantMsg, orphanSteps } = useMemo(() => {
    const map = new Map<string, ToolStepItem[]>();
    const orphans: ToolStepItem[] = [];
    const assistants = messages.filter((m) => m.role === "assistant");
    for (const step of steps) {
      const stepTime = step.createdAt ? new Date(step.createdAt).getTime() : 0;
      const owner = assistants.find((m) => new Date(m.createdAt).getTime() >= stepTime - 2000);
      if (owner) {
        const list = map.get(owner.id) ?? [];
        list.push(step);
        map.set(owner.id, list);
      } else {
        orphans.push(step);
      }
    }
    return { stepsByAssistantMsg: map, orphanSteps: orphans };
  }, [messages, steps]);

  if (status === "loading") {
    return (
      <main className="flex min-h-screen items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </main>
    );
  }

  const onlineBrowsers = browsers.filter((b) => !b.revokedAt && b.online);
  const activeRefCount = activeRefCountHint;
  const displayEmailCount = emailCountHint;
  const displaySchedCount = activeScheduleCountHint;
  const isLanding = !activeChatId && messages.length === 0 && activeRunSteps.length === 0 && !sending;
  const totalTokens = messages.reduce((sum, m) => sum + (m.inputTokens || 0) + (m.outputTokens || 0), 0);
  const totalCostUsd = messages.reduce((sum, m) => sum + (m.estimatedCostUsd || 0), 0);
  const filteredChats = chatSearch.trim()
    ? chats.filter((c) => c.title.toLowerCase().includes(chatSearch.trim().toLowerCase()))
    : chats;
  const lastAssistantId = [...messages].reverse().find((m) => m.role === "assistant")?.id ?? null;
  const lastUserMessage = [...messages].reverse().find((m) => m.role === "user") ?? null;

  return (
    <div className="flex min-h-screen flex-col bg-background">
      {/* Minimal top bar */}
      <header className="sticky top-0 z-20 flex h-13 items-center justify-between px-3 sm:px-5 bg-background/80 backdrop-blur-md">
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setHistoryOpen(true)}
            title="Chat history"
            aria-label="Chat history"
            className="h-8 w-8 rounded-lg text-muted-foreground hover:text-foreground"
          >
            <History className="h-4 w-4" />
          </Button>
          {!isLanding && (
            <Button
              variant="ghost"
              size="icon"
              onClick={handleNewChat}
              title="New chat"
              aria-label="New chat"
              className="h-8 w-8 rounded-lg text-muted-foreground hover:text-foreground"
            >
              <MessageSquarePlus className="h-4 w-4" />
            </Button>
          )}
        </div>

        <div className="flex items-center gap-1">
          <Link
            href="/terminal"
            title="Live Workspace Terminal"
            aria-label="Terminal"
            className="relative inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            <Terminal className="h-4 w-4" />
          </Link>

          <Link
            href="/mail"
            onClick={() => setHasNewEmail(false)}
            title={displayEmailCount > 0 ? `Mail (${displayEmailCount})` : "Mail"}
            aria-label="Mail"
            className="relative inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            <Mail className="h-4 w-4" />
            {hasNewEmail && (
              <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-emerald-500" />
            )}
          </Link>

          <Link
            href="/settings"
            title={
              onlineBrowsers.length > 0
                ? `Settings · ${onlineBrowsers.length} browser${onlineBrowsers.length === 1 ? "" : "s"} online`
                : "Settings · Pair a browser"
            }
            aria-label="Settings"
            className="relative inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            <Settings className="h-4 w-4" />
            <span
              className={`absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full ${
                onlineBrowsers.length > 0 ? "bg-emerald-500" : "bg-muted-foreground/40"
              }`}
            />
          </Link>

          <ThemeToggle />
        </div>
      </header>

      {error && (
        <div className="mx-auto w-full max-w-2xl px-4 pb-2">
          <div
            className="flex items-center justify-between rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs text-destructive"
            role="alert"
          >
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {isLanding ? (
        <main className="flex flex-1 flex-col items-center justify-center px-4 pb-16">
          <h1 className="mb-7 text-center text-2xl font-semibold tracking-[-0.02em] text-foreground sm:text-3xl">
            What can I help with?
          </h1>
          <PromptComposer
            centered
            sending={sending}
            stopping={stopping}
            browsers={browsers}
            browserTarget={browserTarget}
            onBrowserTargetChange={setBrowserTarget}
            approvalMode={approvalMode}
            onToggleApprovalMode={handleToggleApproval}
            activeRefCount={activeRefCount}
            libraryFiles={libraryFiles}
            onLibraryFileAdded={handleLibraryFileAdded}
            onOpenRefs={handleOpenRefs}
            onSend={handleSendMessage}
            onStop={handleStopRun}
          />
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span
                className={`h-1.5 w-1.5 rounded-full ${wsConnected ? "bg-emerald-500" : "bg-amber-500"}`}
              />
              {wsConnected ? "Live" : "Reconnecting…"}
            </span>
            <Link href="/terminal" className="hover:text-foreground">
              Terminal
            </Link>
            <Link href="/mail" className="hover:text-foreground">
              Mail ({displayEmailCount})
            </Link>
            <Link href="/settings?tab=files" className="hover:text-foreground">
              Files ({libraryFiles.length})
            </Link>
            <Link href="/settings?tab=schedules" className="hover:text-foreground">
              Schedules ({displaySchedCount})
            </Link>
          </div>
        </main>
      ) : (
        <main className="flex flex-1 flex-col items-center">
          <div className="w-full max-w-[740px] flex-1 space-y-7 px-4 pt-5 pb-10">
            {loadingChat && messages.length === 0 ? (
              <div className="space-y-4 py-4">
                <div className="ml-auto h-10 w-48 animate-pulse rounded-2xl bg-muted/60" />
                <div className="h-24 w-3/4 animate-pulse rounded-2xl bg-muted/40" />
              </div>
            ) : (
              messages.map((msg) => (
                <ChatMessageRow
                  key={msg.id}
                  msg={msg}
                  attachedSteps={msg.role === "assistant" ? stepsByAssistantMsg.get(msg.id) : undefined}
                  canRetry={!sending && msg.id === lastAssistantId && Boolean(lastUserMessage)}
                  canEdit={!sending && msg.role === "user"}
                  onRetry={
                    lastUserMessage
                      ? () => {
                          const parsed = parseUserMessageAttachments(lastUserMessage.content);
                          void handleSendMessage(
                            parsed.text || lastUserMessage.content,
                            [],
                            parsed.files.map((f) => f.id),
                            lastUserMessage.id,
                          );
                        }
                      : undefined
                  }
                  onEditResend={(nextText) => {
                    const parsed = parseUserMessageAttachments(msg.content);
                    void handleSendMessage(
                      nextText,
                      [],
                      parsed.files.map((f) => f.id),
                      msg.id,
                    );
                  }}
                />
              ))
            )}

            {orphanSteps.length > 0 && <ToolCallGroup steps={orphanSteps} />}

            {activeRunSteps.length > 0 && (
              <div className="msg-enter space-y-2.5">
                {inbuiltVncUrl && sending && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => setShowLiveVnc((v) => !v)}
                      className="inline-flex items-center gap-1.5 rounded-full border border-primary/25 bg-primary/8 px-3 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/15 cursor-pointer"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                      <Monitor className="h-3 w-3" />
                      <span>{showLiveVnc ? "Hide Live View" : "Watch Live"}</span>
                    </button>
                  </div>
                )}
                {inbuiltVncUrl && showLiveVnc && !pendingQuestion && (
                  <LiveVncViewer
                    url={inbuiltVncUrl}
                    subtitle={liveVncSubtitle}
                    onClose={() => setShowLiveVnc(false)}
                  />
                )}
                {studioProgress && (
                  <div className="rounded-2xl border border-primary/25 bg-card/90 p-3.5 shadow-sm">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="inline-flex items-center gap-2 font-medium text-foreground">
                        <Film className="h-3.5 w-3.5 text-primary animate-pulse" />
                        <span>{studioProgress.stage}</span>
                      </span>
                      <span className="font-mono text-[11px] font-semibold text-primary">
                        {studioProgress.percent}%
                      </span>
                    </div>
                    <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-sky-500 via-indigo-500 to-violet-500 transition-all duration-300"
                        style={{ width: `${studioProgress.percent}%` }}
                      />
                    </div>
                  </div>
                )}

                {liveTerminalJob && (
                  <div className="overflow-hidden rounded-2xl border border-zinc-800 bg-[#0b101b] text-zinc-100 shadow-lg">
                    <div className="flex items-center justify-between gap-2 border-b border-zinc-800/90 bg-zinc-900/90 px-3.5 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            liveTerminalJob.status === "running"
                              ? "bg-emerald-400 animate-pulse"
                              : liveTerminalJob.status === "completed"
                                ? "bg-emerald-500"
                                : liveTerminalJob.status === "cancelled"
                                  ? "bg-amber-400"
                                  : "bg-rose-500"
                          }`}
                        />
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                        <code className="truncate font-mono text-xs text-zinc-200">
                          $ {liveTerminalJob.command}
                        </code>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {liveTerminalJob.status === "running" ? (
                          <button
                            type="button"
                            disabled={cancellingTerm}
                            onClick={async () => {
                              setCancellingTerm(true);
                              try {
                                await apiFetch(`/api/terminal/jobs/${liveTerminalJob.jobId}/cancel`, {
                                  method: "POST",
                                });
                              } finally {
                                setCancellingTerm(false);
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded-md bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-rose-500 disabled:opacity-50 cursor-pointer"
                          >
                            <Square className="h-2.5 w-2.5 fill-current" />
                            <span>{cancellingTerm ? "Stopping…" : "Cancel"}</span>
                          </button>
                        ) : (
                          <span className="rounded-md bg-zinc-800 px-2 py-0.5 font-mono text-[10px] text-zinc-300">
                            {liveTerminalJob.status}
                            {typeof liveTerminalJob.exitCode === "number" ? ` (${liveTerminalJob.exitCode})` : ""}
                          </span>
                        )}
                        <Link
                          href="/terminal"
                          className="rounded-md border border-zinc-700 px-2 py-1 text-[10px] font-medium text-zinc-300 hover:bg-zinc-800"
                        >
                          Open Terminal
                        </Link>
                        {liveTerminalJob.status !== "running" && (
                          <button
                            type="button"
                            onClick={() => setLiveTerminalJob(null)}
                            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200 cursor-pointer"
                            aria-label="Dismiss terminal card"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-[11.5px] leading-relaxed text-zinc-200">
                      {liveTerminalJob.output || (liveTerminalJob.status === "running" ? "Running…" : "(no output)")}
                    </pre>
                  </div>
                )}

                <ToolCallGroup steps={activeRunSteps} isRunning={sending} />
              </div>
            )}

            {inbuiltVncUrl && showLiveVnc && activeRunSteps.length === 0 && !pendingQuestion && (
              <LiveVncViewer
                url={inbuiltVncUrl}
                subtitle={liveVncSubtitle}
                onClose={() => setShowLiveVnc(false)}
              />
            )}

            {streamingText && (
              <div className="px-0.5">
                <Markdown content={streamingText} />
              </div>
            )}

            {pendingMcpOAuth && (
              <div
                className={`rounded-2xl border p-4 ${
                  pendingMcpOAuth.completed
                    ? "border-emerald-500/35 bg-emerald-500/8"
                    : "border-primary/30 bg-primary/5"
                }`}
              >
                <div className="flex items-start gap-3">
                  <Plug
                    className={`mt-0.5 h-5 w-5 shrink-0 ${
                      pendingMcpOAuth.completed ? "text-emerald-600" : "text-primary"
                    }`}
                  />
                  <div className="min-w-0 flex-1 space-y-2.5">
                    {pendingMcpOAuth.completed ? (
                      <>
                        <div>
                          <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                            Connected to {pendingMcpOAuth.serverName}
                          </p>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            Discovered {pendingMcpOAuth.toolCount ?? 0} tool{pendingMcpOAuth.toolCount === 1 ? "" : "s"} and ready to use.
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            size="sm"
                            onClick={() => {
                              const name = pendingMcpOAuth.serverName;
                              setPendingMcpOAuth(null);
                              void handleSendMessage(`I finished authorizing ${name} MCP. Please continue.`, [], []);
                            }}
                            disabled={sending}
                            className="h-8 rounded-full px-3.5 text-xs"
                          >
                            Continue
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setPendingMcpOAuth(null)}
                            className="h-8 rounded-full px-3 text-xs"
                          >
                            Dismiss
                          </Button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          <p className="text-xs font-semibold text-primary">
                            Authorization Required · {pendingMcpOAuth.serverName} MCP
                          </p>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            Sign in with {pendingMcpOAuth.serverName} so your agent can connect and load its tools.
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <a
                            href={pendingMcpOAuth.authorizationUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-primary px-4 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
                          >
                            <span>Sign in &amp; Authorize</span>
                            <ExternalLink className="h-3.5 w-3.5" />
                          </a>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setPendingMcpOAuth(null)}
                            className="h-8 rounded-full px-3 text-xs"
                          >
                            Dismiss
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}

            {pendingApproval && (
              <div className="rounded-2xl border border-amber-500/40 bg-amber-500/5 p-4">
                <div className="flex items-start gap-3">
                  <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
                  <div className="min-w-0 flex-1 space-y-2.5">
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wider text-amber-600">
                        Approval Required
                      </p>
                      <p className="mt-0.5 text-sm font-medium">
                        Run <span className="font-mono">{pendingApproval.toolName}</span>
                      </p>
                      {pendingApproval.reason && (
                        <p className="mt-0.5 text-xs text-muted-foreground">{pendingApproval.reason}</p>
                      )}
                      {Object.keys(pendingApproval.args).length > 0 && (
                        <pre className="mt-1.5 overflow-x-auto rounded-lg bg-muted/60 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                          {JSON.stringify(pendingApproval.args, null, 2)}
                        </pre>
                      )}
                    </div>
                    <div className="flex gap-2">
                      <Button size="sm" onClick={() => void handleApprovalDecision(true)} disabled={submittingApproval}>
                        <Check className="h-3.5 w-3.5" />
                        Approve
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => void handleApprovalDecision(false)} disabled={submittingApproval}>
                        <X className="h-3.5 w-3.5" />
                        Reject
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {pendingQuestion && inbuiltVncUrl && showLiveVnc && (
              <LiveVncViewer
                url={inbuiltVncUrl}
                title="Inbuilt Browser · Live View"
                subtitle="Complete the step in the browser, then answer below."
                onClose={() => setShowLiveVnc(false)}
              />
            )}

            {pendingImageReq && (
              <div className="rounded-2xl border border-primary/30 bg-primary/5 p-4">
                <div className="flex items-start gap-3">
                  <ImagePlus className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
                  <div className="min-w-0 flex-1 space-y-2.5">
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wider text-primary">
                        Image requested (optional)
                      </p>
                      <p className="mt-0.5 text-sm">{pendingImageReq.prompt}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <input
                        ref={midRunImgInputRef}
                        type="file"
                        accept={pendingImageReq.accept}
                        className="hidden"
                        onChange={handleMidRunImageUpload}
                      />
                      <Button size="sm" onClick={() => midRunImgInputRef.current?.click()} disabled={submittingImageResp}>
                        <Upload className="h-3.5 w-3.5" />
                        {submittingImageResp ? "Uploading..." : "Upload Image"}
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => void handleSkipMidRunImage()} disabled={submittingImageResp}>
                        Skip (not required)
                      </Button>
                    </div>
                    {libraryFiles.some((f) => f.mimeType.startsWith("image/")) && (
                      <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                        <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                          <FolderOpen className="h-3.5 w-3.5" />
                          Or pick a saved image instantly:
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {libraryFiles
                            .filter((f) => f.mimeType.startsWith("image/"))
                            .slice(0, 8)
                            .map((f) => (
                              <button
                                key={f.id}
                                type="button"
                                disabled={submittingImageResp}
                                onClick={() => void handleMidRunPickImageLibraryFile(f.id)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-muted cursor-pointer disabled:opacity-50"
                              >
                                <ImagePlus className="h-3 w-3 text-primary" />
                                <span className="max-w-44 truncate">{f.name}</span>
                              </button>
                            ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {pendingFileReq && (
              <div className="rounded-2xl border border-primary/30 bg-primary/5 p-4">
                <div className="flex items-start gap-3">
                  <FileText className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
                  <div className="min-w-0 flex-1 space-y-3">
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wider text-primary">
                        File / PDF Requested (saved for future use)
                      </p>
                      <p className="mt-0.5 text-sm">{pendingFileReq.prompt}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <input
                        ref={midRunFileInputRef}
                        type="file"
                        accept={pendingFileReq.accept}
                        className="hidden"
                        onChange={handleMidRunFileUpload}
                      />
                      <Button size="sm" onClick={() => midRunFileInputRef.current?.click()} disabled={submittingFileResp}>
                        <Upload className="h-3.5 w-3.5" />
                        {submittingFileResp ? "Uploading..." : "Upload File / PDF"}
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => void handleSkipMidRunFile()} disabled={submittingFileResp}>
                        Skip
                      </Button>
                    </div>
                    {libraryFiles.length > 0 && (
                      <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                        <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                          <FolderOpen className="h-3.5 w-3.5" />
                          Or pick from your saved File Library:
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {libraryFiles.slice(0, 10).map((f) => (
                            <button
                              key={f.id}
                              type="button"
                              disabled={submittingFileResp}
                              onClick={() => void handleMidRunPickLibraryFile(f.id)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-muted cursor-pointer disabled:opacity-50"
                            >
                              <FileText className="h-3 w-3 text-primary" />
                              <span className="max-w-44 truncate">{f.name}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {pendingSignatureReq && (
              <div className="space-y-2.5 rounded-2xl border border-primary/30 bg-primary/5 p-4">
                <SignaturePad
                  title="Signature requested"
                  subtitle={pendingSignatureReq.prompt}
                  submitLabel="Sign & Continue"
                  cancelLabel="Skip"
                  disabled={submittingSignatureResp}
                  onSave={handleMidRunSignatureSave}
                  onCancel={() => void handleSkipMidRunSignature()}
                />
                {libraryFiles.some((f) => f.mimeType === "image/png" && (f.extractedText?.includes('"kind":"signature"') || f.name.toLowerCase().includes("sign"))) && (
                  <div className="space-y-1.5 pt-1">
                    <p className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                      <PenTool className="h-3.5 w-3.5" />
                      Or use a saved signature from your library:
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {libraryFiles
                        .filter((f) => f.mimeType === "image/png" && (f.extractedText?.includes('"kind":"signature"') || f.name.toLowerCase().includes("sign")))
                        .slice(0, 6)
                        .map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            disabled={submittingSignatureResp}
                            onClick={() => void handleMidRunPickSignature(f.id)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-muted cursor-pointer disabled:opacity-50"
                          >
                            <PenTool className="h-3 w-3 text-primary" />
                            <span className="max-w-44 truncate">{f.name}</span>
                          </button>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {savedMemoryToast && (
              <div className="flex items-center justify-between gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/8 px-3.5 py-2.5 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <Bookmark className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                  <span className="truncate text-foreground">
                    <strong className="font-medium">Saved to memory:</strong> {savedMemoryToast.content}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleUndoSavedMemory(savedMemoryToast.id)}
                    className="rounded-md px-2 py-0.5 font-medium text-destructive hover:bg-destructive/10 cursor-pointer"
                  >
                    Remove
                  </button>
                  <button
                    type="button"
                    onClick={() => setSavedMemoryToast(null)}
                    className="rounded-md p-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}

            {sending &&
              activeRunSteps.length === 0 &&
              !streamingText &&
              !pendingImageReq &&
              !pendingFileReq &&
              !pendingSignatureReq &&
              !pendingQuestion &&
              !pendingApproval && (
                <div className="msg-enter inline-flex items-center gap-2.5 rounded-full border border-border/70 bg-card/80 px-3.5 py-1.5 text-xs text-muted-foreground shadow-2xs">
                  <span className="relative flex h-2 w-2">
                    {!paused && (
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary/60 opacity-75" />
                    )}
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-primary" />
                  </span>
                  <span>{paused ? "Paused — click Play to resume" : "Thinking…"}</span>
                </div>
              )}
            <div ref={messagesEndRef} />
          </div>

          <div className="sticky bottom-0 flex w-full flex-col items-center bg-gradient-to-t from-background via-background/95 to-transparent px-4 pt-3 pb-3">
            {pendingQuestion && (
              <div className="mb-2.5 w-full max-w-[740px] overflow-hidden rounded-2xl border border-primary/35 bg-card/95 shadow-[0_12px_36px_rgba(0,0,0,0.16)] backdrop-blur-md">
                <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-primary/6 px-4 py-2">
                  <div className="flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full bg-primary animate-pulse" />
                    <span className="text-xs font-semibold text-foreground">Question from Agent</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {inbuiltVncUrl && (
                      <button
                        type="button"
                        onClick={() => setShowLiveVnc((v) => !v)}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10 cursor-pointer"
                      >
                        <Monitor className="h-3 w-3" />
                        <span>{showLiveVnc ? "Hide Live View" : "Live View"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={submittingQuestionResp}
                      onClick={() => void handleSendUserReply(true)}
                      className="rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer disabled:opacity-50"
                    >
                      Skip
                    </button>
                  </div>
                </div>

                <div className="space-y-3 p-3.5">
                  <p className="text-sm font-medium leading-snug text-foreground">{pendingQuestion.question}</p>

                  {pendingQuestion.options && pendingQuestion.options.length > 0 && (
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      {pendingQuestion.options.map((opt, idx) => (
                        <button
                          key={`${idx}-${opt}`}
                          type="button"
                          disabled={submittingQuestionResp}
                          onClick={() => void handleSendUserReply(false, opt)}
                          className="group flex items-center gap-2.5 rounded-xl border border-border/80 bg-background/70 px-3 py-2 text-left text-xs font-medium text-foreground transition-all hover:border-primary/60 hover:bg-primary/8 disabled:opacity-50 cursor-pointer"
                        >
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-border bg-muted/70 font-mono text-[10px] font-semibold text-muted-foreground group-hover:border-primary/40 group-hover:bg-primary group-hover:text-primary-foreground">
                            {idx + 1}
                          </span>
                          <span className="min-w-0 flex-1 break-words">{opt}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {(pendingQuestion.allowCustom !== false || !pendingQuestion.options?.length) && (
                    <form
                      className="flex items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (questionReply.trim()) void handleSendUserReply(false);
                      }}
                    >
                      <Input
                        placeholder={
                          pendingQuestion.options && pendingQuestion.options.length > 0
                            ? "Or type your own answer…"
                            : "Type your answer…"
                        }
                        value={questionReply}
                        onChange={(e) => setQuestionReply(e.target.value)}
                        className="h-9 flex-1 rounded-xl bg-background/80 text-xs"
                        autoFocus
                      />
                      <Button
                        type="submit"
                        size="sm"
                        disabled={submittingQuestionResp || !questionReply.trim()}
                        className="h-9 rounded-xl px-4 text-xs"
                      >
                        {submittingQuestionResp ? "Sending…" : "Send"}
                      </Button>
                    </form>
                  )}
                </div>
              </div>
            )}

            <PromptComposer
              centered={false}
              sending={sending}
              stopping={stopping}
              paused={paused}
              browsers={browsers}
              browserTarget={browserTarget}
              onBrowserTargetChange={setBrowserTarget}
              approvalMode={approvalMode}
              onToggleApprovalMode={handleToggleApproval}
              activeRefCount={activeRefCount}
              libraryFiles={libraryFiles}
              onLibraryFileAdded={handleLibraryFileAdded}
              onOpenRefs={handleOpenRefs}
              onSend={handleSendMessage}
              onStop={handleStopRun}
              onPause={handlePauseRun}
              onResume={handleResumeRun}
            />
            {totalTokens > 0 && (
              <p
                title={`${totalTokens.toLocaleString()} tokens (~$${totalCostUsd.toFixed(4)})`}
                className="mt-1.5 font-mono text-[10px] text-muted-foreground/60"
              >
                {totalTokens >= 1000 ? `${(totalTokens / 1000).toFixed(1)}k` : totalTokens} tokens · $
                {totalCostUsd < 0.001 ? totalCostUsd.toFixed(4) : totalCostUsd.toFixed(3)}
              </p>
            )}
          </div>
        </main>
      )}

      {/* Slide-over Chat History Drawer with real /[id] links */}
      {historyOpen && (
        <div
          className="fixed inset-0 z-40 flex bg-black/30 backdrop-blur-[1px]"
          onClick={() => setHistoryOpen(false)}
        >
          <aside
            className="flex h-full w-72 flex-col border-r border-border bg-card p-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-sm font-semibold">Chats</span>
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                className="rounded-md p-1 text-muted-foreground hover:bg-muted"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mb-3 flex gap-2">
              <Button size="sm" className="flex-1" onClick={handleNewChat}>
                <MessageSquarePlus className="h-3.5 w-3.5" />
                New Chat
              </Button>
              {messages.length > 0 && (
                <Button variant="outline" size="sm" onClick={handleExportChat} title="Export current chat as .md">
                  <Download className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
            {chats.length > 0 && (
              <div className="relative mb-3">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={chatSearch}
                  onChange={(e) => setChatSearch(e.target.value)}
                  placeholder="Search chats..."
                  className="h-8 pl-8 text-xs"
                />
              </div>
            )}
            <div className="flex-1 space-y-1 overflow-y-auto">
              {filteredChats.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  {chats.length === 0 ? "No saved chats yet." : "No matching chats."}
                </p>
              ) : (
                filteredChats.map((chat) => (
                  <div
                    key={chat.id}
                    className={`flex items-center justify-between gap-1 rounded-lg px-2.5 py-2 text-sm transition-colors ${
                      chat.id === activeChatId
                        ? "bg-primary/10 font-medium text-primary"
                        : "hover:bg-muted/60"
                    }`}
                  >
                    {editingChatId === chat.id ? (
                      <form
                        className="flex flex-1 items-center gap-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleRenameChat(chat.id);
                        }}
                      >
                        <Input
                          value={editingChatTitle}
                          onChange={(e) => setEditingChatTitle(e.target.value)}
                          className="h-7 flex-1 text-xs"
                          autoFocus
                        />
                        <button type="submit" className="rounded p-1 text-primary hover:bg-muted cursor-pointer" title="Save">
                          <Check className="h-3.5 w-3.5" />
                        </button>
                        <button type="button" onClick={() => setEditingChatId(null)} className="rounded p-1 text-muted-foreground hover:bg-muted cursor-pointer" title="Cancel">
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </form>
                    ) : (
                      <>
                        <Link
                          href={`/${chat.id}`}
                          onClick={() => setHistoryOpen(false)}
                          className="min-w-0 flex-1 truncate text-left"
                        >
                          {chat.title}
                        </Link>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            title="Rename chat"
                            className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
                            onClick={() => {
                              setEditingChatId(chat.id);
                              setEditingChatTitle(chat.title);
                            }}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title="Delete chat"
                            className="rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive cursor-pointer"
                            onClick={() => void handleDeleteChat(chat.id)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ))
              )}
            </div>
            {chats.length > 0 && (
              <div className="mt-3 border-t border-border pt-3">
                {confirmClearChats ? (
                  <div className="flex items-center gap-1.5">
                    <Button variant="destructive" size="sm" className="flex-1" onClick={() => void handleClearAllChats()}>
                      Delete All ({chats.length})
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setConfirmClearChats(false)}>
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full text-muted-foreground hover:text-destructive"
                    onClick={() => setConfirmClearChats(true)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Clear all chats
                  </Button>
                )}
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
