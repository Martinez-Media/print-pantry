ALTER TABLE "printers" ADD COLUMN "model" text DEFAULT 'other' NOT NULL;--> statement-breakpoint
UPDATE "printers" SET "model" = 'x1c' WHERE "name" ~* '\mX1\s*(C|Carbon)\M';--> statement-breakpoint
ALTER TABLE "printers" ADD CONSTRAINT "printers_model_check" CHECK ("printers"."model" IN ('x1c','other'));