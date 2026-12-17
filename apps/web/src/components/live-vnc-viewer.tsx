"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ExternalLink,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
  RotateCw,
  X,
} from "lucide-react";

interface LiveVncViewerProps {
  url: string;
  title?: string;
  subtitle?: string;
  onClose?: () => void;
  defaultExpanded?: boolean;
}

export function LiveVncViewer({
  url,
  title = "Inbuilt Browser · Live View",
  subtitle = "Interact directly to complete CAPTCHAs or sign in.",
  onClose,
  defaultExpanded = false,
}: LiveVncViewerProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [forceLandscapeCss, setForceLandscapeCss] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const modalRef = useRef<HTMLDivElement | null>(null);

  const isMobileViewport = () =>
    typeof window !== "undefined" &&
    (window.innerWidth < 768 || window.matchMedia("(pointer: coarse)").matches);

  const unlockOrientation = useCallback(() => {
    setForceLandscapeCss(false);
    try {
      const orient = screen.orientation as ScreenOrientation & { unlock?: () => void };
      orient?.unlock?.();
    } catch {
      // ignore
    }
    try {
      if (document.fullscreenElement) {
        void document.exitFullscreen();
      }
    } catch {
      // ignore
    }
  }, []);

  const handleExpand = useCallback(async () => {
    setExpanded(true);
    if (!isMobileViewport()) return;

    // On mobile, request fullscreen + lock to landscape if supported, otherwise fall back to CSS landscape rotation
    let locked = false;
    try {
      const el = document.documentElement;
      if (el.requestFullscreen) {
        await el.requestFullscreen();
      }
      const orient = screen.orientation as ScreenOrientation & {
        lock?: (o: "landscape" | "portrait") => Promise<void>;
      };
      if (orient?.lock) {
        await orient.lock("landscape");
        locked = true;
      }
    } catch {
      locked = false;
    }

    if (!locked && typeof window !== "undefined" && window.innerHeight > window.innerWidth) {
      setForceLandscapeCss(true);
    }
  }, []);

  const handleCollapse = useCallback(() => {
    setExpanded(false);
    unlockOrientation();
  }, [unlockOrientation]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleCollapse();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [expanded, handleCollapse]);

  useEffect(() => {
    return () => unlockOrientation();
  }, [unlockOrientation]);

  const iframeSrc = reloadKey === 0 ? url : `${url}${url.includes("?") ? "&" : "?"}_r=${reloadKey}`;

  const inlineCard = (
    <div className="magic-portal relative overflow-hidden rounded-2xl border border-primary/25 bg-card shadow-sm">
      {/* Subtle top accent shimmer */}
      <div className="magic-sheen pointer-events-none absolute inset-x-0 top-0 h-[2px]" />

      {/* Header bar */}
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="relative flex h-2 w-2 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
          </span>
          <Monitor className="h-3.5 w-3.5 shrink-0 text-primary" />
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-foreground">{title}</p>
            <p className="hidden truncate text-[11px] text-muted-foreground sm:block">{subtitle}</p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setLoaded(false);
              setReloadKey((k) => k + 1);
            }}
            title="Reload live view"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            title="Open in new tab"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
          <button
            type="button"
            onClick={() => void handleExpand()}
            title="Expand (landscape on mobile)"
            className="inline-flex h-7 items-center gap-1 rounded-lg bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/20 cursor-pointer"
          >
            <Maximize2 className="h-3 w-3" />
            <span>Expand</span>
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              title="Hide live view"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Live interactive iframe */}
      <div className="relative aspect-[16/10] w-full bg-zinc-950">
        {!loaded && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-zinc-400">
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-zinc-600 border-t-emerald-400" />
            <span className="text-xs">Connecting to Inbuilt Chrome…</span>
          </div>
        )}
        <iframe
          key={`inline-${reloadKey}`}
          src={iframeSrc}
          title={title}
          onLoad={() => setLoaded(true)}
          allow="clipboard-read; clipboard-write; fullscreen"
          className="h-full w-full border-0"
        />
      </div>
    </div>
  );

  const expandedModal =
    expanded && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={modalRef}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-sm p-0 sm:p-5"
          >
            <div
              className={`magic-portal flex flex-col overflow-hidden bg-zinc-950 shadow-2xl border border-zinc-800 ${
                forceLandscapeCss
                  ? "fixed top-1/2 left-1/2 h-[100vw] w-[100dvh] -translate-x-1/2 -translate-y-1/2 rotate-90 rounded-none"
                  : "h-full w-full sm:h-[88vh] sm:w-[92vw] sm:max-w-6xl sm:rounded-2xl"
              }`}
            >
              <div className="flex items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/95 px-3 py-2 text-zinc-100">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                  <span className="truncate text-xs font-semibold">{title}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setForceLandscapeCss((v) => !v)}
                    title="Toggle landscape rotation"
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-zinc-800 px-2 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 sm:hidden cursor-pointer"
                  >
                    <RotateCw className="h-3 w-3" />
                    <span>Rotate</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setReloadKey((k) => k + 1)}
                    title="Reload"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-zinc-800 text-zinc-200 hover:bg-zinc-700 cursor-pointer"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </button>
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="Open in new tab"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-zinc-800 text-zinc-200 hover:bg-zinc-700"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                  <button
                    type="button"
                    onClick={handleCollapse}
                    className="inline-flex h-7 items-center gap-1 rounded-lg bg-white px-2.5 text-[11px] font-semibold text-zinc-900 hover:bg-zinc-200 cursor-pointer"
                  >
                    <Minimize2 className="h-3 w-3" />
                    <span>Done</span>
                  </button>
                </div>
              </div>
              <iframe
                key={`modal-${reloadKey}`}
                src={iframeSrc}
                title={title}
                allow="clipboard-read; clipboard-write; fullscreen"
                className="flex-1 w-full border-0 bg-zinc-950"
              />
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      {inlineCard}
      {expandedModal}
    </>
  );
}
