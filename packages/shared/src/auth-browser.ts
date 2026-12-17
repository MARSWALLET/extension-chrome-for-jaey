import { z } from "zod";

export const LoginRequestSchema = z.object({
  password: z.string().min(1, { error: "Password is required" }),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const AuthSessionResponseSchema = z.object({
  authenticated: z.boolean(),
});
export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

export const BrowserSchema = z.object({
  id: z.uuid(),
  name: z.string().min(1).max(100),
  online: z.boolean(),
  enabled: z.boolean().default(true),
  lastSeenAt: z.string().nullable(),
  pairedAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type BrowserDto = z.infer<typeof BrowserSchema>;

export const CreatePairingCodeResponseSchema = z.object({
  code: z.string().min(6).max(16),
  expiresAt: z.string(),
});
export type CreatePairingCodeResponse = z.infer<typeof CreatePairingCodeResponseSchema>;

export const RenameBrowserRequestSchema = z.object({
  name: z.string().trim().min(1, { error: "Browser name is required" }).max(100).optional(),
  enabled: z.boolean().optional(),
});
export type RenameBrowserRequest = z.infer<typeof RenameBrowserRequestSchema>;
