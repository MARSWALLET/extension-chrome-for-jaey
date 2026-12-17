"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Eraser, PenTool, Check, X } from "lucide-react";

export interface SignaturePoint {
  x: number;
  y: number;
}

export interface SignatureCaptureResult {
  fileName: string;
  dataBase64: string;
  strokes: SignaturePoint[][];
}

interface SignaturePadProps {
  title?: string;
  subtitle?: string;
  defaultFileName?: string;
  submitLabel?: string;
  onSave: (result: SignatureCaptureResult) => void | Promise<void>;
  onCancel?: () => void;
  cancelLabel?: string;
  disabled?: boolean;
}

export function SignaturePad({
  title = "Draw your signature",
  subtitle = "Sign with your mouse, trackpad, or finger. Saved to your File Library for PDFs and websites.",
  defaultFileName = "signature.png",
  submitLabel = "Save signature",
  onSave,
  onCancel,
  cancelLabel = "Cancel",
  disabled = false,
}: SignaturePadProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokesRef = useRef<SignaturePoint[][]>([]);
  const currentStrokeRef = useRef<SignaturePoint[] | null>(null);
  const [hasInk, setHasInk] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fileName, setFileName] = useState(defaultFileName);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 440;
    const height = canvas.clientHeight || 160;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = "#0f172a";

    for (const stroke of strokesRef.current) {
      if (stroke.length === 0) continue;
      ctx.beginPath();
      const first = stroke[0]!;
      ctx.moveTo(first.x * width, first.y * height);
      if (stroke.length === 1) {
        ctx.lineTo(first.x * width + 0.5, first.y * height + 0.5);
      } else {
        for (let i = 1; i < stroke.length; i += 1) {
          const prev = stroke[i - 1]!;
          const pt = stroke[i]!;
          const midX = ((prev.x + pt.x) / 2) * width;
          const midY = ((prev.y + pt.y) / 2) * height;
          ctx.quadraticCurveTo(prev.x * width, prev.y * height, midX, midY);
        }
        const last = stroke[stroke.length - 1]!;
        ctx.lineTo(last.x * width, last.y * height);
      }
      ctx.stroke();
    }
  }, []);

  useEffect(() => {
    redraw();
    const onResize = () => redraw();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [redraw]);

  const getPoint = (e: React.PointerEvent<HTMLCanvasElement>): SignaturePoint | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (disabled || saving) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = getPoint(e);
    if (!pt) return;
    const stroke: SignaturePoint[] = [pt];
    currentStrokeRef.current = stroke;
    strokesRef.current.push(stroke);
    setHasInk(true);
    redraw();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!currentStrokeRef.current) return;
    const pt = getPoint(e);
    if (!pt) return;
    const stroke = currentStrokeRef.current;
    const last = stroke[stroke.length - 1];
    if (last && Math.hypot(pt.x - last.x, pt.y - last.y) < 0.004) return;
    stroke.push(pt);
    redraw();
  };

  const handlePointerUp = () => {
    currentStrokeRef.current = null;
  };

  const handleClear = () => {
    strokesRef.current = [];
    currentStrokeRef.current = null;
    setHasInk(false);
    redraw();
  };

  const handleSave = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !hasInk || strokesRef.current.length === 0) return;
    setSaving(true);
    try {
      // Render crisp transparent PNG at 2x resolution
      const exportCanvas = document.createElement("canvas");
      const outW = 640;
      const outH = 220;
      exportCanvas.width = outW;
      exportCanvas.height = outH;
      const ctx = exportCanvas.getContext("2d");
      if (!ctx) return;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = "#0f172a";

      for (const stroke of strokesRef.current) {
        if (stroke.length === 0) continue;
        ctx.beginPath();
        const first = stroke[0]!;
        ctx.moveTo(first.x * outW, first.y * outH);
        if (stroke.length === 1) {
          ctx.lineTo(first.x * outW + 0.5, first.y * outH + 0.5);
        } else {
          for (let i = 1; i < stroke.length; i += 1) {
            const prev = stroke[i - 1]!;
            const pt = stroke[i]!;
            const midX = ((prev.x + pt.x) / 2) * outW;
            const midY = ((prev.y + pt.y) / 2) * outH;
            ctx.quadraticCurveTo(prev.x * outW, prev.y * outH, midX, midY);
          }
          const last = stroke[stroke.length - 1]!;
          ctx.lineTo(last.x * outW, last.y * outH);
        }
        ctx.stroke();
      }

      const dataUrl = exportCanvas.toDataURL("image/png");
      const dataBase64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      const cleanName = fileName.trim().endsWith(".png")
        ? fileName.trim()
        : `${fileName.trim() || "signature"}.png`;

      // Round points to 4 decimals for compact storage
      const compactStrokes = strokesRef.current.map((s) =>
        s.map((p) => ({
          x: Math.round(p.x * 10000) / 10000,
          y: Math.round(p.y * 10000) / 10000,
        })),
      );

      await onSave({
        fileName: cleanName,
        dataBase64,
        strokes: compactStrokes,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3.5 space-y-3 shadow-xs">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0">
            <PenTool className="w-3.5 h-3.5 text-zinc-700 dark:text-zinc-300" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">{title}</p>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">{subtitle}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleClear}
          disabled={!hasInk || saving || disabled}
          className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 dark:border-zinc-700 px-2 py-1 text-[11px] text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition-colors shrink-0"
        >
          <Eraser className="w-3 h-3" />
          Clear
        </button>
      </div>

      {/* White drawing paper so ink stays crisp in both light and dark modes */}
      <div className="relative rounded-lg border border-dashed border-zinc-300 dark:border-zinc-700 bg-white overflow-hidden select-none">
        <canvas
          ref={canvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="w-full h-36 sm:h-40 block touch-none cursor-crosshair"
        />
        <div className="pointer-events-none absolute inset-x-6 bottom-5 border-b border-zinc-200" />
        {!hasInk && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="text-xs text-zinc-400">Sign here</span>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <input
          type="text"
          value={fileName}
          onChange={(e) => setFileName(e.target.value)}
          disabled={saving || disabled}
          aria-label="Signature file name"
          placeholder="signature.png"
          className="h-8 w-40 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 px-2.5 text-xs text-zinc-800 dark:text-zinc-200 focus:outline-none focus:ring-1 focus:ring-zinc-400"
        />
        <div className="flex items-center gap-1.5">
          {onCancel && (
            <button
              type="button"
              onClick={onCancel}
              disabled={saving || disabled}
              className="inline-flex items-center gap-1 h-8 rounded-lg border border-zinc-200 dark:border-zinc-700 px-2.5 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition-colors"
            >
              <X className="w-3.5 h-3.5" />
              {cancelLabel}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={!hasInk || saving || disabled}
            className="inline-flex items-center gap-1.5 h-8 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 px-3 text-xs font-medium hover:opacity-90 disabled:opacity-40 transition-opacity"
          >
            <Check className="w-3.5 h-3.5" />
            {saving ? "Saving..." : submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
