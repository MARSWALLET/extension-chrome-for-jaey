ALTER TABLE "studio_settings" ADD COLUMN IF NOT EXISTS "max_download_mb" integer DEFAULT 100 NOT NULL;
ALTER TABLE "studio_settings" ADD COLUMN IF NOT EXISTS "max_workspace_mb" integer DEFAULT 512 NOT NULL;
