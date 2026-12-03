ALTER TABLE "bambu_cloud_printers" ADD COLUMN "watched_since" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "bambu_cloud_printers" ADD COLUMN "missing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bambu_cloud_status" ADD COLUMN "offline" boolean DEFAULT false NOT NULL;