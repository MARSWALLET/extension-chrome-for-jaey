import { z } from "zod";
import {
  ApprovalModeSchema,
  ApprovalStatusSchema,
  BrowserToolNameSchema,
  RunStatusSchema,
} from "./tools.js";

// Extension <-> Server WebSocket protocol

export const ExtensionPairMessageSchema = z.object({
  type: z.literal("pair"),
  code: z.string().trim().min(4).max(32),
  browserName: z.string().trim().min(1).max(100),
});

export const ExtensionAuthMessageSchema = z.object({
  type: z.literal("auth"),
  deviceToken: z.string().min(16),
  browserName: z.string().trim().min(1).max(100).optional(),
});

export const ExtensionPingMessageSchema = z.object({
  type: z.literal("ping"),
  ts: z.number(),
});

export const ExtensionToolResultMessageSchema = z.object({
  type: z.literal("tool_result"),
  requestId: z.uuid(),
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.string().optional(),
  screenshotBase64: z.string().optional(),
});

export const ExtensionEventMessageSchema = z.object({
  type: z.literal("event"),
  event: z.enum(["dialog_opened", "download_started", "download_completed", "tab_closed"]),
  payload: z.record(z.string(), z.unknown()),
});

export const ExtensionToServerMessageSchema = z.discriminatedUnion("type", [
  ExtensionPairMessageSchema,
  ExtensionAuthMessageSchema,
  ExtensionPingMessageSchema,
  ExtensionToolResultMessageSchema,
  ExtensionEventMessageSchema,
]);
export type ExtensionToServerMessage = z.infer<typeof ExtensionToServerMessageSchema>;

export const ServerToExtensionMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("pair_ok"),
    browserId: z.uuid(),
    browserName: z.string(),
    deviceToken: z.string().min(16),
  }),
  z.object({
    type: z.literal("pair_error"),
    error: z.string(),
  }),
  z.object({
    type: z.literal("auth_ok"),
    browserId: z.uuid(),
    browserName: z.string(),
  }),
  z.object({
    type: z.literal("auth_error"),
    error: z.string(),
    revoked: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("pong"),
    ts: z.number(),
  }),
  z.object({
    type: z.literal("tool_call"),
    requestId: z.uuid(),
    runId: z.string().optional(),
    tool: BrowserToolNameSchema,
    args: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal("cancel_run"),
    runId: z.string(),
  }),
]);
export type ServerToExtensionMessage = z.infer<typeof ServerToExtensionMessageSchema>;

// Web <-> Server WebSocket protocol

export const WebToServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping"), ts: z.number() }),
  z.object({ type: z.literal("subscribe_chat"), chatId: z.uuid() }),
  z.object({ type: z.literal("unsubscribe_chat"), chatId: z.uuid() }),
]);
export type WebToServerMessage = z.infer<typeof WebToServerMessageSchema>;

export const ServerToWebMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pong"), ts: z.number() }),
  z.object({
    type: z.literal("browser_status"),
    browserId: z.uuid(),
    name: z.string(),
    online: z.boolean(),
    lastSeenAt: z.string().nullable(),
  }),
  z.object({
    type: z.literal("run_status"),
    chatId: z.uuid(),
    runId: z.uuid(),
    status: RunStatusSchema,
    currentStep: z.number().int(),
    maxSteps: z.number().int(),
  }),
  z.object({
    type: z.literal("chat_stream_delta"),
    chatId: z.uuid(),
    messageId: z.uuid(),
    delta: z.string(),
    done: z.boolean(),
  }),
  z.object({
    type: z.literal("step_event"),
    chatId: z.uuid(),
    runId: z.uuid(),
    stepId: z.uuid(),
    stepIndex: z.number().int(),
    toolName: z.string(),
    args: z.record(z.string(), z.unknown()),
    status: z.enum(["started", "completed", "failed", "awaiting_approval"]),
    result: z.unknown().optional(),
    error: z.string().optional(),
    screenshotDataUrl: z.string().optional(),
    approvalStatus: ApprovalStatusSchema.optional(),
    approvalReason: z.string().optional(),
  }),
  z.object({
    type: z.literal("ask_user_required"),
    chatId: z.uuid(),
    runId: z.string(),
    requestId: z.uuid(),
    question: z.string(),
    options: z.array(z.string()).optional(),
    allowCustom: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("live_view_requested"),
    chatId: z.uuid(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("approval_required"),
    chatId: z.uuid(),
    runId: z.string(),
    requestId: z.uuid(),
    stepId: z.uuid(),
    toolName: z.string(),
    args: z.record(z.string(), z.unknown()),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("image_upload_required"),
    chatId: z.uuid(),
    runId: z.string(),
    requestId: z.uuid(),
    prompt: z.string(),
    accept: z.string().optional(),
  }),
  z.object({
    type: z.literal("file_upload_required"),
    chatId: z.uuid(),
    runId: z.string(),
    requestId: z.uuid(),
    prompt: z.string(),
    accept: z.string().optional(),
  }),
  z.object({
    type: z.literal("signature_required"),
    chatId: z.uuid(),
    runId: z.string(),
    requestId: z.uuid(),
    prompt: z.string(),
  }),
  z.object({
    type: z.literal("library_file_saved"),
    fileId: z.uuid(),
    name: z.string(),
    mimeType: z.string(),
    sizeBytes: z.number().int(),
  }),
  z.object({
    type: z.literal("memory_saved"),
    chatId: z.uuid(),
    memoryId: z.uuid(),
    content: z.string(),
  }),
  z.object({
    type: z.literal("email_received"),
    emailId: z.uuid(),
    fromAddress: z.string(),
    toAddress: z.string(),
    subject: z.string(),
  }),
  z.object({
    type: z.literal("mcp_oauth_required"),
    chatId: z.uuid().optional(),
    serverId: z.uuid(),
    serverName: z.string(),
    authorizationUrl: z.string(),
  }),
  z.object({
    type: z.literal("mcp_oauth_completed"),
    chatId: z.uuid().optional(),
    serverId: z.uuid(),
    serverName: z.string(),
    toolCount: z.number().int(),
  }),
  z.object({
    type: z.literal("studio_progress"),
    chatId: z.uuid(),
    stage: z.string(),
    percent: z.number().int().min(0).max(100),
  }),
  z.object({
    type: z.literal("terminal_event"),
    jobId: z.string(),
    chatId: z.uuid().optional(),
    command: z.string(),
    cwd: z.string(),
    status: z.enum(["started", "chunk", "completed", "cancelled", "failed"]),
    stream: z.enum(["stdout", "stderr", "system"]).optional(),
    chunk: z.string().optional(),
    exitCode: z.number().int().nullable().optional(),
    durationMs: z.number().int().optional(),
  }),
  z.object({
    type: z.literal("chat_usage"),
    chatId: z.uuid(),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    estimatedCostUsd: z.number(),
  }),
  z.object({
    type: z.literal("error"),
    chatId: z.uuid().optional(),
    message: z.string(),
  }),
]);
export type ServerToWebMessage = z.infer<typeof ServerToWebMessageSchema>;

// REST DTOs

export const ChatDtoSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  browserId: z.uuid().nullable(),
  approvalMode: ApprovalModeSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ChatDto = z.infer<typeof ChatDtoSchema>;

export const MemoryDtoSchema = z.object({
  id: z.uuid(),
  content: z.string(),
  source: z.enum(["user", "agent"]),
  chatId: z.uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryDto = z.infer<typeof MemoryDtoSchema>;

export const MdFileDtoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  content: z.string(),
  inLibrary: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MdFileDto = z.infer<typeof MdFileDtoSchema>;

export const LibraryFileDtoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int(),
  source: z.enum(["user", "agent"]),
  extractedText: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LibraryFileDto = z.infer<typeof LibraryFileDtoSchema>;

export const MailSettingsDtoSchema = z.object({
  smtpHost: z.string(),
  smtpPort: z.number().int(),
  smtpSecure: z.boolean(),
  smtpUser: z.string(),
  smtpPasswordSet: z.boolean(),
  imapHost: z.string(),
  imapPort: z.number().int(),
  imapSecure: z.boolean(),
  imapUser: z.string(),
  imapPasswordSet: z.boolean(),
  fromName: z.string(),
  fromEmail: z.string(),
  smtpConfigured: z.boolean(),
  imapConfigured: z.boolean(),
  postalConfigured: z.boolean(),
  canSend: z.boolean(),
});
export type MailSettingsDto = z.infer<typeof MailSettingsDtoSchema>;

export const McpTransportSchema = z.enum(["auto", "streamable_http", "sse"]);
export type McpTransport = z.infer<typeof McpTransportSchema>;

export const McpToolInfoSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});
export type McpToolInfo = z.infer<typeof McpToolInfoSchema>;

export const McpServerDtoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  url: z.string(),
  transport: McpTransportSchema,
  hasHeaders: z.boolean(),
  headerKeys: z.array(z.string()),
  enabled: z.boolean(),
  tools: z.array(McpToolInfoSchema),
  lastError: z.string().nullable(),
  lastConnectedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type McpServerDto = z.infer<typeof McpServerDtoSchema>;

export const McpApiKeyDtoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  keyPrefix: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type McpApiKeyDto = z.infer<typeof McpApiKeyDtoSchema>;

export const EmailDtoSchema = z.object({
  id: z.uuid(),
  direction: z.enum(["inbound", "outbound"]),
  fromAddress: z.string(),
  toAddress: z.string(),
  subject: z.string(),
  plainBody: z.string(),
  htmlBody: z.string().nullable(),
  messageId: z.string().nullable(),
  createdAt: z.string(),
});
export type EmailDto = z.infer<typeof EmailDtoSchema>;

export const ScheduledTaskDtoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  prompt: z.string(),
  browserId: z.uuid().nullable(),
  browserMode: z.enum(["single", "all"]),
  intervalMinutes: z.number().int(),
  enabled: z.boolean(),
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string(),
  lastChatId: z.uuid().nullable(),
  lastStatus: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ScheduledTaskDto = z.infer<typeof ScheduledTaskDtoSchema>;
