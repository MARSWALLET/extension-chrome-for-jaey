import { z } from "zod";

export const ApprovalModeSchema = z.enum(["ask_first", "auto"]);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const RunStatusSchema = z.enum([
  "running",
  "paused",
  "awaiting_approval",
  "awaiting_user",
  "completed",
  "stopped",
  "failed",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const ApprovalStatusSchema = z.enum([
  "none",
  "pending",
  "approved",
  "rejected",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const BrowserToolNameSchema = z.enum([
  "list_tabs",
  "open_tab",
  "switch_tab",
  "close_tab",
  "navigate",
  "read_page",
  "screenshot",
  "click",
  "type_text",
  "press_key",
  "select_option",
  "scroll",
  "wait_for",
  "upload_file",
  "draw_signature",
]);
export type BrowserToolName = z.infer<typeof BrowserToolNameSchema>;

export const ServerToolNameSchema = z.enum([
  "ask_user",
  "save_memory",
  "list_memories",
  "search_memories",
  "update_memory",
  "delete_memory",
  "finish",
  "list_emails",
  "read_email",
  "send_email",
  "delete_email",
  "create_email_watcher",
  "list_email_watchers",
  "update_email_watcher",
  "delete_email_watcher",
  "schedule_task",
  "list_schedules",
  "update_schedule",
  "delete_schedule",
  "request_file",
  "request_signature",
  "list_files",
  "read_file",
  "download_url",
  "rename_file",
  "delete_file",
  "create_pdf",
  "edit_pdf",
  "zip_files",
  "unzip_file",
  "compress_image",
  "compress_pdf",
  "scan_qr",
  "generate_qr",
  "add_authenticator",
  "list_authenticators",
  "get_authenticator_code",
  "export_authenticator_qr",
  "delete_authenticator",
  "open_live_view",
  "read_reference_doc",
  "create_spreadsheet",
  "fetch_url",
  "send_notification",
  "list_vault_items",
  "fill_vault_secret",
  "studio_add_card",
  "studio_capture_scene",
  "studio_list_scenes",
  "studio_render_video",
  "load_tools",
  "list_mcp_servers",
  "add_mcp_server",
  "sync_mcp_server",
  "remove_mcp_server",
  "list_mcp_resources",
  "read_mcp_resource",
]);
export type ServerToolName = z.infer<typeof ServerToolNameSchema>;

export const AgentToolNameSchema = z.union([
  BrowserToolNameSchema,
  ServerToolNameSchema,
]);
export type AgentToolName = z.infer<typeof AgentToolNameSchema>;

export const ToolInputs = {
  list_tabs: z.object({}),
  open_tab: z.object({
    url: z.string().min(1).optional(),
    useAgentGroup: z.boolean().default(true),
  }),
  switch_tab: z.object({
    tabId: z.number().int().positive(),
  }),
  close_tab: z.object({
    tabId: z.number().int().positive(),
  }),
  navigate: z.object({
    url: z.string().min(1),
    tabId: z.number().int().positive().optional(),
    useCurrentTab: z.boolean().default(false),
  }),
  read_page: z.object({
    tabId: z.number().int().positive().optional(),
    includeIframes: z.boolean().default(true),
    detail: z.enum(["compact", "full"]).default("compact"),
  }),
  screenshot: z.object({
    tabId: z.number().int().positive().optional(),
    fullPage: z.boolean().default(false),
  }),
  click: z.object({
    ref: z.string().min(1),
    tabId: z.number().int().positive().optional(),
    button: z.enum(["left", "right"]).default("left"),
    doubleClick: z.boolean().default(false),
    requiresApproval: z.boolean().optional(),
    approvalReason: z.string().optional(),
  }),
  type_text: z.object({
    ref: z.string().min(1),
    text: z.string(),
    tabId: z.number().int().positive().optional(),
    clearFirst: z.boolean().default(true),
    submit: z.boolean().default(false),
    requiresApproval: z.boolean().optional(),
    approvalReason: z.string().optional(),
  }),
  press_key: z.object({
    key: z.string().min(1),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).default([]),
    tabId: z.number().int().positive().optional(),
    requiresApproval: z.boolean().optional(),
    approvalReason: z.string().optional(),
  }),
  select_option: z.object({
    ref: z.string().min(1),
    value: z.string().min(1),
    tabId: z.number().int().positive().optional(),
  }),
  scroll: z.object({
    direction: z.enum(["up", "down", "left", "right"]),
    amount: z.number().int().min(50).max(5000).default(500),
    ref: z.string().optional(),
    tabId: z.number().int().positive().optional(),
  }),
  wait_for: z.object({
    ms: z.number().int().min(100).max(30000).optional(),
    text: z.string().min(1).optional(),
    tabId: z.number().int().positive().optional(),
  }),
  upload_file: z.object({
    ref: z.string().min(1),
    fileName: z.string().min(1),
    mimeType: z.string().min(1),
    dataBase64: z.string().min(1),
    tabId: z.number().int().positive().optional(),
  }),
  ask_user: z.object({
    question: z.string().min(1),
  }),
  save_memory: z.object({
    content: z.string().min(1).max(2000),
  }),
  list_memories: z.object({}),
  delete_memory: z.object({
    id: z.string().uuid().optional(),
    match: z.string().min(1).max(200).optional(),
    deleteAll: z.boolean().optional(),
  }),
  finish: z.object({
    summary: z.string().min(1),
  }),
  request_file: z.object({
    prompt: z.string().min(1),
    accept: z.string().min(1).optional(),
  }),
  list_files: z.object({}),
  read_file: z.object({
    id: z.string().uuid(),
    query: z.string().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(500).max(12000).optional(),
  }),
  create_pdf: z.object({
    name: z.string().min(1).max(160),
    title: z.string().min(1).max(200),
    paragraphs: z.array(z.string().min(1)).min(1).max(80),
  }),
  edit_pdf: z.object({
    id: z.string().uuid(),
    action: z.enum([
      "append_page",
      "stamp_text",
      "stamp_image",
      "merge",
      "extract_pages",
      "remove_pages",
      "rotate_pages",
      "fill_form",
    ]),
    outputName: z.string().min(1).max(160).optional(),
    paragraphs: z.array(z.string().min(1)).max(80).optional(),
    text: z.string().min(1).max(500).optional(),
    imageFileId: z.string().uuid().optional(),
    caption: z.string().max(160).optional(),
    width: z.number().min(20).max(550).optional(),
    height: z.number().min(10).max(550).optional(),
    page: z.number().int().optional(),
    pages: z.array(z.number().int().min(0)).max(200).optional(),
    angle: z.number().int().optional(),
    fields: z.record(z.string(), z.string()).optional(),
    flatten: z.boolean().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    fontSize: z.number().int().min(8).max(48).optional(),
    mergeIds: z.array(z.string().uuid()).max(10).optional(),
  }),
  list_mcp_servers: z.object({}),
  add_mcp_server: z.object({
    name: z.string().min(1).max(80),
    url: z.string().url(),
    transport: z.enum(["auto", "streamable_http", "sse"]).optional(),
    bearerToken: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  sync_mcp_server: z.object({
    id: z.string().uuid().optional(),
    name: z.string().min(1).max(80).optional(),
  }),
  remove_mcp_server: z.object({
    id: z.string().uuid().optional(),
    name: z.string().min(1).max(80).optional(),
  }),
} as const;

export const PageElementSchema = z.object({
  ref: z.string(),
  tag: z.string(),
  role: z.string().optional(),
  type: z.string().optional(),
  text: z.string(),
  label: z.string().optional(),
  placeholder: z.string().optional(),
  value: z.string().optional(),
  href: z.string().optional(),
  disabled: z.boolean().optional(),
  isSensitive: z.boolean().optional(),
  framePath: z.array(z.number().int()).optional(),
  rect: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  }),
});
export type PageElement = z.infer<typeof PageElementSchema>;

export const ReadPageResultSchema = z.object({
  tabId: z.number().int(),
  url: z.string(),
  title: z.string(),
  textContent: z.string(),
  elements: z.array(PageElementSchema),
});
export type ReadPageResult = z.infer<typeof ReadPageResultSchema>;
