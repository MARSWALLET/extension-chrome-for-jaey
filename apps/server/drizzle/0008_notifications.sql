CREATE TABLE IF NOT EXISTS "notification_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"telegram_bot_token_encrypted" text DEFAULT '' NOT NULL,
	"telegram_chat_id" text DEFAULT '' NOT NULL,
	"webhook_url" text DEFAULT '' NOT NULL,
	"notify_on_watcher" boolean DEFAULT true NOT NULL,
	"notify_on_schedule" boolean DEFAULT true NOT NULL,
	"notify_on_ask_user" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
