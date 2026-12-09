CREATE TABLE "alert_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rule_id" uuid NOT NULL,
	"alert_event_id" uuid,
	"kind" text NOT NULL,
	"channel" text NOT NULL,
	"attempt" integer NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"actor_staff_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_deliveries_kind_check" CHECK ("alert_deliveries"."kind" IN ('fired','resolved','test')),
	CONSTRAINT "alert_deliveries_channel_check" CHECK ("alert_deliveries"."channel" IN ('telegram','webhook')),
	CONSTRAINT "alert_deliveries_status_check" CHECK ("alert_deliveries"."status" IN ('sent','failed','suppressed','not_configured'))
);
--> statement-breakpoint
CREATE TABLE "alert_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rule_id" uuid NOT NULL,
	"scope_key" text NOT NULL,
	"organization_id" uuid,
	"status" text NOT NULL,
	"breach_count" integer NOT NULL,
	"value" double precision NOT NULL,
	"threshold" integer NOT NULL,
	"window_minutes" integer,
	"total_executions" integer,
	"error_executions" integer,
	"stuck_windows" integer,
	"resolved_value" double precision,
	"resolution" text,
	"first_seen_at" timestamp with time zone NOT NULL,
	"opened_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_events_status_check" CHECK ("alert_events"."status" IN ('pending','open','resolved'))
);
--> statement-breakpoint
CREATE TABLE "alert_rule_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rule_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_staff_id" text NOT NULL,
	"reason" text NOT NULL,
	"before_json" jsonb,
	"after_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_rule_changes_action_check" CHECK ("alert_rule_changes"."action" IN ('updated','test_sent'))
);
--> statement-breakpoint
CREATE TABLE "alert_rules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"threshold" integer NOT NULL,
	"window_minutes" integer,
	"min_sample" integer,
	"channels" text[] DEFAULT ARRAY['telegram','webhook']::text[] NOT NULL,
	"min_interval_minutes" integer DEFAULT 15 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_rules_kind_check" CHECK ("alert_rules"."kind" IN ('dead_letter_spike','error_rate','harness_down','stuck_window'))
);
--> statement-breakpoint
ALTER TABLE "alert_deliveries" ADD CONSTRAINT "alert_deliveries_rule_id_alert_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."alert_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_deliveries" ADD CONSTRAINT "alert_deliveries_alert_event_id_alert_events_id_fk" FOREIGN KEY ("alert_event_id") REFERENCES "public"."alert_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_events" ADD CONSTRAINT "alert_events_rule_id_alert_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."alert_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_events" ADD CONSTRAINT "alert_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_rule_changes" ADD CONSTRAINT "alert_rule_changes_rule_id_alert_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."alert_rules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alert_deliveries_event_created_idx" ON "alert_deliveries" USING btree ("alert_event_id","created_at");--> statement-breakpoint
CREATE INDEX "alert_deliveries_rule_created_idx" ON "alert_deliveries" USING btree ("rule_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "alert_events_active_uniq" ON "alert_events" USING btree ("rule_id","scope_key") WHERE status IN ('pending','open');--> statement-breakpoint
CREATE INDEX "alert_events_status_opened_idx" ON "alert_events" USING btree ("status","opened_at");--> statement-breakpoint
CREATE INDEX "alert_events_rule_idx" ON "alert_events" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "alert_events_organization_idx" ON "alert_events" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "alert_rule_changes_rule_created_idx" ON "alert_rule_changes" USING btree ("rule_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "alert_rules_kind_uniq" ON "alert_rules" USING btree ("kind");