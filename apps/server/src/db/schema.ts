import {
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array | string }>({
  dataType() {
    return "bytea";
  },
  toDriver(value: Buffer): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
  fromDriver(value: Buffer | Uint8Array | string): Buffer {
    if (Buffer.isBuffer(value)) return value;
    if (typeof value === "string") {
      return value.startsWith("\\x") ? Buffer.from(value.slice(2), "hex") : Buffer.from(value, "utf8");
    }
    return Buffer.from(value);
  },
});

export const approvalModeEnum = pgEnum("approval_mode", ["ask_first", "auto"]);
export const messageRoleEnum = pgEnum("message_role", ["user", "assistant"]);
export const runStatusEnum = pgEnum("run_status", [
  "running",
  "paused",
  "awaiting_approval",
  "awaiting_user",
  "completed",
  "stopped",
  "failed",
]);
export const approvalStatusEnum = pgEnum("approval_status", [
  "none",
  "pending",
  "approved",
  "rejected",
]);
export const memorySourceEnum = pgEnum("memory_source", ["user", "agent"]);
export const emailDirectionEnum = pgEnum("email_direction", ["inbound", "outbound"]);
export const libraryFileSourceEnum = pgEnum("library_file_source", ["user", "agent"]);

export const browsers = pgTable("browsers", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  enabled: boolean("enabled").default(true).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const pairingCodes = pgTable("pairing_codes", {
  id: uuid("id").defaultRandom().primaryKey(),
  codeHash: text("code_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const chats = pgTable("chats", {
  id: uuid("id").defaultRandom().primaryKey(),
  title: text("title").notNull(),
  browserId: uuid("browser_id").references(() => browsers.id, { onDelete: "set null" }),
  approvalMode: approvalModeEnum("approval_mode").default("ask_first").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    role: messageRoleEnum("role").notNull(),
    content: text("content").notNull(),
    inputTokens: integer("input_tokens").default(0).notNull(),
    outputTokens: integer("output_tokens").default(0).notNull(),
    estimatedCostUsd: doublePrecision("estimated_cost_usd").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("messages_chat_created_idx").on(table.chatId, table.createdAt)],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    browserId: uuid("browser_id")
      .notNull()
      .references(() => browsers.id, { onDelete: "cascade" }),
    status: runStatusEnum("status").default("running").notNull(),
    maxSteps: integer("max_steps").default(25).notNull(),
    currentStep: integer("current_step").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [index("agent_runs_chat_created_idx").on(table.chatId, table.createdAt)],
);

export const actionSteps = pgTable(
  "action_steps",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    stepIndex: integer("step_index").notNull(),
    toolName: text("tool_name").notNull(),
    argsJson: jsonb("args_json").$type<Record<string, unknown>>().notNull(),
    resultJson: jsonb("result_json").$type<unknown>(),
    screenshotDataUrl: text("screenshot_data_url"),
    requiresApproval: boolean("requires_approval").default(false).notNull(),
    approvalStatus: approvalStatusEnum("approval_status").default("none").notNull(),
    approvalReason: text("approval_reason"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("action_steps_run_created_idx").on(table.runId, table.createdAt)],
);

export const memories = pgTable("memories", {
  id: uuid("id").defaultRandom().primaryKey(),
  content: text("content").notNull(),
  source: memorySourceEnum("source").default("user").notNull(),
  chatId: uuid("chat_id").references(() => chats.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const mdFiles = pgTable("md_files", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  content: text("content").notNull(),
  inLibrary: boolean("in_library").default(false).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const chatAttachments = pgTable("chat_attachments", {
  id: uuid("id").defaultRandom().primaryKey(),
  chatId: uuid("chat_id")
    .notNull()
    .references(() => chats.id, { onDelete: "cascade" }),
  mdFileId: uuid("md_file_id")
    .notNull()
    .references(() => mdFiles.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const emails = pgTable("emails", {
  id: uuid("id").defaultRandom().primaryKey(),
  direction: emailDirectionEnum("direction").notNull(),
  fromAddress: text("from_address").notNull(),
  toAddress: text("to_address").notNull(),
  subject: text("subject").default("").notNull(),
  plainBody: text("plain_body").default("").notNull(),
  htmlBody: text("html_body"),
  messageId: text("message_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const libraryFiles = pgTable("library_files", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  content: bytea("content").notNull(),
  extractedText: text("extracted_text"),
  source: libraryFileSourceEnum("source").default("user").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const mailSettings = pgTable("mail_settings", {
  id: uuid("id").defaultRandom().primaryKey(),
  smtpHost: text("smtp_host").default("").notNull(),
  smtpPort: integer("smtp_port").default(587).notNull(),
  smtpSecure: boolean("smtp_secure").default(false).notNull(),
  smtpUser: text("smtp_user").default("").notNull(),
  smtpPassEncrypted: text("smtp_pass_encrypted").default("").notNull(),
  imapHost: text("imap_host").default("").notNull(),
  imapPort: integer("imap_port").default(993).notNull(),
  imapSecure: boolean("imap_secure").default(true).notNull(),
  imapUser: text("imap_user").default("").notNull(),
  imapPassEncrypted: text("imap_pass_encrypted").default("").notNull(),
  fromName: text("from_name").default("").notNull(),
  fromEmail: text("from_email").default("").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export interface CachedMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export const mcpServers = pgTable("mcp_servers", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  transport: text("transport").default("auto").notNull(),
  headersEncrypted: text("headers_encrypted").default("").notNull(),
  enabled: boolean("enabled").default(true).notNull(),
  cachedToolsJson: jsonb("cached_tools_json").$type<CachedMcpTool[]>().default([]).notNull(),
  lastError: text("last_error"),
  lastConnectedAt: timestamp("last_connected_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const mcpApiKeys = pgTable("mcp_api_keys", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  keyPrefix: text("key_prefix").notNull(),
  keyHash: text("key_hash").notNull().unique(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const scheduledTasks = pgTable("scheduled_tasks", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  prompt: text("prompt").notNull(),
  browserId: uuid("browser_id").references(() => browsers.id, { onDelete: "set null" }),
  browserMode: text("browser_mode").default("all").notNull(),
  intervalMinutes: integer("interval_minutes").default(60).notNull(),
  runOnce: boolean("run_once").default(false).notNull(),
  enabled: boolean("enabled").default(true).notNull(),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }).defaultNow().notNull(),
  lastChatId: uuid("last_chat_id").references(() => chats.id, { onDelete: "set null" }),
  lastStatus: text("last_status"),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const emailWatchers = pgTable("email_watchers", {
  id: uuid("id").defaultRandom().primaryKey(),
  chatId: uuid("chat_id")
    .notNull()
    .references(() => chats.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  fromFilter: text("from_filter").default("").notNull(),
  subjectFilter: text("subject_filter").default("").notNull(),
  toFilter: text("to_filter").default("").notNull(),
  instructions: text("instructions").notNull(),
  enabled: boolean("enabled").default(true).notNull(),
  maxTriggers: integer("max_triggers"),
  triggerCount: integer("trigger_count").default(0).notNull(),
  lastTriggeredAt: timestamp("last_triggered_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const totpAccounts = pgTable("totp_accounts", {
  id: uuid("id").defaultRandom().primaryKey(),
  label: text("label").notNull(),
  issuer: text("issuer").default("").notNull(),
  accountName: text("account_name").default("").notNull(),
  secretEncrypted: text("secret_encrypted").notNull(),
  digits: integer("digits").default(6).notNull(),
  period: integer("period").default(30).notNull(),
  algorithm: text("algorithm").default("SHA1").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const notificationSettings = pgTable("notification_settings", {
  id: uuid("id").defaultRandom().primaryKey(),
  enabled: boolean("enabled").default(false).notNull(),
  telegramBotTokenEncrypted: text("telegram_bot_token_encrypted").default("").notNull(),
  telegramChatId: text("telegram_chat_id").default("").notNull(),
  webhookUrl: text("webhook_url").default("").notNull(),
  notifyOnWatcher: boolean("notify_on_watcher").default(true).notNull(),
  notifyOnSchedule: boolean("notify_on_schedule").default(true).notNull(),
  notifyOnAskUser: boolean("notify_on_ask_user").default(true).notNull(),
  twoWayTelegramEnabled: boolean("two_way_telegram_enabled").default(false).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const vaultSecrets = pgTable("vault_secrets", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  category: text("category").default("login").notNull(),
  siteUrl: text("site_url").default("").notNull(),
  username: text("username").default("").notNull(),
  secretEncrypted: text("secret_encrypted").notNull(),
  notes: text("notes").default("").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const quickWorkflows = pgTable("quick_workflows", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  prompt: text("prompt").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const studioSettings = pgTable("studio_settings", {
  id: uuid("id").defaultRandom().primaryKey(),
  voiceoverEnabled: boolean("voiceover_enabled").default(false).notNull(),
  ttsProvider: text("tts_provider").default("free").notNull(),
  elevenlabsApiKeyEncrypted: text("elevenlabs_api_key_encrypted").default("").notNull(),
  elevenlabsVoiceId: text("elevenlabs_voice_id").default("21m00Tcm4TlvDq8ikWAM").notNull(),
  freeVoice: text("free_voice").default("en-US-AriaNeural").notNull(),
  defaultAspectRatio: text("default_aspect_ratio").default("16:9").notNull(),
  defaultTheme: text("default_theme").default("dark").notNull(),
  musicPreset: text("music_preset").default("off").notNull(),
  brandName: text("brand_name").default("").notNull(),
  brandHandle: text("brand_handle").default("").notNull(),
  brandLogoFileId: text("brand_logo_file_id").default("").notNull(),
  maxDownloadMb: integer("max_download_mb").default(100).notNull(),
  maxWorkspaceMb: integer("max_workspace_mb").default(512).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
