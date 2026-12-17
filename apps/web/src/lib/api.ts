export function getApiUrl(): string {
  return process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
}

export async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
  const url = `${getApiUrl()}${path}`;
  const res = await fetch(url, {
    ...init,
    credentials: "include",
    headers: {
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });

  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!res.ok) {
    const errObj = parsed as { error?: string; message?: string } | undefined;
    return {
      ok: false,
      status: res.status,
      error: errObj?.message || errObj?.error || `Request failed (${res.status})`,
    };
  }

  return {
    ok: true,
    status: res.status,
    data: parsed as T,
  };
}
