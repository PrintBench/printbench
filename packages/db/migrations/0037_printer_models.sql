ALTER TABLE "print_hosts" ALTER COLUMN "protocol" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "print_hosts" ALTER COLUMN "endpoint" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "print_hosts" ADD COLUMN "manufacturer" text;--> statement-breakpoint
ALTER TABLE "print_hosts" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "print_hosts" ADD COLUMN "bambu_serial" text;--> statement-breakpoint
ALTER TABLE "print_runs" ADD COLUMN "print_host_id" uuid;--> statement-breakpoint
ALTER TABLE "print_runs" ADD CONSTRAINT "print_runs_print_host_id_print_hosts_id_fk" FOREIGN KEY ("print_host_id") REFERENCES "public"."print_hosts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "print_runs_print_host_idx" ON "print_runs" USING btree ("print_host_id");--> statement-breakpoint
ALTER TABLE "print_hosts" ADD CONSTRAINT "print_hosts_bambu_serial_unique" UNIQUE("bambu_serial");--> statement-breakpoint
ALTER TABLE "print_hosts" ADD CONSTRAINT "print_hosts_connection" CHECK (("print_hosts"."endpoint" IS NULL) = ("print_hosts"."protocol" IS NULL));