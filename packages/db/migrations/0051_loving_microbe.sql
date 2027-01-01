CREATE TABLE "agent_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"active_at" timestamp with time zone,
	"request" text,
	"response" text,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "printbench_agents" (
	"slot" text PRIMARY KEY NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"version" text,
	"pairing_hash" text,
	"expires_at" timestamp with time zone NOT NULL,
	"token_hash" text,
	"last_seen" timestamp with time zone,
	CONSTRAINT "printbench_agents_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "blink_connection" ADD COLUMN "agent_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_agent_id_printbench_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."printbench_agents"("id") ON DELETE cascade ON UPDATE no action;