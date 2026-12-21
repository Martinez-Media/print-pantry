ALTER TABLE "users" ADD COLUMN "can_access_source_files" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "users" SET "can_access_source_files" = true WHERE "role" = 'requester';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "session_epoch" integer DEFAULT 0 NOT NULL;