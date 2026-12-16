CREATE TABLE "faq_evaluation_questions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"text" text NOT NULL,
	"text_key" text NOT NULL,
	"expectation" text NOT NULL,
	"item_id" uuid,
	"expected_text" text,
	"origin" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"last_run_id" uuid,
	"last_passed" boolean,
	"last_outcome" text,
	"last_evaluated_at" timestamp with time zone,
	"created_by_type" text NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "faq_evaluation_questions_text_check" CHECK (char_length("faq_evaluation_questions"."text") BETWEEN 1 AND 500),
	CONSTRAINT "faq_evaluation_questions_expectation_check" CHECK ("faq_evaluation_questions"."expectation" IN ('item','text','handoff')),
	CONSTRAINT "faq_evaluation_questions_expected_text_check" CHECK ("faq_evaluation_questions"."expected_text" IS NULL OR char_length("faq_evaluation_questions"."expected_text") BETWEEN 1 AND 4000),
	CONSTRAINT "faq_evaluation_questions_item_expectation_check" CHECK ("faq_evaluation_questions"."expectation" <> 'item' OR ("faq_evaluation_questions"."item_id" IS NOT NULL AND "faq_evaluation_questions"."expected_text" IS NULL)),
	CONSTRAINT "faq_evaluation_questions_text_expectation_check" CHECK ("faq_evaluation_questions"."expectation" <> 'text' OR "faq_evaluation_questions"."expected_text" IS NOT NULL),
	CONSTRAINT "faq_evaluation_questions_handoff_expectation_check" CHECK ("faq_evaluation_questions"."expectation" <> 'handoff' OR ("faq_evaluation_questions"."item_id" IS NULL AND "faq_evaluation_questions"."expected_text" IS NULL)),
	CONSTRAINT "faq_evaluation_questions_origin_check" CHECK ("faq_evaluation_questions"."origin" IN ('generated','usage','manual')),
	CONSTRAINT "faq_evaluation_questions_last_outcome_check" CHECK ("faq_evaluation_questions"."last_outcome" IS NULL OR "faq_evaluation_questions"."last_outcome" IN ('answered','handoff')),
	CONSTRAINT "faq_evaluation_questions_last_result_check" CHECK (("faq_evaluation_questions"."last_passed" IS NULL) = ("faq_evaluation_questions"."last_evaluated_at" IS NULL)),
	CONSTRAINT "faq_evaluation_questions_created_by_type_check" CHECK ("faq_evaluation_questions"."created_by_type" IN ('user','partner','partner_person','staff','system'))
);
--> statement-breakpoint
CREATE TABLE "faq_evaluation_results" (
	"run_id" uuid NOT NULL,
	"question_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"expect" text NOT NULL,
	"passed_before" boolean,
	"evaluated" boolean,
	"outcome" text,
	"handoff_cause" text,
	"passed" boolean,
	"judged" boolean,
	"reason" text,
	"answer" text,
	"reference_retrieved" boolean,
	"best_score" double precision,
	"retrieved_item_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	CONSTRAINT "faq_evaluation_results_run_id_question_id_pk" PRIMARY KEY("run_id","question_id"),
	CONSTRAINT "faq_evaluation_results_expect_check" CHECK ("faq_evaluation_results"."expect" IN ('answer','handoff')),
	CONSTRAINT "faq_evaluation_results_outcome_check" CHECK ("faq_evaluation_results"."outcome" IS NULL OR "faq_evaluation_results"."outcome" IN ('answered','handoff')),
	CONSTRAINT "faq_evaluation_results_handoff_cause_check" CHECK ("faq_evaluation_results"."handoff_cause" IS NULL OR "faq_evaluation_results"."handoff_cause" IN ('no_match','sensitive')),
	CONSTRAINT "faq_evaluation_results_reason_check" CHECK ("faq_evaluation_results"."reason" IS NULL OR char_length("faq_evaluation_results"."reason") <= 300),
	CONSTRAINT "faq_evaluation_results_answer_check" CHECK ("faq_evaluation_results"."answer" IS NULL OR char_length("faq_evaluation_results"."answer") <= 2000)
);
--> statement-breakpoint
CREATE TABLE "faq_evaluation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"trigger" text NOT NULL,
	"content_version" integer NOT NULL,
	"question_count" integer NOT NULL,
	"evaluated_count" integer,
	"passed_before" integer,
	"measured_before" integer,
	"passed_after" integer,
	"measured_after" integer,
	"worsened_count" integer,
	"profile" text,
	"answer_model" text,
	"judge_model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "faq_evaluation_runs_mode_check" CHECK ("faq_evaluation_runs"."mode" IN ('full','review')),
	CONSTRAINT "faq_evaluation_runs_trigger_check" CHECK ("faq_evaluation_runs"."trigger" IN ('requested','generator','submit')),
	CONSTRAINT "faq_evaluation_runs_content_version_check" CHECK ("faq_evaluation_runs"."content_version" >= 0),
	CONSTRAINT "faq_evaluation_runs_question_count_check" CHECK ("faq_evaluation_runs"."question_count" >= 0),
	CONSTRAINT "faq_evaluation_runs_evaluated_count_check" CHECK ("faq_evaluation_runs"."evaluated_count" IS NULL OR "faq_evaluation_runs"."evaluated_count" >= 0),
	CONSTRAINT "faq_evaluation_runs_passed_before_check" CHECK ("faq_evaluation_runs"."passed_before" IS NULL OR "faq_evaluation_runs"."passed_before" >= 0),
	CONSTRAINT "faq_evaluation_runs_measured_before_check" CHECK ("faq_evaluation_runs"."measured_before" IS NULL OR "faq_evaluation_runs"."measured_before" >= 0),
	CONSTRAINT "faq_evaluation_runs_passed_after_check" CHECK ("faq_evaluation_runs"."passed_after" IS NULL OR "faq_evaluation_runs"."passed_after" >= 0),
	CONSTRAINT "faq_evaluation_runs_measured_after_check" CHECK ("faq_evaluation_runs"."measured_after" IS NULL OR "faq_evaluation_runs"."measured_after" >= 0),
	CONSTRAINT "faq_evaluation_runs_worsened_count_check" CHECK ("faq_evaluation_runs"."worsened_count" IS NULL OR "faq_evaluation_runs"."worsened_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "faq_evaluation_state" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"content_version" integer DEFAULT 0 NOT NULL,
	"content_changed_at" timestamp with time zone,
	"results_content_version" integer,
	"results_run_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "faq_ai_requests" DROP CONSTRAINT "faq_ai_requests_kind_check";--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD COLUMN "evaluation_run_id" uuid;--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD COLUMN "evaluation_skip" text;--> statement-breakpoint
ALTER TABLE "faq_evaluation_questions" ADD CONSTRAINT "faq_evaluation_questions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_evaluation_questions" ADD CONSTRAINT "faq_evaluation_questions_item_id_faq_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."faq_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_evaluation_results" ADD CONSTRAINT "faq_evaluation_results_run_id_faq_evaluation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."faq_evaluation_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_evaluation_results" ADD CONSTRAINT "faq_evaluation_results_question_id_faq_evaluation_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."faq_evaluation_questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_evaluation_results" ADD CONSTRAINT "faq_evaluation_results_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_evaluation_runs" ADD CONSTRAINT "faq_evaluation_runs_id_faq_ai_requests_id_fk" FOREIGN KEY ("id") REFERENCES "public"."faq_ai_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_evaluation_runs" ADD CONSTRAINT "faq_evaluation_runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_evaluation_state" ADD CONSTRAINT "faq_evaluation_state_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "faq_evaluation_questions_org_text_key_uniq" ON "faq_evaluation_questions" USING btree ("organization_id","text_key");--> statement-breakpoint
CREATE INDEX "faq_evaluation_questions_org_active_idx" ON "faq_evaluation_questions" USING btree ("organization_id","active");--> statement-breakpoint
CREATE INDEX "faq_evaluation_questions_item_idx" ON "faq_evaluation_questions" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "faq_evaluation_results_question_idx" ON "faq_evaluation_results" USING btree ("question_id");--> statement-breakpoint
CREATE INDEX "faq_evaluation_results_org_idx" ON "faq_evaluation_results" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "faq_evaluation_runs_org_created_idx" ON "faq_evaluation_runs" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "faq_evaluation_runs_org_mode_trigger_created_idx" ON "faq_evaluation_runs" USING btree ("organization_id","mode","trigger","created_at");--> statement-breakpoint
ALTER TABLE "faq_ai_requests" ADD CONSTRAINT "faq_ai_requests_kind_check" CHECK ("faq_ai_requests"."kind" IN ('suggest_answer','validate','triage','generate_questions','evaluation'));--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD CONSTRAINT "faq_item_versions_evaluation_skip_check" CHECK ("faq_item_versions"."evaluation_skip" IS NULL OR "faq_item_versions"."evaluation_skip" IN ('limit','ai_disabled'));--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD CONSTRAINT "faq_item_versions_evaluation_run_or_skip_check" CHECK ("faq_item_versions"."evaluation_run_id" IS NULL OR "faq_item_versions"."evaluation_skip" IS NULL);