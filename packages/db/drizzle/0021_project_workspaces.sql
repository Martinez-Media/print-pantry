CREATE TABLE "project_workspaces" (
	"project_id" bigint PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"enabled_by" uuid NOT NULL,
	"storage" jsonb NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_at" timestamp with time zone,
	"error" text,
	CONSTRAINT "project_workspaces_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "project_workspaces" ADD CONSTRAINT "project_workspaces_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_workspaces" ADD CONSTRAINT "project_workspaces_enabled_by_users_id_fk" FOREIGN KEY ("enabled_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_workspaces_check_idx" ON "project_workspaces" USING btree ("checked_at","project_id");