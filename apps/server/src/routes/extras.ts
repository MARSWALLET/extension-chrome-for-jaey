import type { FastifyInstance } from "fastify";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ServerConfig } from "../config.js";
import { schema, type Database } from "../db/index.js";
import { decryptSecret, encryptSecret } from "../crypto/secret.js";
import { buildOtpAuthUri, generateTotpCode, type TotpAlgorithm } from "../auth/totp.js";
import { generateQrPngBuffer } from "../files/qr.js";
import { getNotificationSettingsRow, sendUserNotification } from "../notifications/send.js";
import {
  deriveTelegramWebhookSecret,
  registerTelegramWebhook,
  sendTelegramReply,
  sendTelegramTyping,
  verifyTelegramSecretHeader,
} from "../notifications/telegram.js";
import { getPublicOrigin } from "../mcp/oauth.js";
import { runAgentTurn } from "../agent/runner.js";
import {
  FREE_TTS_VOICES,
  getStudioSettingsRow,
  resolveStudioSettings,
  synthesizeNarrationMp3,
} from "../studio/tts.js";
import type { WsHub } from "../ws/hub.js";
import { requireAuth } from "./auth.js";

const UuidParamSchema = z.object({ id: z.uuid() });

const UpdateWatcherSchema = z.object({
  enabled: z.boolean().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  instructions: z.string().trim().min(1).max(4000).optional(),
});

const UpdateNotificationsSchema = z.object({
  enabled: z.boolean(),
  telegramBotToken: z.string().max(300).optional(),
  telegramChatId: z.string().max(120).default(""),
  webhookUrl: z.string().max(500).default(""),
  notifyOnWatcher: z.boolean().default(true),
  notifyOnSchedule: z.boolean().default(true),
  notifyOnAskUser: z.boolean().default(true),
  twoWayTelegramEnabled: z.boolean().default(false),
});

const CreateVaultSecretSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.enum(["login", "card", "api_key", "note"]).default("login"),
  siteUrl: z.string().trim().max(300).default(""),
  username: z.string().trim().max(200).default(""),
  secret: z.string().min(1).max(4000),
  notes: z.string().trim().max(1000).default(""),
});

const CreateWorkflowSchema = z.object({
  name: z.string().trim().min(1).max(60),
  prompt: z.string().trim().min(1).max(4000),
});

const UpdateStudioSettingsSchema = z.object({
  voiceoverEnabled: z.boolean(),
  ttsProvider: z.enum(["free", "elevenlabs"]).default("free"),
  elevenlabsApiKey: z.string().max(300).optional(),
  elevenlabsVoiceId: z.string().trim().min(1).max(120).default("21m00Tcm4TlvDq8ikWAM"),
  freeVoice: z.string().trim().min(1).max(120).default("en-US-AriaNeural"),
  defaultAspectRatio: z.enum(["16:9", "9:16"]).default("16:9"),
  defaultTheme: z.enum(["adaptive", "sunset", "aurora", "dark", "light", "blue", "emerald"]).default("adaptive"),
  musicPreset: z.enum(["off", "upbeat", "chill"]).default("off"),
  brandName: z.string().trim().max(60).default(""),
  brandHandle: z.string().trim().max(60).default(""),
  brandLogoFileId: z.string().trim().max(80).default(""),
});

export function registerExtrasRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: Database,
  hub: WsHub,
) {
  // --- 2FA / TOTP Authenticators ---
  app.get("/api/authenticators", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const rows = await db
      .select()
      .from(schema.totpAccounts)
      .orderBy(desc(schema.totpAccounts.createdAt))
      .limit(100);

    const accounts = rows.map((r) => {
      let code = "------";
      let secondsRemaining = r.period;
      try {
        const secret = decryptSecret(r.secretEncrypted, config.SESSION_SECRET);
        const alg = (r.algorithm === "SHA256" || r.algorithm === "SHA512" ? r.algorithm : "SHA1") as TotpAlgorithm;
        const live = generateTotpCode({ secret, digits: r.digits, period: r.period, algorithm: alg });
        code = live.code;
        secondsRemaining = live.secondsRemaining;
      } catch {
        // leave fallback
      }
      return {
        id: r.id,
        label: r.label,
        issuer: r.issuer,
        accountName: r.accountName,
        digits: r.digits,
        period: r.period,
        code,
        secondsRemaining,
        createdAt: r.createdAt.toISOString(),
      };
    });

    return reply.send({ accounts });
  });

  app.get("/api/authenticators/:id/qr", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid authenticator ID" });

    const [row] = await db
      .select()
      .from(schema.totpAccounts)
      .where(eq(schema.totpAccounts.id, params.data.id))
      .limit(1);
    if (!row) return reply.code(404).send({ error: "Authenticator not found" });

    const secret = decryptSecret(row.secretEncrypted, config.SESSION_SECRET);
    const alg = (row.algorithm === "SHA256" || row.algorithm === "SHA512" ? row.algorithm : "SHA1") as TotpAlgorithm;
    const otpauthUri = buildOtpAuthUri({
      issuer: row.issuer || row.label,
      accountName: row.accountName || row.label,
      secret,
      digits: row.digits,
      period: row.period,
      algorithm: alg,
    });
    const png = await generateQrPngBuffer(otpauthUri, 320);
    return reply.send({
      id: row.id,
      label: row.label,
      otpauthUri,
      qrDataUrl: `data:image/png;base64,${png.toString("base64")}`,
    });
  });

  app.delete("/api/authenticators/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid authenticator ID" });
    await db.delete(schema.totpAccounts).where(eq(schema.totpAccounts.id, params.data.id));
    return reply.send({ deleted: true });
  });

  // --- Email Watchers ---
  app.get("/api/email-watchers", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const rows = await db
      .select()
      .from(schema.emailWatchers)
      .orderBy(desc(schema.emailWatchers.createdAt))
      .limit(100);
    return reply.send({
      watchers: rows.map((w) => ({
        id: w.id,
        chatId: w.chatId,
        name: w.name,
        fromFilter: w.fromFilter,
        subjectFilter: w.subjectFilter,
        toFilter: w.toFilter,
        instructions: w.instructions,
        enabled: w.enabled,
        maxTriggers: w.maxTriggers,
        triggerCount: w.triggerCount,
        lastTriggeredAt: w.lastTriggeredAt?.toISOString() ?? null,
        createdAt: w.createdAt.toISOString(),
      })),
    });
  });

  app.patch("/api/email-watchers/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid watcher ID" });
    const parsed = UpdateWatcherSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid update payload" });

    const [updated] = await db
      .update(schema.emailWatchers)
      .set({ ...parsed.data, updatedAt: new Date() })
      .where(eq(schema.emailWatchers.id, params.data.id))
      .returning();
    if (!updated) return reply.code(404).send({ error: "Email watcher not found" });
    return reply.send({
      watcher: {
        id: updated.id,
        chatId: updated.chatId,
        name: updated.name,
        fromFilter: updated.fromFilter,
        subjectFilter: updated.subjectFilter,
        toFilter: updated.toFilter,
        instructions: updated.instructions,
        enabled: updated.enabled,
        maxTriggers: updated.maxTriggers,
        triggerCount: updated.triggerCount,
        lastTriggeredAt: updated.lastTriggeredAt?.toISOString() ?? null,
        createdAt: updated.createdAt.toISOString(),
      },
    });
  });

  app.delete("/api/email-watchers/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid watcher ID" });
    await db.delete(schema.emailWatchers).where(eq(schema.emailWatchers.id, params.data.id));
    return reply.send({ deleted: true });
  });

  // --- Phone Notifications (Telegram / Webhook) ---
  app.get("/api/notifications/settings", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const row = await getNotificationSettingsRow(db);
    return reply.send({
      settings: {
        enabled: row?.enabled ?? false,
        telegramTokenSet: Boolean(row?.telegramBotTokenEncrypted || config.TELEGRAM_BOT_TOKEN),
        telegramChatId: row?.telegramChatId || config.TELEGRAM_CHAT_ID || "",
        webhookUrl: row?.webhookUrl ?? "",
        notifyOnWatcher: row?.notifyOnWatcher ?? true,
        notifyOnSchedule: row?.notifyOnSchedule ?? true,
        notifyOnAskUser: row?.notifyOnAskUser ?? true,
        twoWayTelegramEnabled: row?.twoWayTelegramEnabled ?? false,
      },
    });
  });

  app.put("/api/notifications/settings", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = UpdateNotificationsSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid notification settings" });

    const existing = await getNotificationSettingsRow(db);
    const nextTokenEncrypted =
      parsed.data.telegramBotToken && parsed.data.telegramBotToken.trim()
        ? encryptSecret(parsed.data.telegramBotToken.trim(), config.SESSION_SECRET)
        : (existing?.telegramBotTokenEncrypted ?? "");

    if (existing) {
      const [updated] = await db
        .update(schema.notificationSettings)
        .set({
          enabled: parsed.data.enabled,
          telegramBotTokenEncrypted: nextTokenEncrypted,
          telegramChatId: parsed.data.telegramChatId.trim(),
          webhookUrl: parsed.data.webhookUrl.trim(),
          notifyOnWatcher: parsed.data.notifyOnWatcher,
          notifyOnSchedule: parsed.data.notifyOnSchedule,
          notifyOnAskUser: parsed.data.notifyOnAskUser,
          twoWayTelegramEnabled: parsed.data.twoWayTelegramEnabled,
          updatedAt: new Date(),
        })
        .where(eq(schema.notificationSettings.id, existing.id))
        .returning();
      return reply.send({
        settings: {
          enabled: updated!.enabled,
          telegramTokenSet: Boolean(updated!.telegramBotTokenEncrypted),
          telegramChatId: updated!.telegramChatId,
          webhookUrl: updated!.webhookUrl,
          notifyOnWatcher: updated!.notifyOnWatcher,
          notifyOnSchedule: updated!.notifyOnSchedule,
          notifyOnAskUser: updated!.notifyOnAskUser,
          twoWayTelegramEnabled: updated!.twoWayTelegramEnabled,
        },
      });
    }

    const [created] = await db
      .insert(schema.notificationSettings)
      .values({
        enabled: parsed.data.enabled,
        telegramBotTokenEncrypted: nextTokenEncrypted,
        telegramChatId: parsed.data.telegramChatId.trim(),
        webhookUrl: parsed.data.webhookUrl.trim(),
        notifyOnWatcher: parsed.data.notifyOnWatcher,
        notifyOnSchedule: parsed.data.notifyOnSchedule,
        notifyOnAskUser: parsed.data.notifyOnAskUser,
        twoWayTelegramEnabled: parsed.data.twoWayTelegramEnabled,
      })
      .returning();

    return reply.send({
      settings: {
        enabled: created!.enabled,
        telegramTokenSet: Boolean(created!.telegramBotTokenEncrypted),
        telegramChatId: created!.telegramChatId,
        webhookUrl: created!.webhookUrl,
        notifyOnWatcher: created!.notifyOnWatcher,
        notifyOnSchedule: created!.notifyOnSchedule,
        notifyOnAskUser: created!.notifyOnAskUser,
        twoWayTelegramEnabled: created!.twoWayTelegramEnabled,
      },
    });
  });

  app.post("/api/notifications/telegram/webhook", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const row = await getNotificationSettingsRow(db);
    const botToken =
      (row?.telegramBotTokenEncrypted
        ? decryptSecret(row.telegramBotTokenEncrypted, config.SESSION_SECRET).trim()
        : "") ||
      config.TELEGRAM_BOT_TOKEN?.trim() ||
      "";
    const chatId = row?.telegramChatId.trim() || config.TELEGRAM_CHAT_ID?.trim() || "";
    if (!botToken || !chatId) {
      return reply.code(400).send({ error: "Save your Telegram Bot Token and Chat ID first." });
    }
    const secretToken = deriveTelegramWebhookSecret(config.SESSION_SECRET, botToken);
    const origin = getPublicOrigin(request);
    const webhookUrl = `${origin}/api/webhooks/telegram`;

    const res = await registerTelegramWebhook({ botToken, webhookUrl, secretToken });
    if (!res.ok) return reply.code(400).send({ error: res.error });
    return reply.send({ ok: true, webhookUrl });
  });

  // Secured Two-Way Telegram Webhook (Secret Token Header + Exact Chat ID Allowlist + Opt-In Toggle)
  app.post("/api/webhooks/telegram", async (request, reply) => {
    const row = await getNotificationSettingsRow(db);
    const botToken =
      (row?.telegramBotTokenEncrypted
        ? decryptSecret(row.telegramBotTokenEncrypted, config.SESSION_SECRET).trim()
        : "") ||
      config.TELEGRAM_BOT_TOKEN?.trim() ||
      "";
    const allowedChatId = row?.telegramChatId.trim() || config.TELEGRAM_CHAT_ID?.trim() || "";
    if (!row?.twoWayTelegramEnabled || !botToken || !allowedChatId) {
      return reply.send({ ok: true });
    }
    const expectedSecret = deriveTelegramWebhookSecret(config.SESSION_SECRET, botToken);
    const providedSecret = request.headers["x-telegram-bot-api-secret-token"];
    const secretStr = Array.isArray(providedSecret) ? providedSecret[0] : providedSecret;

    if (!verifyTelegramSecretHeader(secretStr, expectedSecret)) {
      return reply.code(401).send({ error: "Unauthorized" });
    }

    const body = (request.body ?? {}) as {
      message?: {
        chat?: { id?: number | string };
        text?: string;
      };
    };
    const msg = body.message;
    const incomingChatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : "";
    const text = typeof msg?.text === "string" ? msg.text.trim() : "";

    // Strict single-user allowlist: ignore any message not from the owner's exact Telegram Chat ID
    if (!incomingChatId || incomingChatId !== allowedChatId || !text) {
      return reply.send({ ok: true });
    }

    // Respond 200 to Telegram immediately so it never retries, then run the agent asynchronously
    void (async () => {
      try {
        await sendTelegramTyping(botToken, incomingChatId);

        let [tgChat] = await db
          .select()
          .from(schema.chats)
          .where(eq(schema.chats.title, "Telegram"))
          .limit(1);

        if (!tgChat) {
          const [created] = await db
            .insert(schema.chats)
            .values({
              title: "Telegram",
              browserId: null,
              approvalMode: "auto",
            })
            .returning();
          tgChat = created;
        }
        if (!tgChat) return;

        await db.insert(schema.messages).values({
          chatId: tgChat.id,
          role: "user",
          content: text,
        });

        const online = hub.getOnlineBrowsers();
        const inbuilt = online.find((b) => b.name.toLowerCase() === config.INBUILT_BROWSER_NAME.toLowerCase());
        const targetBrowserId = inbuilt?.id ?? online[0]?.id ?? null;

        const turn = await runAgentTurn({
          chatId: tgChat.id,
          browserId: online.length > 1 ? null : targetBrowserId,
          browserMode: online.length > 1 ? "all" : "single",
          approvalMode: "auto",
          config,
          db,
          hub,
        });

        await sendTelegramReply(botToken, incomingChatId, turn.assistantMessage.content);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Agent run failed.";
        await sendTelegramReply(botToken, incomingChatId, `Error: ${errMsg}`);
      }
    })();

    return reply.send({ ok: true });
  });

  // --- Encrypted Secrets Vault (NEVER returns raw secrets) ---
  app.get("/api/vault", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const rows = await db
      .select({
        id: schema.vaultSecrets.id,
        name: schema.vaultSecrets.name,
        category: schema.vaultSecrets.category,
        siteUrl: schema.vaultSecrets.siteUrl,
        username: schema.vaultSecrets.username,
        notes: schema.vaultSecrets.notes,
        createdAt: schema.vaultSecrets.createdAt,
      })
      .from(schema.vaultSecrets)
      .orderBy(desc(schema.vaultSecrets.createdAt))
      .limit(100);
    return reply.send({
      items: rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })),
    });
  });

  app.post("/api/vault", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = CreateVaultSecretSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Name and secret value are required." });

    const secretEncrypted = encryptSecret(parsed.data.secret, config.SESSION_SECRET);
    const [created] = await db
      .insert(schema.vaultSecrets)
      .values({
        name: parsed.data.name,
        category: parsed.data.category,
        siteUrl: parsed.data.siteUrl,
        username: parsed.data.username,
        secretEncrypted,
        notes: parsed.data.notes,
      })
      .returning({
        id: schema.vaultSecrets.id,
        name: schema.vaultSecrets.name,
        category: schema.vaultSecrets.category,
        siteUrl: schema.vaultSecrets.siteUrl,
        username: schema.vaultSecrets.username,
        notes: schema.vaultSecrets.notes,
        createdAt: schema.vaultSecrets.createdAt,
      });

    return reply.code(201).send({
      item: { ...created!, createdAt: created!.createdAt.toISOString() },
    });
  });

  app.delete("/api/vault/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid vault item ID" });
    await db.delete(schema.vaultSecrets).where(eq(schema.vaultSecrets.id, params.data.id));
    return reply.send({ deleted: true });
  });

  // --- Saved One-Tap Quick Workflows ---
  app.get("/api/workflows", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const rows = await db
      .select()
      .from(schema.quickWorkflows)
      .orderBy(desc(schema.quickWorkflows.createdAt))
      .limit(30);
    return reply.send({
      workflows: rows.map((w) => ({
        id: w.id,
        name: w.name,
        prompt: w.prompt,
        createdAt: w.createdAt.toISOString(),
      })),
    });
  });

  app.post("/api/workflows", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = CreateWorkflowSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Workflow name and prompt are required." });

    const [created] = await db
      .insert(schema.quickWorkflows)
      .values({
        name: parsed.data.name,
        prompt: parsed.data.prompt,
      })
      .returning();

    return reply.code(201).send({
      workflow: {
        id: created!.id,
        name: created!.name,
        prompt: created!.prompt,
        createdAt: created!.createdAt.toISOString(),
      },
    });
  });

  app.delete("/api/workflows/:id", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const params = UuidParamSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "Invalid workflow ID" });
    await db.delete(schema.quickWorkflows).where(eq(schema.quickWorkflows.id, params.data.id));
    return reply.send({ deleted: true });
  });

  app.post("/api/notifications/test", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const res = await sendUserNotification({
      db,
      config,
      event: "manual",
      title: "Personal Browser Agent",
      message: "Test notification succeeded! Your phone alerts are connected.",
      force: true,
    });
    if (!res.ok) return reply.code(400).send({ error: res.error ?? "Failed to send test notification" });
    return reply.send({ ok: true, channels: res.channels });
  });

  // --- Ads Studio & Voiceover Settings ---
  app.get("/api/studio/settings", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const resolved = await resolveStudioSettings(db, config);
    return reply.send({
      settings: {
        voiceoverEnabled: resolved.voiceoverEnabled,
        ttsProvider: resolved.ttsProvider,
        elevenlabsKeySet: resolved.elevenlabsKeySet,
        elevenlabsVoiceId: resolved.elevenlabsVoiceId,
        freeVoice: resolved.freeVoice,
        defaultAspectRatio: resolved.defaultAspectRatio,
        defaultTheme: resolved.defaultTheme,
        musicPreset: resolved.musicPreset,
        brandName: resolved.brandName,
        brandHandle: resolved.brandHandle,
        brandLogoFileId: resolved.brandLogoFileId,
      },
      freeVoices: FREE_TTS_VOICES,
    });
  });

  app.put("/api/studio/settings", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const parsed = UpdateStudioSettingsSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Invalid studio settings" });

    const existing = await getStudioSettingsRow(db);
    const nextKeyEncrypted =
      parsed.data.elevenlabsApiKey && parsed.data.elevenlabsApiKey.trim()
        ? encryptSecret(parsed.data.elevenlabsApiKey.trim(), config.SESSION_SECRET)
        : (existing?.elevenlabsApiKeyEncrypted ?? "");

    if (existing) {
      await db
        .update(schema.studioSettings)
        .set({
          voiceoverEnabled: parsed.data.voiceoverEnabled,
          ttsProvider: parsed.data.ttsProvider,
          elevenlabsApiKeyEncrypted: nextKeyEncrypted,
          elevenlabsVoiceId: parsed.data.elevenlabsVoiceId,
          freeVoice: parsed.data.freeVoice,
          defaultAspectRatio: parsed.data.defaultAspectRatio,
          defaultTheme: parsed.data.defaultTheme,
          musicPreset: parsed.data.musicPreset,
          brandName: parsed.data.brandName,
          brandHandle: parsed.data.brandHandle,
          brandLogoFileId: parsed.data.brandLogoFileId,
          updatedAt: new Date(),
        })
        .where(eq(schema.studioSettings.id, existing.id));
    } else {
      await db.insert(schema.studioSettings).values({
        voiceoverEnabled: parsed.data.voiceoverEnabled,
        ttsProvider: parsed.data.ttsProvider,
        elevenlabsApiKeyEncrypted: nextKeyEncrypted,
        elevenlabsVoiceId: parsed.data.elevenlabsVoiceId,
        freeVoice: parsed.data.freeVoice,
        defaultAspectRatio: parsed.data.defaultAspectRatio,
        defaultTheme: parsed.data.defaultTheme,
        musicPreset: parsed.data.musicPreset,
        brandName: parsed.data.brandName,
        brandHandle: parsed.data.brandHandle,
        brandLogoFileId: parsed.data.brandLogoFileId,
      });
    }

    const resolved = await resolveStudioSettings(db, config);
    return reply.send({
      settings: {
        voiceoverEnabled: resolved.voiceoverEnabled,
        ttsProvider: resolved.ttsProvider,
        elevenlabsKeySet: resolved.elevenlabsKeySet,
        elevenlabsVoiceId: resolved.elevenlabsVoiceId,
        freeVoice: resolved.freeVoice,
        defaultAspectRatio: resolved.defaultAspectRatio,
        defaultTheme: resolved.defaultTheme,
        musicPreset: resolved.musicPreset,
        brandName: resolved.brandName,
        brandHandle: resolved.brandHandle,
        brandLogoFileId: resolved.brandLogoFileId,
      },
    });
  });

  app.post("/api/studio/tts-test", async (request, reply) => {
    if (!(await requireAuth(request, reply, config))) return;
    const resolved = await resolveStudioSettings(db, config);
    try {
      const synth = await synthesizeNarrationMp3({
        text: "Hello! Your Ads Studio voiceover is ready.",
        settings: resolved,
      });
      return reply.send({
        ok: true,
        providerUsed: synth.providerUsed,
        bytes: synth.buffer.byteLength,
        audioDataUrl: `data:audio/mpeg;base64,${synth.buffer.toString("base64")}`,
        ...(synth.fallbackNote ? { fallbackNote: synth.fallbackNote } : {}),
      });
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : "Voiceover test failed." });
    }
  });
}
