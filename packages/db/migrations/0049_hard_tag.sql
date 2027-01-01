CREATE TYPE "public"."project_status" AS ENUM('active', 'on_hold', 'done');--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"notes" text,
	"status" "project_status" DEFAULT 'active' NOT NULL,
	"due_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_filaments" (
	"project_id" uuid NOT NULL,
	"filament_id" uuid NOT NULL,
	"planned_g" numeric(10, 2),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_filaments_project_id_filament_id_pk" PRIMARY KEY("project_id","filament_id")
);
--> statement-breakpoint
CREATE TABLE "project_models" (
	"project_id" uuid NOT NULL,
	"model_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_models_project_id_model_id_pk" PRIMARY KEY("project_id","model_id")
);
--> statement-breakpoint
ALTER TABLE "print_runs" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "project_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_filaments" ADD CONSTRAINT "project_filaments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_filaments" ADD CONSTRAINT "project_filaments_filament_id_filaments_id_fk" FOREIGN KEY ("filament_id") REFERENCES "public"."filaments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_models" ADD CONSTRAINT "project_models_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_models" ADD CONSTRAINT "project_models_model_id_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "projects_status_idx" ON "projects" USING btree ("status","due_at");--> statement-breakpoint
CREATE INDEX "project_filaments_filament_idx" ON "project_filaments" USING btree ("filament_id");--> statement-breakpoint
CREATE INDEX "project_models_model_idx" ON "project_models" USING btree ("model_id");--> statement-breakpoint
ALTER TABLE "print_runs" ADD CONSTRAINT "print_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_requests" ADD CONSTRAINT "print_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "print_runs_project_idx" ON "print_runs" USING btree ("project_id") WHERE "print_runs"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "print_requests_project_idx" ON "print_requests" USING btree ("project_id") WHERE "print_requests"."project_id" IS NOT NULL;