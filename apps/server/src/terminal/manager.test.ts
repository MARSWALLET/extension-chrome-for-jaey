import { describe, expect, it } from "vitest";
import {
  buildSandboxedEnv,
  deleteWorkspaceFile,
  listWorkspaceFiles,
  readWorkspaceFile,
  resolveWorkspacePath,
  runTerminalCommand,
  writeWorkspaceFile,
} from "./manager.js";

describe("Workspace Terminal manager", () => {
  it("blocks path traversal outside workspace root", () => {
    expect(() => resolveWorkspacePath("../../etc/passwd")).toThrow(/escapes/i);
  });

  it("strips all server secrets from sandboxed terminal env and blocks /app access", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-test-secret-should-not-leak";
    process.env.DATABASE_URL = "postgres://secret@db/app";
    const env = buildSandboxedEnv("/tmp/ws", 512);
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.WORKSPACE_DIR).toBe("/tmp/ws");

    await expect(runTerminalCommand({ command: "cat /app/apps/server/dist/index.js" })).rejects.toThrow(/blocked/i);
  });

  it("writes, lists, reads, runs, and cleans up a workspace file", async () => {
    const rel = "test-smoke/hello.mjs";
    await writeWorkspaceFile({ path: rel, content: 'console.log("hello-terminal-42");\n' });

    const files = await listWorkspaceFiles("test-smoke");
    expect(files.some((f) => f.path === rel)).toBe(true);

    const read = await readWorkspaceFile(rel);
    expect(read.buffer.toString("utf8")).toContain("hello-terminal-42");

    const job = await runTerminalCommand({ command: `node ${rel}`, timeoutSec: 15 });
    expect(job.status).toBe("completed");
    expect(job.exitCode).toBe(0);
    expect(job.output).toContain("hello-terminal-42");

    await deleteWorkspaceFile("test-smoke");
  });
});
