ALTER TABLE "studio_settings" ADD COLUMN IF NOT EXISTS "music_preset" text DEFAULT 'off' NOT NULL;
ALTER TABLE "studio_settings" ADD COLUMN IF NOT EXISTS "brand_name" text DEFAULT '' NOT NULL;
ALTER TABLE "studio_settings" ADD COLUMN IF NOT EXISTS "brand_handle" text DEFAULT '' NOT NULL;
ALTER TABLE "studio_settings" ADD COLUMN IF NOT EXISTS "brand_logo_file_id" text DEFAULT '' NOT NULL;
