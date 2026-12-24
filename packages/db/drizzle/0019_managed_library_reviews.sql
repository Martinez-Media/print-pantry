CREATE TABLE "library_reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"created_by" uuid NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "asset_versions" ADD COLUMN "display_name" varchar(256);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "review_title" varchar(256);--> statement-breakpoint
ALTER TABLE "library_reviews" ADD CONSTRAINT "library_reviews_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_reviews_created_idx" ON "library_reviews" USING btree ("created_at");