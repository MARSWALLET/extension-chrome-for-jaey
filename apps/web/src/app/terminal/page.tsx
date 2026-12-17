"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Download,
  FileCode2,
  Folder,
  FolderPlus,
  Play,
  RefreshCw,
  Save,
  Square,
  Terminal as TerminalIcon,
  Trash2,
  Upload,
} from "lucide-react";
import type { ServerToWebMessage } from "@agent/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ThemeToggle } from "@/components/theme-toggle";
import { apiFetch, getApiUrl } from "@/lib/api";
import { getWsUrl } from "@/lib/ws";

interface TerminalJob {
  jobId: string;
  chatId?: string;
  command: string;
  cwd: string;
  status: "running" | "completed" | "cancelled" | "failed";
  output: string;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number;
}

interface WorkspaceFile {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes: number;
  updatedAt: string;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export default function TerminalPage() {
  const [jobs, setJobs] = useState<TerminalJob[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [command, setCommand] = useState("");
  const [runningCmd, setRunningCmd] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [maxDownloadMb, setMaxDownloadMb] = useState(100);
  const [maxWorkspaceMb, setMaxWorkspaceMb] = useState(512);
  const [workspaceUsedBytes, setWorkspaceUsedBytes] = useState(0);
  const [savingLimits, setSavingLimits] = useState(false);

  // Quick file creator / editor modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editPath, setEditPath] = useState("script.py");
  const [editContent, setEditContent] = useState("");
  const [savingFile, setSavingFile] = useState(false);

  const outputEndRef = useRef<HTMLDivElement>(null);

  const loadJobs = useCallback(async () => {
    const res = await apiFetch<{ workspaceRoot: string; jobs: TerminalJob[] }>("/api/terminal/jobs");
    if (res.ok && res.data) {
      setWorkspaceRoot(res.data.workspaceRoot);
      setJobs(res.data.jobs);
      setSelectedJobId((cur) => cur ?? res.data!.jobs[0]?.jobId ?? null);
    }
  }, []);

  const loadFiles = useCallback(async () => {
    const res = await apiFetch<{ workspaceRoot: string; files: WorkspaceFile[] }>("/api/terminal/files");
    if (res.ok && res.data) {
      setWorkspaceRoot(res.data.workspaceRoot);
      setFiles(res.data.files);
    }
  }, []);

  const loadLimits = useCallback(async () => {
    const res = await apiFetch<{ maxDownloadMb: number; maxWorkspaceMb: number; workspaceUsedBytes: number }>(
      "/api/terminal/limits",
    );
    if (res.ok && res.data) {
      setMaxDownloadMb(res.data.maxDownloadMb);
      setMaxWorkspaceMb(res.data.maxWorkspaceMb);
      setWorkspaceUsedBytes(res.data.workspaceUsedBytes);
    }
  }, []);

  useEffect(() => {
    void loadJobs();
    void loadFiles();
    void loadLimits();
  }, [loadJobs, loadFiles, loadLimits]);

  // Real-time WebSocket streaming for terminal output
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const connect = () => {
      if (closed) return;
      ws = new WebSocket(getWsUrl());
      ws.onopen = () => setWsConnected(true);
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as ServerToWebMessage;
          if (msg.type !== "terminal_event") return;

          setJobs((prev) => {
            const idx = prev.findIndex((j) => j.jobId === msg.jobId);
            if (msg.status === "started") {
              const fresh: TerminalJob = {
                jobId: msg.jobId,
                chatId: msg.chatId,
                command: msg.command,
                cwd: msg.cwd,
                status: "running",
                output: "",
                exitCode: null,
                startedAt: new Date().toISOString(),
                finishedAt: null,
                durationMs: 0,
              };
              setSelectedJobId(msg.jobId);
              return [fresh, ...prev.filter((j) => j.jobId !== msg.jobId)].slice(0, 40);
            }
            if (idx === -1) {
              const created: TerminalJob = {
                jobId: msg.jobId,
                chatId: msg.chatId,
                command: msg.command,
                cwd: msg.cwd,
                status: msg.status === "chunk" ? "running" : msg.status,
                output: msg.chunk ?? "",
                exitCode: msg.exitCode ?? null,
                startedAt: new Date().toISOString(),
                finishedAt: msg.status === "chunk" ? null : new Date().toISOString(),
                durationMs: msg.durationMs ?? 0,
              };
              setSelectedJobId(msg.jobId);
              return [created, ...prev].slice(0, 40);
            }
            const next = [...prev];
            const cur = next[idx]!;
            if (msg.status === "chunk") {
              next[idx] = { ...cur, output: (cur.output + (msg.chunk ?? "")).slice(-48_000) };
            } else {
              next[idx] = {
                ...cur,
                status: msg.status,
                exitCode: msg.exitCode ?? cur.exitCode,
                durationMs: msg.durationMs ?? cur.durationMs,
                finishedAt: new Date().toISOString(),
              };
              void loadFiles();
            }
            return next;
          });
        } catch {
          // ignore
        }
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) reconnectTimer = setTimeout(connect, 2500);
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [loadFiles]);

  const activeJob = jobs.find((j) => j.jobId === selectedJobId) ?? jobs[0] ?? null;

  useEffect(() => {
    outputEndRef.current?.scrollIntoView({ behavior: "auto" });
  }, [activeJob?.output, activeJob?.status]);

  async function handleRun(e: React.FormEvent) {
    e.preventDefault();
    const cmd = command.trim();
    if (!cmd) return;
    setRunningCmd(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ ok: boolean; job?: TerminalJob }>("/api/terminal/run", {
        method: "POST",
        body: JSON.stringify({ command: cmd }),
      });
      if (!res.ok) {
        setError(res.error ?? "Failed to run command.");
        return;
      }
      setCommand("");
      if (res.data?.job) {
        setSelectedJobId(res.data.job.jobId);
        void loadJobs();
        void loadFiles();
      }
    } finally {
      setRunningCmd(false);
    }
  }

  async function handleCancel(jobId: string) {
    setCancellingId(jobId);
    setError(null);
    try {
      const res = await apiFetch(`/api/terminal/jobs/${jobId}/cancel`, { method: "POST" });
      if (!res.ok) setError(res.error ?? "Failed to cancel command.");
    } finally {
      setCancellingId(null);
    }
  }

  async function handleSaveFile(e: React.FormEvent) {
    e.preventDefault();
    if (!editPath.trim()) return;
    setSavingFile(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ ok: boolean; file: { path: string; sizeBytes: number } }>("/api/terminal/files", {
        method: "POST",
        body: JSON.stringify({ path: editPath.trim(), content: editContent, encoding: "utf8" }),
      });
      if (!res.ok) {
        setError(res.error ?? "Failed to save file.");
        return;
      }
      setNotice(`Saved ${res.data?.file.path}`);
      setEditorOpen(false);
      void loadFiles();
    } finally {
      setSavingFile(false);
    }
  }

  async function handleOpenFile(filePath: string) {
    try {
      const resp = await fetch(`${getApiUrl()}/api/terminal/files/content?path=${encodeURIComponent(filePath)}`, {
        credentials: "include",
      });
      if (!resp.ok) return;
      const text = await resp.text();
      setEditPath(filePath);
      setEditContent(text);
      setEditorOpen(true);
    } catch {
      setError("Could not open file for editing.");
    }
  }

  async function handleExportToLibrary(filePath: string) {
    setError(null);
    setNotice(null);
    const res = await apiFetch<{ ok: boolean; file: { name: string } }>("/api/terminal/files/save-to-library", {
      method: "POST",
      body: JSON.stringify({ path: filePath }),
    });
    if (!res.ok) {
      setError(res.error ?? "Export failed.");
      return;
    }
    setNotice(`Saved "${res.data?.file.name}" to your File Library!`);
  }

  async function handleDeleteFile(filePath: string) {
    const res = await apiFetch(`/api/terminal/files?path=${encodeURIComponent(filePath)}`, { method: "DELETE" });
    if (res.ok) {
      void loadFiles();
      void loadLimits();
    }
  }

  async function handleUpdateLimits(nextDl: number, nextWs: number) {
    setMaxDownloadMb(nextDl);
    setMaxWorkspaceMb(nextWs);
    setSavingLimits(true);
    try {
      const res = await apiFetch<{ ok: boolean; maxDownloadMb: number; maxWorkspaceMb: number; workspaceUsedBytes: number }>(
        "/api/terminal/limits",
        {
          method: "PUT",
          body: JSON.stringify({ maxDownloadMb: nextDl, maxWorkspaceMb: nextWs }),
        },
      );
      if (res.ok && res.data) {
        setWorkspaceUsedBytes(res.data.workspaceUsedBytes);
        setNotice(`Caps saved: ${nextDl} MB max download · ${nextWs >= 1024 ? `${(nextWs / 1024).toFixed(nextWs % 1024 === 0 ? 0 : 1)} GB` : `${nextWs} MB`} workspace.`);
      }
    } finally {
      setSavingLimits(false);
    }
  }

  async function handleClearWorkspace() {
    if (!window.confirm("Delete all files inside the terminal workspace to free disk space?")) return;
    const res = await apiFetch("/api/terminal/clear", { method: "POST" });
    if (res.ok) {
      setWorkspaceUsedBytes(0);
      setNotice("Workspace cleared.");
      void loadFiles();
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-border/80 bg-background/85 px-4 backdrop-blur-md">
        <div className="flex items-center gap-3">
          <Link
            href="/"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to Chat</span>
          </Link>
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary/15 text-primary">
              <TerminalIcon className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-sm font-semibold leading-none">Live Workspace Terminal</h1>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                Watch AI &amp; manual commands run in real time · Cancel anytime · Save &amp; run any file format
              </p>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="hidden items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground sm:inline-flex">
            <span className={`h-1.5 w-1.5 rounded-full ${wsConnected ? "bg-emerald-500" : "bg-amber-500"}`} />
            {wsConnected ? "Live Stream" : "Reconnecting…"}
          </span>
          <ThemeToggle />
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-7xl flex-1 gap-4 p-4 lg:grid-cols-[1fr_320px]">
        {/* Left: Live Terminal Console + Command History */}
        <section className="flex min-w-0 flex-col gap-3">
          {error && (
            <div className="rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs text-destructive">
              {error}
            </div>
          )}
          {notice && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-700 dark:text-emerald-400">
              {notice}
            </div>
          )}

          {/* Main Dark Terminal Screen */}
          <div className="flex flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-[#090d16] text-zinc-100 shadow-xl">
            {/* Terminal Chrome Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/90 px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-rose-500/85" />
                <span className="h-2.5 w-2.5 rounded-full bg-amber-400/85" />
                <span className="h-2.5 w-2.5 rounded-full bg-emerald-500/85" />
                <code className="ml-2 truncate font-mono text-xs text-zinc-300">
                  {activeJob ? `$ ${activeJob.command}` : workspaceRoot || "workspace"}
                </code>
              </div>

              <div className="flex items-center gap-2">
                {activeJob?.status === "running" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={cancellingId === activeJob.jobId}
                    onClick={() => void handleCancel(activeJob.jobId)}
                    className="h-7 gap-1.5 rounded-lg px-3 text-xs font-semibold"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    {cancellingId === activeJob.jobId ? "Stopping…" : "Cancel Command"}
                  </Button>
                )}
                {activeJob && activeJob.status !== "running" && (
                  <span
                    className={`rounded-md px-2 py-0.5 font-mono text-[11px] font-medium ${
                      activeJob.status === "completed"
                        ? "bg-emerald-500/15 text-emerald-400"
                        : activeJob.status === "cancelled"
                          ? "bg-amber-500/15 text-amber-300"
                          : "bg-rose-500/15 text-rose-400"
                    }`}
                  >
                    {activeJob.status}
                    {typeof activeJob.exitCode === "number" ? ` · exit ${activeJob.exitCode}` : ""}
                    {activeJob.durationMs > 0 ? ` · ${(activeJob.durationMs / 1000).toFixed(1)}s` : ""}
                  </span>
                )}
              </div>
            </div>

            {/* Streaming Output Area */}
            <div className="min-h-[360px] flex-1 overflow-auto p-4 font-mono text-[12.5px] leading-relaxed text-zinc-200">
              {activeJob ? (
                <>
                  <pre className="whitespace-pre-wrap break-words">
                    {activeJob.output || (activeJob.status === "running" ? "Running…" : "(command produced no output)")}
                  </pre>
                  {activeJob.status === "running" && (
                    <span className="mt-1 inline-block h-4 w-2 animate-pulse bg-sky-400 align-middle" />
                  )}
                  <div ref={outputEndRef} />
                </>
              ) : (
                <div className="flex h-full flex-col items-center justify-center py-16 text-center text-zinc-500">
                  <TerminalIcon className="mb-3 h-8 w-8 opacity-40" />
                  <p className="text-sm font-medium text-zinc-300">Ready to run commands</p>
                  <p className="mt-1 max-w-md text-xs text-zinc-500">
                    Type a command below (Node, Python, Bash, FFmpeg) or ask the AI in chat to write &amp; run scripts here.
                  </p>
                </div>
              )}
            </div>

            {/* Interactive Command Input */}
            <form
              onSubmit={(e) => void handleRun(e)}
              className="flex items-center gap-2 border-t border-zinc-800 bg-zinc-950/90 px-3 py-2.5"
            >
              <span className="font-mono text-xs font-bold text-sky-400">$</span>
              <input
                type="text"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder="Run command (e.g. python3 script.py, node -v, ls -la)…"
                className="flex-1 bg-transparent font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
              />
              <Button type="submit" size="sm" disabled={runningCmd || !command.trim()} className="h-7 gap-1 rounded-lg px-3 text-xs">
                <Play className="h-3 w-3" />
                Run
              </Button>
            </form>
          </div>

          {/* Recent Runs Strip */}
          {jobs.length > 0 && (
            <div className="rounded-2xl border border-border bg-card p-3">
              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-xs font-semibold text-muted-foreground">Recent Runs ({jobs.length})</h2>
                <button
                  type="button"
                  onClick={() => void loadJobs()}
                  className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3" /> Refresh
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {jobs.slice(0, 12).map((j) => (
                  <button
                    key={j.jobId}
                    type="button"
                    onClick={() => setSelectedJobId(j.jobId)}
                    className={`inline-flex max-w-[240px] items-center gap-1.5 rounded-lg border px-2.5 py-1 text-left font-mono text-[11px] transition-colors cursor-pointer ${
                      activeJob?.jobId === j.jobId
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border bg-background/60 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        j.status === "running"
                          ? "bg-emerald-400 animate-pulse"
                          : j.status === "completed"
                            ? "bg-emerald-500"
                            : j.status === "cancelled"
                              ? "bg-amber-400"
                              : "bg-rose-500"
                      }`}
                    />
                    <span className="truncate">{j.command}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Right: Workspace File Explorer + Download/Storage Cap */}
        <aside className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
          <div className="space-y-2 rounded-xl border border-border/70 bg-background/60 p-3">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold text-foreground">Storage &amp; Download Cap</span>
              <span className="font-mono text-muted-foreground">
                {formatBytes(workspaceUsedBytes)} /{" "}
                {maxWorkspaceMb >= 1024
                  ? `${(maxWorkspaceMb / 1024).toFixed(maxWorkspaceMb % 1024 === 0 ? 0 : 1)} GB`
                  : `${maxWorkspaceMb} MB`}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{
                  width: `${Math.min(100, Math.round((workspaceUsedBytes / Math.max(1, maxWorkspaceMb * 1024 * 1024)) * 100))}%`,
                }}
              />
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1">
              <label className="space-y-0.5 text-[10px] text-muted-foreground">
                <span>Max Workspace</span>
                <select
                  disabled={savingLimits}
                  value={maxWorkspaceMb}
                  onChange={(e) => void handleUpdateLimits(maxDownloadMb, Number(e.target.value))}
                  className="h-7 w-full rounded-md border border-input bg-background px-1.5 text-[11px] text-foreground"
                >
                  <option value={250}>250 MB</option>
                  <option value={512}>512 MB</option>
                  <option value={1024}>1 GB</option>
                  <option value={2048}>2 GB</option>
                  <option value={5120}>5 GB</option>
                  <option value={10240}>10 GB</option>
                </select>
              </label>
              <label className="space-y-0.5 text-[10px] text-muted-foreground">
                <span>Max Download</span>
                <select
                  disabled={savingLimits}
                  value={maxDownloadMb}
                  onChange={(e) => void handleUpdateLimits(Number(e.target.value), maxWorkspaceMb)}
                  className="h-7 w-full rounded-md border border-input bg-background px-1.5 text-[11px] text-foreground"
                >
                  <option value={25}>25 MB</option>
                  <option value={100}>100 MB</option>
                  <option value={250}>250 MB</option>
                  <option value={500}>500 MB</option>
                  <option value={1024}>1 GB</option>
                  <option value={2048}>2 GB</option>
                </select>
              </label>
            </div>
            {workspaceUsedBytes > 0 && (
              <button
                type="button"
                onClick={() => void handleClearWorkspace()}
                className="w-full rounded-md border border-destructive/30 py-1 text-[10px] font-medium text-destructive hover:bg-destructive/10 cursor-pointer"
              >
                Clear Workspace Files
              </button>
            )}
          </div>

          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Workspace Files</h2>
              <p className="text-[11px] text-muted-foreground">Save any format &amp; run via terminal</p>
            </div>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setEditPath("script.py");
                  setEditContent("");
                  setEditorOpen(true);
                }}
                className="h-7 gap-1 rounded-lg px-2 text-xs"
              >
                <FolderPlus className="h-3.5 w-3.5" />
                New
              </Button>
              <Button variant="ghost" size="icon" onClick={() => void loadFiles()} className="h-7 w-7">
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          <div className="flex-1 space-y-1.5 overflow-auto">
            {files.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                No files in workspace yet. Click <strong>New</strong> or ask the AI to create &amp; run a script.
              </p>
            ) : (
              files.map((f) => (
                <div
                  key={f.path}
                  className="flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-background/50 px-2.5 py-2 text-xs"
                >
                  <button
                    type="button"
                    disabled={f.isDir}
                    onClick={() => !f.isDir && void handleOpenFile(f.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-primary disabled:cursor-default cursor-pointer"
                  >
                    {f.isDir ? (
                      <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                    ) : (
                      <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-500" />
                    )}
                    <div className="min-w-0">
                      <p className="truncate font-mono text-[11.5px] font-medium">{f.path}</p>
                      {!f.isDir && <p className="text-[10px] text-muted-foreground">{formatBytes(f.sizeBytes)}</p>}
                    </div>
                  </button>
                  {!f.isDir && (
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        title="Save to File Library"
                        onClick={() => void handleExportToLibrary(f.path)}
                        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
                      >
                        <Upload className="h-3 w-3" />
                      </button>
                      <a
                        href={`${getApiUrl()}/api/terminal/files/content?path=${encodeURIComponent(f.path)}&download=1`}
                        title="Download"
                        className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        <Download className="h-3 w-3" />
                      </a>
                      <button
                        type="button"
                        title="Delete"
                        onClick={() => void handleDeleteFile(f.path)}
                        className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </aside>
      </main>

      {/* Create / Edit File Modal */}
      {editorOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
          onClick={() => setEditorOpen(false)}
        >
          <form
            onSubmit={(e) => void handleSaveFile(e)}
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-2xl flex-col gap-3 rounded-2xl border border-border bg-card p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Create / Edit Workspace File</h3>
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="text-xs text-muted-foreground hover:text-foreground cursor-pointer"
              >
                Close
              </button>
            </div>
            <Input
              value={editPath}
              onChange={(e) => setEditPath(e.target.value)}
              placeholder="e.g. scripts/app.py, index.js, data.json, run.sh"
              className="font-mono text-xs"
              required
            />
            <textarea
              value={editContent}
              onChange={(e) => setEditContent(e.target.value)}
              rows={14}
              placeholder="Paste or write code/content in any format…"
              className="w-full rounded-xl border border-input bg-background p-3 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setEditorOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={savingFile}>
                <Save className="h-3.5 w-3.5" />
                {savingFile ? "Saving…" : "Save File"}
              </Button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
