CREATE TABLE "print_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"printer_id" uuid,
	"printer" jsonb,
	"status" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"reason" text,
	CONSTRAINT "print_attempts_state_check" CHECK (("print_attempts"."status" = 'printing' AND "print_attempts"."ended_at" IS NULL)
    OR ("print_attempts"."ended_at" IS NOT NULL AND ("print_attempts"."status" = 'completed'
      OR ("print_attempts"."status" = 'failed' AND coalesce(trim("print_attempts"."reason"), '') <> ''))))
);
--> statement-breakpoint
CREATE TABLE "print_options" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" bigint NOT NULL,
	"name" varchar(100) NOT NULL,
	"is_default" boolean NOT NULL,
	"variant_note" text,
	"selected" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "print_swatches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"material" varchar(100) NOT NULL,
	"color" varchar(100) NOT NULL,
	"hex" varchar(7) NOT NULL,
	"available" boolean NOT NULL,
	CONSTRAINT "print_swatches_hex_check" CHECK ("print_swatches"."hex" ~ '^#[0-9a-fA-F]{6}$')
);
--> statement-breakpoint
CREATE TABLE "printers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(100) NOT NULL,
	"available" boolean NOT NULL
);
--> statement-breakpoint
ALTER TABLE "import_submissions" ALTER COLUMN "request_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "import_submissions" ALTER COLUMN "source_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "import_submissions" ADD COLUMN "project_id" bigint;--> statement-breakpoint
ALTER TABLE "import_submissions" ADD COLUMN "profile_id" text;--> statement-breakpoint
ALTER TABLE "import_submissions" ADD COLUMN "print" jsonb;--> statement-breakpoint
ALTER TABLE "print_request_files" ADD COLUMN "count" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "submission_id" uuid;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "preference" jsonb;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "swatch" jsonb;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "option_name" text;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "variant_note" text;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "printer" jsonb;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "confirmation" jsonb;--> statement-breakpoint
ALTER TABLE "print_attempts" ADD CONSTRAINT "print_attempts_request_id_print_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."print_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_attempts" ADD CONSTRAINT "print_attempts_printer_id_printers_id_fk" FOREIGN KEY ("printer_id") REFERENCES "public"."printers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_options" ADD CONSTRAINT "print_options_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "print_attempts_request_idx" ON "print_attempts" USING btree ("request_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "print_attempts_running_request_idx" ON "print_attempts" USING btree ("request_id") WHERE "print_attempts"."status" = 'printing';--> statement-breakpoint
CREATE UNIQUE INDEX "print_attempts_running_printer_idx" ON "print_attempts" USING btree ("printer_id") WHERE "print_attempts"."status" = 'printing';--> statement-breakpoint
CREATE UNIQUE INDEX "print_options_name_idx" ON "print_options" USING btree ("project_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "print_options_default_idx" ON "print_options" USING btree ("project_id") WHERE "print_options"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "print_swatches_name_idx" ON "print_swatches" USING btree (lower("material"),lower("color"));--> statement-breakpoint
CREATE UNIQUE INDEX "printers_name_idx" ON "printers" USING btree (lower("name"));--> statement-breakpoint
ALTER TABLE "import_submissions" ADD CONSTRAINT "import_submissions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_requests" ADD CONSTRAINT "print_requests_submission_id_import_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."import_submissions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_requests" ADD CONSTRAINT "print_requests_submission_id_unique" UNIQUE("submission_id");--> statement-breakpoint
ALTER TABLE "import_submissions" ADD CONSTRAINT "import_submissions_origin_check" CHECK (("import_submissions"."request_id" IS NOT NULL AND "import_submissions"."source_url" IS NOT NULL)
    OR ("import_submissions"."request_id" IS NULL AND "import_submissions"."project_id" IS NOT NULL AND "import_submissions"."source_url" IS NULL AND "import_submissions"."print" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "print_request_files" ADD CONSTRAINT "print_request_files_count_check" CHECK ("print_request_files"."count" BETWEEN 1 AND 100);--> statement-breakpoint
INSERT INTO print_attempts (request_id, status, started_at)
SELECT id, 'printing', updated_at FROM print_requests WHERE status = 'printing';