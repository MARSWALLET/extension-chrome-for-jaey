const STORAGE_KEY = "pba-inbuilt-vnc-url";

export function normalizeVncUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withProto);
    if (u.pathname === "/" || u.pathname === "") {
      u.pathname = "/vnc.html";
      if (!u.searchParams.has("autoconnect")) u.searchParams.set("autoconnect", "true");
      if (!u.searchParams.has("resize")) u.searchParams.set("resize", "scale");
    }
    return u.toString();
  } catch {
    return withProto;
  }
}

export function getInbuiltVncUrl(): string {
  if (typeof window !== "undefined") {
    try {
      const saved = localStorage.getItem(STORAGE_KEY)?.trim();
      if (saved) return normalizeVncUrl(saved);
    } catch {
      // ignore storage errors
    }
  }
  const envUrl = (process.env.NEXT_PUBLIC_INBUILT_VNC_URL ?? "").trim();
  return envUrl ? normalizeVncUrl(envUrl) : "";
}

export function saveInbuiltVncUrl(url: string): void {
  if (typeof window === "undefined") return;
  try {
    const clean = url.trim();
    if (clean) localStorage.setItem(STORAGE_KEY, clean);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}
