CREATE TABLE "bambu_cloud_connection" (
	"id" text PRIMARY KEY NOT NULL,
	"generation" uuid DEFAULT gen_random_uuid() NOT NULL,
	"mqtt_username" text NOT NULL,
	"credentials" text
);
--> statement-breakpoint
CREATE TABLE "bambu_cloud_printers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"serial" text NOT NULL,
	"name" text NOT NULL,
	"model" text,
	"selected" boolean DEFAULT false NOT NULL,
	"watched_since" timestamp with time zone DEFAULT now() NOT NULL,
	"missing" boolean DEFAULT false NOT NULL,
	CONSTRAINT "bambu_cloud_printers_serial_unique" UNIQUE("serial")
);
--> statement-breakpoint
CREATE TABLE "bambu_cloud_status" (
	"printer_id" uuid PRIMARY KEY NOT NULL,
	"connection_generation" uuid NOT NULL,
	"availability" text NOT NULL,
	"snapshot" jsonb,
	"report_at" timestamp with time zone,
	"offline" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "bambu_cloud_status" ADD CONSTRAINT "bambu_cloud_status_printer_id_bambu_cloud_printers_id_fk" FOREIGN KEY ("printer_id") REFERENCES "public"."bambu_cloud_printers"("id") ON DELETE cascade ON UPDATE no action;