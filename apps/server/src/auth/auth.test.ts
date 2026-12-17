import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { hashPassword, verifyPassword } from "./password.js";
import { createSessionToken, SESSION_COOKIE_NAME, verifySessionToken } from "./session.js";

describe("password and session helpers", () => {
  it("hashes and verifies passwords with scrypt", async () => {
    const hash = await hashPassword("super-secret-pass");
    expect(hash.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("super-secret-pass", hash)).toBe(true);
    expect(await verifyPassword("wrong-pass", hash)).toBe(false);
  });

  it("creates and verifies signed session tokens", () => {
    const secret = "test-session-secret-at-least-32-chars";
    const now = 1_700_000_000_000;
    const token = createSessionToken(secret, now);
    expect(verifySessionToken(token, secret, now + 1000)).toBe(true);
    expect(verifySessionToken(`${token}tamper`, secret, now + 1000)).toBe(false);
    expect(verifySessionToken(token, secret, now + 1000 * 60 * 60 * 24 * 31)).toBe(false);
  });
});

describe("auth and health HTTP routes", () => {
  async function createTestApp() {
    const passwordHash = await hashPassword("correct-horse");
    const config: ServerConfig = {
      NODE_ENV: "test",
      PORT: 4000,
      HOST: "127.0.0.1",
      DATABASE_URL: "postgresql://unused",
      WEB_ORIGIN: "http://localhost:3000",
      SESSION_SECRET: "test-session-secret-at-least-32-chars",
      ADMIN_PASSWORD_HASH: passwordHash,
      AI_PROVIDER: "deepseek",
      AI_MODEL: "deepseek-chat",
      DEEPSEEK_BASE_URL: "https://api.deepseek.com",
      AGENT_MAX_STEPS: 25,
    USER_TIMEZONE: "Africa/Lagos",
    INBUILT_BROWSER_NAME: "Inbuilt",
    };
    return buildApp({ config, checkDbHealth: async () => true });
  }

  it("reports healthy status", async () => {
    const app = await createTestApp();
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok", db: "up" });
    await app.close();
  });

  it("logs in, verifies /api/auth/me, and logs out", async () => {
    const app = await createTestApp();

    const unauth = await app.inject({ method: "GET", url: "/api/auth/me" });
    expect(unauth.statusCode).toBe(401);

    const badLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { password: "wrong" },
    });
    expect(badLogin.statusCode).toBe(401);

    const goodLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { password: "correct-horse" },
    });
    expect(goodLogin.statusCode).toBe(200);
    const cookie = goodLogin.cookies.find((c) => c.name === SESSION_COOKIE_NAME);
    expect(cookie?.value).toBeTruthy();

    const me = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      cookies: { [SESSION_COOKIE_NAME]: cookie!.value },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ authenticated: true });

    const logout = await app.inject({ method: "POST", url: "/api/auth/logout" });
    expect(logout.statusCode).toBe(200);
    await app.close();
  });

  it("rate limits repeated failed logins", async () => {
    const app = await createTestApp();
    for (let i = 0; i < 10; i++) {
      const r = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { password: "wrong" },
      });
      expect(r.statusCode).toBe(401);
    }
    const blocked = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { password: "wrong" },
    });
    expect(blocked.statusCode).toBe(429);
    await app.close();
  });
});
