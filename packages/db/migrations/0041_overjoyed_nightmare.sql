CREATE TABLE "printer_maintenance_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"print_host_id" uuid NOT NULL,
	"task_id" text NOT NULL,
	"task_name" text NOT NULL,
	"user_id" text,
	"done_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "printer_maintenance_skips" (
	"print_host_id" uuid NOT NULL,
	"task_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "printer_maintenance_skips_print_host_id_task_id_pk" PRIMARY KEY("print_host_id","task_id")
);
--> statement-breakpoint
ALTER TABLE "print_hosts" ADD COLUMN "maintenance_since" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "printer_maintenance_log" ADD CONSTRAINT "printer_maintenance_log_print_host_id_print_hosts_id_fk" FOREIGN KEY ("print_host_id") REFERENCES "public"."print_hosts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "printer_maintenance_log" ADD CONSTRAINT "printer_maintenance_log_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "printer_maintenance_skips" ADD CONSTRAINT "printer_maintenance_skips_print_host_id_print_hosts_id_fk" FOREIGN KEY ("print_host_id") REFERENCES "public"."print_hosts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "printer_maintenance_log_task_idx" ON "printer_maintenance_log" USING btree ("print_host_id","task_id","done_at");