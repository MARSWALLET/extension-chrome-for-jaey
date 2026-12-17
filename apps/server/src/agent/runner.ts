import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { and, asc, desc, eq, ilike, inArray } from "drizzle-orm";
import { BrowserToolNameSchema, type BrowserToolName } from "@agent/shared";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import type { UploadedImagePayload, WsHub } from "../ws/hub.js";
import { decodeBase64Payload, getLibraryFile, saveLibraryFile, toLibraryFileDto } from "../files/library.js";
import { decryptSecret, encryptSecret } from "../crypto/secret.js";
import {
  buildOtpAuthUri,
  generateTotpCode,
  normalizeBase32Secret,
  parseOtpAuthUri,
  type TotpAlgorithm,
} from "../auth/totp.js";
import { generateQrPngBuffer, scanQrFromImageBuffer } from "../files/qr.js";
import { createSpreadsheetBuffer, fetchWebPageText } from "../files/office.js";
import { sendUserNotification } from "../notifications/send.js";
import {
  MAX_STUDIO_SCENES,
  ensureMp4Name,
  renderStudioVideo,
  type NormalizedRect,
  type StudioAspectRatio,
  type StudioScene,
  type StudioTheme,
  type StudioTransition,
  STUDIO_TRANSITIONS,
} from "../studio/render.js";
import { resolveStudioSettings } from "../studio/tts.js";
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  runTerminalCommand,
  writeWorkspaceFile,
} from "../terminal/manager.js";
import {
  compressImageBuffer,
  compressPdfBuffer,
  createZipBuffer,
  ensureZipName,
  extractZipBuffer,
} from "../files/archive.js";
import {
  appendPdfPage,
  createPdfBuffer,
  ensurePdfName,
  extractPdfPages,
  fillPdfForm,
  getPdfPageCount,
  listPdfFormFields,
  mergePdfBuffers,
  removePdfPages,
  rotatePdfPages,
  stampPdfImage,
  stampPdfText,
  type CreatePdfOptions,
} from "../files/pdf.js";
import { sendOutboundEmail } from "../mail/send.js";
import { getMailSettingsRow, toMailSettingsDto } from "../mail/settings.js";
import {
  buildMcpFunctionName,
  callMcpTool,
  discoverMcpTools,
  encryptMcpHeaders,
  listMcpResources,
  readMcpResource,
  toMcpServerDto,
  type McpBinaryAsset,
  type McpServerRow,
} from "../mcp/client.js";
import { isAuthChallengeError, startRemoteMcpOAuth } from "../mcp/client-oauth.js";
import {
  attachBrowserContextToResult,
  resolveBrowserTarget,
  type OnlineBrowserInfo,
} from "./browser-target.js";
import {
  compactOldLargeToolOutputs,
  compactSupersededReadPages,
  estimateDeepSeekCostUsd,
  extractFileExcerpt,
  formatReadPageForModel,
  trimChatHistory,
  truncateJsonOutput,
} from "./token-opt.js";

interface ToolCallObject {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

interface ChatCompletionMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ToolCallObject[];
}

interface DeepSeekStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: "function";
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

const APPROVAL_REQUIRED_TOOLS = new Set([
  "click",
  "type_text",
  "press_key",
  "select_option",
  "upload_file",
  "draw_signature",
  "send_email",
  "delete_file",
  "delete_email",
  "delete_memory",
  "delete_authenticator",
  "fill_vault_secret",
]);

function buildToolDefinitions(options: {
  hasBrowserTools: boolean;
  multiBrowser: boolean;
  canSendEmail: boolean;
  hasLazyRefDocs?: boolean;
}) {
  const { hasBrowserTools, multiBrowser, canSendEmail, hasLazyRefDocs = false } = options;
  const browserIdProp = multiBrowser
    ? {
        browserId: {
          type: "string",
          description:
            "Target browser ID (UUID) or exact browser name from the online browsers list. Required when 2 or more browsers are online (except list_tabs, which lists all browsers if omitted).",
        },
      }
    : {};

  const drawSignatureTool = hasBrowserTools
    ? [
        {
          type: "function",
          function: {
            name: "draw_signature",
            description:
              "Draw the user's saved handwritten signature onto a webpage <canvas> signature pad using real mouse strokes. Pass the canvas ref from read_page and a signature libraryFileId (from list_files or request_signature).",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                ref: { type: "string", description: "Signature canvas (or container) ref from read_page" },
                libraryFileId: {
                  type: "string",
                  description: "Saved signature library file UUID (from list_files or request_signature)",
                },
                tabId: { type: "integer", description: "Optional tab ID" },
                requiresApproval: { type: "boolean" },
                approvalReason: { type: "string" },
              },
              required: ["ref", "libraryFileId"],
              additionalProperties: false,
            },
          },
        },
      ]
    : [];

  const browserTools = hasBrowserTools
    ? [
        {
          type: "function",
          function: {
            name: "list_tabs",
            description: "List all open tabs in the Chrome browser (id, title, url, active).",
            parameters: {
              type: "object",
              properties: { ...browserIdProp },
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "open_tab",
            description: "Open a new Chrome tab, optionally navigating to a URL and waiting for load.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                url: { type: "string", description: "URL to open (e.g. https://example.com)" },
              },
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "switch_tab",
            description: "Focus and activate an existing tab by its tabId.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                tabId: { type: "integer", description: "Chrome tab ID from list_tabs" },
              },
              required: ["tabId"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "close_tab",
            description: "Close an open Chrome tab by its tabId.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                tabId: { type: "integer", description: "Chrome tab ID to close" },
              },
              required: ["tabId"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "navigate",
            description: "Navigate the active tab (or specified tabId) to a URL and wait for load.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                url: { type: "string", description: "Destination URL" },
                tabId: { type: "integer", description: "Optional tab ID" },
              },
              required: ["url"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "read_page",
            description:
              "Read page title, URL, visible text, and interactive elements (ref IDs like e1, e2). Defaults to compact text to save tokens; pass detail:'full' for complete JSON + coordinates.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                tabId: { type: "integer", description: "Optional tab ID (defaults to active tab)" },
                includeIframes: { type: "boolean", description: "Include accessible iframes (default true)" },
                detail: {
                  type: "string",
                  enum: ["compact", "full"],
                  description: "compact (default, token-efficient) or full (complete JSON with rect coordinates)",
                },
              },
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "screenshot",
            description: "Capture a PNG screenshot of the visible tab.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                tabId: { type: "integer", description: "Optional tab ID" },
              },
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "click",
            description: "Click an interactive element on the page using its ref from read_page (e.g. e3).",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                ref: { type: "string", description: "Element ref from read_page (e.g. e1)" },
                tabId: { type: "integer", description: "Optional tab ID" },
                button: { type: "string", enum: ["left", "right"], description: "Mouse button (default left)" },
                doubleClick: { type: "boolean", description: "Whether to double-click" },
                requiresApproval: { type: "boolean", description: "Set true before irreversible actions like submit/purchase/delete" },
                approvalReason: { type: "string", description: "Short reason shown to the user if approval is requested" },
              },
              required: ["ref"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "type_text",
            description: "Type text into an input, textarea, or contenteditable element using its ref from read_page.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                ref: { type: "string", description: "Element ref from read_page" },
                text: { type: "string", description: "Text to type" },
                clearFirst: { type: "boolean", description: "Clear existing value first (default true)" },
                submit: { type: "boolean", description: "Press Enter / submit form after typing" },
                tabId: { type: "integer", description: "Optional tab ID" },
                requiresApproval: { type: "boolean" },
                approvalReason: { type: "string" },
              },
              required: ["ref", "text"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "press_key",
            description: "Send a keyboard key press (e.g. Enter, Escape, Tab, ArrowDown) to the page.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                key: { type: "string", description: "Key name (e.g. Enter, Escape, Tab)" },
                modifiers: {
                  type: "array",
                  items: { type: "string", enum: ["Alt", "Control", "Meta", "Shift"] },
                  description: "Optional modifier keys",
                },
                tabId: { type: "integer", description: "Optional tab ID" },
              },
              required: ["key"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "select_option",
            description: "Select an option in a <select> dropdown element by value or label.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                ref: { type: "string", description: "Element ref from read_page" },
                value: { type: "string", description: "Option value or visible text" },
                tabId: { type: "integer", description: "Optional tab ID" },
              },
              required: ["ref", "value"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "scroll",
            description: "Scroll the page (or a specific element by ref) up, down, left, or right.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                direction: { type: "string", enum: ["up", "down", "left", "right"] },
                amount: { type: "integer", description: "Pixels to scroll (default 500)" },
                ref: { type: "string", description: "Optional scrollable container ref" },
                tabId: { type: "integer", description: "Optional tab ID" },
              },
              required: ["direction"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "wait_for",
            description: "Wait a number of milliseconds, or wait until specific text appears on the page.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                ms: { type: "integer", description: "Milliseconds to wait or timeout (default 1500, or 10000 when waiting for text)" },
                text: { type: "string", description: "Optional text to wait for on the page" },
                tabId: { type: "integer", description: "Optional tab ID" },
              },
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "request_image",
            description:
              "Ask the user to optionally upload an image when a form or task needs one. The user may upload an image (returning an imageId) or click Skip (not required). If skipped, continue without uploading an image.",
            parameters: {
              type: "object",
              properties: {
                prompt: {
                  type: "string",
                  description: "Short message telling the user what image is needed (e.g. 'Upload a cover image (optional)').",
                },
                accept: {
                  type: "string",
                  description: "Accepted MIME types (default 'image/*').",
                },
              },
              required: ["prompt"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "upload_file",
            description:
              "Upload an image (imageId) OR a saved library file / PDF (libraryFileId) into a webpage <input type='file'> element ref from read_page.",
            parameters: {
              type: "object",
              properties: {
                ...browserIdProp,
                ref: { type: "string", description: "File input element ref from read_page" },
                imageId: { type: "string", description: "Image ID (e.g. img_1) provided by the user or returned by request_image" },
                libraryFileId: { type: "string", description: "Saved library file UUID (PDF, doc, etc.) from list_files, request_file, create_pdf, or edit_pdf" },
                tabId: { type: "integer", description: "Optional tab ID" },
              },
              required: ["ref"],
              additionalProperties: false,
            },
          },
        },
        {
          type: "function",
          function: {
            name: "open_live_view",
            description:
              "Open the interactive Inbuilt Chrome Live View (noVNC) portal directly inside the user's chat so they can watch or interact with the browser (e.g. solve a CAPTCHA, log in, or view the screen). Set waitForUser: true to pause until the user clicks Reply when finished.",
            parameters: {
              type: "object",
              properties: {
                reason: {
                  type: "string",
                  description: "Short message shown above the Live View (e.g. 'Complete the CAPTCHA, then click Reply')",
                },
                waitForUser: {
                  type: "boolean",
                  description: "Set true when you need to wait for the user to finish a CAPTCHA/login before continuing (default false)",
                },
              },
              additionalProperties: false,
            },
          },
        },
      ]
    : [];

  const emailTools = [
    {
      type: "function",
      function: {
        name: "list_emails",
        description:
          "List recent received (inbound) and sent (outbound) emails. Optionally filter by recipient address (toAddress).",
        parameters: {
          type: "object",
          properties: {
            direction: { type: "string", enum: ["all", "inbound", "outbound"], description: "Filter by direction (default all)" },
            toAddress: { type: "string", description: "Optional recipient email address to filter by (e.g. signup123@marspanel.app)" },
            limit: { type: "integer", description: "Max emails to return (default 15, max 50)" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_email",
        description: "Read the full body (plain text / HTML) of a specific email by its ID from list_emails.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Email UUID from list_emails" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "delete_email",
        description:
          "Delete a specific email by its UUID from list_emails, or pass deleteAll: true to clear all stored emails (or filter by direction).",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Email UUID to delete" },
            deleteAll: { type: "boolean", description: "Set true to delete all emails (optionally matching direction)" },
            direction: { type: "string", enum: ["inbound", "outbound"], description: "Optional direction filter when deleteAll is true" },
          },
          additionalProperties: false,
        },
      },
    },
    ...(canSendEmail
      ? [
          {
            type: "function",
            function: {
              name: "send_email",
              description:
                "Send an email. Prefer SMTP configured in Settings. Attach library files with attachmentIds (PDFs, etc).",
              parameters: {
                type: "object",
                properties: {
                  to: { type: "string", description: "Recipient email address(es), comma-separated" },
                  subject: { type: "string", description: "Email subject line" },
                  body: { type: "string", description: "Email body content" },
                  from: { type: "string", description: "Optional sender email address" },
                  html: { type: "boolean", description: "Send body as HTML instead of plain text" },
                  attachmentIds: {
                    type: "array",
                    items: { type: "string" },
                    description: "Library file UUIDs to attach",
                  },
                },
                required: ["to", "subject", "body"],
                additionalProperties: false,
              },
            },
          },
        ]
      : []),
    {
      type: "function",
      function: {
        name: "create_email_watcher",
        description:
          "Watch for future incoming emails matching a sender, domain, or subject, route them into THIS chat, and autonomously run your instructions (e.g. auto-reply via send_email) even while the user is offline. Normal monitoring of all other emails continues unaffected.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short watcher label (e.g. 'Team reply on proposal')" },
            fromFilter: {
              type: "string",
              description: "Optional sender email or domain substring to match (e.g. 'team@company.com' or '@company.com')",
            },
            subjectFilter: {
              type: "string",
              description: "Optional subject substring to match (e.g. 'Proposal' or 'Invoice')",
            },
            toFilter: {
              type: "string",
              description: "Optional recipient address substring to match",
            },
            instructions: {
              type: "string",
              description: "Exact instructions for what to do when a matching email arrives (including whether to reply automatically)",
            },
            maxTriggers: {
              type: "integer",
              description: "Optional max number of times to trigger (e.g. 1 for a one-time reply; omit for ongoing thread replies)",
            },
          },
          required: ["name", "instructions"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_email_watchers",
        description: "List active and past autonomous email watchers.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    {
      type: "function",
      function: {
        name: "update_email_watcher",
        description: "Edit, pause (enabled: false), or resume (enabled: true) an existing email watcher by its UUID.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Email watcher UUID from list_email_watchers" },
            name: { type: "string" },
            fromFilter: { type: "string" },
            subjectFilter: { type: "string" },
            toFilter: { type: "string" },
            instructions: { type: "string" },
            enabled: { type: "boolean", description: "Pause (false) or resume (true) this watcher" },
            maxTriggers: { type: "integer", description: "Optional max triggers (pass 0 to clear limit)" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "delete_email_watcher",
        description: "Delete/stop an email watcher by its UUID.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Email watcher UUID from list_email_watchers" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
  ];

  const scheduleTools = [
    {
      type: "function",
      function: {
        name: "schedule_task",
        description:
          "Schedule a future one-shot task at a specific date/time (pass runAt ISO timestamp with timezone offset, e.g. '+01:00' for Africa/Lagos, and runOnce: true) OR a recurring task (intervalMinutes). Runs autonomously even while the user is offline.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short task title" },
            prompt: { type: "string", description: "Exact task instructions to execute when the schedule fires" },
            runAt: {
              type: "string",
              description: "ISO 8601 date/time with timezone offset for when to run (e.g. '2026-12-14T09:00:00+01:00' for Lagos time)",
            },
            runOnce: {
              type: "boolean",
              description: "Set true for a one-time future task (auto-disables after running); false for recurring (default true when runAt is provided without intervalMinutes)",
            },
            intervalMinutes: {
              type: "integer",
              description: "Repeat interval in minutes for recurring tasks (5 to 43200, default 60)",
            },
            useCurrentChat: {
              type: "boolean",
              description: "Post the scheduled run into this current chat (default true)",
            },
          },
          required: ["name", "prompt"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_schedules",
        description: "List all scheduled future and recurring tasks.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    {
      type: "function",
      function: {
        name: "update_schedule",
        description: "Edit, reschedule (runAt), pause (enabled: false), or resume (enabled: true) an existing scheduled task by UUID.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Scheduled task UUID from list_schedules" },
            name: { type: "string" },
            prompt: { type: "string" },
            runAt: { type: "string", description: "New ISO 8601 date/time with timezone offset" },
            intervalMinutes: { type: "integer" },
            runOnce: { type: "boolean" },
            enabled: { type: "boolean", description: "Pause (false) or resume (true)" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "delete_schedule",
        description: "Delete a scheduled task by its UUID.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Scheduled task UUID from list_schedules" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
  ];

  const coreFileTools = [
    {
      type: "function",
      function: {
        name: "request_file",
        description:
          "Ask the user to upload a PDF or other file, save it to the library for later use, and return its file id plus a text preview.",
        parameters: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "What file you need and why" },
            accept: { type: "string", description: "Optional accept attribute, e.g. application/pdf,.pdf" },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_files",
        description: "List saved library files (PDFs, images, ZIPs, signatures) with ids, names, and sizes.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description:
          "Read extracted text (plus PDF pageCount & formFields) from a saved library file. Pass query to search inside long PDFs, or offset/limit to paginate.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Library file UUID" },
            query: { type: "string", description: "Optional keyword search inside the file to return matching excerpts only" },
            offset: { type: "integer", description: "Optional character offset (default 0)" },
            limit: { type: "integer", description: "Optional max characters to return (500-12000, default 6000)" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "download_url",
        description:
          "Download any file (image, PDF, ZIP, document, etc.) from a public http(s) URL (such as an MCP-generated image URL like Fal/Replicate/S3) and save it to the File Library. Images are also displayed inline in chat and ready for upload_file, create_pdf, edit_pdf, or send_email.",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "Public http(s) URL of the file to download" },
            name: { type: "string", description: "Optional filename to save as (auto-detected from URL/headers if omitted)" },
          },
          required: ["url"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "rename_file",
        description: "Rename a saved file in the File Library (e.g. a PDF, image, ZIP, or signature) by its UUID.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Library file UUID from list_files" },
            name: { type: "string", description: "New filename (include extension, e.g. invoice-signed.pdf)" },
          },
          required: ["id", "name"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "delete_file",
        description: "Delete a saved file from the File Library by its UUID.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Library file UUID from list_files" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
  ];

  const signatureTools = [
    {
      type: "function",
      function: {
        name: "request_signature",
        description:
          "Show an interactive Signature Pad in chat so the user can draw their handwritten signature (or pick an existing saved signature). Saves both the transparent PNG and stroke data to the File Library so it can be stamped onto PDFs OR drawn on website signature pads.",
        parameters: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "Short message telling the user what they are signing (e.g. 'Please sign the NDA agreement').",
            },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
      },
    },
    ...drawSignatureTool,
  ];

  const pdfTools = [
    {
      type: "function",
      function: {
        name: "create_pdf",
        description:
          "Create a richly formatted multi-page PDF and save it to the File Library. Supports #, ##, ### headings, bullet & numbered lists, > blockquotes, Markdown pipe tables (| Col | Col |), --- rules, themes/accent colors, metadata boxes, embedded library images, and a built-in signature block.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "File name, with or without .pdf" },
            title: { type: "string", description: "Document title" },
            subtitle: { type: "string", description: "Optional subtitle under the title" },
            paragraphs: {
              type: "array",
              items: { type: "string" },
              description: "Body paragraphs, markdown headings, lists, > blockquotes, or pipe tables",
            },
            meta: {
              type: "object",
              additionalProperties: { type: "string" },
              description: "Optional metadata key-value pairs shown in a summary box (e.g. Date, Client, Invoice #)",
            },
            pageSize: { type: "string", enum: ["letter", "a4"], description: "Page size (default letter)" },
            theme: {
              type: "string",
              description: "Accent theme: slate, blue, emerald, amber, rose, or a 6-digit hex color like #2563eb",
            },
            footer: { type: "string", description: "Optional custom footer text on every page" },
            imageFileIds: {
              type: "array",
              items: { type: "string" },
              description: "Optional library file UUIDs of PNG/JPG images to embed in the document",
            },
            signature: {
              type: "object",
              properties: {
                libraryFileId: { type: "string", description: "Optional saved signature PNG libraryFileId" },
                signerName: { type: "string", description: "Printed name under signature line" },
                signerTitle: { type: "string", description: "Optional role/title" },
                date: { type: "string", description: "Optional signing date" },
              },
              additionalProperties: false,
            },
          },
          required: ["name", "title", "paragraphs"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "edit_pdf",
        description:
          "Edit a saved PDF and save the result as a new library file: append_page, stamp_text, stamp_image (e.g. stamp a saved signature PNG or logo), merge, extract_pages, remove_pages, rotate_pages, or fill_form (call read_file first to inspect formFields and pageCount).",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Source PDF library file UUID" },
            action: {
              type: "string",
              enum: [
                "append_page",
                "stamp_text",
                "stamp_image",
                "merge",
                "extract_pages",
                "remove_pages",
                "rotate_pages",
                "fill_form",
              ],
            },
            outputName: { type: "string", description: "Optional output filename" },
            paragraphs: { type: "array", items: { type: "string" }, description: "Paragraphs for append_page" },
            text: { type: "string", description: "Text to stamp for stamp_text" },
            imageFileId: { type: "string", description: "Library file UUID of a PNG/JPG image (e.g. signature) for stamp_image" },
            caption: { type: "string", description: "Optional caption text below the stamped image (e.g. signer name + date)" },
            width: { type: "number", description: "Optional image width in PDF points for stamp_image (default 150)" },
            height: { type: "number", description: "Optional image height in PDF points for stamp_image" },
            page: { type: "integer", description: "0-based page index for stamp_text / stamp_image (supports -1 for last page)" },
            pages: { type: "array", items: { type: "integer" }, description: "0-based page indices for extract_pages, remove_pages, or rotate_pages" },
            angle: { type: "integer", description: "Rotation angle in degrees (90, 180, 270) for rotate_pages" },
            fields: { type: "object", additionalProperties: { type: "string" }, description: "Field name -> value map for fill_form" },
            flatten: { type: "boolean", description: "Flatten form fields after fill_form (default false)" },
            x: { type: "number" },
            y: { type: "number" },
            fontSize: { type: "integer" },
            mergeIds: { type: "array", items: { type: "string" }, description: "Additional PDF ids to merge after the source" },
          },
          required: ["id", "action"],
          additionalProperties: false,
        },
      },
    },
  ];

  const archiveTools = [
    {
      type: "function",
      function: {
        name: "zip_files",
        description: "Bundle one or more saved library files into a compressed .zip archive and save it to the File Library.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Output ZIP filename (e.g. documents.zip)" },
            fileIds: { type: "array", items: { type: "string" }, description: "Library file UUIDs to include in the archive" },
          },
          required: ["name", "fileIds"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "unzip_file",
        description: "Extract files from a saved .zip archive in the File Library and save each extracted file into the File Library.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Library file UUID of the .zip archive" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "compress_image",
        description:
          "Resize and/or compress a saved PNG/JPG/BMP/GIF image to reduce file size (e.g. to fit upload limits), saving the result to the File Library.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Library file UUID of the source image" },
            outputName: { type: "string", description: "Optional output filename" },
            format: { type: "string", enum: ["jpeg", "png"], description: "Output format (default jpeg for smaller size)" },
            quality: { type: "integer", description: "JPEG quality 15-95 (default 78)" },
            maxWidth: { type: "integer", description: "Optional maximum width in pixels (preserves aspect ratio)" },
            maxHeight: { type: "integer", description: "Optional maximum height in pixels (preserves aspect ratio)" },
            targetMaxKb: { type: "integer", description: "Optional target maximum file size in KB (auto-adjusts quality/dimensions)" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "compress_pdf",
        description: "Optimize and compress a saved PDF (object stream compression + stripping metadata/unused objects) and save it to the File Library.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Library file UUID of the source PDF" },
            outputName: { type: "string", description: "Optional output filename" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "scan_qr",
        description:
          "Decode a QR code from a saved library image (libraryFileId), an uploaded image (imageId), or straight from a live Chrome tab screenshot (set fromCurrentTab: true).",
        parameters: {
          type: "object",
          properties: {
            ...browserIdProp,
            libraryFileId: { type: "string", description: "Library file UUID of an image containing a QR code" },
            imageId: { type: "string", description: "Uploaded image ID (e.g. img_1)" },
            fromCurrentTab: { type: "boolean", description: "Set true to capture a screenshot of the active Chrome tab and scan any QR code on it" },
            tabId: { type: "integer", description: "Optional tab ID when fromCurrentTab is true" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "generate_qr",
        description:
          "Generate a QR code PNG from any text or URL, save it to the File Library (for PDFs or emails), and display it inline in chat.",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "Text, URL, or URI to encode into the QR code" },
            name: { type: "string", description: "Optional PNG filename (default qr-code.png)" },
          },
          required: ["text"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "create_spreadsheet",
        description:
          "Create an Excel (.xlsx) or CSV (.csv) spreadsheet from sheet rows and save it to the File Library.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Output filename (e.g. expenses.xlsx or report.csv)" },
            format: { type: "string", enum: ["xlsx", "csv"], description: "Format (default xlsx)" },
            sheets: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", description: "Sheet tab name (e.g. Sheet1)" },
                  rows: {
                    type: "array",
                    items: { type: "array", items: { type: ["string", "number", "boolean", "null"] } },
                    description: "2D array of rows (first row = headers)",
                  },
                },
                required: ["rows"],
                additionalProperties: false,
              },
            },
          },
          required: ["name", "sheets"],
          additionalProperties: false,
        },
      },
    },
  ];

  const webFetchTools = [
    {
      type: "function",
      function: {
        name: "fetch_url",
        description:
          "Fetch a public http(s) webpage, API JSON, or text document directly without opening Chrome (fast, <1s, strips HTML to clean readable text).",
        parameters: {
          type: "object",
          properties: {
            url: { type: "string", description: "Public http(s) URL to fetch" },
            maxChars: { type: "integer", description: "Max characters to return (500-20000, default 10000)" },
          },
          required: ["url"],
          additionalProperties: false,
        },
      },
    },
  ];

  const notifyTools = [
    {
      type: "function",
      function: {
        name: "send_notification",
        description: "Send an immediate phone alert to the user via their configured Telegram Bot / Webhook.",
        parameters: {
          type: "object",
          properties: {
            title: { type: "string", description: "Short notification title" },
            message: { type: "string", description: "Notification body message" },
          },
          required: ["title", "message"],
          additionalProperties: false,
        },
      },
    },
  ];

  const studioTools = [
    {
      type: "function",
      function: {
        name: "studio_add_card",
        description:
          "Add a full-screen animated title card (intro, step divider, or outro like 'Thanks for watching') to the Ads Studio storyboard (max 12 scenes).",
        parameters: {
          type: "object",
          properties: {
            variant: { type: "string", enum: ["intro", "step", "outro"], description: "Card role (default intro)" },
            label: { type: "string", description: "Optional small pill above the headline (e.g. 'STEP 2', 'NEW')" },
            headline: { type: "string", description: "Short punchy headline (max ~8 words)" },
            subtitle: { type: "string", description: "Optional one-line subtitle" },
            cta: { type: "string", description: "Optional call-to-action pill text (e.g. 'Try it free today')" },
            narration: { type: "string", description: "Optional voiceover for this card: ONE short natural sentence (max ~20 words)" },
            durationSec: { type: "number", description: "Minimum duration in seconds (auto-extended to fit narration)" },
            transition: { type: "string", enum: [...STUDIO_TRANSITIONS], description: "Transition INTO this scene (default auto)" },
            confetti: { type: "boolean", description: "Burst celebratory confetti on this card (auto-on for outro)" },
          },
          required: ["headline"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "studio_capture_scene",
        description:
          "Capture the current Chrome tab as a motion-graphics scene (animated demo cursor + click ripple, tasteful zoom, smooth page scroll, live typing, or confetti). IMPORTANT: For TikTok/Reels/Shorts (9:16), ALWAYS pass viewport:'mobile'. For overview/scroll/success scenes, omit `ref` so the camera stays wide without zooming. When you pass `ref` + `typedText`, this tool captures the empty field for the typing animation AND automatically types it into the real browser input afterward so previous fields stay filled in on the next scene!",
        parameters: {
          type: "object",
          properties: {
            ...browserIdProp,
            ref: { type: "string", description: "Element ref from a FRESH read_page to glide the demo cursor to & zoom in closely (e.g. 'e4')" },
            viewport: { type: "string", enum: ["desktop", "mobile"], description: "Use 'mobile' for 9:16 TikTok/Reels/Shorts videos (real iPhone layout), 'desktop' for 16:9" },
            action: { type: "string", enum: ["click", "type", "scroll", "highlight", "confetti"], description: "Motion style: 'click' (cursor glides + click ripple + close zoom), 'type' (cursor clicks + types typedText), 'scroll' (smooth full-page scroll), 'confetti' (celebration burst)" },
            fullPage: { type: "boolean", description: "Capture full scrollable page (auto-enabled when action is 'scroll')" },
            confetti: { type: "boolean", description: "Trigger confetti burst + Done badge on this scene (great for signup/success screens)" },
            libraryFileId: { type: "string", description: "Optional saved library image UUID instead of capturing the live tab" },
            caption: { type: "string", description: "Short on-screen kinetic caption (max ~9 words, e.g. 'Tap Sign Up to get started')" },
            narration: { type: "string", description: "Voiceover for THIS scene only: ONE short natural sentence (max ~20 words) describing exactly what is shown" },
            typedText: { type: "string", description: "Text to animate typing into the ref field (use a sample value, never real passwords)" },
            zoom: { type: "number", description: "Optional zoom override 1.0-3.2 (default auto-fits close-up on the target)" },
            highlight: { type: "boolean", description: "Spotlight halo on the target element (default true)" },
            durationSec: { type: "number", description: "Minimum duration in seconds (auto-extended to fit narration & typing)" },
            transition: { type: "string", enum: [...STUDIO_TRANSITIONS], description: "Transition INTO this scene (default auto)" },
            tabId: { type: "integer", description: "Optional tab ID" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "studio_list_scenes",
        description: "List the queued Ads Studio scenes, or pass clear: true to reset the storyboard.",
        parameters: {
          type: "object",
          properties: {
            clear: { type: "boolean", description: "Set true to clear all queued scenes" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "studio_render_video",
        description:
          "Render all queued scenes into a polished H.264 .mp4 (smooth camera zoom, spotlight, typing animation, captions, transitions, and voiceover synced per scene), save it to the File Library, and show it inline in chat. Recommended storyboard: intro card → 3-8 screen scenes → outro card.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Output filename (e.g. signup-walkthrough.mp4)" },
            aspectRatio: { type: "string", enum: ["16:9", "9:16"], description: "16:9 (YouTube/Web) or 9:16 (Reels/TikTok/Shorts)" },
            theme: { type: "string", enum: ["adaptive", "sunset", "aurora", "dark", "light", "blue", "emerald"], description: "Backdrop theme: 'adaptive' matches the website's own brand colors, or 'sunset', 'aurora', 'dark', 'light', 'blue', 'emerald'" },
            backgroundImageFileId: { type: "string", description: "Optional File Library image UUID to use as a custom studio wallpaper behind the device" },
            voiceover: { type: "boolean", description: "Enable voiceover narration (defaults to user's Settings preference)" },
            music: { type: "string", enum: ["off", "upbeat", "chill"], description: "Optional auto-ducked background music preset (defaults to Settings)" },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
    },
  ];

  const terminalTools = [
    {
      type: "function",
      function: {
        name: "terminal_run",
        description:
          "Run a sandboxed shell command (ssh, scp, sshpass, bash, node, python3, ffmpeg, curl, wget, git) inside the isolated Terminal Workspace (no access to server files or secrets). ONLY use this when the user explicitly asks for SSH, shell/CLI commands, or custom scripts — NEVER use it to replace dedicated built-in tools (use studio for videos, pdf for PDFs, archive for ZIP/compression/QR/Excel, download_url/fetch_url for URLs, browser tools for websites). Live stdout/stderr streams to the user's UI with 1-click Cancel.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Shell command to execute (e.g. 'python3 script.py' or 'node app.js')" },
            cwd: { type: "string", description: "Optional relative subfolder inside the workspace" },
            timeoutSec: { type: "integer", description: "Timeout in seconds (default 120, max 600)" },
          },
          required: ["command"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "terminal_write_file",
        description:
          "Create or overwrite a file of ANY format (.py, .js, .ts, .sh, .html, .json, .csv, .svg, .md, or base64 binary) inside the Terminal Workspace so you can run it with terminal_run or export it.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path inside the workspace (e.g. 'scripts/analyze.py')" },
            content: { type: "string", description: "UTF-8 file content (or base64 when encoding='base64')" },
            encoding: { type: "string", enum: ["utf8", "base64"], description: "Content encoding (default utf8)" },
          },
          required: ["path", "content"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "terminal_read_file",
        description: "Read a text file from the Terminal Workspace.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path inside the workspace" },
            maxChars: { type: "integer", description: "Max characters to return (default 8000)" },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "terminal_list_files",
        description: "List files and folders inside the Terminal Workspace.",
        parameters: {
          type: "object",
          properties: {
            dir: { type: "string", description: "Optional subfolder inside the workspace" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "terminal_export_file",
        description:
          "Save any file generated in the Terminal Workspace (e.g. chart.png, report.pdf, output.mp4, data.csv) into the File Library so the user can view or download it directly in chat.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path inside the workspace" },
            name: { type: "string", description: "Optional filename in the File Library (defaults to basename)" },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
  ];

  const vaultTools = [
    {
      type: "function",
      function: {
        name: "list_vault_items",
        description:
          "List saved encrypted Vault entries (id, name, category, siteUrl, username — never raw passwords) so you can auto-fill login forms or sensitive fields securely.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    ...(hasBrowserTools
      ? [
          {
            type: "function",
            function: {
              name: "fill_vault_secret",
              description:
                "Securely type a saved encrypted Vault secret directly into a webpage input (e.g. password field) using its ref from read_page. The raw secret is decrypted only on the server and never exposed in chat.",
              parameters: {
                type: "object",
                properties: {
                  ...browserIdProp,
                  ref: { type: "string", description: "Input element ref from read_page" },
                  vaultId: { type: "string", description: "Vault item UUID from list_vault_items" },
                  submit: { type: "boolean", description: "Press Enter / submit form after filling (default false)" },
                  tabId: { type: "integer", description: "Optional tab ID" },
                },
                required: ["ref", "vaultId"],
                additionalProperties: false,
              },
            },
          },
        ]
      : []),
  ];

  const authTools = [
    {
      type: "function",
      function: {
        name: "scan_qr",
        description:
          "Decode a QR code from a saved library image (libraryFileId), uploaded image (imageId), or live Chrome tab (fromCurrentTab: true).",
        parameters: {
          type: "object",
          properties: {
            ...browserIdProp,
            libraryFileId: { type: "string" },
            imageId: { type: "string" },
            fromCurrentTab: { type: "boolean" },
            tabId: { type: "integer" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "add_authenticator",
        description:
          "Save a 2FA / TOTP authenticator account (encrypted). Provide otpauthUri, OR a manual Base32 secret + issuer/accountName, OR libraryFileId / fromCurrentTab: true to scan a 2FA QR code directly!",
        parameters: {
          type: "object",
          properties: {
            ...browserIdProp,
            otpauthUri: { type: "string", description: "Full otpauth://totp/... URI" },
            secret: { type: "string", description: "Manual Base32 setup key (if no otpauthUri)" },
            issuer: { type: "string", description: "Service name (e.g. GitHub, Google, Stripe)" },
            accountName: { type: "string", description: "Username or email for this 2FA account" },
            label: { type: "string", description: "Optional friendly label" },
            libraryFileId: { type: "string", description: "Library image UUID containing a 2FA QR code" },
            fromCurrentTab: { type: "boolean", description: "Scan the 2FA QR code straight from the active Chrome tab" },
            tabId: { type: "integer" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_authenticators",
        description: "List saved 2FA / TOTP authenticator accounts (id, label, issuer, accountName).",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    {
      type: "function",
      function: {
        name: "get_authenticator_code",
        description: "Generate the live 6-digit (or 8-digit) 2FA TOTP code and secondsRemaining for a saved authenticator by id or name/issuer query.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Authenticator UUID from list_authenticators" },
            query: { type: "string", description: "Issuer, label, or account name substring (e.g. 'GitHub')" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "export_authenticator_qr",
        description:
          "Export a saved 2FA authenticator as a scannable Google Authenticator QR code PNG (displayed inline in chat & saved to library) plus its otpauth:// URI.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Authenticator UUID" },
            query: { type: "string", description: "Issuer, label, or account name substring" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "delete_authenticator",
        description: "Delete a saved 2FA authenticator by UUID.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Authenticator UUID from list_authenticators" },
          },
          required: ["id"],
          additionalProperties: false,
        },
      },
    },
  ];

  const coreUtilityTools = [
    {
      type: "function",
      function: {
        name: "load_tools",
        description:
          "Load specialized on-demand toolkits into this turn before calling them. Pass one or more toolkit names: 'pdf', 'archive', 'signature', 'email', 'memory', 'mcp', or a connected MCP server name.",
        parameters: {
          type: "object",
          properties: {
            toolkits: {
              type: "array",
              items: { type: "string" },
              description: "Toolkit names to enable (e.g. ['pdf', 'signature'], ['archive'], ['email'], ['mcp'], or ['Notion'])",
            },
          },
          required: ["toolkits"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "ask_user",
        description:
          "Ask the user a clarifying question or request missing info (e.g. OTP, choice, preference) and wait for their reply. Provide `options` (2-5 short choices) when you want to suggest quick-pick buttons (the user can still pick or type their own answer), or omit `options` when you want them to type a free-text answer (e.g. OTP, password, custom text).",
        parameters: {
          type: "object",
          properties: {
            question: { type: "string", description: "Clear question for the user" },
            options: {
              type: "array",
              items: { type: "string" },
              description: "Optional 2-5 short suggested answers the user can click to reply immediately",
            },
            allowCustom: {
              type: "boolean",
              description: "Allow typing a custom answer alongside options (default true)",
            },
          },
          required: ["question"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "save_memory",
        description:
          "Save a persistent fact, preference, or workflow instruction to long-term memory for future chats.",
        parameters: {
          type: "object",
          properties: {
            content: { type: "string", description: "Concise fact or instruction to remember (max 2000 chars)" },
          },
          required: ["content"],
          additionalProperties: false,
        },
      },
    },
  ];

  const memoryManageTools = [
    {
      type: "function",
      function: {
        name: "list_memories",
        description: "List saved long-term memories with their UUIDs so you can inspect, update, or remove outdated ones.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    {
      type: "function",
      function: {
        name: "search_memories",
        description: "Search all saved long-term memories by keyword (including older memories beyond the auto-injected summary).",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Case-insensitive keyword or phrase to search for" },
            limit: { type: "integer", description: "Max results (default 15, max 50)" },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "update_memory",
        description: "Edit an existing long-term memory in place by UUID (prefer this over creating duplicate memories when a preference or fact changes).",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Exact memory UUID from list_memories or search_memories" },
            content: { type: "string", description: "Updated concise memory text (max 2000 chars)" },
          },
          required: ["id", "content"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "delete_memory",
        description:
          "Remove outdated or unwanted memories. Pass id (UUID), match (case-insensitive substring), or deleteAll: true.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Exact memory UUID from list_memories" },
            match: { type: "string", description: "Case-insensitive keyword to match and remove memories" },
            deleteAll: { type: "boolean", description: "Set true ONLY if the user asks to wipe all memories" },
          },
          additionalProperties: false,
        },
      },
    },
  ];

  const mcpManageTools = [
    {
      type: "function",
      function: {
        name: "list_mcp_servers",
        description: "List configured external MCP servers, their URLs, enabled status, and discovered tool counts.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    {
      type: "function",
      function: {
        name: "add_mcp_server",
        description:
          "Add and connect an external remote MCP server (Streamable HTTP or SSE) for yourself, discover its tools, and immediately make those tools available to call in this chat.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "Short display name (e.g. Notion, GitHub, n8n)" },
            url: { type: "string", description: "Remote MCP server http(s) URL" },
            transport: { type: "string", enum: ["auto", "streamable_http", "sse"] },
            bearerToken: { type: "string", description: "Optional Bearer token (stored encrypted)" },
            headers: { type: "object", additionalProperties: { type: "string" }, description: "Optional extra HTTP headers" },
          },
          required: ["name", "url"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "sync_mcp_server",
        description: "Reconnect and refresh discovered tools for an existing MCP server by id or name.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "MCP server UUID" },
            name: { type: "string", description: "MCP server name" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "remove_mcp_server",
        description: "Delete an external MCP server by id or name.",
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "MCP server UUID" },
            name: { type: "string", description: "MCP server name" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_mcp_resources",
        description: "List available resources (files, images, documents) exposed by a connected external MCP server.",
        parameters: {
          type: "object",
          properties: {
            server: { type: "string", description: "MCP server UUID or name from list_mcp_servers" },
          },
          required: ["server"],
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_mcp_resource",
        description:
          "Read a resource from a connected external MCP server by URI. Binary/image resources are automatically saved to the File Library so you can upload them, embed them in PDFs, or email them.",
        parameters: {
          type: "object",
          properties: {
            server: { type: "string", description: "MCP server UUID or name from list_mcp_servers" },
            uri: { type: "string", description: "Resource URI from list_mcp_resources" },
          },
          required: ["server", "uri"],
          additionalProperties: false,
        },
      },
    },
  ];

  type GenericToolDef = {
    type: "function";
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  };

  const lazyRefDocTools = hasLazyRefDocs
    ? [
        {
          type: "function",
          function: {
            name: "read_reference_doc",
            description:
              "Read the full content of one of the user's saved .md reference documents listed in the system prompt.",
            parameters: {
              type: "object",
              properties: {
                name: { type: "string", description: "Exact filename or UUID of the .md reference doc" },
              },
              required: ["name"],
              additionalProperties: false,
            },
          },
        },
      ]
    : [];

  return {
    core: [...browserTools, ...coreFileTools, ...lazyRefDocTools, ...coreUtilityTools] as unknown as GenericToolDef[],
    toolkits: {
      pdf: pdfTools,
      archive: archiveTools,
      auth: authTools,
      web: webFetchTools,
      notify: notifyTools,
      studio: studioTools,
      terminal: terminalTools,
      vault: vaultTools,
      signature: signatureTools,
      email: emailTools,
      schedule: scheduleTools,
      memory: memoryManageTools,
      mcp: mcpManageTools,
    } as unknown as Record<string, GenericToolDef[]>,
  };
}

async function streamDeepSeekCompletion(params: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatCompletionMessage[];
  tools: Array<{
    type: string;
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  }>;
  signal: AbortSignal;
  onDelta: (delta: string) => void;
}): Promise<{
  content: string;
  toolCalls: ToolCallObject[];
  inputTokens: number;
  cacheHitTokens: number;
  outputTokens: number;
}> {
  const { baseUrl, apiKey, model, messages, tools, signal, onDelta } = params;

  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
    }),
    signal,
  });

  if (!response.ok) {
    const errBody = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(errBody.error?.message || `DeepSeek API error (${response.status})`);
  }

  if (!response.body) {
    throw new Error("Empty response stream from DeepSeek.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let inputTokens = 0;
  let cacheHitTokens = 0;
  let outputTokens = 0;
  const toolCallsMap = new Map<number, ToolCallObject>();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nlIdx: number;
    while ((nlIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line || !line.startsWith("data:")) continue;
      const dataStr = line.slice(5).trim();
      if (dataStr === "[DONE]") continue;

      let parsed: DeepSeekStreamChunk;
      try {
        parsed = JSON.parse(dataStr) as DeepSeekStreamChunk;
      } catch {
        continue;
      }

      if (parsed.error?.message) {
        throw new Error(parsed.error.message);
      }

      if (parsed.usage) {
        inputTokens += parsed.usage.prompt_tokens ?? 0;
        cacheHitTokens += parsed.usage.prompt_cache_hit_tokens ?? 0;
        outputTokens += parsed.usage.completion_tokens ?? 0;
      }

      const delta = parsed.choices?.[0]?.delta;
      if (!delta) continue;

      if (delta.content) {
        content += delta.content;
        onDelta(delta.content);
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const existing = toolCallsMap.get(tc.index) ?? {
            id: tc.id || `call_${tc.index}`,
            type: "function" as const,
            function: { name: "", arguments: "" },
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.function.name += tc.function.name;
          if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
          toolCallsMap.set(tc.index, existing);
        }
      }
    }
  }

  const toolCalls = Array.from(toolCallsMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);

  return { content, toolCalls, inputTokens, cacheHitTokens, outputTokens };
}

export interface RunAgentResult {
  assistantMessage: typeof schema.messages.$inferSelect;
  steps: Array<typeof schema.actionSteps.$inferSelect>;
}

const MAX_CACHED_STORYBOARDS = 5;
const STORYBOARD_CACHE_TTL_MS = 15 * 60_000;
const lastStudioStoryboardByChat = new Map<string, { scenes: StudioScene[]; savedAt: number }>();

function cacheChatStoryboard(chatId: string, scenes: StudioScene[]): void {
  const now = Date.now();
  for (const [k, v] of lastStudioStoryboardByChat.entries()) {
    if (now - v.savedAt > STORYBOARD_CACHE_TTL_MS) lastStudioStoryboardByChat.delete(k);
  }
  lastStudioStoryboardByChat.set(chatId, { scenes: [...scenes], savedAt: now });
  while (lastStudioStoryboardByChat.size > MAX_CACHED_STORYBOARDS) {
    const oldest = lastStudioStoryboardByChat.keys().next().value;
    if (oldest) lastStudioStoryboardByChat.delete(oldest);
    else break;
  }
}

function getCachedChatStoryboard(chatId: string): StudioScene[] | null {
  const entry = lastStudioStoryboardByChat.get(chatId);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > STORYBOARD_CACHE_TTL_MS) {
    lastStudioStoryboardByChat.delete(chatId);
    return null;
  }
  return entry.scenes;
}

function normalizeStudioTheme(val: unknown, fallback: StudioTheme): StudioTheme {
  return val === "adaptive" ||
    val === "sunset" ||
    val === "aurora" ||
    val === "dark" ||
    val === "light" ||
    val === "blue" ||
    val === "emerald"
    ? val
    : fallback;
}

export async function runAgentTurn(params: {
  chatId: string;
  browserId: string | null;
  browserMode?: "single" | "all";
  approvalMode?: "ask_first" | "auto";
  initialImages?: UploadedImagePayload[];
  initialLibraryFileIds?: string[];
  publicOrigin?: string;
  config: ServerConfig;
  db: Database;
  hub: WsHub;
}): Promise<RunAgentResult> {
  const {
    chatId,
    browserId,
    browserMode = "single",
    approvalMode = "auto",
    initialImages = [],
    initialLibraryFileIds = [],
    publicOrigin,
    config,
    db,
    hub,
  } = params;
  const serverOrigin = (publicOrigin ?? `http://localhost:${config.PORT}`).replace(/\/$/, "");

  if (!config.DEEPSEEK_API_KEY) {
    throw new Error("DEEPSEEK_API_KEY is not configured on the server.");
  }

  const availableImages = new Map<string, UploadedImagePayload>();
  let imageCounter = 0;
  for (const img of initialImages) {
    imageCounter += 1;
    availableImages.set(`img_${imageCounter}`, img);
  }

  const historyRows = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.chatId, chatId))
    .orderBy(asc(schema.messages.createdAt));

  const activeRefFiles = await db
    .select()
    .from(schema.mdFiles)
    .where(eq(schema.mdFiles.inLibrary, true))
    .orderBy(asc(schema.mdFiles.createdAt));

  let referenceBlock = "";
  let hasLazyRefDocs = false;
  if (activeRefFiles.length > 0) {
    const totalRefChars = activeRefFiles.reduce((sum, f) => sum + f.content.length, 0);
    if (totalRefChars <= 1_500) {
      referenceBlock = `\n\n## User Reference Documents (.md)\nFollow these reference instructions:\n\n${activeRefFiles
        .map((f) => `### ${f.name}\n${f.content}`)
        .join("\n\n---\n\n")}`;
    } else {
      hasLazyRefDocs = true;
      referenceBlock = `\n\n## User Reference Documents (.md — Lazy Loaded)\nCall \`read_reference_doc(name)\` whenever a task relates to any of these saved playbooks:\n${activeRefFiles
        .map((f) => `- ${f.name} (${f.content.length} chars)`)
        .join("\n")}`;
    }
  }

  const memoryRows = await db
    .select()
    .from(schema.memories)
    .orderBy(desc(schema.memories.createdAt))
    .limit(40);

  let memoryBlock = "";
  if (memoryRows.length > 0) {
    const MAX_MEMORY_CHARS = 3000;
    const lines: string[] = [];
    let usedChars = 0;
    let omitted = 0;
    for (const m of memoryRows) {
      const line = `- ${m.content.replace(/\s+/g, " ").trim().slice(0, 320)}`;
      if (usedChars + line.length + 1 > MAX_MEMORY_CHARS) {
        omitted += 1;
        continue;
      }
      lines.push(line);
      usedChars += line.length + 1;
    }
    const footer =
      omitted > 0
        ? `\n(${omitted} older memor${omitted === 1 ? "y" : "ies"} omitted to save tokens — load \`memory\` toolkit & call \`search_memories\` if needed.)`
        : "";
    memoryBlock = `\n\n## Persistent Long-Term Memories\n${lines.reverse().join("\n")}${footer}`;
  }

  const onlineBrowsers = hub.getOnlineBrowsers();
  const isMulti = browserMode === "all";
  const hasTools = isMulti
    ? onlineBrowsers.length > 0
    : Boolean(browserId && hub.isBrowserOnline(browserId));
  const mailRow = await getMailSettingsRow(db);
  const mail = toMailSettingsDto(mailRow, config);
  const canSendEmail = mail.canSend;

  const primaryBrowserId = isMulti ? (onlineBrowsers[0]?.id ?? null) : browserId;

  let runId: string | null = null;
  if (primaryBrowserId) {
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        chatId,
        browserId: primaryBrowserId,
        status: "running",
        maxSteps: config.AGENT_MAX_STEPS,
        currentStep: 0,
      })
      .returning();
    runId = run?.id ?? null;
  }

  if (runId) {
    hub.broadcastToWeb({
      type: "run_status",
      chatId,
      runId,
      status: "running",
      currentStep: 0,
      maxSteps: config.AGENT_MAX_STEPS,
    });
  }

  let systemPrompt: string;
  if (isMulti && hasTools) {
    const browserList = onlineBrowsers.map((b) => `- "${b.name}" (browserId: "${b.id}")`).join("\n");
    systemPrompt = [
      "You are Personal Browser Agent operating in MULTI-BROWSER mode across multiple connected Chrome browsers.",
      "Online browsers available right now:",
      browserList,
      "CRITICAL MULTI-BROWSER RULES:",
      "- Always pass `browserId` (UUID or exact browser name) to every browser tool when 2+ browsers are online, except `list_tabs` which can omit `browserId` to list tabs across all online browsers.",
      "- Each browser has its own independent `tabId` integers and element `ref` IDs (e.g. e1, e2). NEVER reuse a `tabId` or `ref` from one browser on a different browser.",
      "- Call `read_page` before clicking/typing (compact by default; pass `detail: \"full\"` if you need full JSON/coordinates).",
      "- Batch independent `type_text` / `select_option` calls on the same page into ONE response instead of one field per turn.",
      "- You CAN open the interactive Inbuilt Chrome Live View (VNC) inline in chat at any time by calling `open_live_view(reason, waitForUser?)`. Use it whenever the user asks to see/control the browser OR whenever a site shows a CAPTCHA, anti-bot verification, or login wall (set `waitForUser: true` to pause until they finish).",
      "Be concise, accurate, and format your final answers in clean Markdown.",
    ].join("\n");
  } else if (hasTools) {
    const selectedName = onlineBrowsers.find((b) => b.id === browserId)?.name ?? "Chrome";
    systemPrompt = [
      `You are Personal Browser Agent, a helpful AI assistant connected exclusively to the user's Chrome browser "${selectedName}" (browserId: "${browserId}").`,
      "You can inspect tabs, navigate, read pages, click elements, type into forms, press keys, select dropdowns, scroll, wait for text, upload files, and take screenshots.",
      "When interacting with a page, call `read_page` first (compact by default; pass `detail: \"full\"` if you need full JSON/coordinates).",
      "Batch independent `type_text` / `select_option` calls on the same page into ONE response instead of one field per turn.",
      "You CAN open the interactive Inbuilt Chrome Live View (VNC) inline in chat at any time by calling `open_live_view(reason, waitForUser?)`. Use it whenever the user asks to see/control the browser OR whenever a site shows a CAPTCHA, anti-bot verification, or login wall (set `waitForUser: true` to pause until they finish).",
      "Be concise, accurate, and format your final answers in clean Markdown.",
    ].join("\n");
  } else {
    systemPrompt = [
      "You are Personal Browser Agent, a helpful AI assistant.",
      "No paired Chrome browser is currently online for this chat, so browser tools are unavailable right now.",
      "You still have access to Email, the file library, Memory (`save_memory`), and `ask_user` tools.",
      "Answer the user's question helpfully in clean Markdown, and if they asked to control Chrome, let them know to select an online paired browser.",
    ].join("\n");
  }

  // Keep static instructions in the system prompt for DeepSeek automatic context caching;
  // put per-turn attached images & library files into the latest user message instead.
  const staticImageHint = hasTools
    ? `\n\nIf a page needs an image upload and the user hasn't provided one yet, call request_image(prompt) to ask them. The user can upload an image or click Skip.`
    : "";

  const imapEmail = mail.imapConfigured && mail.imapUser?.includes("@") ? mail.imapUser.trim() : "";
  const primaryEmail = imapEmail || mail.fromEmail || config.POSTAL_FROM_EMAIL || "";
  const catchAllDomain =
    (config.POSTAL_FROM_EMAIL || mail.fromEmail || "").split("@")[1]?.trim() || "marspanel.app";

  const emailPolicyLines: string[] = [];
  if (primaryEmail) {
    emailPolicyLines.push(
      `Primary connected email (${imapEmail ? "IMAP inbox" : "configured"}): ${primaryEmail}. Use this email by default for important signups, accounts, and communications (unless the user explicitly specifies another email) so OTPs, verification links, and replies arrive in the monitored inbox.`,
    );
  }
  if (catchAllDomain) {
    emailPolicyLines.push(
      `Catch-all domain: @${catchAllDomain}. You can also use any custom alias like <service>@${catchAllDomain} whenever a unique/disposable signup address is needed — incoming mail to *@${catchAllDomain} is monitored and readable via list_emails / read_email.`,
    );
  }

  const emailHintBlock = canSendEmail
    ? `\n\n## Email Policy & Capabilities\nEmail sending is available via ${mail.smtpConfigured ? "SMTP" : "Postal"} (default sender: ${mail.fromEmail || config.POSTAL_FROM_EMAIL || "configured"}). Attach library files with send_email(..., attachmentIds).${
        emailPolicyLines.length > 0 ? `\n${emailPolicyLines.join("\n")}` : ""
      }`
    : `\n\n## Email Policy & Capabilities\nYou can check stored emails via list_emails / read_email. Configure SMTP in Settings to send mail.${
        emailPolicyLines.length > 0 ? `\n${emailPolicyLines.join("\n")}` : ""
      }`;

  const attachedLibraryRows =
    initialLibraryFileIds.length > 0
      ? await db
          .select({
            id: schema.libraryFiles.id,
            name: schema.libraryFiles.name,
            mimeType: schema.libraryFiles.mimeType,
            sizeBytes: schema.libraryFiles.sizeBytes,
            extractedText: schema.libraryFiles.extractedText,
            source: schema.libraryFiles.source,
            createdAt: schema.libraryFiles.createdAt,
            updatedAt: schema.libraryFiles.updatedAt,
          })
          .from(schema.libraryFiles)
          .where(inArray(schema.libraryFiles.id, initialLibraryFileIds))
      : [];

  const fileHintBlock = `\n\n## File library
Use request_file to ask the user for a PDF or other file (it is automatically saved to the library for future use; the user can also pick an already-saved file). Use list_files / read_file (supports query search and offset/limit pagination, plus PDF pageCount & formFields), create_pdf (supports markdown headings/lists), and edit_pdf (append_page, stamp_text, merge, extract_pages, remove_pages, rotate_pages, fill_form). You can email saved files with send_email(..., attachmentIds) or upload them to web forms with upload_file(ref, libraryFileId).`;

  const now = new Date();
  let formattedLocalTime = now.toISOString();
  try {
    formattedLocalTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: config.USER_TIMEZONE,
      weekday: "long",
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      timeZoneName: "short",
    }).format(now);
  } catch {
    formattedLocalTime = now.toUTCString();
  }
  const timeStampNote = `[Current Time (${config.USER_TIMEZONE}): ${formattedLocalTime} | UTC ISO: ${now.toISOString()}]`;

  const turnAttachmentNotes: string[] = [timeStampNote];
  if (availableImages.size > 0) {
    turnAttachmentNotes.push(
      `[Attached Images Ready for upload_file(ref, imageId):\n${Array.from(availableImages.entries())
        .map(([id, img]) => `- ${id}: ${img.fileName} (${img.mimeType})`)
        .join("\n")}]`,
    );
  }
  if (attachedLibraryRows.length > 0) {
    turnAttachmentNotes.push(
      `[Attached Library Files:\n${attachedLibraryRows
        .map((f) => {
          const preview = f.extractedText ? f.extractedText.slice(0, 600) : "(no extracted text)";
          return `- ${f.id}: ${f.name} (${f.mimeType}, ${f.sizeBytes} bytes)\n  Preview: ${preview}`;
        })
        .join("\n")}]`,
    );
  }

  const trimmedHistory = trimChatHistory(
    historyRows.map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
  );
  if (turnAttachmentNotes.length > 0 && trimmedHistory.length > 0) {
    const lastIdx = trimmedHistory.length - 1;
    const last = trimmedHistory[lastIdx]!;
    if (last.role === "user") {
      trimmedHistory[lastIdx] = {
        role: "user",
        content: `${last.content}\n\n${turnAttachmentNotes.join("\n\n")}`,
      };
    }
  }

  const enabledMcpServers = await db
    .select()
    .from(schema.mcpServers)
    .where(eq(schema.mcpServers.enabled, true));

  const mcpToolRegistry = new Map<string, { server: McpServerRow; originalToolName: string }>();
  const usedMcpNames = new Set<string>();
  type ToolDef = {
    type: "function";
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  };
  const mcpToolsByServer = new Map<string, { serverName: string; tools: ToolDef[] }>();
  const loadedToolkits = new Set<string>();
  const loadedMcpServers = new Set<string>();

  const registerServerTools = (srv: McpServerRow, autoLoad = false): string[] => {
    const key = srv.name.trim().toLowerCase();
    const registered: string[] = [];
    const defs: ToolDef[] = [];
    const cached = Array.isArray(srv.cachedToolsJson) ? srv.cachedToolsJson : [];
    for (const t of cached) {
      if (!t?.name) continue;
      const fnName = buildMcpFunctionName(srv.name, t.name, usedMcpNames);
      mcpToolRegistry.set(fnName, { server: srv, originalToolName: t.name });
      const params =
        t.inputSchema && typeof t.inputSchema === "object" && t.inputSchema.type === "object"
          ? t.inputSchema
          : { type: "object", properties: {}, additionalProperties: true };
      defs.push({
        type: "function",
        function: {
          name: fnName,
          description: `[MCP: ${srv.name}] ${(t.description ?? t.name).slice(0, 220)}`,
          parameters: params,
        },
      });
      registered.push(fnName);
    }
    mcpToolsByServer.set(key, { serverName: srv.name, tools: defs });
    if (autoLoad) loadedMcpServers.add(key);
    return registered;
  };

  for (const srv of enabledMcpServers) {
    registerServerTools(srv, false);
  }

  const connectedMcpNames = enabledMcpServers
    .map((s) => `${s.name} (${Array.isArray(s.cachedToolsJson) ? s.cachedToolsJson.length : 0} tools)`)
    .join(", ");

  const toolkitMenuBlock = `\n\n## On-Demand Toolkits (Call \`load_tools\` first when needed)
To keep chats fast and low-cost, specialized tools are loaded on demand. Call \`load_tools({ toolkits: [...] })\` before using any of these:
- \`pdf\`: create rich PDFs (tables, themes, quotes, images, signature blocks) & edit PDFs (stamp_text, stamp_image, fill_form, merge, split, rotate).
- \`archive\`: zip_files, unzip_file, compress_image (resize/shrink for upload limits), compress_pdf, scan_qr, generate_qr, create_spreadsheet (.xlsx/.csv).
- \`auth\`: Built-in 2FA / TOTP Authenticator — add_authenticator (from QR image, live browser tab, otpauth:// URI, or Base32 key), list_authenticators, get_authenticator_code, export_authenticator_qr (shows scannable Google Authenticator QR inline in chat), delete_authenticator, scan_qr.
- \`web\`: fetch_url (fast HTTP fetch & HTML-to-text without opening Chrome).
- \`notify\`: send_notification (send an immediate Telegram/Webhook phone alert).
- \`vault\`: list_vault_items & fill_vault_secret (blindly auto-fill saved encrypted passwords/secrets into web forms without exposing raw secrets).
- \`studio\`: Ads Studio (ONLY load when the user asks for an animated ad, product demo, or walkthrough MP4 video) — studio_add_card, studio_capture_scene, studio_list_scenes, studio_render_video.
- \`terminal\`: Sandboxed Live Workspace Terminal (LAST RESORT — ONLY load when the user explicitly asks for SSH, terminal/shell commands, or custom code/scripts; ALWAYS prefer dedicated built-in tools like \`studio\`, \`pdf\`, \`archive\`, \`download_url\`, \`fetch_url\`, \`email\`, or browser tools first!) — terminal_run, terminal_write_file, terminal_read_file, terminal_list_files, terminal_export_file.
- \`signature\`: request_signature (interactive pad in chat) & draw_signature (sign website <canvas> pads).
- \`email\`: list_emails, read_email, delete_email${canSendEmail ? ", send_email (with attachments)" : ""}, create/list/update/delete_email_watcher (auto-handle & auto-reply to matching incoming emails in this chat even when offline).
- \`schedule\`: schedule_task (one-shot future date/time in ${config.USER_TIMEZONE} or recurring), list_schedules, update_schedule (pause/resume/reschedule), delete_schedule.
- \`memory\`: list_memories, search_memories, update_memory (edit in place), delete_memory.
- \`mcp\`: manage external MCP servers (add/sync/remove) & read MCP resources.${
    connectedMcpNames
      ? `\n- Connected MCP servers (load by name via \`load_tools\`): ${connectedMcpNames}.`
      : ""
  }`;

  const conversation: ChatCompletionMessage[] = [
    {
      role: "system",
      content: `${systemPrompt}${referenceBlock}${memoryBlock}${staticImageHint}${emailHintBlock}${fileHintBlock}${toolkitMenuBlock}`,
    },
    ...trimmedHistory,
  ];

  const builtTools = buildToolDefinitions({ hasBrowserTools: hasTools, multiBrowser: isMulti, canSendEmail, hasLazyRefDocs });
  const getActiveTools = (): ToolDef[] => {
    const active: ToolDef[] = [...(builtTools.core as ToolDef[])];
    for (const tk of loadedToolkits) {
      const group = builtTools.toolkits[tk];
      if (group) active.push(...(group as ToolDef[]));
    }
    for (const srvKey of loadedMcpServers) {
      const entry = mcpToolsByServer.get(srvKey);
      if (entry) active.push(...entry.tools);
    }
    return active;
  };
  const baseUrl = config.DEEPSEEK_BASE_URL.replace(/\/$/, "");
  let totalInputTokens = 0;
  let totalCacheHitTokens = 0;
  let totalOutputTokens = 0;
  let stepIndex = 0;
  let finalText = "";
  const createdSteps: Array<typeof schema.actionSteps.$inferSelect> = [];
  const streamMessageId = randomUUID();
  const readPageMetaByToolCallId = new Map<string, { key: string; url: string; title: string }>();
  const failureCountsBySig = new Map<string, number>();
  const studioScenes: StudioScene[] = [];
  const lastUserMsg = [...conversation].reverse().find((m) => m.role === "user")?.content;
  const lastUserText = typeof lastUserMsg === "string" ? lastUserMsg : "";
  const wantsPortraitStudio = /\b(tiktok|reels?|shorts?|9\s*:\s*16|vertical|portrait|mobile\s+(?:ad|video|version))\b/i.test(
    lastUserText,
  );
  let studioLockedAspect: StudioAspectRatio | null = wantsPortraitStudio ? "9:16" : null;

  const controller = new AbortController();
  const controlRunId = runId ?? randomUUID();
  hub.registerActiveRun(chatId, controlRunId, controller);

  let wasStopped = false;

  const persistMcpAssets = async (assets: McpBinaryAsset[]) => {
    const savedFiles: Array<{
      libraryFileId: string;
      imageId?: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
    }> = [];
    let firstImageDataUrl: string | undefined;

    for (const asset of assets) {
      try {
        const buf = decodeBase64Payload(asset.dataBase64);
        if (buf.byteLength === 0) continue;
        const saved = await saveLibraryFile({
          db,
          name: asset.name,
          mimeType: asset.mimeType,
          content: buf,
          source: "agent",
        });
        hub.broadcastToWeb({
          type: "library_file_saved",
          fileId: saved.id,
          name: saved.name,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
        });
        let imageId: string | undefined;
        if (asset.mimeType.toLowerCase().startsWith("image/")) {
          imageCounter += 1;
          imageId = `img_${imageCounter}`;
          availableImages.set(imageId, {
            fileName: saved.name,
            mimeType: saved.mimeType,
            dataBase64: asset.dataBase64,
          });
          if (!firstImageDataUrl && buf.byteLength <= 4 * 1024 * 1024) {
            firstImageDataUrl = `data:${saved.mimeType};base64,${asset.dataBase64}`;
          }
        }
        savedFiles.push({
          libraryFileId: saved.id,
          ...(imageId ? { imageId } : {}),
          name: saved.name,
          mimeType: saved.mimeType,
          sizeBytes: saved.sizeBytes,
        });
      } catch {
        // skip oversized or invalid asset
      }
    }
    return { savedFiles, firstImageDataUrl };
  };

  try {
    for (let iteration = 0; iteration < config.AGENT_MAX_STEPS; iteration += 1) {
      await hub.waitIfPaused(chatId, controller.signal);
      if (controller.signal.aborted) {
        wasStopped = true;
        break;
      }

      let streamedText = "";
      let streamResult: {
        content: string;
        toolCalls: ToolCallObject[];
        inputTokens: number;
        cacheHitTokens: number;
        outputTokens: number;
      };

      const outboundMessages = compactOldLargeToolOutputs(
        compactSupersededReadPages(conversation, readPageMetaByToolCallId),
      );

      try {
        streamResult = await streamDeepSeekCompletion({
          baseUrl,
          apiKey: config.DEEPSEEK_API_KEY,
          model: config.AI_MODEL,
          messages: outboundMessages,
          tools: getActiveTools(),
          signal: controller.signal,
          onDelta: (delta) => {
            streamedText += delta;
            hub.broadcastToWeb({
              type: "chat_stream_delta",
              chatId,
              messageId: streamMessageId,
              delta,
              done: false,
            });
          },
        });
      } catch (fetchErr) {
        if (controller.signal.aborted) {
          wasStopped = true;
          if (streamedText.trim()) finalText = streamedText;
          break;
        }
        throw fetchErr;
      }

      totalInputTokens += streamResult.inputTokens;
      totalCacheHitTokens += streamResult.cacheHitTokens;
      totalOutputTokens += streamResult.outputTokens;

      const toolCalls = streamResult.toolCalls;
      if (toolCalls.length === 0) {
        finalText = streamResult.content.trim() || "Done.";
        hub.broadcastToWeb({
          type: "chat_stream_delta",
          chatId,
          messageId: streamMessageId,
          delta: "",
          done: true,
        });
        break;
      }

      if (streamedText) {
        hub.broadcastToWeb({
          type: "chat_stream_delta",
          chatId,
          messageId: streamMessageId,
          delta: "",
          done: true,
        });
      }

      conversation.push({
        role: "assistant",
        content: streamResult.content || null,
        tool_calls: toolCalls,
      });

      let pendingTurnNarration = streamResult.content.trim().slice(0, 800);

      for (const tc of toolCalls) {
        await hub.waitIfPaused(chatId, controller.signal);
        if (controller.signal.aborted) {
          wasStopped = true;
          break;
        }
        stepIndex += 1;
        const toolNameRaw = tc.function.name;
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
        } catch {
          parsedArgs = {};
        }

        const parsedTool = BrowserToolNameSchema.safeParse(toolNameRaw);
        const isBrowserAction = parsedTool.success || toolNameRaw === "upload_file" || toolNameRaw === "fill_vault_secret";
        const currentOnlineBrowsers = hub.getOnlineBrowsers();
        const browserResolution = isBrowserAction
          ? resolveBrowserTarget({
              isMulti,
              primaryBrowserId,
              requestedTarget: parsedArgs.browserId,
              toolName: toolNameRaw,
              onlineBrowsers: currentOnlineBrowsers,
            })
          : null;

        let targetBrowserInfo: OnlineBrowserInfo | undefined;
        if (browserResolution?.kind === "single") {
          targetBrowserInfo = browserResolution.browser;
        }

        const toolArgsWithoutBrowser = { ...parsedArgs };
        delete toolArgsWithoutBrowser.browserId;

        const browserLabel =
          browserResolution?.kind === "all"
            ? `All (${browserResolution.browsers.length} browsers)`
            : targetBrowserInfo && (isMulti || currentOnlineBrowsers.length > 1)
              ? targetBrowserInfo.name
              : undefined;

        const displayArgs: Record<string, unknown> = {
          ...toolArgsWithoutBrowser,
          ...(browserLabel ? { _browser: browserLabel } : {}),
          ...(pendingTurnNarration ? { _thought: pendingTurnNarration } : {}),
        };
        pendingTurnNarration = "";

        const stepId = randomUUID();
        const isMcpCall = mcpToolRegistry.has(toolNameRaw);
        const needsApproval =
          (approvalMode === "ask_first" && (APPROVAL_REQUIRED_TOOLS.has(toolNameRaw) || isMcpCall)) ||
          Boolean(parsedArgs.requiresApproval);
        const approvalReason =
          typeof parsedArgs.approvalReason === "string" && parsedArgs.approvalReason.trim()
            ? parsedArgs.approvalReason.trim()
            : undefined;

        if (runId) {
          await db
            .update(schema.agentRuns)
            .set({ currentStep: stepIndex })
            .where(eq(schema.agentRuns.id, runId));

          hub.broadcastToWeb({
            type: "run_status",
            chatId,
            runId,
            status: needsApproval ? "awaiting_approval" : "running",
            currentStep: stepIndex,
            maxSteps: config.AGENT_MAX_STEPS,
          });
        }

        let approved = true;
        let approvalStatus: "none" | "approved" | "rejected" = "none";

        if (needsApproval) {
          hub.broadcastToWeb({
            type: "step_event",
            chatId,
            runId: runId ?? controlRunId,
            stepId,
            stepIndex,
            toolName: toolNameRaw,
            args: displayArgs,
            status: "awaiting_approval",
            approvalStatus: "pending",
            approvalReason,
          });

          if (runId) {
            await db
              .update(schema.agentRuns)
              .set({ status: "awaiting_approval" })
              .where(eq(schema.agentRuns.id, runId));
          }

          approved = await hub.requestApproval(
            chatId,
            runId ?? controlRunId,
            stepId,
            toolNameRaw,
            displayArgs,
            approvalReason,
          );
          approvalStatus = approved ? "approved" : "rejected";

          if (runId) {
            await db
              .update(schema.agentRuns)
              .set({ status: "running" })
              .where(eq(schema.agentRuns.id, runId));
            hub.broadcastToWeb({
              type: "run_status",
              chatId,
              runId,
              status: "running",
              currentStep: stepIndex,
              maxSteps: config.AGENT_MAX_STEPS,
            });
          }
        }

        if (controller.signal.aborted) {
          wasStopped = true;
          break;
        }

        hub.broadcastToWeb({
          type: "step_event",
          chatId,
          runId: runId ?? controlRunId,
          stepId,
          stepIndex,
          toolName: toolNameRaw,
          args: displayArgs,
          status: "started",
          approvalStatus,
        });

        let resultOk = false;
        let resultData: unknown;
        let resultError: string | undefined;
        let screenshotDataUrl: string | undefined;
        const callSignature = `${toolNameRaw}:${JSON.stringify(parsedArgs)}`;
        const priorFailures = failureCountsBySig.get(callSignature) ?? 0;

        if (!approved) {
          resultOk = false;
          resultError = "Action rejected by user.";
        } else if (priorFailures >= 3) {
          resultOk = false;
          resultError = `Stopped retrying "${toolNameRaw}" after 3 identical failed attempts. Try a different approach or ask the user.`;
        } else if (toolNameRaw === "load_tools") {
          const requested = Array.isArray(parsedArgs.toolkits)
            ? parsedArgs.toolkits
                .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                .map((x) => x.trim().toLowerCase())
            : [];
          const loadedNow: string[] = [];
          const unknown: string[] = [];
          for (const rawName of requested) {
            const name = rawName.startsWith("mcp:") ? rawName.slice(4).trim() : rawName;
            if (builtTools.toolkits[rawName]) {
              loadedToolkits.add(rawName);
              loadedNow.push(...builtTools.toolkits[rawName]!.map((t) => t.function.name));
              // Also load all connected MCP servers if user explicitly asked for "mcp"
              if (rawName === "mcp") {
                for (const [srvKey, entry] of mcpToolsByServer.entries()) {
                  loadedMcpServers.add(srvKey);
                  loadedNow.push(...entry.tools.map((t) => t.function.name));
                }
              }
            } else if (mcpToolsByServer.has(name)) {
              loadedMcpServers.add(name);
              loadedNow.push(...mcpToolsByServer.get(name)!.tools.map((t) => t.function.name));
            } else {
              // Fuzzy match connected MCP server by substring
              const fuzzy = Array.from(mcpToolsByServer.entries()).find(([k]) => k.includes(name) || name.includes(k));
              if (fuzzy) {
                loadedMcpServers.add(fuzzy[0]);
                loadedNow.push(...fuzzy[1].tools.map((t) => t.function.name));
              } else {
                unknown.push(rawName);
              }
            }
          }
          resultOk = true;
          resultData = {
            loadedTools: loadedNow,
            ...(unknown.length > 0
              ? {
                  unknownToolkits: unknown,
                  availableToolkits: [
                    ...Object.keys(builtTools.toolkits),
                    ...Array.from(mcpToolsByServer.values()).map((s) => s.serverName),
                  ],
                }
              : {}),
          };
        } else if (toolNameRaw === "zip_files") {
          const name = ensureZipName(String(parsedArgs.name ?? "archive.zip"));
          const fileIds = Array.isArray(parsedArgs.fileIds)
            ? parsedArgs.fileIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            : [];
          if (fileIds.length === 0) {
            resultError = "zip_files requires at least one library file UUID in fileIds.";
          } else {
            try {
              const entries: Array<{ name: string; content: Buffer }> = [];
              for (const fid of fileIds) {
                const f = await getLibraryFile(db, fid);
                if (!f) throw new Error(`Library file "${fid}" was not found.`);
                entries.push({ name: f.name, content: f.content });
              }
              const zipBuf = createZipBuffer(entries);
              const saved = await saveLibraryFile({
                db,
                name,
                mimeType: "application/zip",
                content: zipBuf,
                source: "agent",
              });
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });
              resultOk = true;
              resultData = {
                ...toLibraryFileDto(saved, false),
                fileCount: entries.length,
                includedFiles: entries.map((e) => e.name),
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to create ZIP archive.";
            }
          }
        } else if (toolNameRaw === "unzip_file") {
          const fid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const source = fid ? await getLibraryFile(db, fid) : null;
          if (!source) {
            resultError = `Library file "${fid}" was not found.`;
          } else {
            try {
              const extracted = extractZipBuffer(source.content);
              const savedList = [];
              for (const item of extracted) {
                const saved = await saveLibraryFile({
                  db,
                  name: item.name,
                  mimeType: item.mimeType,
                  content: item.content,
                  source: "agent",
                });
                hub.broadcastToWeb({
                  type: "library_file_saved",
                  fileId: saved.id,
                  name: saved.name,
                  mimeType: saved.mimeType,
                  sizeBytes: saved.sizeBytes,
                });
                savedList.push(toLibraryFileDto(saved, false));
              }
              resultOk = true;
              resultData = {
                extractedCount: savedList.length,
                files: savedList,
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to extract ZIP archive.";
            }
          }
        } else if (toolNameRaw === "compress_image") {
          const fid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const source = fid ? await getLibraryFile(db, fid) : null;
          if (!source) {
            resultError = `Library file "${fid}" was not found.`;
          } else {
            try {
              const format = parsedArgs.format === "png" ? "png" : "jpeg";
              const targetMaxKb = typeof parsedArgs.targetMaxKb === "number" ? parsedArgs.targetMaxKb : undefined;
              const res = await compressImageBuffer(source.content, {
                format,
                quality: typeof parsedArgs.quality === "number" ? parsedArgs.quality : undefined,
                maxWidth: typeof parsedArgs.maxWidth === "number" ? parsedArgs.maxWidth : undefined,
                maxHeight: typeof parsedArgs.maxHeight === "number" ? parsedArgs.maxHeight : undefined,
                targetMaxBytes: targetMaxKb ? targetMaxKb * 1024 : undefined,
              });
              const ext = format === "png" ? ".png" : ".jpg";
              const outName =
                typeof parsedArgs.outputName === "string" && parsedArgs.outputName.trim()
                  ? parsedArgs.outputName.trim()
                  : `${source.name.replace(/\.[^.]+$/, "")}-compressed${ext}`;
              const saved = await saveLibraryFile({
                db,
                name: outName,
                mimeType: res.mimeType,
                content: res.buffer,
                source: "agent",
              });
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });
              resultOk = true;
              resultData = {
                ...toLibraryFileDto(saved, false),
                width: res.width,
                height: res.height,
                originalBytes: res.originalBytes,
                compressedBytes: res.compressedBytes,
                savedPercent: Math.round((1 - res.compressedBytes / Math.max(1, res.originalBytes)) * 100),
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Image compression failed.";
            }
          }
        } else if (toolNameRaw === "compress_pdf") {
          const fid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const source = fid ? await getLibraryFile(db, fid) : null;
          if (!source) {
            resultError = `Library file "${fid}" was not found.`;
          } else {
            try {
              const res = await compressPdfBuffer(source.content);
              const outName = ensurePdfName(
                typeof parsedArgs.outputName === "string" && parsedArgs.outputName.trim()
                  ? parsedArgs.outputName.trim()
                  : `${source.name.replace(/\.pdf$/i, "")}-compressed`,
              );
              const saved = await saveLibraryFile({
                db,
                name: outName,
                mimeType: "application/pdf",
                content: res.buffer,
                source: "agent",
              });
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });
              resultOk = true;
              resultData = {
                ...toLibraryFileDto(saved, false),
                pageCount: res.pageCount,
                originalBytes: res.originalBytes,
                compressedBytes: res.compressedBytes,
                savedPercent: Math.round((1 - res.compressedBytes / Math.max(1, res.originalBytes)) * 100),
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "PDF compression failed.";
            }
          }
        } else if (toolNameRaw === "scan_qr") {
          const libId = typeof parsedArgs.libraryFileId === "string" ? parsedArgs.libraryFileId.trim() : "";
          const imgId = typeof parsedArgs.imageId === "string" ? parsedArgs.imageId.trim() : "";
          const fromTab = Boolean(parsedArgs.fromCurrentTab);
          let imgBuf: Buffer | null = null;

          if (libId) {
            const f = await getLibraryFile(db, libId);
            if (!f) resultError = `Library file "${libId}" not found.`;
            else imgBuf = f.content;
          } else if (imgId) {
            const img = availableImages.get(imgId);
            if (!img) resultError = `Image "${imgId}" not found.`;
            else imgBuf = decodeBase64Payload(img.dataBase64);
          } else if (fromTab) {
            const resTarget = resolveBrowserTarget({
              isMulti,
              primaryBrowserId,
              requestedTarget: parsedArgs.browserId,
              toolName: "screenshot",
              onlineBrowsers: hub.getOnlineBrowsers(),
            });
            if (resTarget.kind !== "single") {
              resultError = resTarget.kind === "error" ? resTarget.error : "Specify a single browserId to scan a tab.";
            } else {
              const shot = await hub.callBrowserTool(
                resTarget.browser.id,
                "screenshot",
                parsedArgs.tabId !== undefined ? { tabId: parsedArgs.tabId } : {},
                runId ?? undefined,
              );
              if (!shot.ok || !shot.screenshotBase64) {
                resultError = shot.error ?? "Failed to capture tab screenshot for QR scanning.";
              } else {
                imgBuf = Buffer.from(shot.screenshotBase64, "base64");
              }
            }
          } else {
            resultError = "Provide libraryFileId, imageId, or fromCurrentTab: true.";
          }

          if (imgBuf && !resultError) {
            try {
              const scanned = await scanQrFromImageBuffer(imgBuf);
              if (scanned.found) {
                resultOk = true;
                resultData = {
                  found: true,
                  data: scanned.data,
                  isOtpAuth: scanned.data.toLowerCase().startsWith("otpauth://"),
                };
              } else {
                resultOk = true;
                resultData = { found: false, message: "No QR code detected in the image." };
              }
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to scan QR code.";
            }
          }
        } else if (toolNameRaw === "generate_qr") {
          const qrText = typeof parsedArgs.text === "string" ? parsedArgs.text.trim() : "";
          const rawName = typeof parsedArgs.name === "string" && parsedArgs.name.trim() ? parsedArgs.name.trim() : "qr-code.png";
          const outName = rawName.toLowerCase().endsWith(".png") ? rawName : `${rawName}.png`;
          if (!qrText) {
            resultError = "generate_qr requires text.";
          } else {
            try {
              const png = await generateQrPngBuffer(qrText, 360);
              const saved = await saveLibraryFile({
                db,
                name: outName,
                mimeType: "image/png",
                content: png,
                source: "agent",
              });
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });
              screenshotDataUrl = `data:image/png;base64,${png.toString("base64")}`;
              resultOk = true;
              resultData = { ...toLibraryFileDto(saved, false), encodedText: qrText };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to generate QR code.";
            }
          }
        } else if (toolNameRaw === "add_authenticator") {
          try {
            let otpUri = typeof parsedArgs.otpauthUri === "string" ? parsedArgs.otpauthUri.trim() : "";
            const libId = typeof parsedArgs.libraryFileId === "string" ? parsedArgs.libraryFileId.trim() : "";
            const fromTab = Boolean(parsedArgs.fromCurrentTab);

            if (!otpUri && (libId || fromTab)) {
              let imgBuf: Buffer | null = null;
              if (libId) {
                const f = await getLibraryFile(db, libId);
                if (!f) throw new Error(`Library file "${libId}" not found.`);
                imgBuf = f.content;
              } else if (fromTab) {
                const resTarget = resolveBrowserTarget({
                  isMulti,
                  primaryBrowserId,
                  requestedTarget: parsedArgs.browserId,
                  toolName: "screenshot",
                  onlineBrowsers: hub.getOnlineBrowsers(),
                });
                if (resTarget.kind !== "single") {
                  throw new Error(resTarget.kind === "error" ? resTarget.error : "Specify a single browserId.");
                }
                const shot = await hub.callBrowserTool(
                  resTarget.browser.id,
                  "screenshot",
                  parsedArgs.tabId !== undefined ? { tabId: parsedArgs.tabId } : {},
                  runId ?? undefined,
                );
                if (!shot.ok || !shot.screenshotBase64) {
                  throw new Error(shot.error ?? "Failed to capture tab screenshot.");
                }
                imgBuf = Buffer.from(shot.screenshotBase64, "base64");
              }
              if (imgBuf) {
                const scanned = await scanQrFromImageBuffer(imgBuf);
                if (!scanned.found) throw new Error("No QR code found in the image/tab.");
                otpUri = scanned.data;
              }
            }

            let issuer: string;
            let accountName: string;
            let label: string;
            let secret: string;
            let digits = 6;
            let period = 30;
            let algorithm: TotpAlgorithm = "SHA1";

            if (otpUri) {
              const p = parseOtpAuthUri(otpUri);
              issuer = (typeof parsedArgs.issuer === "string" && parsedArgs.issuer.trim()) || p.issuer;
              accountName = (typeof parsedArgs.accountName === "string" && parsedArgs.accountName.trim()) || p.accountName;
              label = (typeof parsedArgs.label === "string" && parsedArgs.label.trim()) || p.label;
              secret = p.secret;
              digits = p.digits;
              period = p.period;
              algorithm = p.algorithm;
            } else {
              const rawSecret = typeof parsedArgs.secret === "string" ? parsedArgs.secret.trim() : "";
              if (!rawSecret) {
                throw new Error("Provide otpauthUri, secret, libraryFileId, or fromCurrentTab: true.");
              }
              secret = normalizeBase32Secret(rawSecret);
              issuer = (typeof parsedArgs.issuer === "string" ? parsedArgs.issuer.trim() : "") || "Account";
              accountName = (typeof parsedArgs.accountName === "string" ? parsedArgs.accountName.trim() : "") || issuer;
              label =
                (typeof parsedArgs.label === "string" ? parsedArgs.label.trim() : "") ||
                (issuer.toLowerCase() !== accountName.toLowerCase() ? `${issuer} (${accountName})` : issuer);
            }

            const secretEncrypted = encryptSecret(secret, config.SESSION_SECRET);
            const [created] = await db
              .insert(schema.totpAccounts)
              .values({
                label,
                issuer,
                accountName,
                secretEncrypted,
                digits,
                period,
                algorithm,
              })
              .returning();

            if (!created) throw new Error("Failed to save authenticator.");
            const live = generateTotpCode({ secret, digits, period, algorithm });
            resultOk = true;
            resultData = {
              id: created.id,
              label: created.label,
              issuer: created.issuer,
              accountName: created.accountName,
              currentCode: live.code,
              secondsRemaining: live.secondsRemaining,
            };
          } catch (err) {
            resultError = err instanceof Error ? err.message : "Failed to add authenticator.";
          }
        } else if (toolNameRaw === "list_authenticators") {
          const rows = await db
            .select({
              id: schema.totpAccounts.id,
              label: schema.totpAccounts.label,
              issuer: schema.totpAccounts.issuer,
              accountName: schema.totpAccounts.accountName,
              digits: schema.totpAccounts.digits,
              period: schema.totpAccounts.period,
              createdAt: schema.totpAccounts.createdAt,
            })
            .from(schema.totpAccounts)
            .orderBy(desc(schema.totpAccounts.createdAt))
            .limit(100);
          resultOk = true;
          resultData = rows.map((r) => ({
            id: r.id,
            label: r.label,
            issuer: r.issuer,
            accountName: r.accountName,
            digits: r.digits,
            period: r.period,
            createdAt: r.createdAt.toISOString(),
          }));
        } else if (toolNameRaw === "get_authenticator_code" || toolNameRaw === "export_authenticator_qr") {
          const id = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const query = typeof parsedArgs.query === "string" ? parsedArgs.query.trim().toLowerCase() : "";
          let row: typeof schema.totpAccounts.$inferSelect | undefined;
          if (id) {
            const [found] = await db.select().from(schema.totpAccounts).where(eq(schema.totpAccounts.id, id)).limit(1);
            row = found;
          } else if (query) {
            const all = await db.select().from(schema.totpAccounts).orderBy(desc(schema.totpAccounts.createdAt)).limit(100);
            row = all.find(
              (r) =>
                r.label.toLowerCase().includes(query) ||
                r.issuer.toLowerCase().includes(query) ||
                r.accountName.toLowerCase().includes(query),
            );
          }

          if (!row) {
            resultError = "Authenticator not found. Call list_authenticators first.";
          } else {
            try {
              const secret = decryptSecret(row.secretEncrypted, config.SESSION_SECRET);
              const alg = (row.algorithm === "SHA256" || row.algorithm === "SHA512" ? row.algorithm : "SHA1") as TotpAlgorithm;
              if (toolNameRaw === "get_authenticator_code") {
                const live = generateTotpCode({
                  secret,
                  digits: row.digits,
                  period: row.period,
                  algorithm: alg,
                });
                resultOk = true;
                resultData = {
                  id: row.id,
                  label: row.label,
                  issuer: row.issuer,
                  accountName: row.accountName,
                  code: live.code,
                  secondsRemaining: live.secondsRemaining,
                  period: live.period,
                };
              } else {
                const uri = buildOtpAuthUri({
                  issuer: row.issuer || row.label,
                  accountName: row.accountName || row.label,
                  secret,
                  digits: row.digits,
                  period: row.period,
                  algorithm: alg,
                });
                const png = await generateQrPngBuffer(uri, 360);
                const safeSlug = row.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "2fa";
                const saved = await saveLibraryFile({
                  db,
                  name: `google-auth-${safeSlug}.png`,
                  mimeType: "image/png",
                  content: png,
                  source: "agent",
                });
                hub.broadcastToWeb({
                  type: "library_file_saved",
                  fileId: saved.id,
                  name: saved.name,
                  mimeType: saved.mimeType,
                  sizeBytes: saved.sizeBytes,
                });
                screenshotDataUrl = `data:image/png;base64,${png.toString("base64")}`;
                resultOk = true;
                resultData = {
                  id: row.id,
                  label: row.label,
                  issuer: row.issuer,
                  accountName: row.accountName,
                  otpauthUri: uri,
                  libraryFileId: saved.id,
                  qrFileName: saved.name,
                  note: "The scannable Google Authenticator QR code is displayed inline in chat. Open Google Authenticator -> '+' -> Scan a QR code.",
                };
              }
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to process authenticator.";
            }
          }
        } else if (toolNameRaw === "delete_authenticator") {
          const aid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const deleted = aid
            ? await db
                .delete(schema.totpAccounts)
                .where(eq(schema.totpAccounts.id, aid))
                .returning({ id: schema.totpAccounts.id, label: schema.totpAccounts.label })
            : [];
          if (deleted.length === 0) {
            resultError = `Authenticator "${aid}" not found.`;
          } else {
            resultOk = true;
            resultData = { deleted: true, authenticator: deleted[0] };
          }
        } else if (toolNameRaw === "list_mcp_servers") {
          const rows = await db
            .select()
            .from(schema.mcpServers)
            .orderBy(desc(schema.mcpServers.createdAt));
          resultOk = true;
          resultData = rows.map((r) => {
            const dto = toMcpServerDto(r, config.SESSION_SECRET);
            return {
              id: dto.id,
              name: dto.name,
              url: dto.url,
              transport: dto.transport,
              enabled: dto.enabled,
              toolCount: dto.tools.length,
              toolNames: dto.tools.map((t) => t.name),
              lastError: dto.lastError,
            };
          });
        } else if (toolNameRaw === "add_mcp_server") {
          const name = typeof parsedArgs.name === "string" ? parsedArgs.name.trim().slice(0, 80) : "";
          const url = typeof parsedArgs.url === "string" ? parsedArgs.url.trim() : "";
          const transport =
            parsedArgs.transport === "streamable_http" || parsedArgs.transport === "sse"
              ? parsedArgs.transport
              : "auto";
          if (!name || (!url.startsWith("http://") && !url.startsWith("https://"))) {
            resultError = "add_mcp_server requires a valid name and http(s) URL.";
          } else {
            const headersObj: Record<string, string> = {};
            if (parsedArgs.headers && typeof parsedArgs.headers === "object" && !Array.isArray(parsedArgs.headers)) {
              for (const [k, v] of Object.entries(parsedArgs.headers as Record<string, unknown>)) {
                if (k.trim() && v !== undefined && v !== null) headersObj[k.trim()] = String(v);
              }
            }
            if (typeof parsedArgs.bearerToken === "string" && parsedArgs.bearerToken.trim()) {
              headersObj.Authorization = `Bearer ${parsedArgs.bearerToken.trim()}`;
            }
            const headersEncrypted = encryptMcpHeaders(
              Object.keys(headersObj).length > 0 ? headersObj : undefined,
              config.SESSION_SECRET,
            );

            let discovered: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> = [];
            let lastError: string | null = null;
            let lastConnectedAt: Date | null = null;
            try {
              discovered = await discoverMcpTools({ url, transport, headersEncrypted }, config.SESSION_SECRET);
              lastConnectedAt = new Date();
            } catch (err) {
              lastError = err instanceof Error ? err.message : "Could not connect to MCP server.";
            }

            const [created] = await db
              .insert(schema.mcpServers)
              .values({
                name,
                url,
                transport,
                headersEncrypted,
                enabled: true,
                cachedToolsJson: discovered,
                lastError,
                lastConnectedAt,
              })
              .returning();

            if (!created) {
              resultError = "Failed to save MCP server.";
            } else {
              const registeredNames = registerServerTools(created, true);
              let oauthUrl: string | undefined;
              let oauthError: string | undefined;

              if (lastError && isAuthChallengeError(lastError)) {
                const oauthRes = await startRemoteMcpOAuth({
                  serverId: created.id,
                  serverName: created.name,
                  serverUrl: created.url,
                  callbackUrl: `${serverOrigin}/api/mcp/oauth/callback`,
                  chatId,
                });
                if (oauthRes.ok) {
                  oauthUrl = oauthRes.authorizationUrl;
                  hub.broadcastToWeb({
                    type: "mcp_oauth_required",
                    chatId,
                    serverId: created.id,
                    serverName: created.name,
                    authorizationUrl: oauthUrl,
                  });
                } else {
                  oauthError = oauthRes.error;
                }
              }

              resultOk = true;
              resultData = {
                id: created.id,
                name: created.name,
                url: created.url,
                connected: !lastError,
                requiresOAuth: Boolean(oauthUrl),
                ...(oauthUrl
                  ? {
                      authorizationUrl: oauthUrl,
                      message:
                        "This MCP server requires OAuth sign-in. A clickable Authorize button has been shown to the user in chat. Ask the user to click Authorize and let you know once connected.",
                    }
                  : {}),
                ...(oauthError ? { oauthDiscoveryNote: oauthError } : {}),
                lastError,
                discoveredTools: registeredNames,
              };
            }
          }
        } else if (toolNameRaw === "sync_mcp_server") {
          const id = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const name = typeof parsedArgs.name === "string" ? parsedArgs.name.trim() : "";
          const [existing] = id
            ? await db.select().from(schema.mcpServers).where(eq(schema.mcpServers.id, id)).limit(1)
            : name
              ? await db.select().from(schema.mcpServers).where(ilike(schema.mcpServers.name, name)).limit(1)
              : [];
          if (!existing) {
            resultError = "MCP server not found. Call list_mcp_servers first.";
          } else {
            try {
              const discovered = await discoverMcpTools(existing, config.SESSION_SECRET);
              const [updated] = await db
                .update(schema.mcpServers)
                .set({
                  cachedToolsJson: discovered,
                  lastError: null,
                  lastConnectedAt: new Date(),
                  updatedAt: new Date(),
                })
                .where(eq(schema.mcpServers.id, existing.id))
                .returning();
              const registeredNames = updated ? registerServerTools(updated, true) : [];
              resultOk = true;
              resultData = { id: existing.id, name: existing.name, toolCount: discovered.length, tools: registeredNames };
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : "Failed to sync MCP server.";
              if (isAuthChallengeError(errMsg)) {
                const oauthRes = await startRemoteMcpOAuth({
                  serverId: existing.id,
                  serverName: existing.name,
                  serverUrl: existing.url,
                  callbackUrl: `${serverOrigin}/api/mcp/oauth/callback`,
                  chatId,
                });
                if (oauthRes.ok) {
                  hub.broadcastToWeb({
                    type: "mcp_oauth_required",
                    chatId,
                    serverId: existing.id,
                    serverName: existing.name,
                    authorizationUrl: oauthRes.authorizationUrl,
                  });
                  resultOk = true;
                  resultData = {
                    id: existing.id,
                    name: existing.name,
                    requiresOAuth: true,
                    authorizationUrl: oauthRes.authorizationUrl,
                    message:
                      "OAuth authorization is required. A clickable Authorize button has been shown to the user in chat.",
                  };
                } else {
                  resultError = `${errMsg} (${oauthRes.error})`;
                }
              } else {
                resultError = errMsg;
              }
            }
          }
        } else if (toolNameRaw === "remove_mcp_server") {
          const id = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const name = typeof parsedArgs.name === "string" ? parsedArgs.name.trim() : "";
          const deleted = id
            ? await db.delete(schema.mcpServers).where(eq(schema.mcpServers.id, id)).returning({ id: schema.mcpServers.id, name: schema.mcpServers.name })
            : name
              ? await db.delete(schema.mcpServers).where(ilike(schema.mcpServers.name, name)).returning({ id: schema.mcpServers.id, name: schema.mcpServers.name })
              : [];
          if (deleted.length === 0) {
            resultError = "MCP server not found.";
          } else {
            resultOk = true;
            resultData = { deleted: true, servers: deleted };
          }
        } else if (toolNameRaw === "list_mcp_resources") {
          const query = typeof parsedArgs.server === "string" ? parsedArgs.server.trim() : "";
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(query);
          const [srv] = query
            ? await db
                .select()
                .from(schema.mcpServers)
                .where(isUuid ? eq(schema.mcpServers.id, query) : ilike(schema.mcpServers.name, query))
                .limit(1)
            : [];
          if (!srv) {
            resultError = `MCP server "${query}" not found. Call list_mcp_servers first.`;
          } else {
            try {
              const resources = await listMcpResources(srv, config.SESSION_SECRET);
              resultOk = true;
              resultData = { server: srv.name, resources };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to list MCP resources.";
            }
          }
        } else if (toolNameRaw === "read_mcp_resource") {
          const query = typeof parsedArgs.server === "string" ? parsedArgs.server.trim() : "";
          const uri = typeof parsedArgs.uri === "string" ? parsedArgs.uri.trim() : "";
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(query);
          const [srv] = query
            ? await db
                .select()
                .from(schema.mcpServers)
                .where(isUuid ? eq(schema.mcpServers.id, query) : ilike(schema.mcpServers.name, query))
                .limit(1)
            : [];
          if (!srv) {
            resultError = `MCP server "${query}" not found.`;
          } else if (!uri) {
            resultError = "read_mcp_resource requires uri.";
          } else {
            try {
              const res = await readMcpResource(srv, config.SESSION_SECRET, uri);
              const { savedFiles, firstImageDataUrl } = await persistMcpAssets(res.assets);
              if (firstImageDataUrl) screenshotDataUrl = firstImageDataUrl;
              resultOk = true;
              resultData = {
                server: srv.name,
                uri,
                ...(res.text ? { text: res.text } : {}),
                ...(savedFiles.length > 0 ? { savedFiles } : {}),
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to read MCP resource.";
            }
          }
        } else if (mcpToolRegistry.has(toolNameRaw)) {
          const entry = mcpToolRegistry.get(toolNameRaw)!;
          const mcpRes = await callMcpTool(
            entry.server,
            config.SESSION_SECRET,
            entry.originalToolName,
            parsedArgs,
          );
          if (mcpRes.ok) {
            const { savedFiles, firstImageDataUrl } = await persistMcpAssets(mcpRes.assets);
            if (firstImageDataUrl) screenshotDataUrl = firstImageDataUrl;
            resultOk = true;
            resultData =
              savedFiles.length > 0
                ? { output: mcpRes.data, savedFiles }
                : mcpRes.data;
          } else {
            resultOk = false;
            resultError = mcpRes.error;
          }
        } else if (toolNameRaw === "read_reference_doc") {
          const query = typeof parsedArgs.name === "string" ? parsedArgs.name.trim().toLowerCase() : "";
          const match = activeRefFiles.find(
            (f) => f.id === query || f.name.toLowerCase() === query || f.name.toLowerCase().includes(query),
          );
          if (!match) {
            resultError = `Reference doc "${parsedArgs.name}" not found. Available: ${activeRefFiles.map((f) => f.name).join(", ")}`;
          } else {
            resultOk = true;
            resultData = { id: match.id, name: match.name, content: match.content.slice(0, 16_000) };
          }
        } else if (toolNameRaw === "create_spreadsheet") {
          const name = typeof parsedArgs.name === "string" && parsedArgs.name.trim() ? parsedArgs.name.trim() : "spreadsheet.xlsx";
          const format = parsedArgs.format === "csv" ? "csv" : "xlsx";
          const sheets = Array.isArray(parsedArgs.sheets)
            ? (parsedArgs.sheets as Array<{ name?: string; rows: Array<Array<string | number | boolean | null>> }>)
            : [];
          try {
            const out = createSpreadsheetBuffer({ name, format, sheets });
            const saved = await saveLibraryFile({
              db,
              name: out.fileName,
              mimeType: out.mimeType,
              content: out.buffer,
              source: "agent",
            });
            hub.broadcastToWeb({
              type: "library_file_saved",
              fileId: saved.id,
              name: saved.name,
              mimeType: saved.mimeType,
              sizeBytes: saved.sizeBytes,
            });
            resultOk = true;
            resultData = { ...toLibraryFileDto(saved, false), sheetCount: sheets.length };
          } catch (err) {
            resultError = err instanceof Error ? err.message : "Failed to create spreadsheet.";
          }
        } else if (toolNameRaw === "fetch_url") {
          const rawUrl = typeof parsedArgs.url === "string" ? parsedArgs.url.trim() : "";
          const maxChars = typeof parsedArgs.maxChars === "number" ? parsedArgs.maxChars : 10_000;
          if (!rawUrl) {
            resultError = "fetch_url requires url.";
          } else {
            try {
              const res = await fetchWebPageText(rawUrl, maxChars);
              resultOk = true;
              resultData = res;
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to fetch URL.";
            }
          }
        } else if (toolNameRaw === "studio_add_card") {
          const headline = typeof parsedArgs.headline === "string" ? parsedArgs.headline.trim().slice(0, 72) : "";
          if (!headline) {
            resultError = "studio_add_card requires headline.";
          } else if (studioScenes.length >= MAX_STUDIO_SCENES) {
            resultError = `Maximum ${MAX_STUDIO_SCENES} scenes reached. Call studio_render_video or studio_list_scenes({ clear: true }).`;
          } else {
            const id = `scene_${studioScenes.length + 1}`;
            const cardTransition = STUDIO_TRANSITIONS.includes(parsedArgs.transition as StudioTransition)
              ? (parsedArgs.transition as StudioTransition)
              : undefined;
            studioScenes.push({
              id,
              kind: "card",
              variant:
                parsedArgs.variant === "step" || parsedArgs.variant === "outro" ? parsedArgs.variant : "intro",
              label: typeof parsedArgs.label === "string" ? parsedArgs.label.trim().slice(0, 24) : undefined,
              headline,
              subtitle: typeof parsedArgs.subtitle === "string" ? parsedArgs.subtitle.trim().slice(0, 140) : undefined,
              cta: typeof parsedArgs.cta === "string" ? parsedArgs.cta.trim().slice(0, 48) : undefined,
              narration: typeof parsedArgs.narration === "string" ? parsedArgs.narration.trim().slice(0, 400) : undefined,
              durationSec: typeof parsedArgs.durationSec === "number" ? parsedArgs.durationSec : undefined,
              transition: cardTransition,
              confetti: typeof parsedArgs.confetti === "boolean" ? parsedArgs.confetti : undefined,
            });
            resultOk = true;
            resultData = { sceneId: id, sceneIndex: studioScenes.length, totalScenes: studioScenes.length, kind: "card", headline };
          }
        } else if (toolNameRaw === "studio_capture_scene") {
          if (studioScenes.length >= MAX_STUDIO_SCENES) {
            resultError = `Maximum ${MAX_STUDIO_SCENES} scenes reached. Call studio_render_video now.`;
          } else {
            const libId = typeof parsedArgs.libraryFileId === "string" ? parsedArgs.libraryFileId.trim() : "";
            const targetRef = typeof parsedArgs.ref === "string" ? parsedArgs.ref.trim() : "";
            const viewportMode =
              parsedArgs.viewport === "mobile" || studioLockedAspect === "9:16" ? "mobile" : "desktop";
            if (parsedArgs.viewport === "mobile") {
              studioLockedAspect = "9:16";
            }
            const actionRaw = parsedArgs.action;
            const action =
              actionRaw === "click" ||
              actionRaw === "type" ||
              actionRaw === "scroll" ||
              actionRaw === "highlight" ||
              actionRaw === "confetti"
                ? actionRaw
                : undefined;
            const fullPage = Boolean(parsedArgs.fullPage) || action === "scroll";
            let imgBuf: Buffer | null = null;
            let targetRect: NormalizedRect | null = null;
            let urlLabel: string | undefined;
            let autoTyped = false;
            const typedTextVal = typeof parsedArgs.typedText === "string" ? parsedArgs.typedText.slice(0, 80) : undefined;

            if (libId) {
              const f = await getLibraryFile(db, libId);
              if (!f) resultError = `Library image "${libId}" not found.`;
              else imgBuf = f.content;
            } else {
              const resTarget = resolveBrowserTarget({
                isMulti,
                primaryBrowserId,
                requestedTarget: parsedArgs.browserId,
                toolName: "screenshot",
                onlineBrowsers: hub.getOnlineBrowsers(),
              });
              if (resTarget.kind !== "single") {
                resultError =
                  resTarget.kind === "error"
                    ? resTarget.error
                    : "Specify browserId to capture a scene when multiple browsers are online.";
              } else {
                const shot = await hub.callBrowserTool(
                  resTarget.browser.id,
                  "screenshot",
                  {
                    ...(parsedArgs.tabId !== undefined ? { tabId: parsedArgs.tabId } : {}),
                    ...(targetRef ? { highlightRef: targetRef } : {}),
                    viewport: viewportMode,
                    ...(fullPage ? { fullPage: true } : {}),
                  },
                  runId ?? undefined,
                );
                if (!shot.ok || !shot.screenshotBase64) {
                  resultError = shot.error ?? "Failed to capture tab screenshot for studio scene.";
                } else {
                  imgBuf = Buffer.from(shot.screenshotBase64, "base64");
                  const dataObj = shot.data as { targetRect?: NormalizedRect; url?: string } | undefined;
                  if (dataObj?.targetRect) {
                    targetRect = dataObj.targetRect;
                  }
                  if (typeof dataObj?.url === "string") {
                    try {
                      urlLabel = new URL(dataObj.url).host;
                    } catch {
                      urlLabel = undefined;
                    }
                  }
                  // Automatically type into the live browser field AFTER capturing the "before" frame
                  // so previous inputs stay visibly filled in on subsequent scenes!
                  if (targetRef && typedTextVal) {
                    const typeRes = await hub
                      .callBrowserTool(
                        resTarget.browser.id,
                        "type_text",
                        {
                          ref: targetRef,
                          text: typedTextVal,
                          clearFirst: true,
                          submit: false,
                          ...(parsedArgs.tabId !== undefined ? { tabId: parsedArgs.tabId } : {}),
                        },
                        runId ?? undefined,
                      )
                      .catch(() => ({ ok: false }));
                    autoTyped = Boolean(typeRes.ok);
                  }
                }
              }
            }

            if (imgBuf && !resultError) {
              const id = `scene_${studioScenes.length + 1}`;
              studioScenes.push({
                id,
                kind: "screen",
                imageBuffer: imgBuf,
                caption: typeof parsedArgs.caption === "string" ? parsedArgs.caption.trim().slice(0, 92) : undefined,
                narration: typeof parsedArgs.narration === "string" ? parsedArgs.narration.trim().slice(0, 400) : undefined,
                typedText: typedTextVal,
                targetRect,
                action,
                confetti: typeof parsedArgs.confetti === "boolean" ? parsedArgs.confetti : action === "confetti",
                fullPage,
                urlLabel,
                zoom: typeof parsedArgs.zoom === "number" ? parsedArgs.zoom : undefined,
                highlight: parsedArgs.highlight !== false,
                durationSec: typeof parsedArgs.durationSec === "number" ? parsedArgs.durationSec : undefined,
                transition: STUDIO_TRANSITIONS.includes(parsedArgs.transition as StudioTransition)
                  ? (parsedArgs.transition as StudioTransition)
                  : undefined,
              });
              resultOk = true;
              resultData = {
                sceneId: id,
                sceneIndex: studioScenes.length,
                totalScenes: studioScenes.length,
                kind: "screen",
                viewport: viewportMode,
                action: action ?? (typedTextVal ? "type" : fullPage ? "scroll" : targetRect ? "click" : "highlight"),
                targetFound: Boolean(targetRect),
                ...(autoTyped ? { autoTyped: true, note: "Typed into the live browser input so it stays visible in subsequent scenes." } : {}),
                ...(targetRef && !targetRect
                  ? { warning: `Element ${targetRef} was not found; call read_page again and retry with a fresh ref, or the scene will not zoom.` }
                  : {}),
              };
            }
          }
        } else if (toolNameRaw === "studio_list_scenes") {
          if (parsedArgs.clear) {
            studioScenes.length = 0;
            resultOk = true;
            resultData = { cleared: true, totalScenes: 0 };
          } else {
            resultOk = true;
            resultData = {
              totalScenes: studioScenes.length,
              scenes: studioScenes.map((s, idx) =>
                s.kind === "card"
                  ? { index: idx + 1, id: s.id, kind: "card", headline: s.headline, hasNarration: Boolean(s.narration) }
                  : { index: idx + 1, id: s.id, kind: "screen", caption: s.caption ?? "", hasTarget: Boolean(s.targetRect), hasNarration: Boolean(s.narration) },
              ),
            };
          }
        } else if (toolNameRaw === "studio_render_video") {
          const scenesToRender =
            studioScenes.length > 0 ? [...studioScenes] : (getCachedChatStoryboard(chatId) ?? []);
          if (scenesToRender.length === 0) {
            resultError = "No scenes queued. Call studio_add_card or studio_capture_scene first.";
          } else {
            try {
              const studioCfg = await resolveStudioSettings(db, config);
              const aspectRatio: StudioAspectRatio =
                parsedArgs.aspectRatio === "9:16" || parsedArgs.aspectRatio === "16:9"
                  ? parsedArgs.aspectRatio
                  : (studioLockedAspect ?? studioCfg.defaultAspectRatio);
              const theme: StudioTheme = normalizeStudioTheme(parsedArgs.theme, studioCfg.defaultTheme);
              const voiceover =
                typeof parsedArgs.voiceover === "boolean" ? parsedArgs.voiceover : studioCfg.voiceoverEnabled;
              const musicPreset =
                parsedArgs.music === "off" || parsedArgs.music === "upbeat" || parsedArgs.music === "chill"
                  ? parsedArgs.music
                  : studioCfg.musicPreset;

              let brandLogoDataUrl: string | undefined;
              if (studioCfg.brandLogoFileId) {
                try {
                  const logoFile = await getLibraryFile(db, studioCfg.brandLogoFileId);
                  if (logoFile && logoFile.mimeType.startsWith("image/")) {
                    brandLogoDataUrl = `data:${logoFile.mimeType};base64,${logoFile.content.toString("base64")}`;
                  }
                } catch {
                  // ignore invalid logo id
                }
              }

              let backgroundImageDataUrl: string | undefined;
              const bgFileId = typeof parsedArgs.backgroundImageFileId === "string" ? parsedArgs.backgroundImageFileId.trim() : "";
              if (bgFileId) {
                try {
                  const bgFile = await getLibraryFile(db, bgFileId);
                  if (bgFile && bgFile.mimeType.startsWith("image/")) {
                    backgroundImageDataUrl = `data:${bgFile.mimeType};base64,${bgFile.content.toString("base64")}`;
                  }
                } catch {
                  // ignore invalid wallpaper id
                }
              }

              const rendered = await renderStudioVideo({
                scenes: scenesToRender,
                aspectRatio,
                theme,
                voiceover,
                musicPreset,
                backgroundImageDataUrl,
                brand:
                  studioCfg.brandName || studioCfg.brandHandle || brandLogoDataUrl
                    ? {
                        brandName: studioCfg.brandName || undefined,
                        brandHandle: studioCfg.brandHandle || undefined,
                        brandLogoDataUrl,
                      }
                    : undefined,
                ttsSettings: studioCfg,
                onProgress: (stage, percent) => {
                  hub.broadcastToWeb({
                    type: "studio_progress",
                    chatId,
                    stage,
                    percent,
                  });
                },
              });

              const outName = ensureMp4Name(typeof parsedArgs.name === "string" ? parsedArgs.name : "promo-video.mp4");
              const saved = await saveLibraryFile({
                db,
                name: outName,
                mimeType: "video/mp4",
                content: rendered.mp4Buffer,
                source: "agent",
              });
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });

              // Cache storyboard for instant re-renders (different theme/music/bg) & clear active queue
              cacheChatStoryboard(chatId, scenesToRender);
              studioScenes.length = 0;

              resultOk = true;
              resultData = {
                ...toLibraryFileDto(saved, false),
                durationSec: rendered.durationSec,
                sceneCount: rendered.sceneCount,
                aspectRatio,
                resolution: `${rendered.width}x${rendered.height}`,
                voiceover,
                ...(rendered.ttsNotes.length > 0 ? { ttsNotes: rendered.ttsNotes } : {}),
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to render Ads Studio video.";
            }
          }
        } else if (toolNameRaw === "terminal_run") {
          const command = typeof parsedArgs.command === "string" ? parsedArgs.command.trim() : "";
          if (!command) {
            resultError = "terminal_run requires command.";
          } else {
            try {
              const studioCfg = await resolveStudioSettings(db, config);
              const job = await runTerminalCommand({
                command,
                cwdRel: typeof parsedArgs.cwd === "string" ? parsedArgs.cwd : undefined,
                timeoutSec: typeof parsedArgs.timeoutSec === "number" ? parsedArgs.timeoutSec : undefined,
                maxWorkspaceMb: studioCfg.maxWorkspaceMb,
                chatId,
                hub,
              });
              resultOk = job.status === "completed";
              const outTail = job.output.length > 6000 ? `...(truncated)\n${job.output.slice(-6000)}` : job.output;
              resultData = {
                jobId: job.jobId,
                status: job.status,
                exitCode: job.exitCode,
                durationMs: job.durationMs,
                cwd: job.cwd,
                output: outTail,
              };
              if (!resultOk) {
                resultError =
                  job.status === "cancelled"
                    ? "Command was cancelled by the user."
                    : `Command exited with code ${job.exitCode ?? "unknown"}.`;
              }
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to run terminal command.";
            }
          }
        } else if (toolNameRaw === "terminal_write_file") {
          const relPath = typeof parsedArgs.path === "string" ? parsedArgs.path.trim() : "";
          const content = typeof parsedArgs.content === "string" ? parsedArgs.content : "";
          const encoding = parsedArgs.encoding === "base64" ? "base64" : "utf8";
          if (!relPath) {
            resultError = "terminal_write_file requires path.";
          } else {
            try {
              const saved = await writeWorkspaceFile({ path: relPath, content, encoding });
              resultOk = true;
              resultData = saved;
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to write workspace file.";
            }
          }
        } else if (toolNameRaw === "terminal_read_file") {
          const relPath = typeof parsedArgs.path === "string" ? parsedArgs.path.trim() : "";
          const maxChars = typeof parsedArgs.maxChars === "number" ? Math.min(24_000, Math.max(500, parsedArgs.maxChars)) : 8000;
          if (!relPath) {
            resultError = "terminal_read_file requires path.";
          } else {
            try {
              const { path, buffer, mimeType } = await readWorkspaceFile(relPath);
              const text = buffer.toString("utf8");
              resultOk = true;
              resultData = {
                path,
                mimeType,
                sizeBytes: buffer.byteLength,
                content: text.length > maxChars ? `${text.slice(0, maxChars)}\n...(truncated)` : text,
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to read workspace file.";
            }
          }
        } else if (toolNameRaw === "terminal_list_files") {
          try {
            const files = await listWorkspaceFiles(typeof parsedArgs.dir === "string" ? parsedArgs.dir : "");
            resultOk = true;
            resultData = { count: files.length, files };
          } catch (err) {
            resultError = err instanceof Error ? err.message : "Failed to list workspace files.";
          }
        } else if (toolNameRaw === "terminal_export_file") {
          const relPath = typeof parsedArgs.path === "string" ? parsedArgs.path.trim() : "";
          if (!relPath) {
            resultError = "terminal_export_file requires path.";
          } else {
            try {
              const { buffer, mimeType, path } = await readWorkspaceFile(relPath);
              const name = typeof parsedArgs.name === "string" && parsedArgs.name.trim() ? parsedArgs.name.trim() : basename(path);
              const saved = await saveLibraryFile({
                db,
                name,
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
              resultOk = true;
              resultData = toLibraryFileDto(saved, false);
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to export workspace file.";
            }
          }
        } else if (toolNameRaw === "list_vault_items") {
          const rows = await db
            .select({
              id: schema.vaultSecrets.id,
              name: schema.vaultSecrets.name,
              category: schema.vaultSecrets.category,
              siteUrl: schema.vaultSecrets.siteUrl,
              username: schema.vaultSecrets.username,
              notes: schema.vaultSecrets.notes,
            })
            .from(schema.vaultSecrets)
            .orderBy(desc(schema.vaultSecrets.createdAt))
            .limit(100);
          resultOk = true;
          resultData = rows;
        } else if (toolNameRaw === "fill_vault_secret") {
          const vaultId = typeof toolArgsWithoutBrowser.vaultId === "string" ? toolArgsWithoutBrowser.vaultId.trim() : "";
          const ref = typeof toolArgsWithoutBrowser.ref === "string" ? toolArgsWithoutBrowser.ref.trim() : "";
          const submit = Boolean(toolArgsWithoutBrowser.submit);
          const [item] = vaultId
            ? await db.select().from(schema.vaultSecrets).where(eq(schema.vaultSecrets.id, vaultId)).limit(1)
            : [];
          if (!item) {
            resultError = `Vault item "${vaultId}" not found. Call list_vault_items first.`;
          } else if (!ref) {
            resultError = "fill_vault_secret requires ref from read_page.";
          } else if (!browserResolution || browserResolution.kind === "error") {
            resultError = browserResolution?.error ?? "No online browser available for fill_vault_secret.";
          } else if (browserResolution.kind !== "single") {
            resultError = "fill_vault_secret must target a single browser.";
          } else {
            try {
              const plainSecret = decryptSecret(item.secretEncrypted, config.SESSION_SECRET);
              displayArgs.vaultName = item.name;
              const toolRes = await hub.callBrowserTool(
                browserResolution.browser.id,
                "type_text",
                {
                  ref,
                  text: plainSecret,
                  clearFirst: true,
                  submit,
                  ...(toolArgsWithoutBrowser.tabId !== undefined ? { tabId: toolArgsWithoutBrowser.tabId } : {}),
                },
                runId ?? undefined,
              );
              resultOk = toolRes.ok;
              resultData = toolRes.ok ? { filled: true, ref, vaultName: item.name } : undefined;
              resultError = toolRes.error;
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to decrypt or fill vault secret.";
            }
          }
        } else if (toolNameRaw === "send_notification") {
          const title = typeof parsedArgs.title === "string" ? parsedArgs.title.trim() : "Agent Alert";
          const message = typeof parsedArgs.message === "string" ? parsedArgs.message.trim() : "";
          if (!message) {
            resultError = "send_notification requires message.";
          } else {
            const res = await sendUserNotification({
              db,
              config,
              event: "manual",
              title,
              message,
              chatId,
              force: true,
            });
            if (res.ok) {
              resultOk = true;
              resultData = { sent: true, channels: res.channels };
            } else {
              resultError = res.error ?? "Notifications not configured in Settings.";
            }
          }
        } else if (toolNameRaw === "open_live_view") {
          const reason =
            typeof parsedArgs.reason === "string" && parsedArgs.reason.trim()
              ? parsedArgs.reason.trim()
              : "Inbuilt Chrome Live View is now open in chat.";
          const waitForUser = Boolean(parsedArgs.waitForUser);

          hub.broadcastToWeb({
            type: "live_view_requested",
            chatId,
            reason,
          });

          if (waitForUser) {
            if (runId) {
              await db
                .update(schema.agentRuns)
                .set({ status: "awaiting_user" })
                .where(eq(schema.agentRuns.id, runId));
              hub.broadcastToWeb({
                type: "run_status",
                chatId,
                runId,
                status: "awaiting_user",
                currentStep: stepIndex,
                maxSteps: config.AGENT_MAX_STEPS,
              });
            }
            void sendUserNotification({
              db,
              config,
              event: "ask_user",
              title: "Action Needed in Live View",
              message: reason,
              chatId,
            }).catch(() => undefined);
            const replyRes = await hub.requestUserAnswer(chatId, runId ?? controlRunId, reason);
            if (runId) {
              await db
                .update(schema.agentRuns)
                .set({ status: "running" })
                .where(eq(schema.agentRuns.id, runId));
              hub.broadcastToWeb({
                type: "run_status",
                chatId,
                runId,
                status: "running",
                currentStep: stepIndex,
                maxSteps: config.AGENT_MAX_STEPS,
              });
            }
            resultOk = true;
            resultData = {
              opened: true,
              skipped: replyRes.skipped,
              userReply: replyRes.answer || "User finished.",
            };
          } else {
            resultOk = true;
            resultData = {
              opened: true,
              message: "Live View portal opened inline in the user's chat.",
            };
          }
        } else if (toolNameRaw === "ask_user") {
          const question =
            typeof parsedArgs.question === "string" && parsedArgs.question.trim()
              ? parsedArgs.question.trim()
              : "Please provide input to continue.";
          const questionOptions = Array.isArray(parsedArgs.options)
            ? parsedArgs.options.filter((v): v is string => typeof v === "string" && v.trim().length > 0).slice(0, 6)
            : undefined;
          const allowCustom = parsedArgs.allowCustom !== false;
          if (runId) {
            await db
              .update(schema.agentRuns)
              .set({ status: "awaiting_user" })
              .where(eq(schema.agentRuns.id, runId));
            hub.broadcastToWeb({
              type: "run_status",
              chatId,
              runId,
              status: "awaiting_user",
              currentStep: stepIndex,
              maxSteps: config.AGENT_MAX_STEPS,
            });
          }

          void sendUserNotification({
            db,
            config,
            event: "ask_user",
            title: "Agent Needs Your Input",
            message: question,
            chatId,
          }).catch(() => undefined);

          const replyRes = await hub.requestUserAnswer(
            chatId,
            runId ?? controlRunId,
            question,
            questionOptions,
            allowCustom,
          );
          if (runId) {
            await db
              .update(schema.agentRuns)
              .set({ status: "running" })
              .where(eq(schema.agentRuns.id, runId));
            hub.broadcastToWeb({
              type: "run_status",
              chatId,
              runId,
              status: "running",
              currentStep: stepIndex,
              maxSteps: config.AGENT_MAX_STEPS,
            });
          }
          resultOk = true;
          resultData = replyRes.skipped
            ? { skipped: true, message: "User skipped the question." }
            : { skipped: false, answer: replyRes.answer };
        } else if (toolNameRaw === "save_memory") {
          const memContent =
            typeof parsedArgs.content === "string" ? parsedArgs.content.trim().slice(0, 2000) : "";
          if (!memContent) {
            resultError = "Memory content is empty.";
          } else {
            const [memRow] = await db
              .insert(schema.memories)
              .values({ content: memContent, source: "agent", chatId })
              .returning();
            if (memRow) {
              hub.broadcastToWeb({
                type: "memory_saved",
                chatId,
                memoryId: memRow.id,
                content: memRow.content,
              });
              resultOk = true;
              resultData = { saved: true, id: memRow.id, content: memRow.content };
            } else {
              resultError = "Failed to save memory.";
            }
          }
        } else if (toolNameRaw === "list_memories") {
          const rows = await db
            .select({
              id: schema.memories.id,
              content: schema.memories.content,
              source: schema.memories.source,
              createdAt: schema.memories.createdAt,
            })
            .from(schema.memories)
            .orderBy(desc(schema.memories.createdAt))
            .limit(100);
          resultOk = true;
          resultData = rows.map((m) => ({
            id: m.id,
            content: m.content,
            source: m.source,
            createdAt: m.createdAt.toISOString(),
          }));
        } else if (toolNameRaw === "search_memories") {
          const q = typeof parsedArgs.query === "string" ? parsedArgs.query.trim() : "";
          const lim = Math.min(Math.max(Number(parsedArgs.limit ?? 15), 1), 50);
          if (!q) {
            resultError = "search_memories requires a non-empty query.";
          } else {
            const rows = await db
              .select({
                id: schema.memories.id,
                content: schema.memories.content,
                source: schema.memories.source,
                createdAt: schema.memories.createdAt,
              })
              .from(schema.memories)
              .where(ilike(schema.memories.content, `%${q}%`))
              .orderBy(desc(schema.memories.createdAt))
              .limit(lim);
            resultOk = true;
            resultData = rows.map((m) => ({
              id: m.id,
              content: m.content,
              source: m.source,
              createdAt: m.createdAt.toISOString(),
            }));
          }
        } else if (toolNameRaw === "update_memory") {
          const memId = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const nextContent =
            typeof parsedArgs.content === "string" ? parsedArgs.content.trim().slice(0, 2000) : "";
          if (!memId || !nextContent) {
            resultError = "update_memory requires id and non-empty content.";
          } else {
            const [updated] = await db
              .update(schema.memories)
              .set({ content: nextContent, updatedAt: new Date() })
              .where(eq(schema.memories.id, memId))
              .returning({ id: schema.memories.id, content: schema.memories.content });
            if (!updated) {
              resultError = `Memory "${memId}" not found.`;
            } else {
              resultOk = true;
              resultData = { updated: true, id: updated.id, content: updated.content };
            }
          }
        } else if (toolNameRaw === "delete_memory") {
          const memId = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const match = typeof parsedArgs.match === "string" ? parsedArgs.match.trim() : "";
          const deleteAll = Boolean(parsedArgs.deleteAll);
          if (deleteAll) {
            const deleted = await db.delete(schema.memories).returning({ id: schema.memories.id });
            resultOk = true;
            resultData = { deletedAll: true, deletedCount: deleted.length };
          } else if (memId) {
            const deleted = await db
              .delete(schema.memories)
              .where(eq(schema.memories.id, memId))
              .returning({ id: schema.memories.id });
            if (deleted.length === 0) {
              resultError = `Memory "${memId}" not found.`;
            } else {
              resultOk = true;
              resultData = { deleted: true, id: memId };
            }
          } else if (match) {
            const deleted = await db
              .delete(schema.memories)
              .where(ilike(schema.memories.content, `%${match}%`))
              .returning({ id: schema.memories.id, content: schema.memories.content });
            resultOk = true;
            resultData = { deletedCount: deleted.length, deleted: deleted.map((d) => d.content) };
          } else {
            resultError = "Provide id, match, or deleteAll: true.";
          }
        } else if (toolNameRaw === "list_emails") {
          const dir = typeof parsedArgs.direction === "string" ? parsedArgs.direction : "all";
          const toFilter =
            typeof parsedArgs.toAddress === "string" && parsedArgs.toAddress.trim()
              ? parsedArgs.toAddress.trim()
              : null;
          const lim = Math.min(Math.max(Number(parsedArgs.limit ?? 15), 1), 50);

          const conditions = [];
          if (dir === "inbound" || dir === "outbound") {
            conditions.push(eq(schema.emails.direction, dir));
          }
          if (toFilter) {
            conditions.push(ilike(schema.emails.toAddress, `%${toFilter}%`));
          }

          const rows =
            conditions.length > 0
              ? await db
                  .select()
                  .from(schema.emails)
                  .where(conditions.length === 1 ? conditions[0]! : and(...conditions))
                  .orderBy(desc(schema.emails.createdAt))
                  .limit(lim)
              : await db
                  .select()
                  .from(schema.emails)
                  .orderBy(desc(schema.emails.createdAt))
                  .limit(lim);
          resultOk = true;
          resultData = rows.map((e) => ({
            id: e.id,
            direction: e.direction,
            from: e.fromAddress,
            to: e.toAddress,
            subject: e.subject,
            preview: e.plainBody.slice(0, 200),
            createdAt: e.createdAt.toISOString(),
          }));
        } else if (toolNameRaw === "read_email") {
          const emailId = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const [emailRow] = emailId
            ? await db.select().from(schema.emails).where(eq(schema.emails.id, emailId)).limit(1)
            : [];
          if (!emailRow) {
            resultError = `Email "${emailId}" not found.`;
          } else {
            const cleanPlain = (emailRow.plainBody ?? "").trim();
            const fallbackFromHtml =
              !cleanPlain && emailRow.htmlBody
                ? emailRow.htmlBody
                    .replace(/<style[\s\S]*?<\/style>/gi, " ")
                    .replace(/<script[\s\S]*?<\/script>/gi, " ")
                    .replace(/<[^>]+>/g, " ")
                    .replace(/\s+/g, " ")
                    .trim()
                : "";
            const bodyText = (cleanPlain || fallbackFromHtml).slice(0, 4_000);
            resultOk = true;
            resultData = {
              id: emailRow.id,
              direction: emailRow.direction,
              from: emailRow.fromAddress,
              to: emailRow.toAddress,
              subject: emailRow.subject,
              body: bodyText,
              truncated: (cleanPlain || fallbackFromHtml).length > 4_000,
              createdAt: emailRow.createdAt.toISOString(),
            };
          }
        } else if (toolNameRaw === "delete_email") {
          const emailId = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const deleteAll = Boolean(parsedArgs.deleteAll);
          const dir = parsedArgs.direction === "inbound" || parsedArgs.direction === "outbound" ? parsedArgs.direction : null;

          if (deleteAll) {
            if (dir) {
              await db.delete(schema.emails).where(eq(schema.emails.direction, dir));
            } else {
              await db.delete(schema.emails);
            }
            resultOk = true;
            resultData = { deletedAll: true, direction: dir ?? "all" };
          } else if (emailId) {
            const deleted = await db
              .delete(schema.emails)
              .where(eq(schema.emails.id, emailId))
              .returning({ id: schema.emails.id });
            if (deleted.length === 0) {
              resultError = `Email "${emailId}" not found.`;
            } else {
              resultOk = true;
              resultData = { deleted: true, id: emailId };
            }
          } else {
            resultError = "Provide either id or deleteAll: true.";
          }
        } else if (toolNameRaw === "send_email") {
          const attachmentIds = Array.isArray(parsedArgs.attachmentIds)
            ? parsedArgs.attachmentIds.filter((id): id is string => typeof id === "string")
            : [];
          const attachments = [];
          let attachError: string | null = null;
          for (const id of attachmentIds) {
            const file = await getLibraryFile(db, id);
            if (!file) {
              attachError = `Library file "${id}" was not found.`;
              break;
            }
            attachments.push({
              filename: file.name,
              content: file.content,
              contentType: file.mimeType,
            });
          }
          if (attachError) {
            resultError = attachError;
          } else {
            const sendRes = await sendOutboundEmail({
              config,
              db,
              to: String(parsedArgs.to ?? ""),
              subject: String(parsedArgs.subject ?? ""),
              body: String(parsedArgs.body ?? ""),
              from: typeof parsedArgs.from === "string" ? parsedArgs.from : undefined,
              html: Boolean(parsedArgs.html),
              attachments,
            });
            if (sendRes.ok) {
              resultOk = true;
              resultData = {
                sent: true,
                emailId: sendRes.email.id,
                to: sendRes.email.toAddress,
                subject: sendRes.email.subject,
                attachments: attachments.map((a) => a.filename),
              };
            } else {
              resultError = sendRes.error;
            }
          }
        } else if (toolNameRaw === "create_email_watcher") {
          const wName = typeof parsedArgs.name === "string" ? parsedArgs.name.trim().slice(0, 120) : "";
          const wInstructions =
            typeof parsedArgs.instructions === "string" ? parsedArgs.instructions.trim().slice(0, 4000) : "";
          const fromFilter = typeof parsedArgs.fromFilter === "string" ? parsedArgs.fromFilter.trim().slice(0, 200) : "";
          const subjectFilter =
            typeof parsedArgs.subjectFilter === "string" ? parsedArgs.subjectFilter.trim().slice(0, 200) : "";
          const toFilter = typeof parsedArgs.toFilter === "string" ? parsedArgs.toFilter.trim().slice(0, 200) : "";
          const maxTriggers =
            typeof parsedArgs.maxTriggers === "number" && parsedArgs.maxTriggers >= 1
              ? Math.floor(parsedArgs.maxTriggers)
              : null;

          if (!wName || !wInstructions) {
            resultError = "create_email_watcher requires name and instructions.";
          } else if (!fromFilter && !subjectFilter && !toFilter) {
            resultError = "Provide at least one filter: fromFilter, subjectFilter, or toFilter.";
          } else {
            const [created] = await db
              .insert(schema.emailWatchers)
              .values({
                chatId,
                name: wName,
                fromFilter,
                subjectFilter,
                toFilter,
                instructions: wInstructions,
                maxTriggers,
                enabled: true,
              })
              .returning();
            if (!created) {
              resultError = "Failed to create email watcher.";
            } else {
              resultOk = true;
              resultData = {
                id: created.id,
                name: created.name,
                chatId: created.chatId,
                fromFilter: created.fromFilter || null,
                subjectFilter: created.subjectFilter || null,
                toFilter: created.toFilter || null,
                maxTriggers: created.maxTriggers,
                enabled: created.enabled,
              };
            }
          }
        } else if (toolNameRaw === "list_email_watchers") {
          const rows = await db
            .select()
            .from(schema.emailWatchers)
            .orderBy(desc(schema.emailWatchers.createdAt))
            .limit(50);
          resultOk = true;
          resultData = rows.map((w) => ({
            id: w.id,
            name: w.name,
            chatId: w.chatId,
            fromFilter: w.fromFilter || null,
            subjectFilter: w.subjectFilter || null,
            toFilter: w.toFilter || null,
            instructions: w.instructions,
            enabled: w.enabled,
            triggerCount: w.triggerCount,
            maxTriggers: w.maxTriggers,
            lastTriggeredAt: w.lastTriggeredAt?.toISOString() ?? null,
          }));
        } else if (toolNameRaw === "update_email_watcher") {
          const wid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          if (!wid) {
            resultError = "update_email_watcher requires id.";
          } else {
            const patch: Partial<typeof schema.emailWatchers.$inferInsert> = { updatedAt: new Date() };
            if (typeof parsedArgs.name === "string" && parsedArgs.name.trim()) patch.name = parsedArgs.name.trim().slice(0, 120);
            if (typeof parsedArgs.fromFilter === "string") patch.fromFilter = parsedArgs.fromFilter.trim().slice(0, 200);
            if (typeof parsedArgs.subjectFilter === "string") patch.subjectFilter = parsedArgs.subjectFilter.trim().slice(0, 200);
            if (typeof parsedArgs.toFilter === "string") patch.toFilter = parsedArgs.toFilter.trim().slice(0, 200);
            if (typeof parsedArgs.instructions === "string" && parsedArgs.instructions.trim()) {
              patch.instructions = parsedArgs.instructions.trim().slice(0, 4000);
            }
            if (typeof parsedArgs.enabled === "boolean") patch.enabled = parsedArgs.enabled;
            if (typeof parsedArgs.maxTriggers === "number") {
              patch.maxTriggers = parsedArgs.maxTriggers <= 0 ? null : Math.floor(parsedArgs.maxTriggers);
            }
            const [updated] = await db
              .update(schema.emailWatchers)
              .set(patch)
              .where(eq(schema.emailWatchers.id, wid))
              .returning();
            if (!updated) {
              resultError = `Email watcher "${wid}" not found.`;
            } else {
              resultOk = true;
              resultData = {
                id: updated.id,
                name: updated.name,
                enabled: updated.enabled,
                fromFilter: updated.fromFilter || null,
                subjectFilter: updated.subjectFilter || null,
                toFilter: updated.toFilter || null,
                maxTriggers: updated.maxTriggers,
              };
            }
          }
        } else if (toolNameRaw === "delete_email_watcher") {
          const wid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const deleted = wid
            ? await db
                .delete(schema.emailWatchers)
                .where(eq(schema.emailWatchers.id, wid))
                .returning({ id: schema.emailWatchers.id, name: schema.emailWatchers.name })
            : [];
          if (deleted.length === 0) {
            resultError = `Email watcher "${wid}" not found.`;
          } else {
            resultOk = true;
            resultData = { deleted: true, watcher: deleted[0] };
          }
        } else if (toolNameRaw === "schedule_task") {
          const sName = typeof parsedArgs.name === "string" ? parsedArgs.name.trim().slice(0, 120) : "";
          const sPrompt = typeof parsedArgs.prompt === "string" ? parsedArgs.prompt.trim().slice(0, 4000) : "";
          const runAtRaw = typeof parsedArgs.runAt === "string" ? parsedArgs.runAt.trim() : "";
          const hasInterval = typeof parsedArgs.intervalMinutes === "number" && parsedArgs.intervalMinutes >= 1;
          const intervalMinutes = hasInterval
            ? Math.min(43200, Math.max(5, Math.floor(Number(parsedArgs.intervalMinutes))))
            : 60;
          const runOnce =
            typeof parsedArgs.runOnce === "boolean"
              ? parsedArgs.runOnce
              : Boolean(runAtRaw && !hasInterval);
          const useCurrentChat = parsedArgs.useCurrentChat !== false;

          let nextRunAt: Date;
          if (runAtRaw) {
            const parsedDate = new Date(runAtRaw);
            if (Number.isNaN(parsedDate.getTime())) {
              resultError = `Invalid runAt timestamp "${runAtRaw}". Use ISO 8601 format like "2026-12-14T09:00:00+01:00".`;
              nextRunAt = new Date();
            } else {
              nextRunAt = parsedDate;
            }
          } else {
            nextRunAt = new Date(Date.now() + intervalMinutes * 60_000);
          }

          if (!resultError) {
            if (!sName || !sPrompt) {
              resultError = "schedule_task requires name and prompt.";
            } else {
              const [created] = await db
                .insert(schema.scheduledTasks)
                .values({
                  name: sName,
                  prompt: sPrompt,
                  browserId: primaryBrowserId,
                  browserMode: isMulti ? "all" : "single",
                  intervalMinutes,
                  runOnce,
                  enabled: true,
                  nextRunAt,
                  lastChatId: useCurrentChat ? chatId : null,
                })
                .returning();
              if (!created) {
                resultError = "Failed to create scheduled task.";
              } else {
                resultOk = true;
                resultData = {
                  id: created.id,
                  name: created.name,
                  runOnce: created.runOnce,
                  intervalMinutes: created.intervalMinutes,
                  nextRunAt: created.nextRunAt.toISOString(),
                  chatId: created.lastChatId,
                  timezone: config.USER_TIMEZONE,
                };
              }
            }
          }
        } else if (toolNameRaw === "list_schedules") {
          const rows = await db
            .select()
            .from(schema.scheduledTasks)
            .orderBy(desc(schema.scheduledTasks.createdAt))
            .limit(50);
          resultOk = true;
          resultData = rows.map((s) => ({
            id: s.id,
            name: s.name,
            prompt: s.prompt.slice(0, 200),
            enabled: s.enabled,
            runOnce: s.runOnce,
            intervalMinutes: s.intervalMinutes,
            nextRunAt: s.nextRunAt.toISOString(),
            lastRunAt: s.lastRunAt?.toISOString() ?? null,
            lastStatus: s.lastStatus,
            chatId: s.lastChatId,
          }));
        } else if (toolNameRaw === "update_schedule") {
          const sid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          if (!sid) {
            resultError = "update_schedule requires id.";
          } else {
            const patch: Partial<typeof schema.scheduledTasks.$inferInsert> = { updatedAt: new Date() };
            if (typeof parsedArgs.name === "string" && parsedArgs.name.trim()) patch.name = parsedArgs.name.trim().slice(0, 120);
            if (typeof parsedArgs.prompt === "string" && parsedArgs.prompt.trim()) patch.prompt = parsedArgs.prompt.trim().slice(0, 4000);
            if (typeof parsedArgs.enabled === "boolean") patch.enabled = parsedArgs.enabled;
            if (typeof parsedArgs.runOnce === "boolean") patch.runOnce = parsedArgs.runOnce;
            if (typeof parsedArgs.intervalMinutes === "number" && parsedArgs.intervalMinutes >= 1) {
              patch.intervalMinutes = Math.min(43200, Math.max(5, Math.floor(parsedArgs.intervalMinutes)));
            }
            if (typeof parsedArgs.runAt === "string" && parsedArgs.runAt.trim()) {
              const d = new Date(parsedArgs.runAt.trim());
              if (Number.isNaN(d.getTime())) {
                resultError = `Invalid runAt timestamp "${parsedArgs.runAt}".`;
              } else {
                patch.nextRunAt = d;
              }
            }
            if (!resultError) {
              const [updated] = await db
                .update(schema.scheduledTasks)
                .set(patch)
                .where(eq(schema.scheduledTasks.id, sid))
                .returning();
              if (!updated) {
                resultError = `Scheduled task "${sid}" not found.`;
              } else {
                resultOk = true;
                resultData = {
                  id: updated.id,
                  name: updated.name,
                  enabled: updated.enabled,
                  runOnce: updated.runOnce,
                  intervalMinutes: updated.intervalMinutes,
                  nextRunAt: updated.nextRunAt.toISOString(),
                };
              }
            }
          }
        } else if (toolNameRaw === "delete_schedule") {
          const sid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const deleted = sid
            ? await db
                .delete(schema.scheduledTasks)
                .where(eq(schema.scheduledTasks.id, sid))
                .returning({ id: schema.scheduledTasks.id, name: schema.scheduledTasks.name })
            : [];
          if (deleted.length === 0) {
            resultError = `Scheduled task "${sid}" not found.`;
          } else {
            resultOk = true;
            resultData = { deleted: true, schedule: deleted[0] };
          }
        } else if (toolNameRaw === "request_file") {
          const promptText =
            typeof parsedArgs.prompt === "string" && parsedArgs.prompt.trim()
              ? parsedArgs.prompt.trim()
              : "Please upload a file.";
          const accept = typeof parsedArgs.accept === "string" ? parsedArgs.accept : "*/*";
          const userRes = await hub.requestUserFile(chatId, runId ?? controlRunId, promptText, accept);
          if (userRes.skipped || (!userRes.file && !userRes.libraryFileId)) {
            resultOk = true;
            resultData = { skipped: true, message: "User skipped the file upload." };
          } else if (userRes.libraryFileId) {
            const existing = await getLibraryFile(db, userRes.libraryFileId);
            if (!existing) {
              resultError = `Selected library file "${userRes.libraryFileId}" was not found.`;
            } else {
              const isPdf = existing.mimeType === "application/pdf" || existing.name.toLowerCase().endsWith(".pdf");
              resultOk = true;
              resultData = {
                skipped: false,
                reusedFromLibrary: true,
                file: {
                  ...toLibraryFileDto(existing, true),
                  extractedText: existing.extractedText?.slice(0, 4000) ?? null,
                  ...(isPdf ? { pageCount: await getPdfPageCount(existing.content) } : {}),
                },
              };
            }
          } else if (userRes.file) {
            try {
              const saved = await saveLibraryFile({
                db,
                name: userRes.file.fileName,
                mimeType: userRes.file.mimeType,
                content: decodeBase64Payload(userRes.file.dataBase64),
                source: "user",
              });
              const isPdf = saved.mimeType === "application/pdf" || saved.name.toLowerCase().endsWith(".pdf");
              resultOk = true;
              resultData = {
                skipped: false,
                savedForFutureUse: true,
                file: {
                  ...toLibraryFileDto(saved, true),
                  extractedText: saved.extractedText?.slice(0, 4000) ?? null,
                  ...(isPdf ? { pageCount: await getPdfPageCount(saved.content) } : {}),
                },
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to save uploaded file.";
            }
          }
        } else if (toolNameRaw === "list_files") {
          const rows = await db
            .select({
              id: schema.libraryFiles.id,
              name: schema.libraryFiles.name,
              mimeType: schema.libraryFiles.mimeType,
              sizeBytes: schema.libraryFiles.sizeBytes,
              extractedText: schema.libraryFiles.extractedText,
              source: schema.libraryFiles.source,
              createdAt: schema.libraryFiles.createdAt,
            })
            .from(schema.libraryFiles)
            .orderBy(desc(schema.libraryFiles.updatedAt))
            .limit(40);
          resultOk = true;
          resultData = rows.map((row) => ({
            id: row.id,
            name: row.name,
            mimeType: row.mimeType,
            sizeBytes: row.sizeBytes,
            source: row.source,
            ...(row.extractedText?.includes('"kind":"signature"') ? { isSignature: true } : {}),
            createdAt: row.createdAt.toISOString(),
          }));
        } else if (toolNameRaw === "read_file") {
          const fileId = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const file = fileId ? await getLibraryFile(db, fileId) : null;
          if (!file) {
            resultError = `Library file "${fileId}" was not found.`;
          } else {
            const isPdf = file.mimeType === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
            const [pageCount, formFields] = isPdf
              ? await Promise.all([getPdfPageCount(file.content), listPdfFormFields(file.content)])
              : [null, []];
            const excerpt = extractFileExcerpt(file.extractedText, {
              query: typeof parsedArgs.query === "string" ? parsedArgs.query : undefined,
              offset: typeof parsedArgs.offset === "number" ? parsedArgs.offset : undefined,
              limit: typeof parsedArgs.limit === "number" ? parsedArgs.limit : undefined,
            });
            resultOk = true;
            resultData = {
              ...toLibraryFileDto(file, false),
              extractedText: excerpt.excerpt,
              totalChars: excerpt.totalChars,
              offset: excerpt.offset,
              hasMore: excerpt.hasMore,
              ...(excerpt.matchedSnippets !== undefined ? { matchedSnippets: excerpt.matchedSnippets } : {}),
              ...(isPdf ? { pageCount, formFields } : {}),
            };
          }
        } else if (toolNameRaw === "request_signature") {
          const promptText =
            typeof parsedArgs.prompt === "string" && parsedArgs.prompt.trim()
              ? parsedArgs.prompt.trim()
              : "Please draw or select your signature.";
          if (runId) {
            await db
              .update(schema.agentRuns)
              .set({ status: "awaiting_user" })
              .where(eq(schema.agentRuns.id, runId));
            hub.broadcastToWeb({
              type: "run_status",
              chatId,
              runId,
              status: "awaiting_user",
              currentStep: stepIndex,
              maxSteps: config.AGENT_MAX_STEPS,
            });
          }

          const sigRes = await hub.requestUserSignature(chatId, runId ?? controlRunId, promptText);
          if (runId) {
            await db
              .update(schema.agentRuns)
              .set({ status: "running" })
              .where(eq(schema.agentRuns.id, runId));
            hub.broadcastToWeb({
              type: "run_status",
              chatId,
              runId,
              status: "running",
              currentStep: stepIndex,
              maxSteps: config.AGENT_MAX_STEPS,
            });
          }

          if (sigRes.skipped || (!sigRes.dataBase64 && !sigRes.libraryFileId)) {
            resultOk = true;
            resultData = { skipped: true, message: "User skipped signing." };
          } else if (sigRes.libraryFileId) {
            const existing = await getLibraryFile(db, sigRes.libraryFileId);
            if (!existing) {
              resultError = `Saved signature "${sigRes.libraryFileId}" was not found.`;
            } else {
              resultOk = true;
              resultData = {
                skipped: false,
                reusedFromLibrary: true,
                libraryFileId: existing.id,
                name: existing.name,
                hasStrokes: Boolean(existing.extractedText?.includes('"strokes"')),
              };
            }
          } else if (sigRes.dataBase64) {
            try {
              const strokeJson =
                sigRes.strokes && sigRes.strokes.length > 0
                  ? JSON.stringify({ kind: "signature", strokes: sigRes.strokes })
                  : null;
              const saved = await saveLibraryFile({
                db,
                name: sigRes.fileName || "signature.png",
                mimeType: "image/png",
                content: decodeBase64Payload(sigRes.dataBase64),
                source: "user",
                extractedTextOverride: strokeJson,
              });
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });
              resultOk = true;
              resultData = {
                skipped: false,
                savedForFutureUse: true,
                libraryFileId: saved.id,
                name: saved.name,
                hasStrokes: Boolean(strokeJson),
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to save signature.";
            }
          }
        } else if (toolNameRaw === "draw_signature") {
          const libId =
            typeof toolArgsWithoutBrowser.libraryFileId === "string"
              ? toolArgsWithoutBrowser.libraryFileId.trim()
              : "";
          const sigFile = libId ? await getLibraryFile(db, libId) : null;
          if (!sigFile) {
            resultError = `Signature library file "${libId}" not found. Call list_files or request_signature first.`;
          } else if (!browserResolution || browserResolution.kind === "error") {
            resultError = browserResolution?.error ?? "No online browser available for draw_signature.";
          } else if (browserResolution.kind !== "single") {
            resultError = "draw_signature must target a single browser.";
          } else {
            let strokes: Array<Array<{ x: number; y: number }>> = [];
            if (sigFile.extractedText) {
              try {
                const parsedSig = JSON.parse(sigFile.extractedText) as {
                  strokes?: Array<Array<{ x: number; y: number }>>;
                };
                if (Array.isArray(parsedSig.strokes)) {
                  strokes = parsedSig.strokes;
                }
              } catch {
                // fallback below
              }
            }
            if (strokes.length === 0) {
              resultError =
                "This file does not contain saved signature stroke paths. Call request_signature so the user can draw their signature once (it will be saved for future website signing).";
            } else {
              const toolRes = await hub.callBrowserTool(
                browserResolution.browser.id,
                "draw_signature",
                {
                  ref: toolArgsWithoutBrowser.ref,
                  strokes,
                  ...(toolArgsWithoutBrowser.tabId !== undefined ? { tabId: toolArgsWithoutBrowser.tabId } : {}),
                },
                runId ?? undefined,
              );
              resultOk = toolRes.ok;
              resultData = toolRes.data;
              resultError = toolRes.error;
            }
          }
        } else if (toolNameRaw === "create_pdf") {
          const name = ensurePdfName(String(parsedArgs.name ?? "document.pdf"));
          const title = String(parsedArgs.title ?? "Document");
          const paragraphs = Array.isArray(parsedArgs.paragraphs)
            ? parsedArgs.paragraphs.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            : [];
          if (paragraphs.length === 0) {
            resultError = "create_pdf needs at least one paragraph.";
          } else {
            const pdfOpts: CreatePdfOptions = {};
            if (typeof parsedArgs.subtitle === "string" && parsedArgs.subtitle.trim()) {
              pdfOpts.subtitle = parsedArgs.subtitle.trim();
            }
            if (parsedArgs.pageSize === "a4" || parsedArgs.pageSize === "letter") {
              pdfOpts.pageSize = parsedArgs.pageSize;
            }
            if (typeof parsedArgs.theme === "string" && parsedArgs.theme.trim()) {
              pdfOpts.theme = parsedArgs.theme.trim();
            }
            if (typeof parsedArgs.footer === "string" && parsedArgs.footer.trim()) {
              pdfOpts.footer = parsedArgs.footer.trim();
            }
            if (parsedArgs.meta && typeof parsedArgs.meta === "object" && !Array.isArray(parsedArgs.meta)) {
              const metaObj: Record<string, string> = {};
              for (const [k, v] of Object.entries(parsedArgs.meta as Record<string, unknown>)) {
                if (k.trim() && v !== undefined && v !== null) metaObj[k.trim()] = String(v);
              }
              if (Object.keys(metaObj).length > 0) pdfOpts.meta = metaObj;
            }
            if (Array.isArray(parsedArgs.imageFileIds) && parsedArgs.imageFileIds.length > 0) {
              const imgs: NonNullable<CreatePdfOptions["images"]> = [];
              for (const imgId of parsedArgs.imageFileIds) {
                if (typeof imgId !== "string") continue;
                const f = await getLibraryFile(db, imgId);
                if (f) imgs.push({ buffer: f.content, mimeType: f.mimeType });
              }
              if (imgs.length > 0) pdfOpts.images = imgs;
            }
            if (parsedArgs.signature && typeof parsedArgs.signature === "object" && !Array.isArray(parsedArgs.signature)) {
              const sig = parsedArgs.signature as {
                libraryFileId?: unknown;
                signerName?: unknown;
                signerTitle?: unknown;
                date?: unknown;
              };
              let imageBuffer: Buffer | undefined;
              let imageMimeType: string | undefined;
              if (typeof sig.libraryFileId === "string" && sig.libraryFileId.trim()) {
                const sigFile = await getLibraryFile(db, sig.libraryFileId.trim());
                if (sigFile) {
                  imageBuffer = sigFile.content;
                  imageMimeType = sigFile.mimeType;
                }
              }
              pdfOpts.signature = {
                imageBuffer,
                imageMimeType,
                signerName: typeof sig.signerName === "string" ? sig.signerName : undefined,
                signerTitle: typeof sig.signerTitle === "string" ? sig.signerTitle : undefined,
                date: typeof sig.date === "string" ? sig.date : undefined,
              };
            }

            const buf = await createPdfBuffer(title, paragraphs, pdfOpts);
            const saved = await saveLibraryFile({
              db,
              name,
              mimeType: "application/pdf",
              content: buf,
              source: "agent",
            });
            hub.broadcastToWeb({
              type: "library_file_saved",
              fileId: saved.id,
              name: saved.name,
              mimeType: saved.mimeType,
              sizeBytes: saved.sizeBytes,
            });
            resultOk = true;
            resultData = {
              ...toLibraryFileDto(saved, true),
              pageCount: await getPdfPageCount(buf),
            };
          }
        } else if (toolNameRaw === "edit_pdf") {
          const fileId = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const source = fileId ? await getLibraryFile(db, fileId) : null;
          if (!source) {
            resultError = `Library file "${fileId}" was not found.`;
          } else if (source.mimeType !== "application/pdf" && !source.name.toLowerCase().endsWith(".pdf")) {
            resultError = "edit_pdf only works on PDF files.";
          } else {
            const action = String(parsedArgs.action ?? "");
            try {
              let next: Buffer;
              let extraMeta: Record<string, unknown> = {};
              if (action === "append_page") {
                const paragraphs = Array.isArray(parsedArgs.paragraphs)
                  ? parsedArgs.paragraphs.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
                  : [];
                if (paragraphs.length === 0) throw new Error("append_page needs paragraphs.");
                next = await appendPdfPage(source.content, paragraphs);
              } else if (action === "stamp_text") {
                const text = typeof parsedArgs.text === "string" ? parsedArgs.text : "";
                if (!text) throw new Error("stamp_text needs text.");
                next = await stampPdfText({
                  existing: source.content,
                  text,
                  pageIndex: typeof parsedArgs.page === "number" ? parsedArgs.page : 0,
                  x: typeof parsedArgs.x === "number" ? parsedArgs.x : undefined,
                  y: typeof parsedArgs.y === "number" ? parsedArgs.y : undefined,
                  fontSize: typeof parsedArgs.fontSize === "number" ? parsedArgs.fontSize : undefined,
                });
              } else if (action === "stamp_image") {
                const imageFileId = typeof parsedArgs.imageFileId === "string" ? parsedArgs.imageFileId.trim() : "";
                if (!imageFileId) throw new Error("stamp_image needs imageFileId (library UUID of a PNG/JPG signature or logo).");
                const imgFile = await getLibraryFile(db, imageFileId);
                if (!imgFile) throw new Error(`Image library file "${imageFileId}" was not found.`);
                next = await stampPdfImage({
                  existing: source.content,
                  imageBuffer: imgFile.content,
                  imageMimeType: imgFile.mimeType,
                  pageIndex: typeof parsedArgs.page === "number" ? parsedArgs.page : undefined,
                  x: typeof parsedArgs.x === "number" ? parsedArgs.x : undefined,
                  y: typeof parsedArgs.y === "number" ? parsedArgs.y : undefined,
                  width: typeof parsedArgs.width === "number" ? parsedArgs.width : undefined,
                  height: typeof parsedArgs.height === "number" ? parsedArgs.height : undefined,
                  caption: typeof parsedArgs.caption === "string" ? parsedArgs.caption : undefined,
                });
              } else if (action === "merge") {
                const mergeIds = Array.isArray(parsedArgs.mergeIds)
                  ? parsedArgs.mergeIds.filter((id): id is string => typeof id === "string")
                  : [];
                const extras: Buffer[] = [];
                for (const id of mergeIds) {
                  const extra = await getLibraryFile(db, id);
                  if (!extra) throw new Error(`Merge file "${id}" was not found.`);
                  extras.push(extra.content);
                }
                next = await mergePdfBuffers([source.content, ...extras]);
              } else if (action === "extract_pages") {
                const pages = Array.isArray(parsedArgs.pages)
                  ? parsedArgs.pages.filter((p): p is number => typeof p === "number")
                  : [];
                next = await extractPdfPages(source.content, pages);
              } else if (action === "remove_pages") {
                const pages = Array.isArray(parsedArgs.pages)
                  ? parsedArgs.pages.filter((p): p is number => typeof p === "number")
                  : [];
                next = await removePdfPages(source.content, pages);
              } else if (action === "rotate_pages") {
                const pages = Array.isArray(parsedArgs.pages)
                  ? parsedArgs.pages.filter((p): p is number => typeof p === "number")
                  : undefined;
                const angle = typeof parsedArgs.angle === "number" ? parsedArgs.angle : 90;
                next = await rotatePdfPages(source.content, pages, angle);
              } else if (action === "fill_form") {
                const rawFields = parsedArgs.fields;
                if (!rawFields || typeof rawFields !== "object" || Array.isArray(rawFields)) {
                  throw new Error("fill_form needs a fields object mapping field names to values.");
                }
                const values: Record<string, string> = {};
                for (const [k, v] of Object.entries(rawFields as Record<string, unknown>)) {
                  values[k] = String(v ?? "");
                }
                const filled = await fillPdfForm(source.content, values, Boolean(parsedArgs.flatten));
                next = filled.buffer;
                extraMeta = { filled: filled.filled, missing: filled.missing };
              } else {
                throw new Error(
                  "Unknown edit_pdf action. Use append_page, stamp_text, stamp_image, merge, extract_pages, remove_pages, rotate_pages, or fill_form.",
                );
              }
              const saved = await saveLibraryFile({
                db,
                name: ensurePdfName(
                  typeof parsedArgs.outputName === "string"
                    ? parsedArgs.outputName
                    : `${source.name.replace(/\.pdf$/i, "")}-edited`,
                ),
                mimeType: "application/pdf",
                content: next,
                source: "agent",
              });
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });
              resultOk = true;
              resultData = {
                ...toLibraryFileDto(saved, true),
                pageCount: await getPdfPageCount(next),
                ...extraMeta,
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "PDF edit failed.";
            }
          }
        } else if (toolNameRaw === "download_url") {
          const rawUrl = typeof parsedArgs.url === "string" ? parsedArgs.url.trim() : "";
          const customName = typeof parsedArgs.name === "string" ? parsedArgs.name.trim().slice(0, 200) : "";
          let parsedUrl: URL | null = null;
          try {
            parsedUrl = new URL(rawUrl);
          } catch {
            parsedUrl = null;
          }
          const host = parsedUrl?.hostname.toLowerCase() ?? "";
          const isBlockedHost =
            !host ||
            host === "localhost" ||
            host === "server" ||
            host === "postgres" ||
            host === "chrome" ||
            host.endsWith(".local") ||
            host.endsWith(".internal") ||
            /^127\./.test(host) ||
            /^10\./.test(host) ||
            /^192\.168\./.test(host) ||
            /^169\.254\./.test(host) ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
            host === "::1";

          if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
            resultError = "download_url requires a valid public http(s) URL.";
          } else if (isBlockedHost) {
            resultError = "Blocked private or internal host URL.";
          } else {
            try {
              const dlController = new AbortController();
              const dlTimeout = setTimeout(() => dlController.abort(), 30_000);
              const resp = await fetch(parsedUrl.toString(), {
                signal: dlController.signal,
                redirect: "follow",
              }).finally(() => clearTimeout(dlTimeout));

              if (!resp.ok) {
                throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
              }

              const studioCfg = await resolveStudioSettings(db, config);
              const maxBytes = studioCfg.maxDownloadMb * 1024 * 1024;
              const contentLen = Number(resp.headers.get("content-length") ?? "0");
              if (contentLen > maxBytes) {
                throw new Error(
                  `Remote file (${(contentLen / (1024 * 1024)).toFixed(1)} MB) exceeds your ${studioCfg.maxDownloadMb} MB download cap.`,
                );
              }

              // Stream chunks so downloads without Content-Length abort immediately if they exceed the cap
              const chunks: Uint8Array[] = [];
              let received = 0;
              const reader = resp.body?.getReader();
              if (reader) {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (value) {
                    received += value.byteLength;
                    if (received > maxBytes) {
                      await reader.cancel().catch(() => undefined);
                      throw new Error(`Download aborted: exceeded your ${studioCfg.maxDownloadMb} MB cap.`);
                    }
                    chunks.push(value);
                  }
                }
              }
              const buf = Buffer.concat(chunks);
              if (buf.byteLength === 0) {
                throw new Error("Downloaded file is empty.");
              }

              const rawContentType = (resp.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
              const cd = resp.headers.get("content-disposition") ?? "";
              const cdMatch = /filename\*?=(?:UTF-8''|")?([^";\r\n]+)/i.exec(cd);
              const urlFileName = decodeURIComponent(parsedUrl.pathname.split("/").pop() ?? "").trim();
              const extMap: Record<string, string> = {
                "image/jpeg": "jpg",
                "image/png": "png",
                "image/webp": "webp",
                "image/gif": "gif",
                "application/pdf": "pdf",
                "application/zip": "zip",
                "text/plain": "txt",
                "text/csv": "csv",
                "application/json": "json",
              };
              const fallbackExt = extMap[rawContentType] ?? "bin";
              let fileName =
                customName ||
                (cdMatch?.[1] ? decodeURIComponent(cdMatch[1].replace(/"/g, "").trim()) : "") ||
                urlFileName ||
                `download.${fallbackExt}`;
              if (!fileName.includes(".") && fallbackExt) {
                fileName = `${fileName}.${fallbackExt}`;
              }

              const mimeType =
                rawContentType && rawContentType !== "application/octet-stream"
                  ? rawContentType
                  : fileName.toLowerCase().endsWith(".png")
                    ? "image/png"
                    : fileName.toLowerCase().endsWith(".jpg") || fileName.toLowerCase().endsWith(".jpeg")
                      ? "image/jpeg"
                      : fileName.toLowerCase().endsWith(".webp")
                        ? "image/webp"
                        : fileName.toLowerCase().endsWith(".pdf")
                          ? "application/pdf"
                          : fileName.toLowerCase().endsWith(".zip")
                            ? "application/zip"
                            : "application/octet-stream";

              const saved = await saveLibraryFile({
                db,
                name: fileName,
                mimeType,
                content: buf,
                source: "agent",
              });
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });

              let imageId: string | undefined;
              if (mimeType.startsWith("image/")) {
                const b64 = buf.toString("base64");
                imageCounter += 1;
                imageId = `img_${imageCounter}`;
                availableImages.set(imageId, {
                  fileName: saved.name,
                  mimeType: saved.mimeType,
                  dataBase64: b64,
                });
                if (buf.byteLength <= 5 * 1024 * 1024) {
                  screenshotDataUrl = `data:${saved.mimeType};base64,${b64}`;
                }
              }

              resultOk = true;
              resultData = {
                ...toLibraryFileDto(saved, false),
                ...(imageId ? { imageId } : {}),
                sourceUrl: parsedUrl.toString(),
              };
            } catch (err) {
              resultError = err instanceof Error ? err.message : "Failed to download file from URL.";
            }
          }
        } else if (toolNameRaw === "rename_file") {
          const fid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const newName = typeof parsedArgs.name === "string" ? parsedArgs.name.trim().slice(0, 200) : "";
          if (!fid || !newName) {
            resultError = "rename_file requires id and name.";
          } else {
            const [updated] = await db
              .update(schema.libraryFiles)
              .set({ name: newName, updatedAt: new Date() })
              .where(eq(schema.libraryFiles.id, fid))
              .returning({
                id: schema.libraryFiles.id,
                name: schema.libraryFiles.name,
                mimeType: schema.libraryFiles.mimeType,
                sizeBytes: schema.libraryFiles.sizeBytes,
                extractedText: schema.libraryFiles.extractedText,
                source: schema.libraryFiles.source,
                createdAt: schema.libraryFiles.createdAt,
                updatedAt: schema.libraryFiles.updatedAt,
              });
            if (!updated) {
              resultError = `Library file "${fid}" was not found.`;
            } else {
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: updated.id,
                name: updated.name,
                mimeType: updated.mimeType,
                sizeBytes: updated.sizeBytes,
              });
              resultOk = true;
              resultData = toLibraryFileDto(updated, false);
            }
          }
        } else if (toolNameRaw === "delete_file") {
          const fid = typeof parsedArgs.id === "string" ? parsedArgs.id.trim() : "";
          const deleted = fid
            ? await db
                .delete(schema.libraryFiles)
                .where(eq(schema.libraryFiles.id, fid))
                .returning({ id: schema.libraryFiles.id, name: schema.libraryFiles.name })
            : [];
          if (deleted.length === 0) {
            resultError = `Library file "${fid}" was not found.`;
          } else {
            resultOk = true;
            resultData = { deleted: true, file: deleted[0] };
          }
        } else if (toolNameRaw === "request_image") {
          const promptText =
            typeof parsedArgs.prompt === "string" && parsedArgs.prompt.trim()
              ? parsedArgs.prompt.trim()
              : "Please upload an image (or click Skip to continue without one).";
          const accept = typeof parsedArgs.accept === "string" ? parsedArgs.accept : "image/*";

          const userRes = await hub.requestUserImage(
            chatId,
            runId ?? controlRunId,
            promptText,
            accept,
          );

          if (userRes.skipped || (!userRes.image && !userRes.libraryFileId)) {
            resultOk = true;
            resultData = {
              skipped: true,
              message: "User skipped image upload. Continue the task without uploading an image.",
            };
          } else if (userRes.libraryFileId) {
            const existing = await getLibraryFile(db, userRes.libraryFileId);
            if (!existing) {
              resultError = `Saved image "${userRes.libraryFileId}" was not found.`;
            } else {
              imageCounter += 1;
              const imageId = `img_${imageCounter}`;
              availableImages.set(imageId, {
                fileName: existing.name,
                mimeType: existing.mimeType,
                dataBase64: existing.content.toString("base64"),
              });
              resultOk = true;
              resultData = {
                skipped: false,
                reusedFromLibrary: true,
                imageId,
                libraryFileId: existing.id,
                fileName: existing.name,
                mimeType: existing.mimeType,
              };
            }
          } else if (userRes.image) {
            imageCounter += 1;
            const imageId = `img_${imageCounter}`;
            availableImages.set(imageId, userRes.image);
            let libraryFileId: string | undefined;
            try {
              const saved = await saveLibraryFile({
                db,
                name: userRes.image.fileName,
                mimeType: userRes.image.mimeType,
                content: decodeBase64Payload(userRes.image.dataBase64),
                source: "user",
              });
              libraryFileId = saved.id;
              hub.broadcastToWeb({
                type: "library_file_saved",
                fileId: saved.id,
                name: saved.name,
                mimeType: saved.mimeType,
                sizeBytes: saved.sizeBytes,
              });
            } catch {
              // keep in-memory imageId even if library save fails
            }
            resultOk = true;
            resultData = {
              skipped: false,
              imageId,
              ...(libraryFileId ? { libraryFileId, savedForFutureUse: true } : {}),
              fileName: userRes.image.fileName,
              mimeType: userRes.image.mimeType,
            };
          }
        } else if (toolNameRaw === "upload_file") {
          const imageId = typeof toolArgsWithoutBrowser.imageId === "string" ? toolArgsWithoutBrowser.imageId : "";
          const libraryFileId =
            typeof toolArgsWithoutBrowser.libraryFileId === "string" ? toolArgsWithoutBrowser.libraryFileId : "";

          let payload: { fileName: string; mimeType: string; dataBase64: string } | null = null;
          if (libraryFileId) {
            const libFile = await getLibraryFile(db, libraryFileId);
            if (!libFile) {
              resultError = `Library file "${libraryFileId}" not found. Call list_files or request_file first.`;
            } else {
              payload = {
                fileName: libFile.name,
                mimeType: libFile.mimeType,
                dataBase64: libFile.content.toString("base64"),
              };
            }
          } else if (imageId) {
            const storedImg = availableImages.get(imageId);
            if (!storedImg) {
              resultError = `Image "${imageId}" not found. Call request_image first to ask the user for an image.`;
            } else {
              payload = storedImg;
            }
          } else {
            resultError = "upload_file requires either imageId or libraryFileId.";
          }

          if (payload) {
            if (!browserResolution || browserResolution.kind === "error") {
              resultError = browserResolution?.error ?? "No online browser available for upload_file.";
            } else if (browserResolution.kind !== "single") {
              resultError = "upload_file must target a single browser.";
            } else {
              displayArgs.fileName = payload.fileName;
              const toolRes = await hub.callBrowserTool(
                browserResolution.browser.id,
                "upload_file",
                {
                  ref: toolArgsWithoutBrowser.ref,
                  fileName: payload.fileName,
                  mimeType: payload.mimeType,
                  dataBase64: payload.dataBase64,
                  ...(toolArgsWithoutBrowser.tabId !== undefined ? { tabId: toolArgsWithoutBrowser.tabId } : {}),
                },
                runId ?? undefined,
              );
              resultOk = toolRes.ok;
              resultData = toolRes.data;
              resultError = toolRes.error;
            }
          }
        } else if (!parsedTool.success || !browserResolution) {
          resultError = `Tool "${toolNameRaw}" is not available.`;
        } else if (browserResolution.kind === "error") {
          resultError = browserResolution.error;
        } else if (browserResolution.kind === "all" && parsedTool.data === "list_tabs") {
          const allResults = await Promise.all(
            browserResolution.browsers.map(async (b) => {
              const res = await hub.callBrowserTool(b.id, "list_tabs", {}, runId ?? undefined);
              return {
                browserId: b.id,
                browserName: b.name,
                ok: res.ok,
                tabs: res.ok ? res.data : undefined,
                ...(res.error ? { error: res.error } : {}),
              };
            }),
          );
          resultOk = allResults.some((r) => r.ok);
          resultData = { browsers: allResults };
          if (!resultOk) {
            resultError = allResults.map((r) => `${r.browserName}: ${r.error ?? "failed"}`).join("; ");
          }
        } else if (browserResolution.kind === "single") {
          const extensionArgs =
            parsedTool.data === "read_page"
              ? Object.fromEntries(Object.entries(toolArgsWithoutBrowser).filter(([k]) => k !== "detail"))
              : toolArgsWithoutBrowser;
          const toolRes = await hub.callBrowserTool(
            browserResolution.browser.id,
            parsedTool.data as BrowserToolName,
            extensionArgs,
            runId ?? undefined,
          );
          resultOk = toolRes.ok;
          resultData = toolRes.data;
          resultError = toolRes.error;
          if (toolRes.screenshotBase64) {
            screenshotDataUrl = `data:image/png;base64,${toolRes.screenshotBase64}`;
          }
        } else {
          resultError = "Invalid browser resolution state.";
        }

        if (!resultOk && approved) {
          failureCountsBySig.set(callSignature, priorFailures + 1);
        } else if (resultOk) {
          failureCountsBySig.delete(callSignature);
        }

        if (runId) {
          const [stepRow] = await db
            .insert(schema.actionSteps)
            .values({
              id: stepId,
              runId,
              stepIndex,
              toolName: toolNameRaw,
              argsJson: displayArgs,
              resultJson: resultOk ? (resultData ?? { ok: true }) : null,
              screenshotDataUrl: screenshotDataUrl ?? null,
              requiresApproval: needsApproval,
              approvalStatus,
              approvalReason: approvalReason ?? null,
              error: resultError ?? null,
            })
            .returning();

          if (stepRow) createdSteps.push(stepRow);
        }

        hub.broadcastToWeb({
          type: "step_event",
          chatId,
          runId: runId ?? controlRunId,
          stepId,
          stepIndex,
          toolName: toolNameRaw,
          args: displayArgs,
          status: resultOk ? "completed" : "failed",
          result: resultData,
          error: resultError,
          screenshotDataUrl,
          approvalStatus,
        });

        const modelResultData =
          resultOk && isMulti && isBrowserAction && targetBrowserInfo
            ? attachBrowserContextToResult(resultData, targetBrowserInfo)
            : resultData;

        let toolContent: string;
        if (!resultOk) {
          toolContent = JSON.stringify({ ok: false, error: resultError ?? "Tool execution failed" });
        } else if (screenshotDataUrl) {
          toolContent = JSON.stringify({
            ok: true,
            screenshotCaptured: true,
            ...(typeof modelResultData === "object" && modelResultData ? modelResultData : {}),
          });
        } else if (toolNameRaw === "read_page") {
          const detail = parsedArgs.detail === "full" ? "full" : "compact";
          toolContent = formatReadPageForModel(modelResultData, detail);
          const pageObj = (modelResultData && typeof modelResultData === "object"
            ? (modelResultData as { tabId?: number; url?: string; title?: string })
            : {}) as { tabId?: number; url?: string; title?: string };
          const targetKey = `${targetBrowserInfo?.id ?? browserId ?? "default"}:${pageObj.tabId ?? "active"}`;
          readPageMetaByToolCallId.set(tc.id, {
            key: targetKey,
            url: pageObj.url ?? "",
            title: pageObj.title ?? "",
          });
        } else {
          toolContent = truncateJsonOutput(modelResultData ?? { ok: true });
        }

        conversation.push({
          role: "tool",
          tool_call_id: tc.id,
          content: toolContent,
        });
      }
    }

    const buildResumeCheckpoint = (stepsList: Array<typeof schema.actionSteps.$inferSelect>): string => {
      if (stepsList.length === 0) return "";
      const recent = stepsList.slice(-18).map((s) => {
        const a = (s.argsJson && typeof s.argsJson === "object" ? s.argsJson : {}) as Record<string, unknown>;
        const hint =
          typeof a.url === "string"
            ? a.url.slice(0, 70)
            : typeof a.command === "string"
              ? a.command.slice(0, 60)
              : typeof a.path === "string"
                ? a.path
                : typeof a.name === "string"
                  ? a.name
                  : typeof a.ref === "string"
                    ? a.ref
                    : typeof a.caption === "string"
                      ? a.caption.slice(0, 50)
                      : "";
        const status = s.error ? `FAILED: ${s.error.slice(0, 80)}` : "ok";
        return `${s.stepIndex}. ${s.toolName}${hint ? `(${hint})` : ""} -> ${status}`;
      });
      return `\n\n<!-- resume_checkpoint\nCompleted ${stepsList.length} step(s) before pausing/stopping. If the user says "continue", resume from where you left off without repeating completed steps:\n${recent.join("\n")}\n-->`;
    };

    if (wasStopped) {
      const base =
        finalText ||
        (createdSteps.length > 0
          ? `_Stopped by user after ${createdSteps.length} step${createdSteps.length === 1 ? "" : "s"}. Say **continue** to resume from here._`
          : "_Stopped by user._");
      finalText = `${base}${buildResumeCheckpoint(createdSteps)}`;
    } else if (!finalText) {
      finalText = `Reached the step limit (${createdSteps.length} steps). Say **continue** to pick up right where I left off.${buildResumeCheckpoint(createdSteps)}`;
    }

    const estimatedCostUsd = estimateDeepSeekCostUsd({
      inputTokens: totalInputTokens,
      cacheHitTokens: totalCacheHitTokens,
      outputTokens: totalOutputTokens,
    });

    const [assistantMessage] = await db
      .insert(schema.messages)
      .values({
        chatId,
        role: "assistant",
        content: finalText,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        estimatedCostUsd,
      })
      .returning();

    await db
      .update(schema.chats)
      .set({ updatedAt: new Date() })
      .where(eq(schema.chats.id, chatId));

    const finalRunStatus = wasStopped ? "stopped" : "completed";
    if (runId) {
      await db
        .update(schema.agentRuns)
        .set({ status: finalRunStatus, endedAt: new Date() })
        .where(eq(schema.agentRuns.id, runId));

      hub.broadcastToWeb({
        type: "run_status",
        chatId,
        runId,
        status: finalRunStatus,
        currentStep: stepIndex,
        maxSteps: config.AGENT_MAX_STEPS,
      });
    }

    hub.broadcastToWeb({
      type: "chat_usage",
      chatId,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      estimatedCostUsd,
    });

    if (!assistantMessage) {
      throw new Error("Failed to save assistant message.");
    }

    return { assistantMessage, steps: createdSteps };
  } catch (err) {
    if (runId) {
      await db
        .update(schema.agentRuns)
        .set({ status: "failed", endedAt: new Date() })
        .where(eq(schema.agentRuns.id, runId));

      hub.broadcastToWeb({
        type: "run_status",
        chatId,
        runId,
        status: "failed",
        currentStep: stepIndex,
        maxSteps: config.AGENT_MAX_STEPS,
      });
    }
    throw err;
  } finally {
    hub.clearActiveRun(chatId, controlRunId);
  }
}
