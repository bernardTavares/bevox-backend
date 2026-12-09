ALTER TABLE "execution_traces" ADD COLUMN "cost_usd_micros" integer;--> statement-breakpoint
ALTER TABLE "execution_traces" DROP COLUMN "cost_usd_cents";