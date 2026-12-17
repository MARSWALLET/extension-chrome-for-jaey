"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import type {
  BrowserDto,
  EmailDto,
  LibraryFileDto,
  MailSettingsDto,
  McpApiKeyDto,
  McpServerDto,
  MdFileDto,
  MemoryDto,
  ScheduledTaskDto,
} from "@agent/shared";
import { SettingsView, type SettingsTab } from "@/components/settings-modal";
import { apiFetch } from "@/lib/api";

const VALID_TABS: SettingsTab[] = ["browsers", "mail", "email", "files", "mcp", "refs", "memories", "schedules", "alerts"];

function SettingsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const paramTab = searchParams.get("tab") as SettingsTab | null;
  const initialTab: SettingsTab = paramTab && VALID_TABS.includes(paramTab) ? paramTab : "mail";

  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [loading, setLoading] = useState(true);
  const [browsers, setBrowsers] = useState<BrowserDto[]>([]);
  const [loadingBrowsers, setLoadingBrowsers] = useState(false);
  const [emails, setEmails] = useState<EmailDto[]>([]);
  const [postalConfigured, setPostalConfigured] = useState(false);
  const [fromEmail, setFromEmail] = useState<string | null>(null);
  const [loadingEmails, setLoadingEmails] = useState(false);
  const [refFiles, setRefFiles] = useState<MdFileDto[]>([]);
  const [memories, setMemories] = useState<MemoryDto[]>([]);
  const [schedules, setSchedules] = useState<ScheduledTaskDto[]>([]);
  const [libraryFiles, setLibraryFiles] = useState<LibraryFileDto[]>([]);
  const [mailSettings, setMailSettings] = useState<MailSettingsDto | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerDto[]>([]);
  const [mcpApiKeys, setMcpApiKeys] = useState<McpApiKeyDto[]>([]);

  useEffect(() => {
    if (paramTab && VALID_TABS.includes(paramTab)) {
      setTab(paramTab);
    }
  }, [paramTab]);

  const loadBrowsers = useCallback(async () => {
    setLoadingBrowsers(true);
    try {
      const res = await apiFetch<{ browsers: BrowserDto[] }>("/api/browsers");
      if (res.ok && res.data) setBrowsers(res.data.browsers);
    } finally {
      setLoadingBrowsers(false);
    }
  }, []);

  const loadEmails = useCallback(async () => {
    setLoadingEmails(true);
    try {
      const res = await apiFetch<{ configured: boolean; fromEmail: string | null; emails: EmailDto[] }>("/api/emails");
      if (res.ok && res.data) {
        setEmails(res.data.emails);
        setPostalConfigured(res.data.configured);
        setFromEmail(res.data.fromEmail);
      }
    } finally {
      setLoadingEmails(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      const me = await apiFetch<{ authenticated: boolean }>("/api/auth/me");
      if (!active) return;
      if (!me.ok) {
        router.replace("/login");
        return;
      }

      const [bRes, mRes, eRes, lRes, rRes, memRes, sRes, mcpRes, keyRes] = await Promise.all([
        apiFetch<{ browsers: BrowserDto[] }>("/api/browsers"),
        apiFetch<{ settings: MailSettingsDto }>("/api/mail/settings"),
        apiFetch<{ configured: boolean; fromEmail: string | null; emails: EmailDto[] }>("/api/emails"),
        apiFetch<{ files: LibraryFileDto[] }>("/api/library"),
        apiFetch<{ files: MdFileDto[] }>("/api/files"),
        apiFetch<{ memories: MemoryDto[] }>("/api/memories"),
        apiFetch<{ schedules: ScheduledTaskDto[] }>("/api/schedules"),
        apiFetch<{ servers: McpServerDto[] }>("/api/mcp/servers"),
        apiFetch<{ keys: McpApiKeyDto[] }>("/api/mcp/keys"),
      ]);
      if (!active) return;

      if (bRes.ok && bRes.data) setBrowsers(bRes.data.browsers);
      if (mRes.ok && mRes.data) setMailSettings(mRes.data.settings);
      if (eRes.ok && eRes.data) {
        setEmails(eRes.data.emails);
        setPostalConfigured(eRes.data.configured);
        setFromEmail(eRes.data.fromEmail);
      }
      if (lRes.ok && lRes.data) setLibraryFiles(lRes.data.files);
      if (rRes.ok && rRes.data) setRefFiles(rRes.data.files);
      if (memRes.ok && memRes.data) setMemories(memRes.data.memories);
      if (sRes.ok && sRes.data) setSchedules(sRes.data.schedules);
      if (mcpRes.ok && mcpRes.data) setMcpServers(mcpRes.data.servers);
      if (keyRes.ok && keyRes.data) setMcpApiKeys(keyRes.data.keys);
      setLoading(false);
    })();
    return () => {
      active = false;
    };
  }, [router]);

  function handleTabChange(next: SettingsTab) {
    setTab(next);
    router.replace(`/settings?tab=${next}`, { scroll: false });
  }

  async function handleLogout() {
    await apiFetch("/api/auth/logout", { method: "POST" });
    router.replace("/login");
  }

  if (loading) {
    return (
      <main className="flex min-h-screen items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </main>
    );
  }

  return (
    <SettingsView
      tab={tab}
      onTabChange={handleTabChange}
      browsers={browsers}
      loadingBrowsers={loadingBrowsers}
      onRefreshBrowsers={loadBrowsers}
      onBrowsersChange={setBrowsers}
      emails={emails}
      postalConfigured={postalConfigured}
      fromEmail={fromEmail}
      loadingEmails={loadingEmails}
      onRefreshEmails={loadEmails}
      onEmailsChange={setEmails}
      refFiles={refFiles}
      onRefFilesChange={setRefFiles}
      memories={memories}
      onMemoriesChange={setMemories}
      schedules={schedules}
      onSchedulesChange={setSchedules}
      onOpenChat={(chatId) => router.push(`/${chatId}`)}
      onLogout={handleLogout}
      libraryFiles={libraryFiles}
      onLibraryFilesChange={setLibraryFiles}
      mailSettings={mailSettings}
      onMailSettingsChange={setMailSettings}
      mcpServers={mcpServers}
      onMcpServersChange={setMcpServers}
      mcpApiKeys={mcpApiKeys}
      onMcpApiKeysChange={setMcpApiKeys}
    />
  );
}

export default function SettingsPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </main>
      }
    >
      <SettingsPageInner />
    </Suspense>
  );
}
