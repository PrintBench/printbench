ALTER TABLE "model_imports" ADD COLUMN "upload_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "api_uploads" ADD COLUMN "upload_metadata" jsonb;