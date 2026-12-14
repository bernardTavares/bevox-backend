CREATE TABLE "faq_ai_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"requested_by_type" text NOT NULL,
	"requested_by_id" uuid,
	"item_id" uuid,
	"version_id" uuid,
	"version_updated_at" timestamp with time zone,
	"unanswered_id" uuid,
	"result_json" jsonb,
	"error_code" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"cost_usd_micros" bigint,
	"model" text,
	"deadline_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "faq_ai_requests_kind_check" CHECK ("faq_ai_requests"."kind" IN ('suggest_answer','validate','triage')),
	CONSTRAINT "faq_ai_requests_state_check" CHECK ("faq_ai_requests"."state" IN ('queued','done','failed')),
	CONSTRAINT "faq_ai_requests_requested_by_type_check" CHECK ("faq_ai_requests"."requested_by_type" IN ('user','partner','partner_person','staff','system')),
	CONSTRAINT "faq_ai_requests_done_result_check" CHECK ("faq_ai_requests"."state" <> 'done' OR "faq_ai_requests"."result_json" IS NOT NULL),
	CONSTRAINT "faq_ai_requests_failed_error_check" CHECK ("faq_ai_requests"."state" <> 'failed' OR "faq_ai_requests"."error_code" IS NOT NULL),
	CONSTRAINT "faq_ai_requests_queued_open_check" CHECK ("faq_ai_requests"."state" <> 'queued' OR "faq_ai_requests"."finished_at" IS NULL)
);
--> statement-breakpoint
ALTER TABLE "faq_unanswered" DROP CONSTRAINT "faq_unanswered_status_check";--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD COLUMN "validation_state" text;--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD COLUMN "validation_json" jsonb;--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD COLUMN "validated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD COLUMN "validation_request_id" uuid;--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "asked_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "last_asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD COLUMN "item_id" uuid;--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD COLUMN "triage_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD COLUMN "discard_reason" text;--> statement-breakpoint
ALTER TABLE "faq_ai_requests" ADD CONSTRAINT "faq_ai_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_ai_requests" ADD CONSTRAINT "faq_ai_requests_item_id_faq_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."faq_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_ai_requests" ADD CONSTRAINT "faq_ai_requests_version_id_faq_item_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."faq_item_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_ai_requests" ADD CONSTRAINT "faq_ai_requests_unanswered_id_faq_unanswered_id_fk" FOREIGN KEY ("unanswered_id") REFERENCES "public"."faq_unanswered"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "faq_ai_requests_org_kind_created_idx" ON "faq_ai_requests" USING btree ("organization_id","kind","created_at");--> statement-breakpoint
CREATE INDEX "faq_ai_requests_org_kind_state_idx" ON "faq_ai_requests" USING btree ("organization_id","kind","state");--> statement-breakpoint
CREATE INDEX "faq_ai_requests_queued_deadline_idx" ON "faq_ai_requests" USING btree ("deadline_at") WHERE state = 'queued';--> statement-breakpoint
CREATE INDEX "faq_ai_requests_item_idx" ON "faq_ai_requests" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "faq_ai_requests_version_idx" ON "faq_ai_requests" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "faq_ai_requests_unanswered_idx" ON "faq_ai_requests" USING btree ("unanswered_id");--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD CONSTRAINT "faq_unanswered_item_id_faq_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."faq_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "faq_unanswered_item_idx" ON "faq_unanswered" USING btree ("item_id");--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD CONSTRAINT "faq_item_versions_validation_state_check" CHECK ("faq_item_versions"."validation_state" IS NULL OR "faq_item_versions"."validation_state" IN ('consistent','findings'));--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD CONSTRAINT "faq_item_versions_validation_date_check" CHECK (("faq_item_versions"."validation_state" IS NULL) = ("faq_item_versions"."validated_at" IS NULL));--> statement-breakpoint
ALTER TABLE "faq_items" ADD CONSTRAINT "faq_items_asked_count_check" CHECK ("faq_items"."asked_count" >= 0);--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD CONSTRAINT "faq_unanswered_text_only_waiting_check" CHECK ("faq_unanswered"."status" = 'waiting' OR "faq_unanswered"."query_text" IS NULL);--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD CONSTRAINT "faq_unanswered_triage_attempts_check" CHECK ("faq_unanswered"."triage_attempts" >= 0);--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD CONSTRAINT "faq_unanswered_status_check" CHECK ("faq_unanswered"."status" IN ('waiting','matched','created','discarded','expired'));