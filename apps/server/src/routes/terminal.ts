import type { FastifyInstance } from "fastify";
import { basename } from "node:path";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { saveLibraryFile, toLibraryFileDto } from "../files/library.js";
import { getStudioSettingsRow, resolveStudioSettings } from "../studio/tts.js";
import {
  cancelTerminalJob,
  clearWorkspace,
  deleteWorkspaceFile,
  getWorkspaceRoot,
  getWorkspaceUsageBytes,
  listTerminalJobs,
  listWorkspaceFiles,
  readWorkspaceFile,
  runTerminalCommand,
  writeWorkspaceFile,
} from "../terminal/manager.js";
import type { WsHub } from "../ws/hub.js";
import { requireAuth } from "./auth.js";

const RunBodySchema = z.object({
  command: z.string().trim().min(1).max(4000),
  cwd: z.string().trim().max(300).optional(),
  timeoutSec: z.number().int().min(5).max(600).optional(),
});

const WriteFileBodySchema = z.object({
  path: z.string().trim().min(1).max(300),
  content: z.string().max(5_000_000),
  encoding: z.enum(["utf8", "base64"]).default("utf8"),
});

const ExportLibraryBodySchema = z.object({
  path: z.string().trim().min(1).max(300),
  name: z.string().trim().min(1).max(180).optional(),
});

const UpdateLimitsBodySchema = z.object({
  maxDownloadMb: z.number().int().min(5).max(5120).optional(),
  maxWorkspaceMb: z.number().int().min(50).max(10240).optional(),
});

export function registerTerminalRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
  hub: WsHub,
) {
  app.get("/api/terminal/jobs", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    return reply.send({
      workspaceRoot: getWorkspaceRoot(),
      jobs: listTerminalJobs(),
    });
  });

  app.post("/api/terminal/run", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = RunBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid command" });

    const studioCfg = await resolveStudioSettings(db, config);
    // Start command asynchronously so UI gets immediate response and streams via WS
    const promise = runTerminalCommand({
      command: parsed.data.command,
      cwdRel: parsed.data.cwd,
      timeoutSec: parsed.data.timeoutSec,
      maxWorkspaceMb: studioCfg.maxWorkspaceMb,
      hub,
    });
    // Wait briefly so fast commands return their result immediately, while slow ones stream live
    const quick = await Promise.race([
      promise.then((job) => ({ done: true as const, job })),
      new Promise<{ done: false }>((r) => setTimeout(() => r({ done: false }), 250)),
    ]);
    if (quick.done) {
      return reply.send({ ok: true, job: quick.job });
    }
    const latest = listTerminalJobs()[0] ?? null;
    return reply.send({ ok: true, running: true, job: latest });
  });

  app.post("/api/terminal/jobs/:id/cancel", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const id = String((request.params as { id?: string }).id ?? "").trim();
    if (!id) return reply.code(400).send({ error: "Missing job ID" });
    const res = cancelTerminalJob(id, hub);
    if (!res.ok) return reply.code(400).send({ error: res.error ?? "Cannot cancel job" });
    return reply.send({ ok: true, cancelled: true });
  });

  app.get("/api/terminal/files", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const subDir = String((request.query as { dir?: string }).dir ?? "").trim();
    try {
      const files = await listWorkspaceFiles(subDir);
      return reply.send({ workspaceRoot: getWorkspaceRoot(), files });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "Failed to list files" });
    }
  });

  app.get("/api/terminal/files/content", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const relPath = String((request.query as { path?: string }).path ?? "").trim();
    if (!relPath) return reply.code(400).send({ error: "Missing file path" });
    try {
      const { buffer, mimeType, path } = await readWorkspaceFile(relPath);
      const download = (request.query as { download?: string }).download === "1";
      reply.header("Content-Type", mimeType);
      if (download) {
        reply.header("Content-Disposition", `attachment; filename="${basename(path)}"`);
      }
      return reply.send(buffer);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : "File not found" });
    }
  });

  app.post("/api/terminal/files", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = WriteFileBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid file payload" });
    try {
      const saved = await writeWorkspaceFile(parsed.data);
      return reply.send({ ok: true, file: saved });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "Failed to save file" });
    }
  });

  app.post("/api/terminal/files/save-to-library", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = ExportLibraryBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid export payload" });
    try {
      const { buffer, mimeType, path } = await readWorkspaceFile(parsed.data.path);
      const saved = await saveLibraryFile({
        db,
        name: parsed.data.name || basename(path),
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
      return reply.send({ ok: true, file: toLibraryFileDto(saved, false) });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "Failed to export file" });
    }
  });

  app.delete("/api/terminal/files", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const relPath = String((request.query as { path?: string }).path ?? "").trim();
    if (!relPath) return reply.code(400).send({ error: "Missing file path" });
    try {
      await deleteWorkspaceFile(relPath);
      return reply.send({ ok: true, deleted: true });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "Failed to delete file" });
    }
  });

  app.get("/api/terminal/limits", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const [studioCfg, usedBytes] = await Promise.all([
      resolveStudioSettings(db, config),
      getWorkspaceUsageBytes(),
    ]);
    return reply.send({
      maxDownloadMb: studioCfg.maxDownloadMb,
      maxWorkspaceMb: studioCfg.maxWorkspaceMb,
      workspaceUsedBytes: usedBytes,
    });
  });

  app.put("/api/terminal/limits", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = UpdateLimitsBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid download/workspace limits" });

    const existing = await getStudioSettingsRow(db);
    const nextDl = parsed.data.maxDownloadMb ?? existing?.maxDownloadMb ?? 100;
    const nextWs = parsed.data.maxWorkspaceMb ?? existing?.maxWorkspaceMb ?? 512;

    if (existing) {
      await db
        .update(schema.studioSettings)
        .set({ maxDownloadMb: nextDl, maxWorkspaceMb: nextWs, updatedAt: new Date() })
        .where(eq(schema.studioSettings.id, existing.id));
    } else {
      await db.insert(schema.studioSettings).values({ maxDownloadMb: nextDl, maxWorkspaceMb: nextWs });
    }
    const usedBytes = await getWorkspaceUsageBytes();
    return reply.send({ ok: true, maxDownloadMb: nextDl, maxWorkspaceMb: nextWs, workspaceUsedBytes: usedBytes });
  });

  app.post("/api/terminal/clear", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    await clearWorkspace();
    return reply.send({ ok: true, workspaceUsedBytes: 0 });
  });
}
