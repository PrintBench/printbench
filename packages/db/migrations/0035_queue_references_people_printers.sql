ALTER TYPE "public"."print_request_status" ADD VALUE 'failed';--> statement-breakpoint
ALTER TYPE "public"."print_request_status" ADD VALUE 'reprint';--> statement-breakpoint
CREATE TABLE "requesters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "number" serial NOT NULL;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "reference_prefix" text DEFAULT 'PB' NOT NULL;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "requester_id" uuid;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "print_host_id" uuid;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "bambu_printer_id" uuid;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "printer_name" text;--> statement-breakpoint
CREATE UNIQUE INDEX "requesters_name_idx" ON "requesters" USING btree (lower("name"));--> statement-breakpoint
ALTER TABLE "print_requests" ADD CONSTRAINT "print_requests_requester_id_requesters_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."requesters"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_requests" ADD CONSTRAINT "print_requests_print_host_id_print_hosts_id_fk" FOREIGN KEY ("print_host_id") REFERENCES "public"."print_hosts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_requests" ADD CONSTRAINT "print_requests_bambu_printer_id_bambu_cloud_printers_id_fk" FOREIGN KEY ("bambu_printer_id") REFERENCES "public"."bambu_cloud_printers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "print_requests_number_idx" ON "print_requests" USING btree ("number");--> statement-breakpoint
CREATE INDEX "print_requests_requester_idx" ON "print_requests" USING btree ("requester_id");--> statement-breakpoint
ALTER TABLE "print_requests" ADD CONSTRAINT "print_requests_one_printer" CHECK ("print_requests"."print_host_id" IS NULL OR "print_requests"."bambu_printer_id" IS NULL);