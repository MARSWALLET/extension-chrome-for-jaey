CREATE TABLE IF NOT EXISTS "totp_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" text NOT NULL,
	"issuer" text DEFAULT '' NOT NULL,
	"account_name" text DEFAULT '' NOT NULL,
	"secret_encrypted" text NOT NULL,
	"digits" integer DEFAULT 6 NOT NULL,
	"period" integer DEFAULT 30 NOT NULL,
	"algorithm" text DEFAULT 'SHA1' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
