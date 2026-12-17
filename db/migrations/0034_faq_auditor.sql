CREATE TABLE "faq_audit_findings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"run_id" uuid,
	"message_id" uuid,
	"type" text NOT NULL,
	"severity" text NOT NULL,
	"explanation" text NOT NULL,
	"item_ids" uuid[] NOT NULL,
	"version_ids" uuid[] NOT NULL,
	"items_key" text NOT NULL,
	"fix_kind" text,
	"fix_item_id" uuid,
	"fix_archive_item_ids" uuid[],
	"fix_question" text,
	"fix_answer" text,
	"state" text DEFAULT 'open' NOT NULL,
	"state_changed_at" timestamp with time zone,
	"state_changed_by_type" text,
	"state_changed_by_id" uuid,
	"applied_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "faq_audit_findings_origin_check" CHECK ("faq_audit_findings"."origin" IN ('report','chat')),
	CONSTRAINT "faq_audit_findings_type_check" CHECK ("faq_audit_findings"."type" IN ('contradiction','overlap','ambiguity')),
	CONSTRAINT "faq_audit_findings_severity_check" CHECK ("faq_audit_findings"."severity" IN ('high','medium','low')),
	CONSTRAINT "faq_audit_findings_explanation_check" CHECK (char_length("faq_audit_findings"."explanation") BETWEEN 1 AND 500),
	CONSTRAINT "faq_audit_findings_item_ids_check" CHECK (cardinality("faq_audit_findings"."item_ids") BETWEEN 2 AND 6),
	CONSTRAINT "faq_audit_findings_version_ids_check" CHECK (cardinality("faq_audit_findings"."version_ids") = cardinality("faq_audit_findings"."item_ids")),
	CONSTRAINT "faq_audit_findings_fix_kind_check" CHECK ("faq_audit_findings"."fix_kind" IS NULL OR "faq_audit_findings"."fix_kind" IN ('rewrite','merge')),
	CONSTRAINT "faq_audit_findings_no_fix_check" CHECK ("faq_audit_findings"."fix_kind" IS NOT NULL OR ("faq_audit_findings"."fix_item_id" IS NULL AND "faq_audit_findings"."fix_archive_item_ids" IS NULL AND "faq_audit_findings"."fix_question" IS NULL AND "faq_audit_findings"."fix_answer" IS NULL)),
	CONSTRAINT "faq_audit_findings_fix_text_check" CHECK ("faq_audit_findings"."fix_kind" IS NULL OR ("faq_audit_findings"."fix_item_id" IS NOT NULL AND "faq_audit_findings"."fix_question" IS NOT NULL AND "faq_audit_findings"."fix_answer" IS NOT NULL)),
	CONSTRAINT "faq_audit_findings_fix_question_check" CHECK ("faq_audit_findings"."fix_question" IS NULL OR char_length("faq_audit_findings"."fix_question") BETWEEN 1 AND 500),
	CONSTRAINT "faq_audit_findings_fix_answer_check" CHECK ("faq_audit_findings"."fix_answer" IS NULL OR char_length("faq_audit_findings"."fix_answer") BETWEEN 1 AND 4000),
	CONSTRAINT "faq_audit_findings_fix_merge_archive_check" CHECK (("faq_audit_findings"."fix_archive_item_ids" IS NOT NULL) = ("faq_audit_findings"."fix_kind" IS NOT NULL AND "faq_audit_findings"."fix_kind" = 'merge')),
	CONSTRAINT "faq_audit_findings_fix_archive_item_ids_check" CHECK ("faq_audit_findings"."fix_archive_item_ids" IS NULL OR cardinality("faq_audit_findings"."fix_archive_item_ids") >= 1),
	CONSTRAINT "faq_audit_findings_state_check" CHECK ("faq_audit_findings"."state" IN ('open','ignored','applied','outdated')),
	CONSTRAINT "faq_audit_findings_state_changed_by_type_check" CHECK ("faq_audit_findings"."state_changed_by_type" IS NULL OR "faq_audit_findings"."state_changed_by_type" IN ('user','partner','partner_person','staff','system'))
);
--> statement-breakpoint
CREATE TABLE "faq_audit_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"role" text NOT NULL,
	"text" text NOT NULL,
	"request_id" uuid NOT NULL,
	"author_type" text,
	"author_id" uuid,
	"item_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"finding_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "faq_audit_messages_role_check" CHECK ("faq_audit_messages"."role" IN ('user','assistant')),
	CONSTRAINT "faq_audit_messages_text_check" CHECK (char_length("faq_audit_messages"."text") BETWEEN 1 AND 2000),
	CONSTRAINT "faq_audit_messages_author_type_check" CHECK ("faq_audit_messages"."author_type" IS NULL OR "faq_audit_messages"."author_type" IN ('user','partner','partner_person','staff','system')),
	CONSTRAINT "faq_audit_messages_author_role_check" CHECK (("faq_audit_messages"."role" <> 'user' OR "faq_audit_messages"."author_type" IS NOT NULL) AND ("faq_audit_messages"."role" <> 'assistant' OR ("faq_audit_messages"."author_type" IS NULL AND "faq_audit_messages"."author_id" IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "faq_audit_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"published_count" integer NOT NULL,
	"in_review_count" integer NOT NULL,
	"in_review_left_out" integer NOT NULL,
	"audited" integer,
	"skipped" integer,
	"groups" integer,
	"groups_left_out" integer,
	"findings_left_out" integer,
	"findings_new" integer,
	"findings_known" integer,
	"findings_stale" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "faq_audit_runs_published_count_check" CHECK ("faq_audit_runs"."published_count" >= 0),
	CONSTRAINT "faq_audit_runs_in_review_count_check" CHECK ("faq_audit_runs"."in_review_count" >= 0),
	CONSTRAINT "faq_audit_runs_in_review_left_out_check" CHECK ("faq_audit_runs"."in_review_left_out" >= 0),
	CONSTRAINT "faq_audit_runs_audited_check" CHECK ("faq_audit_runs"."audited" IS NULL OR "faq_audit_runs"."audited" >= 0),
	CONSTRAINT "faq_audit_runs_skipped_check" CHECK ("faq_audit_runs"."skipped" IS NULL OR "faq_audit_runs"."skipped" >= 0),
	CONSTRAINT "faq_audit_runs_groups_check" CHECK ("faq_audit_runs"."groups" IS NULL OR "faq_audit_runs"."groups" >= 0),
	CONSTRAINT "faq_audit_runs_groups_left_out_check" CHECK ("faq_audit_runs"."groups_left_out" IS NULL OR "faq_audit_runs"."groups_left_out" >= 0),
	CONSTRAINT "faq_audit_runs_findings_left_out_check" CHECK ("faq_audit_runs"."findings_left_out" IS NULL OR "faq_audit_runs"."findings_left_out" >= 0),
	CONSTRAINT "faq_audit_runs_findings_new_check" CHECK ("faq_audit_runs"."findings_new" IS NULL OR "faq_audit_runs"."findings_new" >= 0),
	CONSTRAINT "faq_audit_runs_findings_known_check" CHECK ("faq_audit_runs"."findings_known" IS NULL OR "faq_audit_runs"."findings_known" >= 0),
	CONSTRAINT "faq_audit_runs_findings_stale_check" CHECK ("faq_audit_runs"."findings_stale" IS NULL OR "faq_audit_runs"."findings_stale" >= 0)
);
--> statement-breakpoint
ALTER TABLE "faq_ai_requests" DROP CONSTRAINT "faq_ai_requests_kind_check";--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD COLUMN "audit_finding_id" uuid;--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD COLUMN "merge_archive_item_ids" uuid[];--> statement-breakpoint
ALTER TABLE "faq_audit_findings" ADD CONSTRAINT "faq_audit_findings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_audit_messages" ADD CONSTRAINT "faq_audit_messages_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_audit_messages" ADD CONSTRAINT "faq_audit_messages_request_id_faq_ai_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."faq_ai_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_audit_runs" ADD CONSTRAINT "faq_audit_runs_id_faq_ai_requests_id_fk" FOREIGN KEY ("id") REFERENCES "public"."faq_ai_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_audit_runs" ADD CONSTRAINT "faq_audit_runs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "faq_audit_findings_org_state_created_idx" ON "faq_audit_findings" USING btree ("organization_id","state","created_at");--> statement-breakpoint
CREATE INDEX "faq_audit_findings_item_ids_idx" ON "faq_audit_findings" USING gin ("item_ids");--> statement-breakpoint
CREATE UNIQUE INDEX "faq_audit_findings_one_open_uniq" ON "faq_audit_findings" USING btree ("organization_id","type","items_key") WHERE state = 'open';--> statement-breakpoint
CREATE INDEX "faq_audit_messages_org_created_idx" ON "faq_audit_messages" USING btree ("organization_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "faq_audit_messages_request_role_uniq" ON "faq_audit_messages" USING btree ("request_id","role");--> statement-breakpoint
CREATE INDEX "faq_audit_runs_org_created_idx" ON "faq_audit_runs" USING btree ("organization_id","created_at");--> statement-breakpoint
ALTER TABLE "faq_ai_requests" ADD CONSTRAINT "faq_ai_requests_kind_check" CHECK ("faq_ai_requests"."kind" IN ('suggest_answer','validate','triage','generate_questions','evaluation','audit','audit_chat'));--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD CONSTRAINT "faq_item_versions_merge_archive_item_ids_check" CHECK ("faq_item_versions"."merge_archive_item_ids" IS NULL OR cardinality("faq_item_versions"."merge_archive_item_ids") >= 1);