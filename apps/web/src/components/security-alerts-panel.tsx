"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Bell,
  Check,
  Copy,
  KeyRound,
  Lock,
  Mail,
  Pause,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  Video,
  Volume2,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";

interface TotpAccountItem {
  id: string;
  label: string;
  issuer: string;
  accountName: string;
  digits: number;
  period: number;
  code: string;
  secondsRemaining: number;
}

interface EmailWatcherItem {
  id: string;
  chatId: string;
  name: string;
  fromFilter: string;
  subjectFilter: string;
  toFilter: string;
  instructions: string;
  enabled: boolean;
  maxTriggers: number | null;
  triggerCount: number;
  lastTriggeredAt: string | null;
}

interface NotificationSettingsDto {
  enabled: boolean;
  telegramTokenSet: boolean;
  telegramChatId: string;
  webhookUrl: string;
  notifyOnWatcher: boolean;
  notifyOnSchedule: boolean;
  notifyOnAskUser: boolean;
  twoWayTelegramEnabled: boolean;
}

interface VaultItemDto {
  id: string;
  name: string;
  category: string;
  siteUrl: string;
  username: string;
  notes: string;
  createdAt: string;
}

interface StudioSettingsDto {
  voiceoverEnabled: boolean;
  ttsProvider: "free" | "elevenlabs";
  elevenlabsKeySet: boolean;
  elevenlabsVoiceId: string;
  freeVoice: string;
  defaultAspectRatio: "16:9" | "9:16";
  defaultTheme: "adaptive" | "sunset" | "aurora" | "dark" | "light" | "blue" | "emerald";
  musicPreset: "off" | "upbeat" | "chill";
  brandName: string;
  brandHandle: string;
  brandLogoFileId: string;
}

export function SecurityAlertsPanel() {
  const [accounts, setAccounts] = useState<TotpAccountItem[]>([]);
  const [watchers, setWatchers] = useState<EmailWatcherItem[]>([]);
  const [notif, setNotif] = useState<NotificationSettingsDto>({
    enabled: false,
    telegramTokenSet: false,
    telegramChatId: "",
    webhookUrl: "",
    notifyOnWatcher: true,
    notifyOnSchedule: true,
    notifyOnAskUser: true,
    twoWayTelegramEnabled: false,
  });
  const [vaultItems, setVaultItems] = useState<VaultItemDto[]>([]);
  const [addingVault, setAddingVault] = useState(false);
  const [vaultName, setVaultName] = useState("");
  const [vaultCategory, setVaultCategory] = useState<"login" | "card" | "api_key" | "note">("login");
  const [vaultSite, setVaultSite] = useState("");
  const [vaultUser, setVaultUser] = useState("");
  const [vaultSecret, setVaultSecret] = useState("");
  const [savingVault, setSavingVault] = useState(false);
  const [connectingTgWebhook, setConnectingTgWebhook] = useState(false);
  const [studio, setStudio] = useState<StudioSettingsDto>({
    voiceoverEnabled: false,
    ttsProvider: "free",
    elevenlabsKeySet: false,
    elevenlabsVoiceId: "21m00Tcm4TlvDq8ikWAM",
    freeVoice: "en-US-AriaNeural",
    defaultAspectRatio: "16:9",
    defaultTheme: "dark",
    musicPreset: "off",
    brandName: "",
    brandHandle: "",
    brandLogoFileId: "",
  });
  const [freeVoices, setFreeVoices] = useState<Array<{ id: string; label: string }>>([]);
  const [elevenKeyDraft, setElevenKeyDraft] = useState("");
  const [savingStudio, setSavingStudio] = useState(false);
  const [testingTts, setTestingTts] = useState(false);
  const [testAudioUrl, setTestAudioUrl] = useState<string | null>(null);
  const [botTokenDraft, setBotTokenDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [savingNotif, setSavingNotif] = useState(false);
  const [testingNotif, setTestingNotif] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [qrModal, setQrModal] = useState<{ label: string; qrDataUrl: string; otpauthUri: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    const [aRes, wRes, nRes, vRes, sRes] = await Promise.all([
      apiFetch<{ accounts: TotpAccountItem[] }>("/api/authenticators"),
      apiFetch<{ watchers: EmailWatcherItem[] }>("/api/email-watchers"),
      apiFetch<{ settings: NotificationSettingsDto }>("/api/notifications/settings"),
      apiFetch<{ items: VaultItemDto[] }>("/api/vault"),
      apiFetch<{ settings: StudioSettingsDto; freeVoices: Array<{ id: string; label: string }> }>("/api/studio/settings"),
    ]);
    if (aRes.ok && aRes.data) setAccounts(aRes.data.accounts);
    if (wRes.ok && wRes.data) setWatchers(wRes.data.watchers);
    if (nRes.ok && nRes.data) setNotif(nRes.data.settings);
    if (vRes.ok && vRes.data) setVaultItems(vRes.data.items);
    if (sRes.ok && sRes.data) {
      setStudio(sRes.data.settings);
      if (Array.isArray(sRes.data.freeVoices)) setFreeVoices(sRes.data.freeVoices);
    }
    setLoading(false);
  }, []);

  const refreshCodes = useCallback(async () => {
    const res = await apiFetch<{ accounts: TotpAccountItem[] }>("/api/authenticators");
    if (res.ok && res.data) setAccounts(res.data.accounts);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Live 1s countdown + auto-refresh when a code rolls over
  useEffect(() => {
    if (accounts.length === 0) return;
    const timer = setInterval(() => {
      setAccounts((prev) => {
        let shouldRefetch = false;
        const next = prev.map((a) => {
          if (a.secondsRemaining <= 1) {
            shouldRefetch = true;
            return { ...a, secondsRemaining: a.period };
          }
          return { ...a, secondsRemaining: a.secondsRemaining - 1 };
        });
        if (shouldRefetch) void refreshCodes();
        return next;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [accounts.length, refreshCodes]);

  async function handleCopyCode(id: string, code: string) {
    await navigator.clipboard.writeText(code);
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
  }

  async function handleShowQr(id: string) {
    setError(null);
    const res = await apiFetch<{ label: string; qrDataUrl: string; otpauthUri: string }>(
      `/api/authenticators/${id}/qr`,
    );
    if (!res.ok || !res.data) {
      setError(res.error ?? "Failed to load QR code.");
      return;
    }
    setQrModal(res.data);
  }

  async function handleDeleteAuth(id: string) {
    const res = await apiFetch(`/api/authenticators/${id}`, { method: "DELETE" });
    if (res.ok) setAccounts((prev) => prev.filter((a) => a.id !== id));
  }

  async function handleToggleWatcher(w: EmailWatcherItem) {
    const res = await apiFetch<{ watcher: EmailWatcherItem }>(`/api/email-watchers/${w.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !w.enabled }),
    });
    if (res.ok && res.data) {
      setWatchers((prev) => prev.map((item) => (item.id === w.id ? res.data!.watcher : item)));
    }
  }

  async function handleDeleteWatcher(id: string) {
    const res = await apiFetch(`/api/email-watchers/${id}`, { method: "DELETE" });
    if (res.ok) setWatchers((prev) => prev.filter((w) => w.id !== id));
  }

  async function handleSaveNotif(e: React.FormEvent) {
    e.preventDefault();
    setSavingNotif(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ settings: NotificationSettingsDto }>("/api/notifications/settings", {
        method: "PUT",
        body: JSON.stringify({
          enabled: notif.enabled,
          telegramBotToken: botTokenDraft.trim() || undefined,
          telegramChatId: notif.telegramChatId,
          webhookUrl: notif.webhookUrl,
          notifyOnWatcher: notif.notifyOnWatcher,
          notifyOnSchedule: notif.notifyOnSchedule,
          notifyOnAskUser: notif.notifyOnAskUser,
          twoWayTelegramEnabled: notif.twoWayTelegramEnabled,
        }),
      });
      if (!res.ok || !res.data) {
        setError(res.error ?? "Failed to save notification settings.");
        return;
      }
      setNotif(res.data.settings);
      setBotTokenDraft("");
      setNotice("Notification settings saved.");
    } finally {
      setSavingNotif(false);
    }
  }

  async function handleConnectTelegramWebhook() {
    setConnectingTgWebhook(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ ok: boolean; webhookUrl: string }>("/api/notifications/telegram/webhook", {
        method: "POST",
      });
      if (!res.ok || !res.data) {
        setError(res.error ?? "Failed to connect Telegram webhook.");
        return;
      }
      setNotice(`Secured Telegram webhook connected (${res.data.webhookUrl}). Only your Chat ID can message the bot.`);
    } finally {
      setConnectingTgWebhook(false);
    }
  }

  async function handleAddVaultItem(e: React.FormEvent) {
    e.preventDefault();
    if (!vaultName.trim() || !vaultSecret) return;
    setSavingVault(true);
    setError(null);
    try {
      const res = await apiFetch<{ item: VaultItemDto }>("/api/vault", {
        method: "POST",
        body: JSON.stringify({
          name: vaultName.trim(),
          category: vaultCategory,
          siteUrl: vaultSite.trim(),
          username: vaultUser.trim(),
          secret: vaultSecret,
        }),
      });
      if (!res.ok || !res.data) {
        setError(res.error ?? "Failed to save vault secret.");
        return;
      }
      setVaultItems((prev) => [res.data!.item, ...prev]);
      setVaultName("");
      setVaultSite("");
      setVaultUser("");
      setVaultSecret("");
      setAddingVault(false);
      setNotice("Encrypted secret saved to Vault.");
    } finally {
      setSavingVault(false);
    }
  }

  async function handleDeleteVaultItem(id: string) {
    const res = await apiFetch(`/api/vault/${id}`, { method: "DELETE" });
    if (res.ok) setVaultItems((prev) => prev.filter((i) => i.id !== id));
  }

  async function handleSaveStudio(e: React.FormEvent) {
    e.preventDefault();
    setSavingStudio(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ settings: StudioSettingsDto }>("/api/studio/settings", {
        method: "PUT",
        body: JSON.stringify({
          voiceoverEnabled: studio.voiceoverEnabled,
          ttsProvider: studio.ttsProvider,
          elevenlabsApiKey: elevenKeyDraft.trim() || undefined,
          elevenlabsVoiceId: studio.elevenlabsVoiceId,
          freeVoice: studio.freeVoice,
          defaultAspectRatio: studio.defaultAspectRatio,
          defaultTheme: studio.defaultTheme,
          musicPreset: studio.musicPreset,
          brandName: studio.brandName,
          brandHandle: studio.brandHandle,
          brandLogoFileId: studio.brandLogoFileId,
        }),
      });
      if (!res.ok || !res.data) {
        setError(res.error ?? "Failed to save Ads Studio settings.");
        return;
      }
      setStudio(res.data.settings);
      setElevenKeyDraft("");
      setNotice("Ads Studio & Voiceover settings saved.");
    } finally {
      setSavingStudio(false);
    }
  }

  async function handleTestVoice() {
    setTestingTts(true);
    setError(null);
    setNotice(null);
    setTestAudioUrl(null);
    try {
      const res = await apiFetch<{ ok: boolean; providerUsed: string; audioDataUrl: string; fallbackNote?: string }>(
        "/api/studio/tts-test",
        { method: "POST" },
      );
      if (!res.ok || !res.data) {
        setError(res.error ?? "Voiceover test failed.");
        return;
      }
      setTestAudioUrl(res.data.audioDataUrl);
      setNotice(
        res.data.fallbackNote ??
          `Voiceover test succeeded (${res.data.providerUsed === "elevenlabs" ? "ElevenLabs" : "Free Neural Speech"}).`,
      );
    } finally {
      setTestingTts(false);
    }
  }

  async function handleTestNotif() {
    setTestingNotif(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch<{ ok: boolean; channels: string[] }>("/api/notifications/test", {
        method: "POST",
      });
      if (!res.ok || !res.data) {
        setError(res.error ?? "Test notification failed.");
        return;
      }
      setNotice(`Test alert sent via: ${res.data.channels.join(", ")}`);
    } finally {
      setTestingNotif(false);
    }
  }

  if (loading) {
    return (
      <div className="rounded-2xl border border-border bg-card p-8 text-center text-xs text-muted-foreground">
        Loading 2FA codes, watchers, and notification settings…
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {error && (
        <div className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-xs text-destructive">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-700 dark:text-emerald-400">
          {notice}
        </div>
      )}

      {/* 1. Live 2FA / TOTP Authenticator Codes */}
      <div className="space-y-3 rounded-2xl border border-border bg-card p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-primary" />
            <div>
              <h2 className="text-sm font-semibold">2FA Authenticator Codes</h2>
              <p className="text-xs text-muted-foreground">
                Add new accounts in chat by scanning a QR code or pasting a setup key. Export any account to Google Authenticator anytime.
              </p>
            </div>
          </div>
          <Button variant="ghost" size="icon" onClick={() => void refreshCodes()} title="Refresh codes">
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>

        {accounts.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
            No 2FA authenticators saved yet. Ask the agent to add one from a QR code or setup key.
          </p>
        ) : (
          <div className="grid gap-2.5 sm:grid-cols-2">
            {accounts.map((acc) => (
              <div
                key={acc.id}
                className="flex flex-col justify-between gap-2 rounded-xl border border-border bg-background/70 p-3.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold text-foreground">{acc.label}</p>
                    <p className="truncate text-[11px] text-muted-foreground">{acc.accountName || acc.issuer}</p>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <Button variant="ghost" size="icon" onClick={() => void handleShowQr(acc.id)} title="Export Google Auth QR">
                      <QrCode className="h-3.5 w-3.5" />
                    </Button>
                    <Button variant="ghost" size="icon" onClick={() => void handleDeleteAuth(acc.id)} title="Delete">
                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleCopyCode(acc.id, acc.code)}
                    className="inline-flex items-center gap-2 font-mono text-xl font-bold tracking-[0.18em] text-foreground hover:text-primary cursor-pointer"
                    title="Click to copy"
                  >
                    <span>
                      {acc.code.length === 6 ? `${acc.code.slice(0, 3)} ${acc.code.slice(3)}` : acc.code}
                    </span>
                    {copiedId === acc.id ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                    )}
                  </button>
                  <span className="font-mono text-[11px] text-muted-foreground">{acc.secondsRemaining}s</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Autonomous Email Watchers */}
      <div className="space-y-3 rounded-2xl border border-border bg-card p-5">
        <div className="flex items-center gap-2">
          <Mail className="h-4 w-4 text-primary" />
          <div>
            <h2 className="text-sm font-semibold">Autonomous Email Watchers</h2>
            <p className="text-xs text-muted-foreground">
              Automatically route matching incoming emails into their chat and reply even while you’re offline.
            </p>
          </div>
        </div>

        {watchers.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
            No email watchers active. Ask the agent in any chat to watch for replies from a person or domain.
          </p>
        ) : (
          <div className="space-y-2">
            {watchers.map((w) => (
              <div
                key={w.id}
                className="flex items-start justify-between gap-3 rounded-xl border border-border bg-background/70 px-3.5 py-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-foreground">{w.name}</span>
                    <Badge variant={w.enabled ? "success" : "secondary"}>{w.enabled ? "Active" : "Paused"}</Badge>
                    <span className="text-[11px] text-muted-foreground">
                      Triggered {w.triggerCount}
                      {w.maxTriggers ? ` / ${w.maxTriggers}` : ""}
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {[
                      w.fromFilter && `From: ${w.fromFilter}`,
                      w.subjectFilter && `Subject: ${w.subjectFilter}`,
                      w.toFilter && `To: ${w.toFilter}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  <p className="line-clamp-2 text-xs text-foreground/80">{w.instructions}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => void handleToggleWatcher(w)}
                    title={w.enabled ? "Pause watcher" : "Resume watcher"}
                  >
                    {w.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                  </Button>
                  <Button variant="ghost" size="icon" onClick={() => void handleDeleteWatcher(w.id)} title="Delete watcher">
                    <Trash2 className="h-3.5 w-3.5 text-destructive" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. Phone Notifications (Telegram & Webhook) */}
      <form onSubmit={handleSaveNotif} className="space-y-4 rounded-2xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-primary" />
            <div>
              <h2 className="text-sm font-semibold">Phone Notifications (Telegram / Webhook)</h2>
              <p className="text-xs text-muted-foreground">
                Get pinged on your phone when a watcher triggers, a schedule finishes, or Inbuilt Chrome needs you for a CAPTCHA.
              </p>
            </div>
          </div>
          <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={notif.enabled}
              onChange={(e) => setNotif((cur) => ({ ...cur, enabled: e.target.checked }))}
              className="h-4 w-4 rounded border-border"
            />
            <span>Enabled</span>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label className="flex items-center justify-between text-xs font-medium">
              <span>Telegram Bot Token</span>
              {notif.telegramTokenSet && <span className="text-[10px] text-emerald-600">Saved</span>}
            </label>
            <Input
              type="password"
              value={botTokenDraft}
              onChange={(e) => setBotTokenDraft(e.target.value)}
              placeholder={notif.telegramTokenSet ? "•••••••• (leave blank to keep)" : "123456:ABC-DEF..."}
              autoComplete="new-password"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">Telegram Chat ID</label>
            <Input
              value={notif.telegramChatId}
              onChange={(e) => setNotif((cur) => ({ ...cur, telegramChatId: e.target.value }))}
              placeholder="e.g. 987654321"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium">Custom Webhook URL (Optional — ntfy, Discord, Slack, Zapier)</label>
          <Input
            value={notif.webhookUrl}
            onChange={(e) => setNotif((cur) => ({ ...cur, webhookUrl: e.target.value }))}
            placeholder="https://ntfy.sh/my-private-topic"
          />
        </div>

        <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notif.notifyOnWatcher}
              onChange={(e) => setNotif((cur) => ({ ...cur, notifyOnWatcher: e.target.checked }))}
              className="h-4 w-4 rounded border-border"
            />
            <span>Email watcher triggers</span>
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notif.notifyOnSchedule}
              onChange={(e) => setNotif((cur) => ({ ...cur, notifyOnSchedule: e.target.checked }))}
              className="h-4 w-4 rounded border-border"
            />
            <span>Scheduled tasks finish</span>
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={notif.notifyOnAskUser}
              onChange={(e) => setNotif((cur) => ({ ...cur, notifyOnAskUser: e.target.checked }))}
              className="h-4 w-4 rounded border-border"
            />
            <span>CAPTCHA / Ask User pauses</span>
          </label>
        </div>

        {/* Two-Way Telegram Chat Security Block */}
        <div className="space-y-2.5 rounded-xl border border-border/80 bg-muted/25 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 text-xs font-medium text-foreground cursor-pointer">
              <input
                type="checkbox"
                checked={notif.twoWayTelegramEnabled}
                onChange={(e) => setNotif((cur) => ({ ...cur, twoWayTelegramEnabled: e.target.checked }))}
                className="h-4 w-4 rounded border-border"
              />
              <span>Allow Two-Way Telegram Chat (message your agent from Telegram)</span>
            </label>
            <Badge variant="success">
              <ShieldCheck className="mr-1 h-3 w-3" />
              Secret-Token + Chat ID Locked
            </Badge>
          </div>
          <p className="text-[11px] text-muted-foreground">
            Protected by a cryptographic Telegram webhook secret header + strict allowlist matching only your exact Telegram Chat ID. Save first, then click Connect Webhook.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleConnectTelegramWebhook()}
            disabled={connectingTgWebhook || !notif.telegramTokenSet || !notif.telegramChatId.trim()}
          >
            {connectingTgWebhook ? "Connecting…" : "Connect Telegram Webhook"}
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void handleTestNotif()} disabled={testingNotif}>
            <Send className="h-3.5 w-3.5" />
            {testingNotif ? "Sending…" : "Send Test Alert"}
          </Button>
          <Button type="submit" size="sm" disabled={savingNotif}>
            <Save className="h-3.5 w-3.5" />
            {savingNotif ? "Saving…" : "Save Alerts"}
          </Button>
        </div>
      </form>

      {/* 4. Encrypted Secrets Vault (Blind Form Auto-Fill) */}
      <div className="space-y-3 rounded-2xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-primary" />
            <div>
              <h2 className="text-sm font-semibold">Encrypted Secrets Vault</h2>
              <p className="text-xs text-muted-foreground">
                AES-256-GCM encrypted. The AI can fill password fields blindly via <span className="font-mono">fill_vault_secret</span> without ever seeing the raw password.
              </p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={() => setAddingVault((v) => !v)}>
            <Plus className="h-3.5 w-3.5" />
            {addingVault ? "Close" : "Add Secret"}
          </Button>
        </div>

        {addingVault && (
          <form onSubmit={handleAddVaultItem} className="space-y-3 rounded-xl border border-border bg-muted/25 p-3.5">
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Input
                placeholder="Label (e.g. GitHub Login)"
                value={vaultName}
                onChange={(e) => setVaultName(e.target.value)}
                required
              />
              <select
                value={vaultCategory}
                onChange={(e) => setVaultCategory(e.target.value as "login" | "card" | "api_key" | "note")}
                className="h-9 rounded-lg border border-input bg-background px-3 text-xs text-foreground"
              >
                <option value="login">Login / Password</option>
                <option value="api_key">API Key</option>
                <option value="card">Card / ID</option>
                <option value="note">Secure Note</option>
              </select>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <Input
                placeholder="Site URL (optional, e.g. github.com)"
                value={vaultSite}
                onChange={(e) => setVaultSite(e.target.value)}
              />
              <Input
                placeholder="Username / Email (optional)"
                value={vaultUser}
                onChange={(e) => setVaultUser(e.target.value)}
              />
            </div>
            <Input
              type="password"
              placeholder="Secret / Password (stored encrypted, never shown again)"
              value={vaultSecret}
              onChange={(e) => setVaultSecret(e.target.value)}
              autoComplete="new-password"
              required
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setAddingVault(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={savingVault}>
                <Save className="h-3.5 w-3.5" />
                {savingVault ? "Encrypting…" : "Save to Vault"}
              </Button>
            </div>
          </form>
        )}

        {vaultItems.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
            Vault is empty. Save site logins or sensitive keys here for blind auto-fill.
          </p>
        ) : (
          <div className="space-y-2">
            {vaultItems.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-3 rounded-xl border border-border bg-background/70 px-3.5 py-2.5"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-xs font-semibold text-foreground">{item.name}</span>
                    <Badge variant="secondary">{item.category}</Badge>
                  </div>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {[item.username, item.siteUrl].filter(Boolean).join(" · ") || "Encrypted secret"}
                  </p>
                </div>
                <Button variant="ghost" size="icon" onClick={() => void handleDeleteVaultItem(item.id)} title="Delete">
                  <Trash2 className="h-3.5 w-3.5 text-destructive" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 5. Ads Studio & Voiceover */}
      <form onSubmit={handleSaveStudio} className="space-y-4 rounded-2xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Video className="h-4 w-4 text-primary" />
            <div>
              <h2 className="text-sm font-semibold">Ads Studio &amp; Voiceover</h2>
              <p className="text-xs text-muted-foreground">
                On-demand animated MP4 walkthroughs &amp; ads. Enable voiceover with Free Neural Speech or your ElevenLabs API key.
              </p>
            </div>
          </div>
          <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={studio.voiceoverEnabled}
              onChange={(e) => setStudio((cur) => ({ ...cur, voiceoverEnabled: e.target.checked }))}
              className="h-4 w-4 rounded border-border"
            />
            <span>Voiceover by default</span>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label className="text-xs font-medium">Voice Provider</label>
            <select
              value={studio.ttsProvider}
              onChange={(e) => setStudio((cur) => ({ ...cur, ttsProvider: e.target.value as "free" | "elevenlabs" }))}
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
            >
              <option value="free">Free Neural Speech (No API key)</option>
              <option value="elevenlabs">ElevenLabs (Custom API Key)</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">Default Aspect Ratio</label>
            <select
              value={studio.defaultAspectRatio}
              onChange={(e) => setStudio((cur) => ({ ...cur, defaultAspectRatio: e.target.value as "16:9" | "9:16" }))}
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
            >
              <option value="16:9">16:9 Landscape (Web / YouTube)</option>
              <option value="9:16">9:16 Vertical (Reels / TikTok / Shorts)</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">Default Backdrop Theme</label>
            <select
              value={studio.defaultTheme}
              onChange={(e) =>
                setStudio((cur) => ({
                  ...cur,
                  defaultTheme: e.target.value as StudioSettingsDto["defaultTheme"],
                }))
              }
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
            >
              <option value="adaptive">Auto-Adaptive (Matches Site Colors)</option>
              <option value="sunset">Sunset Mesh (Warm Promo)</option>
              <option value="aurora">Aurora Glass (Teal &amp; Indigo)</option>
              <option value="dark">Dark Slate</option>
              <option value="blue">Midnight Blue</option>
              <option value="emerald">Deep Emerald</option>
              <option value="light">Clean Light</option>
            </select>
          </div>
        </div>

        {studio.ttsProvider === "free" ? (
          <div className="space-y-1">
            <label className="text-xs font-medium">Free Neural Voice</label>
            <select
              value={studio.freeVoice}
              onChange={(e) => setStudio((cur) => ({ ...cur, freeVoice: e.target.value }))}
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
            >
              {(freeVoices.length > 0
                ? freeVoices
                : [{ id: "en-US-AriaNeural", label: "Aria (US Female · Natural)" }]
              ).map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="flex items-center justify-between text-xs font-medium">
                <span>ElevenLabs API Key</span>
                {studio.elevenlabsKeySet && <span className="text-[10px] text-emerald-600">Saved</span>}
              </label>
              <Input
                type="password"
                value={elevenKeyDraft}
                onChange={(e) => setElevenKeyDraft(e.target.value)}
                placeholder={studio.elevenlabsKeySet ? "•••••••• (leave blank to keep)" : "sk_..."}
                autoComplete="new-password"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">ElevenLabs Voice ID</label>
              <Input
                value={studio.elevenlabsVoiceId}
                onChange={(e) => setStudio((cur) => ({ ...cur, elevenlabsVoiceId: e.target.value }))}
                placeholder="21m00Tcm4TlvDq8ikWAM"
              />
            </div>
          </div>
        )}

        {testAudioUrl && (
          <audio controls autoPlay src={testAudioUrl} className="h-9 w-full" />
        )}

        <div className="grid gap-3 border-t border-border/60 pt-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label className="text-xs font-medium">Background Music (Auto-Ducked)</label>
            <select
              value={studio.musicPreset}
              onChange={(e) =>
                setStudio((cur) => ({ ...cur, musicPreset: e.target.value as "off" | "upbeat" | "chill" }))
              }
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
            >
              <option value="off">Off (Voiceover + UI SFX only)</option>
              <option value="upbeat">Upbeat Promo (Auto-Ducked)</option>
              <option value="chill">Chill Tech (Auto-Ducked)</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">Brand Name (Watermark / Cards)</label>
            <Input
              value={studio.brandName}
              onChange={(e) => setStudio((cur) => ({ ...cur, brandName: e.target.value }))}
              placeholder="e.g. MarsPanel"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">Brand Handle / CTA</label>
            <Input
              value={studio.brandHandle}
              onChange={(e) => setStudio((cur) => ({ ...cur, brandHandle: e.target.value }))}
              placeholder="e.g. @marspanel"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium">Brand Logo File ID (optional image UUID from File Library)</label>
          <Input
            value={studio.brandLogoFileId}
            onChange={(e) => setStudio((cur) => ({ ...cur, brandLogoFileId: e.target.value }))}
            placeholder="Paste an image file UUID from Settings → Files to show your logo on intro/outro & watermark"
          />
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void handleTestVoice()} disabled={testingTts}>
            <Volume2 className="h-3.5 w-3.5" />
            {testingTts ? "Synthesizing…" : "Test Voice"}
          </Button>
          <Button type="submit" size="sm" disabled={savingStudio}>
            <Save className="h-3.5 w-3.5" />
            {savingStudio ? "Saving…" : "Save Studio Settings"}
          </Button>
        </div>
      </form>

      {/* Google Authenticator QR Export Modal */}
      {qrModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
          onClick={() => setQrModal(null)}
        >
          <div
            className="w-full max-w-sm space-y-3 rounded-2xl border border-border bg-card p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-sm font-semibold">{qrModal.label}</p>
              <button
                type="button"
                onClick={() => setQrModal(null)}
                className="rounded-lg p-1 text-muted-foreground hover:bg-muted cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex justify-center rounded-xl bg-white p-4">
              <img src={qrModal.qrDataUrl} alt="Google Authenticator QR" className="h-56 w-56" />
            </div>
            <p className="text-center text-xs text-muted-foreground">
              Open <strong>Google Authenticator</strong> → tap <strong>+</strong> → <strong>Scan a QR code</strong>.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
