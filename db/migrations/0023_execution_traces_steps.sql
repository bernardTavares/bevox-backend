ALTER TABLE "execution_traces" ADD COLUMN "step_index" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_traces" ADD COLUMN "attempt_number" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_traces" ADD COLUMN "content" text;--> statement-breakpoint
ALTER TABLE "execution_traces" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "execution_traces" ADD COLUMN "prompt_tokens" integer;--> statement-breakpoint
ALTER TABLE "execution_traces" ADD COLUMN "completion_tokens" integer;--> statement-breakpoint
ALTER TABLE "execution_traces" ADD COLUMN "cost_usd_cents" integer;--> statement-breakpoint
ALTER TABLE "execution_traces" ADD COLUMN "is_error" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "execution_traces" ADD COLUMN "step_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "executions" ADD COLUMN "rejected_trace_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "execution_traces_step_uniq" ON "execution_traces" USING btree ("execution_id","attempt_number","step_index") WHERE step_at IS NOT NULL;