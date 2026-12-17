import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chown, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type { WsHub } from "../ws/hub.js";

const MAX_HISTORY = 40;
const MAX_OUTPUT_CHARS = 48_000;
const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 600;

export interface TerminalJobDto {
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

interface ActiveJob extends TerminalJobDto {
  proc: ChildProcess | null;
  cancelledByUser: boolean;
  startTimeMs: number;
}

const jobs = new Map<string, ActiveJob>();
const jobOrder: string[] = [];

let cachedSandboxIds: { uid: number; gid: number } | null | undefined;
function getSandboxIds(): { uid: number; gid: number } | null {
  if (cachedSandboxIds !== undefined) return cachedSandboxIds;
  const user = process.env.TERMINAL_SANDBOX_USER?.trim();
  if (!user || process.platform === "win32" || typeof process.getuid !== "function" || process.getuid() !== 0) {
    cachedSandboxIds = null;
    return null;
  }
  try {
    const uid = Number(execFileSync("id", ["-u", user], { encoding: "utf8" }).trim());
    const gid = Number(execFileSync("id", ["-g", user], { encoding: "utf8" }).trim());
    if (Number.isInteger(uid) && Number.isInteger(gid) && uid > 0) {
      cachedSandboxIds = { uid, gid };
      return cachedSandboxIds;
    }
  } catch {
    // fallback if sandbox user does not exist on host
  }
  cachedSandboxIds = null;
  return null;
}

/** Builds a clean sandboxed environment with ZERO server secrets (no API keys, DB URLs, or tokens). */
export function buildSandboxedEnv(root: string, maxWorkspaceMb: number): Record<string, string> {
  const isWin = process.platform === "win32";
  if (isWin) {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: root,
      USERPROFILE: root,
      TEMP: root,
      TMP: root,
      WORKSPACE_DIR: root,
      MAX_WORKSPACE_MB: String(maxWorkspaceMb),
      FORCE_COLOR: "0",
    };
    for (const k of ["SystemRoot", "ComSpec", "PATHEXT", "WINDIR"]) {
      if (process.env[k]) env[k] = process.env[k]!;
    }
    return env;
  }
  return {
    PATH: process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: root,
    TMPDIR: root,
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    FORCE_COLOR: "0",
    WORKSPACE_DIR: root,
    MAX_WORKSPACE_MB: String(maxWorkspaceMb),
  };
}

const BLOCKED_CMD_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|[\s;|&`'"])\/app(?:\/|\b)/i, reason: "Access to server project files (/app) is blocked in the terminal sandbox." },
  { re: /\/proc\/1\/environ/i, reason: "Access to server process environment is blocked in the terminal sandbox." },
];

export function getWorkspaceRoot(): string {
  return resolve(process.env.TERMINAL_WORKSPACE_DIR?.trim() || join(tmpdir(), "pba-terminal-workspace"));
}

export async function ensureWorkspaceRoot(): Promise<string> {
  const root = getWorkspaceRoot();
  await mkdir(root, { recursive: true });
  return root;
}

/** Resolves a relative path safely inside the workspace root (blocks traversal). */
export function resolveWorkspacePath(relPath = ""): string {
  const root = getWorkspaceRoot();
  const cleaned = relPath.replace(/^[/\\]+/, "");
  const full = resolve(root, cleaned);
  if (full !== root && !full.startsWith(root + sep)) {
    throw new Error("Path escapes the terminal workspace.");
  }
  return full;
}

function toDto(job: ActiveJob): TerminalJobDto {
  return {
    jobId: job.jobId,
    chatId: job.chatId,
    command: job.command,
    cwd: job.cwd,
    status: job.status,
    output: job.output,
    exitCode: job.exitCode,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    durationMs: job.status === "running" ? Date.now() - job.startTimeMs : job.durationMs,
  };
}

export function listTerminalJobs(): TerminalJobDto[] {
  return [...jobOrder]
    .reverse()
    .map((id) => jobs.get(id))
    .filter((j): j is ActiveJob => Boolean(j))
    .map(toDto);
}

export function getTerminalJob(jobId: string): TerminalJobDto | null {
  const job = jobs.get(jobId);
  return job ? toDto(job) : null;
}

function killProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (!pid) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 500).unref();
  }
}

export function cancelTerminalJob(jobId: string, hub?: WsHub): { ok: boolean; error?: string } {
  const job = jobs.get(jobId);
  if (!job) return { ok: false, error: "Terminal job not found." };
  if (job.status !== "running" || !job.proc) {
    return { ok: false, error: `Job is already ${job.status}.` };
  }
  job.cancelledByUser = true;
  const note = "\n[Cancelled by user]\n";
  job.output = (job.output + note).slice(-MAX_OUTPUT_CHARS);
  hub?.broadcastToWeb({
    type: "terminal_event",
    jobId: job.jobId,
    chatId: job.chatId,
    command: job.command,
    cwd: job.cwd,
    status: "chunk",
    stream: "system",
    chunk: note,
  });
  killProcessTree(job.proc);
  return { ok: true };
}

export async function runTerminalCommand(params: {
  command: string;
  cwdRel?: string;
  timeoutSec?: number;
  maxWorkspaceMb?: number;
  chatId?: string;
  hub?: WsHub;
}): Promise<TerminalJobDto> {
  const root = await ensureWorkspaceRoot();
  for (const rule of BLOCKED_CMD_PATTERNS) {
    if (rule.re.test(params.command)) {
      throw new Error(rule.reason);
    }
  }
  const maxWorkspaceMb = Math.max(50, Math.min(10240, Math.round(params.maxWorkspaceMb ?? 512)));
  const maxWorkspaceBytes = maxWorkspaceMb * 1024 * 1024;
  const cwd = params.cwdRel ? resolveWorkspacePath(params.cwdRel) : root;
  await mkdir(cwd, { recursive: true });
  const sandboxIds = getSandboxIds();
  if (sandboxIds) {
    await chown(cwd, sandboxIds.uid, sandboxIds.gid).catch(() => undefined);
  }

  const relCwd = relative(root, cwd) || ".";
  const timeoutSec = Math.max(5, Math.min(MAX_TIMEOUT_SEC, Math.round(params.timeoutSec ?? DEFAULT_TIMEOUT_SEC)));
  const jobId = `term_${randomUUID().slice(0, 12)}`;
  const startTimeMs = Date.now();

  const isWin = process.platform === "win32";
  const shellBin = isWin ? "powershell.exe" : "sh";
  const shellArgs = isWin ? ["-NoProfile", "-Command", params.command] : ["-lc", params.command];

  const proc = spawn(shellBin, shellArgs, {
    cwd,
    detached: !isWin,
    ...(sandboxIds ? { uid: sandboxIds.uid, gid: sandboxIds.gid } : {}),
    env: buildSandboxedEnv(root, maxWorkspaceMb),
    stdio: ["ignore", "pipe", "pipe"],
  });

  const job: ActiveJob = {
    jobId,
    chatId: params.chatId,
    command: params.command,
    cwd: relCwd,
    status: "running",
    output: "",
    exitCode: null,
    startedAt: new Date(startTimeMs).toISOString(),
    finishedAt: null,
    durationMs: 0,
    proc,
    cancelledByUser: false,
    startTimeMs,
  };

  jobs.set(jobId, job);
  jobOrder.push(jobId);
  while (jobOrder.length > MAX_HISTORY) {
    const oldest = jobOrder.shift();
    if (oldest && jobs.get(oldest)?.status !== "running") {
      jobs.delete(oldest);
    }
  }

  params.hub?.broadcastToWeb({
    type: "terminal_event",
    jobId,
    chatId: params.chatId,
    command: params.command,
    cwd: relCwd,
    status: "started",
  });

  const appendChunk = (stream: "stdout" | "stderr" | "system", text: string) => {
    if (!text) return;
    job.output = (job.output + text).slice(-MAX_OUTPUT_CHARS);
    params.hub?.broadcastToWeb({
      type: "terminal_event",
      jobId,
      chatId: params.chatId,
      command: params.command,
      cwd: relCwd,
      status: "chunk",
      stream,
      chunk: text,
    });
  };

  proc.stdout?.on("data", (d: Buffer) => appendChunk("stdout", d.toString("utf8")));
  proc.stderr?.on("data", (d: Buffer) => appendChunk("stderr", d.toString("utf8")));

  return new Promise<TerminalJobDto>((resolvePromise) => {
    let settled = false;
    const finish = (exitCode: number | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(quotaTimer);
      job.proc = null;
      job.exitCode = exitCode;
      job.durationMs = Date.now() - startTimeMs;
      job.finishedAt = new Date().toISOString();
      if (errMsg) appendChunk("system", `\n[${errMsg}]\n`);
      job.status = job.cancelledByUser
        ? "cancelled"
        : exitCode === 0
          ? "completed"
          : "failed";

      params.hub?.broadcastToWeb({
        type: "terminal_event",
        jobId,
        chatId: params.chatId,
        command: params.command,
        cwd: relCwd,
        status: job.status,
        exitCode,
        durationMs: job.durationMs,
      });
      resolvePromise(toDto(job));
    };

    const timer = setTimeout(() => {
      appendChunk("system", `\n[Timed out after ${timeoutSec}s]\n`);
      killProcessTree(proc);
      finish(124);
    }, timeoutSec * 1000);

    // Enforce workspace disk cap every 2s so runaway downloads can never exhaust server disk
    const quotaTimer = setInterval(() => {
      void getWorkspaceUsageBytes().then((used) => {
        if (!settled && used > maxWorkspaceBytes) {
          const usedMb = (used / (1024 * 1024)).toFixed(1);
          appendChunk("system", `\n[Stopped: Workspace size (${usedMb} MB) exceeded your ${maxWorkspaceMb} MB cap]\n`);
          killProcessTree(proc);
          finish(137);
        }
      });
    }, 2000);
    quotaTimer.unref();

    proc.once("error", (err) => finish(1, err.message));
    proc.once("close", (code) => finish(code));
  });
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  isDir: boolean;
  sizeBytes: number;
  updatedAt: string;
}

export async function listWorkspaceFiles(subDir = ""): Promise<WorkspaceFileEntry[]> {
  const root = await ensureWorkspaceRoot();
  const dir = subDir ? resolveWorkspacePath(subDir) : root;
  const entries: WorkspaceFileEntry[] = [];

  async function walk(current: string, depth: number) {
    if (depth > 3 || entries.length >= 200) return;
    let items;
    try {
      items = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (item.name === "node_modules" || item.name === ".git") continue;
      const full = join(current, item.name);
      const rel = relative(root, full).replace(/\\/g, "/");
      const st = await stat(full).catch(() => null);
      entries.push({
        path: rel,
        name: item.name,
        isDir: item.isDirectory(),
        sizeBytes: st?.size ?? 0,
        updatedAt: (st?.mtime ?? new Date()).toISOString(),
      });
      if (item.isDirectory()) {
        await walk(full, depth + 1);
      }
    }
  }

  await walk(dir, 0);
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.path.localeCompare(b.path));
  return entries;
}

export async function writeWorkspaceFile(params: {
  path: string;
  content: string;
  encoding?: "utf8" | "base64";
}): Promise<{ path: string; sizeBytes: number }> {
  await ensureWorkspaceRoot();
  const full = resolveWorkspacePath(params.path);
  await mkdir(dirname(full), { recursive: true });
  const buf =
    params.encoding === "base64"
      ? Buffer.from(params.content, "base64")
      : Buffer.from(params.content, "utf8");
  await writeFile(full, buf);
  const sandboxIds = getSandboxIds();
  if (sandboxIds) {
    await chown(full, sandboxIds.uid, sandboxIds.gid).catch(() => undefined);
    await chown(dirname(full), sandboxIds.uid, sandboxIds.gid).catch(() => undefined);
  }
  const rel = relative(getWorkspaceRoot(), full).replace(/\\/g, "/");
  return { path: rel, sizeBytes: buf.byteLength };
}

export async function readWorkspaceFile(relPath: string): Promise<{ path: string; buffer: Buffer; mimeType: string }> {
  await ensureWorkspaceRoot();
  const full = resolveWorkspacePath(relPath);
  const buffer = await readFile(full);
  const rel = relative(getWorkspaceRoot(), full).replace(/\\/g, "/");
  return { path: rel, buffer, mimeType: guessMime(rel) };
}

export async function deleteWorkspaceFile(relPath: string): Promise<void> {
  const root = await ensureWorkspaceRoot();
  const full = resolveWorkspacePath(relPath);
  if (full === root) throw new Error("Cannot delete workspace root.");
  await rm(full, { recursive: true, force: true });
}

export async function getWorkspaceUsageBytes(): Promise<number> {
  const root = await ensureWorkspaceRoot();
  let total = 0;
  async function walk(dir: string, depth: number) {
    if (depth > 6) return;
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = join(dir, item.name);
      if (item.isDirectory()) {
        await walk(full, depth + 1);
      } else {
        const st = await stat(full).catch(() => null);
        total += st?.size ?? 0;
      }
    }
  }
  await walk(root, 0);
  return total;
}

export async function clearWorkspace(): Promise<void> {
  const root = await ensureWorkspaceRoot();
  const items = await readdir(root).catch(() => []);
  await Promise.all(items.map((name) => rm(join(root, name), { recursive: true, force: true }).catch(() => undefined)));
}

export function guessMime(filename: string): string {
  const ext = extname(filename).toLowerCase();
  const map: Record<string, string> = {
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".json": "application/json",
    ".js": "text/javascript",
    ".ts": "text/typescript",
    ".py": "text/x-python",
    ".sh": "text/x-shellscript",
    ".html": "text/html",
    ".css": "text/css",
    ".csv": "text/csv",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
    ".mp4": "video/mp4",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
  };
  return map[ext] ?? "application/octet-stream";
}
