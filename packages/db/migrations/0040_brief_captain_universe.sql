CREATE TABLE "shopify_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"generation" uuid DEFAULT gen_random_uuid() NOT NULL,
	"shop_domain" text NOT NULL,
	"shop_name" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret" text,
	"import_names" boolean DEFAULT false NOT NULL,
	"names_problem" text,
	"status" text DEFAULT 'ok' NOT NULL,
	"last_error" text,
	"synced_through" timestamp with time zone,
	"last_sync_at" timestamp with time zone,
	"sync_requested_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "shopify_order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"line_id" text NOT NULL,
	"order_id" text NOT NULL,
	"order_name" text NOT NULL,
	"ordered_at" timestamp with time zone NOT NULL,
	"product_id" text,
	"variant_id" text,
	"title" text NOT NULL,
	"variant_title" text,
	"sku" text,
	"details" text,
	"customer_name" text,
	"wanted" integer NOT NULL,
	"synced" integer DEFAULT 0 NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'review' NOT NULL,
	"request_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shopify_product_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_id" text NOT NULL,
	"variant_id" text DEFAULT '' NOT NULL,
	"title" text NOT NULL,
	"variant_title" text,
	"decision" text NOT NULL,
	"model_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shopify_order_lines" ADD CONSTRAINT "shopify_order_lines_request_id_print_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."print_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shopify_product_rules" ADD CONSTRAINT "shopify_product_rules_model_id_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shopify_order_lines_line_idx" ON "shopify_order_lines" USING btree ("line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "shopify_order_lines_request_idx" ON "shopify_order_lines" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "shopify_order_lines_review_idx" ON "shopify_order_lines" USING btree ("product_id","variant_id") WHERE "shopify_order_lines"."state" = 'review';--> statement-breakpoint
CREATE UNIQUE INDEX "shopify_product_rules_product_idx" ON "shopify_product_rules" USING btree ("product_id","variant_id");--> statement-breakpoint
CREATE INDEX "shopify_product_rules_model_idx" ON "shopify_product_rules" USING btree ("model_id");