ALTER TABLE "agent_jobs" ADD COLUMN "active_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "printbench_agents" ADD COLUMN "version" text;