CREATE TABLE "project_snapshots" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" bigint NOT NULL,
	"base" jsonb NOT NULL,
	"changes" jsonb NOT NULL,
	"storage" jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"published_at" timestamp with time zone,
	"discarded_at" timestamp with time zone,
	CONSTRAINT "project_snapshots_state_check" CHECK (
    num_nonnulls("project_snapshots"."published_at", "project_snapshots"."discarded_at") = num_nonnulls("project_snapshots"."decided_by"))
);
--> statement-breakpoint
DROP INDEX "project_workspaces_check_idx";--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_workspaces" ADD COLUMN "review_id" uuid;--> statement-breakpoint
ALTER TABLE "project_snapshots" ADD CONSTRAINT "project_snapshots_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_snapshots" ADD CONSTRAINT "project_snapshots_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_snapshots" ADD CONSTRAINT "project_snapshots_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_snapshots_history_idx" ON "project_snapshots" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "project_snapshots_pending_idx" ON "project_snapshots" USING btree ("project_id") WHERE "project_snapshots"."published_at" IS NULL AND "project_snapshots"."discarded_at" IS NULL;