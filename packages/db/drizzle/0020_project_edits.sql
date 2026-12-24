CREATE TABLE "project_edits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" bigint NOT NULL,
	"upload_key" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"name" text NOT NULL,
	"published_name" text NOT NULL,
	"content_hash" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"mtime_ms" bigint NOT NULL,
	"storage" jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_by" uuid,
	"published_at" timestamp with time zone,
	"asset_id" uuid,
	"version_id" uuid,
	"discarded_by" uuid,
	"discarded_at" timestamp with time zone,
	CONSTRAINT "project_edits_state_check" CHECK (
    num_nonnulls("project_edits"."published_by", "project_edits"."published_at", "project_edits"."asset_id", "project_edits"."version_id") IN (0,4)
    AND ("project_edits"."discarded_at" IS NULL) = ("project_edits"."discarded_by" IS NULL)
    AND ("project_edits"."discarded_at" IS NULL OR "project_edits"."published_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "project_edits" ADD CONSTRAINT "project_edits_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_edits" ADD CONSTRAINT "project_edits_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_edits" ADD CONSTRAINT "project_edits_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_edits" ADD CONSTRAINT "project_edits_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_edits" ADD CONSTRAINT "project_edits_version_id_asset_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."asset_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_edits" ADD CONSTRAINT "project_edits_discarded_by_users_id_fk" FOREIGN KEY ("discarded_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_edits_upload_idx" ON "project_edits" USING btree ("project_id","upload_key");--> statement-breakpoint
CREATE UNIQUE INDEX "project_edits_ordinal_idx" ON "project_edits" USING btree ("project_id","ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "project_edits_asset_idx" ON "project_edits" USING btree ("asset_id");