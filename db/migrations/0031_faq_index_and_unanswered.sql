CREATE TABLE "faq_unanswered" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"execution_id" uuid NOT NULL,
	"conversation_id" uuid,
	"mode" text NOT NULL,
	"query_text" text,
	"best_score" double precision,
	"status" text DEFAULT 'waiting' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"text_erased_at" timestamp with time zone,
	CONSTRAINT "faq_unanswered_mode_check" CHECK ("faq_unanswered"."mode" IN ('auto','tool')),
	CONSTRAINT "faq_unanswered_query_text_check" CHECK ("faq_unanswered"."query_text" IS NULL OR char_length("faq_unanswered"."query_text") <= 1000),
	CONSTRAINT "faq_unanswered_status_check" CHECK ("faq_unanswered"."status" IN ('waiting','expired')),
	CONSTRAINT "faq_unanswered_waiting_text_check" CHECK ("faq_unanswered"."status" <> 'waiting' OR "faq_unanswered"."query_text" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "index_state" text DEFAULT 'not_indexed' NOT NULL;--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "index_request_id" uuid;--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "index_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "index_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "index_error" text;--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "indexed_version_id" uuid;--> statement-breakpoint
ALTER TABLE "faq_items" ADD COLUMN "indexed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD CONSTRAINT "faq_unanswered_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_unanswered" ADD CONSTRAINT "faq_unanswered_execution_id_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "faq_unanswered_org_status_idx" ON "faq_unanswered" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "faq_unanswered_status_created_idx" ON "faq_unanswered" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "faq_unanswered_execution_idx" ON "faq_unanswered" USING btree ("execution_id");--> statement-breakpoint
CREATE INDEX "faq_items_index_state_requested_idx" ON "faq_items" USING btree ("index_state","index_requested_at");--> statement-breakpoint
ALTER TABLE "faq_items" ADD CONSTRAINT "faq_items_index_state_check" CHECK ("faq_items"."index_state" IN ('not_indexed','pending','indexed','failed'));--> statement-breakpoint
ALTER TABLE "faq_items" ADD CONSTRAINT "faq_items_index_attempts_check" CHECK ("faq_items"."index_attempts" >= 0);