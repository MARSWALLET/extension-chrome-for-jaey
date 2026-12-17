CREATE TABLE IF NOT EXISTS "studio_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"voiceover_enabled" boolean DEFAULT false NOT NULL,
	"tts_provider" text DEFAULT 'free' NOT NULL,
	"elevenlabs_api_key_encrypted" text DEFAULT '' NOT NULL,
	"elevenlabs_voice_id" text DEFAULT '21m00Tcm4TlvDq8ikWAM' NOT NULL,
	"free_voice" text DEFAULT 'en-US-AriaNeural' NOT NULL,
	"default_aspect_ratio" text DEFAULT '16:9' NOT NULL,
	"default_theme" text DEFAULT 'dark' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
