CREATE TABLE "model_remix_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"model_id" uuid NOT NULL,
	"source_model_id" uuid,
	"name" text NOT NULL,
	"url" text,
	"pending_library" text,
	"pending_path" text,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "model_remix_sources" ADD CONSTRAINT "model_remix_sources_model_id_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_remix_sources" ADD CONSTRAINT "model_remix_sources_source_model_id_models_id_fk" FOREIGN KEY ("source_model_id") REFERENCES "public"."models"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "model_remix_sources_model_source_uq" ON "model_remix_sources" USING btree ("model_id","source_model_id");--> statement-breakpoint
CREATE INDEX "model_remix_sources_source_idx" ON "model_remix_sources" USING btree ("source_model_id");