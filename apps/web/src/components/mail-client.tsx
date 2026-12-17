"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Check,
  FileText,
  Forward,
  Inbox,
  Loader2,
  Mail,
  Paperclip,
  PenSquare,
  RefreshCw,
  Reply,
  Search,
  Send,
  Settings,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { EmailDto, LibraryFileDto, MailSettingsDto, ServerToWebMessage } from "@agent/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fileToBase64 } from "@/components/prompt-composer";
import { ThemeToggle } from "@/components/theme-toggle";
import { apiFetch } from "@/lib/api";
import { getWsUrl } from "@/lib/ws";

type MailFolder = "inbox" | "sent" | "all";

function formatMailTime(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  const diffDays = Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays < 7) {
    return date.toLocaleDateString([], { weekday: "short" });
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function displayAddressName(raw: string): string {
  const cleaned = raw.trim();
  const angle = cleaned.indexOf("<");
  if (angle > 0) {
    return cleaned.slice(0, angle).replace(/^["']|["']$/g, "").trim() || cleaned;
  }
  const at = cleaned.indexOf("@");
  return at > 0 ? cleaned.slice(0, at) : cleaned || "Unknown";
}

function getInitials(raw: string): string {
  const name = displayAddressName(raw).replace(/[^a-zA-Z0-9 ]/g, " ").trim();
  const parts = name.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]![0]}${parts[1]![0]}`.toUpperCase();
  return (name.slice(0, 2) || "?").toUpperCase();
}

const AVATAR_TONES = [
  "bg-blue-500/15 text-blue-700 dark:text-blue-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300",
];

function avatarToneFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length]!;
}

function decodeQpClient(input: string): string {
  if (!/=3D|=\r?\n/i.test(input)) return input;
  return input
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => {
      try {
        return String.fromCharCode(parseInt(hex, 16));
      } catch {
        return _;
      }
    });
}

function looksLikeHtml(text: string): boolean {
  return /^\s*(<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<div[\s>]|<table[\s>])/i.test(text);
}

function stripHtmlForPreview(html: string): string {
  return decodeQpClient(html)
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveEmailDisplay(email: EmailDto): { html: string | null; plain: string } {
  if (email.htmlBody?.trim()) {
    const html = decodeQpClient(email.htmlBody);
    const plain =
      email.plainBody?.trim() && !looksLikeHtml(email.plainBody)
        ? decodeQpClient(email.plainBody)
        : stripHtmlForPreview(html);
    return { html, plain };
  }
  const rawPlain = email.plainBody ?? "";
  if (looksLikeHtml(rawPlain)) {
    const html = decodeQpClient(rawPlain);
    return { html, plain: stripHtmlForPreview(html) };
  }
  return { html: null, plain: decodeQpClient(rawPlain) };
}

function previewSnippet(email: EmailDto): string {
  const { plain } = resolveEmailDisplay(email);
  return plain.replace(/\s+/g, " ").trim().slice(0, 140) || "(No message preview)";
}

export function MailClient() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [emails, setEmails] = useState<EmailDto[]>([]);
  const [libraryFiles, setLibraryFiles] = useState<LibraryFileDto[]>([]);
  const [mailSettings, setMailSettings] = useState<MailSettingsDto | null>(null);
  const [canSend, setCanSend] = useState(false);
  const [fromEmail, setFromEmail] = useState<string | null>(null);

  const [folder, setFolder] = useState<MailFolder>("inbox");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showHtml, setShowHtml] = useState(false);

  // Quick reply state
  const [quickReply, setQuickReply] = useState("");
  const [sendingQuickReply, setSendingQuickReply] = useState(false);

  // Compose modal state
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeTo, setComposeTo] = useState("");
  const [composeSubject, setComposeSubject] = useState("");
  const [composeBody, setComposeBody] = useState("");
  const [composeAttachments, setComposeAttachments] = useState<string[]>([]);
  const [sendingCompose, setSendingCompose] = useState(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [showAttachPicker, setShowAttachPicker] = useState(false);
  const fileUploadRef = useRef<HTMLInputElement | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadEmails = useCallback(async (quiet = false) => {
    if (!quiet) setRefreshing(true);
    try {
      const res = await apiFetch<{
        configured: boolean;
        fromEmail: string | null;
        emails: EmailDto[];
      }>("/api/emails");
      if (res.ok && res.data) {
        setEmails(res.data.emails);
        setCanSend(res.data.configured);
        setFromEmail(res.data.fromEmail);
      }
    } finally {
      if (!quiet) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      const me = await apiFetch<{ authenticated: boolean }>("/api/auth/me");
      if (!active) return;
      if (!me.ok) {
        router.replace("/login");
        return;
      }

      const [eRes, mRes, lRes] = await Promise.all([
        apiFetch<{ configured: boolean; fromEmail: string | null; emails: EmailDto[] }>("/api/emails"),
        apiFetch<{ settings: MailSettingsDto }>("/api/mail/settings"),
        apiFetch<{ files: LibraryFileDto[] }>("/api/library"),
      ]);
      if (!active) return;

      if (eRes.ok && eRes.data) {
        setEmails(eRes.data.emails);
        setCanSend(eRes.data.configured);
        setFromEmail(eRes.data.fromEmail);
      }
      if (mRes.ok && mRes.data) {
        setMailSettings(mRes.data.settings);
        if (mRes.data.settings.canSend) setCanSend(true);
      }
      if (lRes.ok && lRes.data) setLibraryFiles(lRes.data.files);
      setLoading(false);
    })();
    return () => {
      active = false;
    };
  }, [router]);

  // Live incoming email updates over WebSocket
  useEffect(() => {
    if (loading) return;
    let closed = false;
    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket(`${getWsUrl()}/ws/web`);
      ws.onmessage = (event) => {
        if (closed) return;
        try {
          const msg = JSON.parse(String(event.data)) as ServerToWebMessage;
          if (msg.type === "email_received") {
            void loadEmails(true);
          }
        } catch {
          // ignore
        }
      };
    } catch {
      // ignore
    }
    return () => {
      closed = true;
      ws?.close();
    };
  }, [loading, loadEmails]);

  const counts = useMemo(() => {
    let inbox = 0;
    let sent = 0;
    for (const e of emails) {
      if (e.direction === "inbound") inbox += 1;
      else sent += 1;
    }
    return { inbox, sent, all: emails.length };
  }, [emails]);

  const filteredEmails = useMemo(() => {
    const q = search.trim().toLowerCase();
    return emails.filter((e) => {
      if (folder === "inbox" && e.direction !== "inbound") return false;
      if (folder === "sent" && e.direction !== "outbound") return false;
      if (!q) return true;
      return (
        e.subject.toLowerCase().includes(q) ||
        e.fromAddress.toLowerCase().includes(q) ||
        e.toAddress.toLowerCase().includes(q) ||
        e.plainBody.toLowerCase().includes(q)
      );
    });
  }, [emails, folder, search]);

  const selectedEmail = useMemo(
    () => emails.find((e) => e.id === selectedId) ?? null,
    [emails, selectedId],
  );

  const selectedDisplay = useMemo(
    () => (selectedEmail ? resolveEmailDisplay(selectedEmail) : null),
    [selectedEmail],
  );

  useEffect(() => {
    setShowHtml(Boolean(selectedDisplay?.html));
    setQuickReply("");
  }, [selectedEmail?.id, selectedDisplay?.html]);

  async function handleSyncImap() {
    setError(null);
    setNotice(null);
    setSyncing(true);
    try {
      const res = await apiFetch<{ ok: boolean; imported: number }>("/api/mail/sync", { method: "POST" });
      if (!res.ok) {
        setError(res.error ?? "IMAP sync failed.");
        return;
      }
      const n = res.data?.imported ?? 0;
      setNotice(n > 0 ? `Synced ${n} new email${n === 1 ? "" : "s"}.` : "Inbox is up to date.");
      await loadEmails(true);
    } finally {
      setSyncing(false);
    }
  }

  async function handleDeleteEmail(id: string) {
    setError(null);
    const res = await apiFetch(`/api/emails/${id}`, { method: "DELETE" });
    if (!res.ok) {
      setError(res.error ?? "Failed to delete email.");
      return;
    }
    setEmails((prev) => prev.filter((e) => e.id !== id));
    if (selectedId === id) setSelectedId(null);
  }

  function openNewCompose() {
    setComposeTo("");
    setComposeSubject("");
    setComposeBody("");
    setComposeAttachments([]);
    setShowAttachPicker(false);
    setComposeOpen(true);
  }

  function openReplyCompose(em: EmailDto) {
    const replyTo = em.direction === "inbound" ? em.fromAddress : em.toAddress;
    const subj = /^re:/i.test(em.subject) ? em.subject : `Re: ${em.subject || "(no subject)"}`;
    const quoted = `\n\n--- Original Message ---\nFrom: ${em.fromAddress}\nDate: ${new Date(em.createdAt).toLocaleString()}\n\n${em.plainBody || ""}`;
    setComposeTo(replyTo);
    setComposeSubject(subj);
    setComposeBody(quoted);
    setComposeAttachments([]);
    setShowAttachPicker(false);
    setComposeOpen(true);
  }

  function openForwardCompose(em: EmailDto) {
    const subj = /^fwd:/i.test(em.subject) ? em.subject : `Fwd: ${em.subject || "(no subject)"}`;
    const body = `\n\n--- Forwarded Message ---\nFrom: ${em.fromAddress}\nTo: ${em.toAddress}\nDate: ${new Date(em.createdAt).toLocaleString()}\n\n${em.plainBody || ""}`;
    setComposeTo("");
    setComposeSubject(subj);
    setComposeBody(body);
    setComposeAttachments([]);
    setShowAttachPicker(false);
    setComposeOpen(true);
  }

  async function handleQuickReply(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedEmail || !quickReply.trim() || sendingQuickReply) return;
    setError(null);
    setNotice(null);
    setSendingQuickReply(true);
    try {
      const to = selectedEmail.direction === "inbound" ? selectedEmail.fromAddress : selectedEmail.toAddress;
      const subject = /^re:/i.test(selectedEmail.subject)
        ? selectedEmail.subject
        : `Re: ${selectedEmail.subject || "(no subject)"}`;
      const res = await apiFetch<{ email: EmailDto }>("/api/emails/send", {
        method: "POST",
        body: JSON.stringify({ to, subject, body: quickReply.trim() }),
      });
      if (!res.ok || !res.data) {
        setError(res.error ?? "Failed to send reply.");
        return;
      }
      setEmails((prev) => [res.data!.email, ...prev]);
      setQuickReply("");
      setNotice("Reply sent.");
    } finally {
      setSendingQuickReply(false);
    }
  }

  async function handleUploadComposeFile(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setError(null);
    setUploadingAttachment(true);
    try {
      for (const file of Array.from(files).slice(0, 5)) {
        const { dataBase64 } = await fileToBase64(file);
        const res = await apiFetch<{ file: LibraryFileDto }>("/api/library", {
          method: "POST",
          body: JSON.stringify({
            name: file.name,
            mimeType: file.type || "application/octet-stream",
            dataBase64,
          }),
        });
        if (!res.ok || !res.data) {
          setError(res.error ?? `Failed to upload ${file.name}`);
          break;
        }
        setLibraryFiles((prev) => [res.data!.file, ...prev]);
        setComposeAttachments((prev) =>
          prev.includes(res.data!.file.id) ? prev : [...prev, res.data!.file.id],
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to upload attachment.");
    } finally {
      setUploadingAttachment(false);
      if (fileUploadRef.current) fileUploadRef.current.value = "";
    }
  }

  async function handleSendCompose(e: React.FormEvent) {
    e.preventDefault();
    if (!composeTo.trim() || !composeSubject.trim() || !composeBody.trim()) return;
    setError(null);
    setNotice(null);
    setSendingCompose(true);
    try {
      const res = await apiFetch<{ email: EmailDto }>("/api/emails/send", {
        method: "POST",
        body: JSON.stringify({
          to: composeTo.trim(),
          subject: composeSubject.trim(),
          body: composeBody,
          ...(composeAttachments.length > 0 ? { attachmentIds: composeAttachments } : {}),
        }),
      });
      if (!res.ok || !res.data) {
        setError(res.error ?? "Failed to send email.");
        return;
      }
      setEmails((prev) => [res.data!.email, ...prev]);
      setComposeOpen(false);
      setComposeTo("");
      setComposeSubject("");
      setComposeBody("");
      setComposeAttachments([]);
      setNotice("Email sent.");
    } finally {
      setSendingCompose(false);
    }
  }

  if (loading) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </main>
    );
  }

  const folderItems: Array<{ id: MailFolder; label: string; icon: typeof Inbox; count: number }> = [
    { id: "inbox", label: "Inbox", icon: Inbox, count: counts.inbox },
    { id: "sent", label: "Sent", icon: Send, count: counts.sent },
    { id: "all", label: "All Mail", icon: Mail, count: counts.all },
  ];

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden bg-background">
      {/* Top App Bar */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border bg-card/80 px-3 backdrop-blur-md sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <Link
            href="/"
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-background px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Chat</span>
          </Link>
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Mail className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-semibold leading-tight">Mail</h1>
              {fromEmail && (
                <p className="hidden truncate text-[11px] text-muted-foreground sm:block">{fromEmail}</p>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          {mailSettings?.imapConfigured && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void handleSyncImap()}
              disabled={syncing}
              className="h-8 rounded-full px-3 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">{syncing ? "Syncing" : "Sync"}</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void loadEmails(false)}
            disabled={refreshing}
            title="Refresh"
            className="h-8 w-8 rounded-full"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          </Button>
          <Link
            href="/settings?tab=mail"
            title="SMTP & IMAP Settings"
            className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-background px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="hidden md:inline">SMTP</span>
          </Link>
          <ThemeToggle />
          <Button
            size="sm"
            onClick={openNewCompose}
            disabled={!canSend}
            title={canSend ? "Compose new email" : "Configure SMTP in Settings first"}
            className="h-8 rounded-full px-3.5 text-xs"
          >
            <PenSquare className="h-3.5 w-3.5" />
            <span>Compose</span>
          </Button>
        </div>
      </header>

      {/* Banners */}
      {(error || notice || !canSend) && (
        <div className="shrink-0 space-y-1.5 border-b border-border/60 bg-muted/20 px-4 py-2">
          {!canSend && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>SMTP is not configured yet — set up your mail server to send emails and PDF attachments.</span>
              <Link href="/settings?tab=mail" className="font-medium text-primary hover:underline">
                Configure SMTP →
              </Link>
            </div>
          )}
          {error && (
            <div className="flex items-center justify-between gap-2 text-xs text-destructive">
              <span>{error}</span>
              <button type="button" onClick={() => setError(null)} className="cursor-pointer">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          {notice && (
            <div className="flex items-center justify-between gap-2 text-xs text-emerald-600 dark:text-emerald-400">
              <span>{notice}</span>
              <button type="button" onClick={() => setNotice(null)} className="cursor-pointer">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Split-Pane Email Workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Desktop Folder Rail */}
        <aside className="hidden w-52 shrink-0 flex-col border-r border-border bg-card/40 p-3 lg:flex">
          <Button
            onClick={openNewCompose}
            disabled={!canSend}
            className="mb-4 h-10 w-full justify-center rounded-xl text-xs font-semibold shadow-xs"
          >
            <PenSquare className="h-4 w-4" />
            New Message
          </Button>

          <nav className="space-y-1">
            {folderItems.map((item) => {
              const Icon = item.icon;
              const active = folder === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setFolder(item.id)}
                  className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs font-medium transition-colors cursor-pointer ${
                    active
                      ? "bg-primary/10 text-primary"
                      : "text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon className="h-4 w-4" />
                    <span>{item.label}</span>
                  </span>
                  <span className="tabular-nums text-[11px] opacity-80">{item.count}</span>
                </button>
              );
            })}
          </nav>

          <div className="mt-auto rounded-xl border border-border/80 bg-card p-3 text-[11px] text-muted-foreground">
            <p className="font-medium text-foreground">
              {mailSettings?.smtpConfigured ? "SMTP Connected" : canSend ? "Postal Connected" : "Mail Offline"}
            </p>
            <p className="mt-0.5 truncate">{fromEmail || "No sender set"}</p>
            <Link href="/settings?tab=mail" className="mt-2 inline-block font-medium text-primary hover:underline">
              Mail settings
            </Link>
          </div>
        </aside>

        {/* Message List Column (hidden on mobile when a message is open) */}
        <section
          className={`flex min-h-0 flex-col border-r border-border bg-background md:w-80 md:shrink-0 lg:w-96 ${
            selectedEmail ? "hidden md:flex" : "flex w-full"
          }`}
        >
          {/* Search + Mobile Folder Pills */}
          <div className="shrink-0 space-y-2.5 border-b border-border/70 p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search mail..."
                className="h-9 rounded-xl border-border/80 bg-muted/40 pl-9 text-xs focus-visible:bg-card"
              />
            </div>

            <div className="flex items-center gap-1 lg:hidden">
              {folderItems.map((item) => {
                const active = folder === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setFolder(item.id)}
                    className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      active
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted/50 text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    <span>{item.label}</span>
                    <span className="tabular-nums text-[10px] opacity-80">{item.count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Scrollable Email Rows */}
          <div className="flex-1 divide-y divide-border/60 overflow-y-auto">
            {filteredEmails.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
                <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                  <Inbox className="h-5 w-5" />
                </div>
                <p className="text-sm font-medium text-foreground">
                  {search.trim() ? "No matching emails" : `No messages in ${folder}`}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {search.trim()
                    ? "Try a different search keyword."
                    : "Incoming and sent messages will appear here automatically."}
                </p>
              </div>
            ) : (
              filteredEmails.map((em) => {
                const active = em.id === selectedId;
                const counterparty = em.direction === "inbound" ? em.fromAddress : em.toAddress;
                return (
                  <button
                    key={em.id}
                    type="button"
                    onClick={() => setSelectedId(em.id)}
                    className={`flex w-full items-start gap-3 px-3.5 py-3 text-left transition-colors cursor-pointer ${
                      active ? "bg-primary/8" : "hover:bg-muted/45"
                    }`}
                  >
                    <div
                      className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${avatarToneFor(counterparty)}`}
                    >
                      {getInitials(counterparty)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-foreground">
                          {em.direction === "outbound" ? `To: ${displayAddressName(counterparty)}` : displayAddressName(counterparty)}
                        </span>
                        <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                          {formatMailTime(em.createdAt)}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs font-medium text-foreground/90">
                        {em.subject || "(no subject)"}
                      </p>
                      <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                        {previewSnippet(em)}
                      </p>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Reading Pane */}
        <main
          className={`min-h-0 flex-1 flex-col bg-card/30 ${
            selectedEmail ? "flex" : "hidden md:flex"
          }`}
        >
          {!selectedEmail ? (
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                <Mail className="h-6 w-6" />
              </div>
              <p className="text-sm font-medium text-foreground">Select a message to read</p>
              <p className="mt-1 max-w-xs text-xs text-muted-foreground">
                Choose an email from your inbox or click Compose to send a new message with PDF attachments.
              </p>
            </div>
          ) : (
            <>
              {/* Message Action Toolbar */}
              <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/80 bg-card/70 px-3 sm:px-5">
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setSelectedId(null)}
                    className="h-8 px-2 text-xs md:hidden"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    Back
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => openReplyCompose(selectedEmail)}
                    disabled={!canSend}
                    className="h-8 gap-1.5 text-xs"
                  >
                    <Reply className="h-3.5 w-3.5" />
                    <span>Reply</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => openForwardCompose(selectedEmail)}
                    disabled={!canSend}
                    className="h-8 gap-1.5 text-xs"
                  >
                    <Forward className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Forward</span>
                  </Button>
                </div>

                <div className="flex items-center gap-1.5">
                  {selectedDisplay?.html && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setShowHtml((v) => !v)}
                      className="h-7 rounded-full px-2.5 text-[11px]"
                    >
                      {showHtml ? "Plain text" : "Rich HTML"}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => void handleDeleteEmail(selectedEmail.id)}
                    title="Delete email"
                    className="h-8 w-8 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              </div>

              {/* Message Header & Body */}
              <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-8">
                <div className="mx-auto max-w-3xl space-y-5">
                  <h2 className="text-lg font-semibold tracking-tight text-foreground sm:text-xl">
                    {selectedEmail.subject || "(no subject)"}
                  </h2>

                  <div className="flex items-start justify-between gap-3 border-b border-border/70 pb-4">
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${avatarToneFor(selectedEmail.fromAddress)}`}
                      >
                        {getInitials(selectedEmail.fromAddress)}
                      </div>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-foreground">
                          {selectedEmail.fromAddress}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          To: {selectedEmail.toAddress}
                        </p>
                      </div>
                    </div>
                    <span className="shrink-0 tabular-nums text-xs text-muted-foreground">
                      {new Date(selectedEmail.createdAt).toLocaleString([], {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </span>
                  </div>

                  {showHtml && selectedDisplay?.html ? (
                    <iframe
                      title="Email HTML content"
                      sandbox="allow-popups allow-popups-to-escape-sandbox"
                      srcDoc={selectedDisplay.html}
                      className="min-h-[520px] w-full rounded-xl border border-border bg-white"
                    />
                  ) : (
                    <div className="whitespace-pre-wrap text-sm leading-relaxed text-foreground/90">
                      {selectedDisplay?.plain || "(Empty message body)"}
                    </div>
                  )}
                </div>
              </div>

              {/* Inline Quick Reply Bar */}
              {canSend && (
                <form
                  onSubmit={handleQuickReply}
                  className="shrink-0 border-t border-border/80 bg-card/80 px-4 py-3 sm:px-8"
                >
                  <div className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-border bg-background p-2 focus-within:border-primary/45">
                    <textarea
                      rows={1}
                      value={quickReply}
                      onChange={(e) => setQuickReply(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void handleQuickReply(e);
                        }
                      }}
                      placeholder={`Reply to ${displayAddressName(selectedEmail.direction === "inbound" ? selectedEmail.fromAddress : selectedEmail.toAddress)}...`}
                      className="max-h-32 min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm focus:outline-none"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      disabled={sendingQuickReply || !quickReply.trim()}
                      className="h-8 rounded-xl px-3 text-xs"
                    >
                      <Send className="h-3.5 w-3.5" />
                      <span>{sendingQuickReply ? "Sending" : "Reply"}</span>
                    </Button>
                  </div>
                </form>
              )}
            </>
          )}
        </main>
      </div>

      {/* Responsive Compose Modal / Sheet */}
      {composeOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 backdrop-blur-xs sm:items-center sm:p-4"
          onClick={() => setComposeOpen(false)}
        >
          <form
            onSubmit={handleSendCompose}
            onClick={(e) => e.stopPropagation()}
            className="flex h-[92dvh] w-full flex-col overflow-hidden rounded-t-3xl border border-border bg-card shadow-2xl sm:h-auto sm:max-h-[88vh] sm:max-w-xl sm:rounded-2xl"
          >
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <span className="text-sm font-semibold">New Message</span>
              <button
                type="button"
                onClick={() => setComposeOpen(false)}
                className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-4">
              <div className="flex items-center gap-2 border-b border-border/70 pb-2">
                <span className="w-14 shrink-0 text-xs font-medium text-muted-foreground">To</span>
                <input
                  type="text"
                  required
                  value={composeTo}
                  onChange={(e) => setComposeTo(e.target.value)}
                  placeholder="recipient@example.com"
                  className="w-full bg-transparent text-sm focus:outline-none"
                  autoFocus
                />
              </div>
              <div className="flex items-center gap-2 border-b border-border/70 pb-2">
                <span className="w-14 shrink-0 text-xs font-medium text-muted-foreground">Subject</span>
                <input
                  type="text"
                  required
                  value={composeSubject}
                  onChange={(e) => setComposeSubject(e.target.value)}
                  placeholder="Subject"
                  className="w-full bg-transparent text-sm focus:outline-none"
                />
              </div>

              <textarea
                rows={10}
                required
                value={composeBody}
                onChange={(e) => setComposeBody(e.target.value)}
                placeholder="Write your message..."
                className="min-h-[180px] w-full resize-none bg-transparent text-sm leading-relaxed focus:outline-none"
              />

              {/* Attached files chips */}
              {composeAttachments.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {composeAttachments.map((id) => {
                    const file = libraryFiles.find((f) => f.id === id);
                    if (!file) return null;
                    return (
                      <span
                        key={id}
                        className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/8 px-2.5 py-1 text-xs text-foreground"
                      >
                        <FileText className="h-3 w-3 text-primary" />
                        <span className="max-w-40 truncate">{file.name}</span>
                        <button
                          type="button"
                          onClick={() => setComposeAttachments((prev) => prev.filter((x) => x !== id))}
                          className="text-muted-foreground hover:text-foreground cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}

              {/* Library file picker */}
              {showAttachPicker && (
                <div className="space-y-1.5 rounded-xl border border-border bg-muted/30 p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-foreground">Attach from Saved Library</span>
                    <button
                      type="button"
                      onClick={() => setShowAttachPicker(false)}
                      className="text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      Done
                    </button>
                  </div>
                  {libraryFiles.length === 0 ? (
                    <p className="py-2 text-xs text-muted-foreground">No saved files yet.</p>
                  ) : (
                    <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
                      {libraryFiles.map((file) => {
                        const selected = composeAttachments.includes(file.id);
                        return (
                          <button
                            key={file.id}
                            type="button"
                            onClick={() =>
                              setComposeAttachments((prev) =>
                                selected ? prev.filter((x) => x !== file.id) : [...prev, file.id],
                              )
                            }
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs cursor-pointer ${
                              selected
                                ? "border-primary bg-primary/10 text-primary font-medium"
                                : "border-border bg-card text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {selected ? <Check className="h-3 w-3" /> : <FileText className="h-3 w-3" />}
                            <span className="max-w-36 truncate">{file.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-3">
              <div className="flex items-center gap-1.5">
                <input
                  ref={fileUploadRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={handleUploadComposeFile}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => fileUploadRef.current?.click()}
                  disabled={uploadingAttachment}
                  className="h-8 rounded-full text-xs"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>{uploadingAttachment ? "Uploading..." : "Upload"}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setShowAttachPicker((v) => !v)}
                  className="h-8 rounded-full text-xs"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                  <span>Library</span>
                </Button>
              </div>

              <Button type="submit" size="sm" disabled={sendingCompose} className="h-9 rounded-full px-5 text-xs">
                <Send className="h-3.5 w-3.5" />
                <span>{sendingCompose ? "Sending..." : "Send"}</span>
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
