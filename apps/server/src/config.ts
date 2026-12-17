import { z } from "zod";

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgresql://agent:agent_dev_password@localhost:5432/browser_agent"),
  WEB_ORIGIN: z.string().min(1).default("http://localhost:3000"),
  SESSION_SECRET: z.string().min(16, {
    error: "SESSION_SECRET must be at least 16 characters",
  }),
  COOKIE_DOMAIN: z.string().optional(),
  ADMIN_PASSWORD_HASH: z.string().min(1, {
    error: "ADMIN_PASSWORD_HASH must be set",
  }),
  AI_PROVIDER: z.enum(["deepseek", "anthropic"]).default("deepseek"),
  AI_MODEL: z.string().min(1).default("deepseek-chat"),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_BASE_URL: z.string().min(1).default("https://api.deepseek.com"),
  ANTHROPIC_API_KEY: z.string().optional(),
  AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(100).default(25),
  USER_TIMEZONE: z.string().min(1).default("Africa/Lagos"),
  INBUILT_BROWSER_TOKEN: z.string().optional(),
  INBUILT_BROWSER_NAME: z.string().min(1).default("Inbuilt"),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  POSTAL_BASE_URL: z.string().optional(),
  POSTAL_API_KEY: z.string().optional(),
  POSTAL_FROM_EMAIL: z.string().optional(),
  POSTAL_WEBHOOK_SECRET: z.string().optional(),
  POSTAL_WEBHOOK_PUBLIC_KEY: z.string().optional(),
});

export type ServerConfig = z.infer<typeof EnvSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return EnvSchema.parse({
    ...env,
    COOKIE_DOMAIN: env.COOKIE_DOMAIN?.trim() ? env.COOKIE_DOMAIN.trim() : undefined,
    DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY?.trim() ? env.DEEPSEEK_API_KEY.trim() : undefined,
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY?.trim() ? env.ANTHROPIC_API_KEY.trim() : undefined,
    POSTAL_BASE_URL: env.POSTAL_BASE_URL?.trim() ? env.POSTAL_BASE_URL.trim().replace(/\/$/, "") : undefined,
    POSTAL_API_KEY: env.POSTAL_API_KEY?.trim() ? env.POSTAL_API_KEY.trim() : undefined,
    POSTAL_FROM_EMAIL: env.POSTAL_FROM_EMAIL?.trim() ? env.POSTAL_FROM_EMAIL.trim() : undefined,
    POSTAL_WEBHOOK_SECRET: env.POSTAL_WEBHOOK_SECRET?.trim() ? env.POSTAL_WEBHOOK_SECRET.trim() : undefined,
    POSTAL_WEBHOOK_PUBLIC_KEY: env.POSTAL_WEBHOOK_PUBLIC_KEY?.trim() ? env.POSTAL_WEBHOOK_PUBLIC_KEY.trim() : undefined,
    INBUILT_BROWSER_TOKEN: env.INBUILT_BROWSER_TOKEN?.trim() ? env.INBUILT_BROWSER_TOKEN.trim() : undefined,
    TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN?.trim() ? env.TELEGRAM_BOT_TOKEN.trim() : undefined,
    TELEGRAM_CHAT_ID: env.TELEGRAM_CHAT_ID?.trim() ? env.TELEGRAM_CHAT_ID.trim() : undefined,
  });
}
