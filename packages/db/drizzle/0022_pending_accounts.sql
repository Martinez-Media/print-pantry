CREATE TABLE "pending_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"username" text NOT NULL,
	"password_hash" text,
	"token_hash" text,
	"access" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_accounts_username_unique" UNIQUE("username"),
	CONSTRAINT "pending_accounts_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "pending_accounts_kind_check" CHECK (
    ("pending_accounts"."password_hash" IS NOT NULL AND "pending_accounts"."token_hash" IS NULL AND "pending_accounts"."access" IS NULL AND "pending_accounts"."expires_at" IS NULL)
    OR ("pending_accounts"."password_hash" IS NULL AND "pending_accounts"."token_hash" IS NOT NULL AND "pending_accounts"."access" IS NOT NULL
        AND "pending_accounts"."access" IN ('requester', 'trusted', 'operator') AND "pending_accounts"."expires_at" IS NOT NULL))
);
