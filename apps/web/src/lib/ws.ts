export function getWsUrl(): string {
  const configured = process.env.NEXT_PUBLIC_WS_URL;
  if (configured) return configured.replace(/\/$/, "");
  const api = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
  return api.replace(/^http/, "ws").replace(/\/$/, "");
}
