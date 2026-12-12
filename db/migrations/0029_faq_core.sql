CREATE TABLE "faq_item_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"item_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"state" text NOT NULL,
	"question" text NOT NULL,
	"question_key" text NOT NULL,
	"answer" text,
	"category" text,
	"keywords" text[] DEFAULT '{}'::text[] NOT NULL,
	"sensitive" boolean DEFAULT false NOT NULL,
	"created_by_type" text NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"submitted_by_type" text,
	"submitted_by_id" uuid,
	"published_at" timestamp with time zone,
	"published_by_type" text,
	"published_by_id" uuid,
	CONSTRAINT "faq_item_versions_state_check" CHECK ("faq_item_versions"."state" IN ('draft','in_review','published','superseded','discarded')),
	CONSTRAINT "faq_item_versions_question_check" CHECK (char_length("faq_item_versions"."question") BETWEEN 1 AND 500),
	CONSTRAINT "faq_item_versions_answer_check" CHECK ("faq_item_versions"."answer" IS NULL OR char_length("faq_item_versions"."answer") BETWEEN 1 AND 4000),
	CONSTRAINT "faq_item_versions_category_check" CHECK ("faq_item_versions"."category" IS NULL OR char_length("faq_item_versions"."category") BETWEEN 1 AND 80),
	CONSTRAINT "faq_item_versions_created_by_type_check" CHECK ("faq_item_versions"."created_by_type" IN ('user','partner','partner_person','staff','system')),
	CONSTRAINT "faq_item_versions_submitted_by_type_check" CHECK ("faq_item_versions"."submitted_by_type" IS NULL OR "faq_item_versions"."submitted_by_type" IN ('user','partner','partner_person','staff','system')),
	CONSTRAINT "faq_item_versions_published_by_type_check" CHECK ("faq_item_versions"."published_by_type" IS NULL OR "faq_item_versions"."published_by_type" IN ('user','partner','partner_person','staff','system'))
);
--> statement-breakpoint
CREATE TABLE "faq_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"source" text NOT NULL,
	"archived_at" timestamp with time zone,
	"archived_by_type" text,
	"archived_by_id" uuid,
	"created_by_type" text NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "faq_items_source_check" CHECK ("faq_items"."source" IN ('form','import','usage','preset')),
	CONSTRAINT "faq_items_created_by_type_check" CHECK ("faq_items"."created_by_type" IN ('user','partner','partner_person','staff','system')),
	CONSTRAINT "faq_items_archived_by_type_check" CHECK ("faq_items"."archived_by_type" IS NULL OR "faq_items"."archived_by_type" IN ('user','partner','partner_person','staff','system'))
);
--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD CONSTRAINT "faq_item_versions_item_id_faq_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."faq_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_item_versions" ADD CONSTRAINT "faq_item_versions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_items" ADD CONSTRAINT "faq_items_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "faq_item_versions_item_number_uniq" ON "faq_item_versions" USING btree ("item_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "faq_item_versions_one_published_uniq" ON "faq_item_versions" USING btree ("item_id") WHERE state = 'published';--> statement-breakpoint
CREATE UNIQUE INDEX "faq_item_versions_one_pending_uniq" ON "faq_item_versions" USING btree ("item_id") WHERE state IN ('draft','in_review');--> statement-breakpoint
CREATE INDEX "faq_item_versions_org_state_idx" ON "faq_item_versions" USING btree ("organization_id","state");--> statement-breakpoint
CREATE INDEX "faq_item_versions_org_question_key_idx" ON "faq_item_versions" USING btree ("organization_id","question_key");--> statement-breakpoint
CREATE INDEX "faq_item_versions_question_trgm_idx" ON "faq_item_versions" USING gin ("question" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "faq_items_org_archived_idx" ON "faq_items" USING btree ("organization_id","archived_at");