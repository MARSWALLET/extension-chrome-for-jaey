"use client";

import { memo, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  FileText,
  FolderOpen,
  ImagePlus,
  Loader2,
  Mail,
  Mic,
  MicOff,
  Pause,
  Play,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Upload,
  X,
} from "lucide-react";
import type { BrowserDto, LibraryFileDto } from "@agent/shared";
import { apiFetch } from "@/lib/api";

export const ALL_BROWSERS_VALUE = "__all__";
export const NO_BROWSER_VALUE = "__none__";

export interface AttachedImage {
  fileName: string;
  mimeType: string;
  dataBase64: string;
  previewUrl: string;
}

export function fileToBase64(file: File): Promise<{ dataBase64: string; previewUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? "");
      const idx = dataUrl.indexOf(",");
      resolve({
        dataBase64: idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl,
        previewUrl: dataUrl,
      });
    };
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

const QUICK_PROMPTS = [
  { label: "Check my inbox", icon: Mail, prompt: "Check my latest emails and summarize anything important." },
  { label: "Create a PDF", icon: FileText, prompt: "Create a clean PDF document for " },
  { label: "Browse a site", icon: Sparkles, prompt: "Open Wikipedia, search for Lagos, and summarize the first section." },
];

interface PromptComposerProps {
  centered: boolean;
  sending: boolean;
  stopping: boolean;
  paused?: boolean;
  browsers: BrowserDto[];
  browserTarget: string;
  onBrowserTargetChange: (value: string) => void;
  approvalMode: "auto" | "ask_first";
  onToggleApprovalMode: () => void;
  activeRefCount: number;
  libraryFiles: LibraryFileDto[];
  onLibraryFileAdded: (file: LibraryFileDto) => void;
  onOpenRefs: () => void;
  onSend: (
    content: string,
    images: Array<{ fileName: string; mimeType: string; dataBase64: string }>,
    libraryFileIds: string[],
  ) => Promise<boolean>;
  onStop: () => void;
  onPause?: () => void;
  onResume?: () => void;
}

export const PromptComposer = memo(function PromptComposer({
  centered,
  sending,
  stopping,
  paused = false,
  browsers,
  browserTarget,
  onBrowserTargetChange,
  approvalMode,
  onToggleApprovalMode,
  activeRefCount,
  libraryFiles,
  onLibraryFileAdded,
  onOpenRefs,
  onSend,
  onStop,
  onPause,
  onResume,
}: PromptComposerProps) {
  const [draft, setDraft] = useState("");
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [pickingLibrary, setPickingLibrary] = useState(false);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<LibraryFileDto[]>([]);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [speechSupported, setSpeechSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [workflows, setWorkflows] = useState<Array<{ id: string; name: string; prompt: string }>>([]);
  const [addingWorkflow, setAddingWorkflow] = useState(false);
  const [wfName, setWfName] = useState("");
  const [wfPrompt, setWfPrompt] = useState("");
  const [savingWf, setSavingWf] = useState(false);

  useEffect(() => {
    if (!centered) return;
    void apiFetch<{ workflows: Array<{ id: string; name: string; prompt: string }> }>("/api/workflows").then(
      (res) => {
        if (res.ok && res.data) setWorkflows(res.data.workflows);
      },
    );
  }, [centered]);

  async function handleSaveWorkflow(e: React.FormEvent) {
    e.preventDefault();
    if (!wfName.trim() || !wfPrompt.trim()) return;
    setSavingWf(true);
    try {
      const res = await apiFetch<{ workflow: { id: string; name: string; prompt: string } }>("/api/workflows", {
        method: "POST",
        body: JSON.stringify({ name: wfName.trim(), prompt: wfPrompt.trim() }),
      });
      if (res.ok && res.data) {
        setWorkflows((prev) => [res.data!.workflow, ...prev]);
        setWfName("");
        setWfPrompt("");
        setAddingWorkflow(false);
      }
    } finally {
      setSavingWf(false);
    }
  }

  async function handleDeleteWorkflow(id: string) {
    const res = await apiFetch(`/api/workflows/${id}`, { method: "DELETE" });
    if (res.ok) setWorkflows((prev) => prev.filter((w) => w.id !== id));
  }

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const attachImgInputRef = useRef<HTMLInputElement | null>(null);
  const attachFileInputRef = useRef<HTMLInputElement | null>(null);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, centered ? 200 : 168)}px`;
  }, [draft, centered]);

  useEffect(() => {
    if (!attachMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setAttachMenuOpen(false);
        setPickingLibrary(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [attachMenuOpen]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
    setSpeechSupported(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition));
    return () => {
      recognitionRef.current?.stop();
    };
  }, []);

  function toggleVoiceInput() {
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    const w = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        continuous: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        continuous: boolean;
        onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      };
    };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = navigator.language || "en-US";
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (ev) => {
      const parts: string[] = [];
      for (let i = 0; i < ev.results.length; i += 1) {
        const t = ev.results[i]?.[0]?.transcript;
        if (t) parts.push(t.trim());
      }
      const spoken = parts.join(" ").trim();
      if (spoken) {
        setDraft((prev) => (prev.trim() ? `${prev.trim()} ${spoken}` : spoken));
        textareaRef.current?.focus();
      }
    };
    rec.onerror = () => setListening(false);
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    rec.start();
  }

  const activeBrowsers = browsers.filter((b) => !b.revokedAt);
  const onlineBrowsers = activeBrowsers.filter((b) => b.online);
  const nameCounts = new Map<string, number>();
  for (const b of activeBrowsers) {
    const key = b.name.trim().toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  const formatBrowserName = (b: BrowserDto) =>
    (nameCounts.get(b.name.trim().toLowerCase()) ?? 0) > 1
      ? `${b.name} (${b.id.slice(0, 4)})`
      : b.name;
  const selectedBrowser =
    browserTarget !== ALL_BROWSERS_VALUE && browserTarget !== NO_BROWSER_VALUE
      ? activeBrowsers.find((b) => b.id === browserTarget) ?? null
      : null;
  const isSelectedOffline = Boolean(selectedBrowser && !selectedBrowser.online);
  const dotClass =
    browserTarget === NO_BROWSER_VALUE
      ? "bg-muted-foreground/40"
      : browserTarget === ALL_BROWSERS_VALUE
        ? onlineBrowsers.length > 0
          ? "bg-emerald-500"
          : "bg-muted-foreground/40"
        : isSelectedOffline
          ? "bg-amber-500"
          : "bg-emerald-500";
  const attachCount = attachedImages.length + attachedFiles.length;

  async function ingestFiles(files: File[]) {
    if (files.length === 0) return;
    setUploadError(null);
    const images: File[] = [];
    const docs: File[] = [];
    for (const f of files) {
      if (f.type.startsWith("image/")) images.push(f);
      else docs.push(f);
    }

    if (images.length > 0) {
      const added: AttachedImage[] = [];
      for (const file of images.slice(0, 5)) {
        const { dataBase64, previewUrl } = await fileToBase64(file);
        added.push({
          fileName: file.name,
          mimeType: file.type || "image/png",
          dataBase64,
          previewUrl,
        });
      }
      setAttachedImages((prev) => [...prev, ...added].slice(0, 5));
    }

    if (docs.length > 0) {
      setUploadingFile(true);
      try {
        for (const file of docs.slice(0, 5)) {
          const { dataBase64 } = await fileToBase64(file);
          const res = await apiFetch<{ file: LibraryFileDto }>("/api/library", {
            method: "POST",
            body: JSON.stringify({
              name: file.name,
              mimeType: file.type || "application/octet-stream",
              dataBase64,
            }),
          });
          if (!res.ok || !res.data) {
            setUploadError(res.error ?? `Failed to upload ${file.name}`);
            break;
          }
          onLibraryFileAdded(res.data.file);
          setAttachedFiles((prev) =>
            prev.some((x) => x.id === res.data!.file.id) ? prev : [...prev, res.data!.file].slice(0, 8),
          );
        }
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : "Failed to upload file.");
      } finally {
        setUploadingFile(false);
      }
    }
    setAttachMenuOpen(false);
    setPickingLibrary(false);
  }

  async function handleFileInput(e: React.ChangeEvent<HTMLInputElement>, ref: React.RefObject<HTMLInputElement | null>) {
    const selected = e.target.files;
    if (!selected || selected.length === 0) return;
    try {
      await ingestFiles(Array.from(selected));
    } finally {
      if (ref.current) ref.current.value = "";
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      e.preventDefault();
      void ingestFiles(Array.from(items));
    }
  }

  function handleDrop(e: React.DragEvent<HTMLFormElement>) {
    e.preventDefault();
    setDragging(false);
    const dropped = Array.from(e.dataTransfer.files ?? []);
    if (dropped.length > 0) void ingestFiles(dropped);
  }

  async function submitCurrent(e?: React.FormEvent) {
    e?.preventDefault();
    const content = draft.trim();
    if ((!content && attachedFiles.length === 0 && attachedImages.length === 0) || sending || uploadingFile) return;

    const finalPrompt =
      content ||
      (attachedFiles.length > 0
        ? `Please review the attached file${attachedFiles.length > 1 ? "s" : ""}: ${attachedFiles.map((f) => f.name).join(", ")}`
        : "Please review the attached image.");

    const imagesToSend = attachedImages.map(({ fileName, mimeType, dataBase64 }) => ({
      fileName,
      mimeType,
      dataBase64,
    }));
    const fileIdsToSend = attachedFiles.map((f) => f.id);
    const prevDraft = draft;
    const prevImages = attachedImages;
    const prevFiles = attachedFiles;

    setDraft("");
    setAttachedImages([]);
    setAttachedFiles([]);
    setAttachMenuOpen(false);
    setPickingLibrary(false);
    setUploadError(null);

    const started = await onSend(finalPrompt, imagesToSend, fileIdsToSend);
    if (!started) {
      setDraft(prevDraft);
      setAttachedImages(prevImages);
      setAttachedFiles(prevFiles);
    }
  }

  const canSubmit =
    !sending &&
    !uploadingFile &&
    (draft.trim().length > 0 || attachedFiles.length > 0 || attachedImages.length > 0);

  return (
    <div className={`w-full ${centered ? "max-w-[680px]" : "max-w-[740px]"}`}>
      <form
        onSubmit={submitCurrent}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return;
          setDragging(false);
        }}
        onDrop={handleDrop}
        className={`relative w-full rounded-[26px] border bg-card transition-all duration-200 ${
          dragging
            ? "border-primary shadow-lg"
            : "border-border/80 shadow-[0_2px_18px_-6px_rgba(0,0,0,0.08)] focus-within:border-foreground/25 focus-within:shadow-[0_8px_28px_-10px_rgba(0,0,0,0.14)]"
        }`}
      >
        {dragging && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-[26px] bg-primary/6 backdrop-blur-[1px]">
            <span className="inline-flex items-center gap-2 rounded-full bg-card px-4 py-2 text-xs font-medium text-primary shadow-md">
              <Upload className="h-3.5 w-3.5" />
              Drop files to attach
            </span>
          </div>
        )}

        {/* Compact attachment pills */}
        {(attachedFiles.length > 0 || attachedImages.length > 0 || uploadingFile || uploadError) && (
          <div className="flex flex-wrap items-center gap-1.5 px-4 pt-3.5">
            {attachedFiles.map((file) => (
              <span
                key={file.id}
                className="inline-flex items-center gap-1.5 rounded-full bg-muted/80 py-1 pr-2 pl-2.5 text-xs text-foreground"
              >
                <FileText className="h-3.5 w-3.5 text-primary" />
                <span className="max-w-36 truncate font-medium">{file.name}</span>
                <button
                  type="button"
                  onClick={() => setAttachedFiles((prev) => prev.filter((x) => x.id !== file.id))}
                  className="rounded-full p-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
                  aria-label={`Remove ${file.name}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}

            {attachedImages.map((img, i) => (
              <span
                key={`${img.fileName}-${i}`}
                className="inline-flex items-center gap-1.5 rounded-full bg-muted/80 py-0.5 pr-2 pl-1 text-xs"
              >
                <img src={img.previewUrl} alt={img.fileName} className="h-6 w-6 rounded-full object-cover" />
                <span className="max-w-28 truncate font-medium">{img.fileName}</span>
                <button
                  type="button"
                  onClick={() => setAttachedImages((prev) => prev.filter((_, idx) => idx !== i))}
                  className="rounded-full p-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
                  aria-label={`Remove ${img.fileName}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}

            {uploadingFile && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-muted/60 px-2.5 py-1 text-xs text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin text-primary" />
                Uploading…
              </span>
            )}

            {uploadError && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-destructive/10 px-2.5 py-1 text-xs text-destructive">
                <span>{uploadError}</span>
                <button type="button" onClick={() => setUploadError(null)} className="cursor-pointer">
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
          </div>
        )}

        {/* Calm, clean textarea */}
        <textarea
          ref={textareaRef}
          rows={1}
          placeholder={isSelectedOffline ? `${formatBrowserName(selectedBrowser!)} is offline…` : "Ask anything…"}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={handlePaste}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submitCurrent();
            }
          }}
          disabled={sending}
          className="min-h-[52px] w-full resize-none bg-transparent px-5 pt-4 pb-1.5 text-[15px] leading-relaxed text-foreground placeholder:text-muted-foreground/75 focus:outline-none disabled:opacity-60"
        />

        {/* Minimal quiet bottom bar */}
        <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-2.5">
          <div className="flex min-w-0 items-center gap-1">
            {/* + Attach button */}
            <div ref={menuRef} className="relative">
              <input
                ref={attachImgInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(e) => void handleFileInput(e, attachImgInputRef)}
              />
              <input
                ref={attachFileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => void handleFileInput(e, attachFileInputRef)}
              />
              <button
                type="button"
                onClick={() => {
                  setAttachMenuOpen((v) => !v);
                  setPickingLibrary(false);
                }}
                disabled={sending}
                title="Attach file, PDF, or image"
                aria-label="Attach file, PDF, or image"
                className={`relative inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors cursor-pointer disabled:opacity-50 ${
                  attachMenuOpen || attachCount > 0
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                <Plus className={`h-4 w-4 transition-transform ${attachMenuOpen ? "rotate-45" : ""}`} />
                {attachCount > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold text-primary-foreground">
                    {attachCount}
                  </span>
                )}
              </button>

              {attachMenuOpen && (
                <div className="absolute bottom-10 left-0 z-30 w-60 rounded-2xl border border-border bg-card p-1.5 shadow-xl">
                  {pickingLibrary ? (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between px-2.5 py-1">
                        <span className="text-[11px] font-semibold text-muted-foreground">Saved Files</span>
                        <button
                          type="button"
                          onClick={() => setPickingLibrary(false)}
                          className="text-[11px] font-medium text-primary hover:underline cursor-pointer"
                        >
                          Back
                        </button>
                      </div>
                      {libraryFiles.length === 0 ? (
                        <p className="px-2 py-4 text-center text-xs text-muted-foreground">No saved files yet.</p>
                      ) : (
                        <div className="max-h-48 space-y-0.5 overflow-y-auto">
                          {libraryFiles.map((file) => {
                            const selected = attachedFiles.some((x) => x.id === file.id);
                            return (
                              <button
                                key={file.id}
                                type="button"
                                onClick={() =>
                                  setAttachedFiles((prev) =>
                                    selected ? prev.filter((x) => x.id !== file.id) : [...prev, file].slice(0, 8),
                                  )
                                }
                                className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition-colors cursor-pointer ${
                                  selected ? "bg-primary/10 font-medium text-primary" : "hover:bg-muted"
                                }`}
                              >
                                <FileText className="h-3.5 w-3.5 shrink-0" />
                                <span className="min-w-0 flex-1 truncate">{file.name}</span>
                                {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      <button
                        type="button"
                        onClick={() => attachFileInputRef.current?.click()}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium hover:bg-muted cursor-pointer"
                      >
                        <Upload className="h-3.5 w-3.5 text-primary" />
                        <span>Upload PDF or file</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setPickingLibrary(true)}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium hover:bg-muted cursor-pointer"
                      >
                        <FolderOpen className="h-3.5 w-3.5 text-primary" />
                        <span className="flex-1">Saved library</span>
                        {libraryFiles.length > 0 && (
                          <span className="tabular-nums text-[10px] text-muted-foreground">{libraryFiles.length}</span>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => attachImgInputRef.current?.click()}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium hover:bg-muted cursor-pointer"
                      >
                        <ImagePlus className="h-3.5 w-3.5 text-primary" />
                        <span>Attach image</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAttachMenuOpen(false);
                          onOpenRefs();
                        }}
                        className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
                      >
                        <FileText className="h-3.5 w-3.5" />
                        <span className="flex-1">Reference .md docs</span>
                        {activeRefCount > 0 && (
                          <span className="text-[10px] text-emerald-600">{activeRefCount}</span>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Quiet ghost browser picker */}
            <div className="relative inline-flex max-w-[170px] items-center sm:max-w-[220px]">
              <span className={`pointer-events-none absolute left-2.5 h-2 w-2 rounded-full ${dotClass}`} />
              <select
                aria-label="Select target browser"
                value={browserTarget}
                onChange={(e) => onBrowserTargetChange(e.target.value)}
                disabled={sending}
                className="h-8 w-full appearance-none truncate rounded-full bg-transparent py-1 pr-6 pl-6 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus:outline-none cursor-pointer"
              >
                <option value={ALL_BROWSERS_VALUE}>
                  {onlineBrowsers.length > 0 ? `All (${onlineBrowsers.length} online)` : "No browser"}
                </option>
                {activeBrowsers.map((b) => (
                  <option key={b.id} value={b.id}>
                    {formatBrowserName(b)} {b.online ? "· Online" : "· Offline"}
                  </option>
                ))}
                <option value={NO_BROWSER_VALUE}>Chat only</option>
              </select>
              <ChevronDown className="pointer-events-none absolute right-2 h-3 w-3 text-muted-foreground/70" />
            </div>

            {/* Quiet approval mode toggle */}
            <button
              type="button"
              onClick={onToggleApprovalMode}
              disabled={sending}
              title={
                approvalMode === "ask_first"
                  ? "Ask First: confirms before actions"
                  : "Auto: runs without pausing"
              }
              className={`inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                approvalMode === "ask_first"
                  ? "bg-amber-500/12 text-amber-600 dark:text-amber-400"
                  : "text-muted-foreground hover:bg-muted/70 hover:text-foreground"
              }`}
            >
              {approvalMode === "ask_first" ? (
                <ShieldAlert className="h-3.5 w-3.5" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">{approvalMode === "ask_first" ? "Ask first" : "Auto"}</span>
            </button>
          </div>

          <div className="flex items-center gap-1">
            {speechSupported && !sending && (
              <button
                type="button"
                onClick={toggleVoiceInput}
                title={listening ? "Stop listening" : "Voice input"}
                aria-label={listening ? "Stop listening" : "Voice input"}
                className={`inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors cursor-pointer ${
                  listening
                    ? "bg-destructive/15 text-destructive animate-pulse"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground"
                }`}
              >
                {listening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              </button>
            )}

            {sending ? (
              <div className="flex items-center gap-1">
                {(onPause || onResume) && (
                  <button
                    type="button"
                    onClick={paused ? onResume : onPause}
                    disabled={stopping}
                    title={paused ? "Resume run" : "Pause run"}
                    aria-label={paused ? "Resume run" : "Pause run"}
                    className={`inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors active:scale-95 cursor-pointer disabled:opacity-50 ${
                      paused
                        ? "bg-amber-500 text-white hover:bg-amber-600"
                        : "bg-muted text-foreground hover:bg-muted/80"
                    }`}
                  >
                    {paused ? (
                      <Play className="h-3.5 w-3.5 fill-current" />
                    ) : (
                      <Pause className="h-3.5 w-3.5 fill-current" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onStop}
                  disabled={stopping}
                  title="Stop"
                  aria-label="Stop"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-destructive text-destructive-foreground transition-transform active:scale-95 cursor-pointer disabled:opacity-50"
                >
                  {stopping ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Square className="h-3 w-3 fill-current" />
                  )}
                </button>
              </div>
            ) : (
              <button
                type="submit"
                disabled={!canSubmit}
                aria-label="Send message"
                className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground transition-all hover:opacity-90 active:scale-95 cursor-pointer disabled:opacity-25"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </form>

      {/* Subtle starter suggestions & saved 1-tap workflows on landing */}
      {centered && !sending && (
        <div className="mt-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-center gap-2">
            {workflows.map((wf) => (
              <div
                key={wf.id}
                className="group inline-flex items-center rounded-full border border-primary/20 bg-primary/8 pl-3 pr-1.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-primary/14"
              >
                <button
                  type="button"
                  onClick={() => {
                    void onSend(wf.prompt, [], []);
                  }}
                  title={wf.prompt}
                  className="inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Sparkles className="h-3 w-3 text-primary" />
                  <span>{wf.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteWorkflow(wf.id)}
                  title="Remove workflow"
                  className="ml-1 rounded-full p-0.5 text-muted-foreground opacity-60 hover:bg-muted hover:text-destructive hover:opacity-100 cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
            {QUICK_PROMPTS.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => {
                    setDraft(item.prompt);
                    textareaRef.current?.focus();
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full bg-muted/60 px-3.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
                >
                  <Icon className="h-3.5 w-3.5 text-primary/80" />
                  <span>{item.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => {
                setWfPrompt(draft);
                setAddingWorkflow((v) => !v);
              }}
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground cursor-pointer"
            >
              <Plus className="h-3 w-3" />
              <span>Save workflow</span>
            </button>
          </div>

          {addingWorkflow && (
            <form
              onSubmit={handleSaveWorkflow}
              className="mx-auto max-w-md space-y-2 rounded-2xl border border-border bg-card p-3 shadow-sm"
            >
              <input
                type="text"
                value={wfName}
                onChange={(e) => setWfName(e.target.value)}
                placeholder="Button label (e.g. Morning Digest)"
                className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                required
              />
              <textarea
                rows={2}
                value={wfPrompt}
                onChange={(e) => setWfPrompt(e.target.value)}
                placeholder="Prompt to run on 1 tap..."
                className="w-full resize-none rounded-lg border border-input bg-background p-2.5 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
                required
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setAddingWorkflow(false)}
                  className="rounded-lg px-2.5 py-1 text-xs text-muted-foreground hover:bg-muted cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingWf || !wfName.trim() || !wfPrompt.trim()}
                  className="rounded-lg bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-40 cursor-pointer"
                >
                  {savingWf ? "Saving…" : "Save"}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
});
