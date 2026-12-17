CREATE TABLE "faq_starter_set_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"set_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_staff_id" text NOT NULL,
	"reason" text NOT NULL,
	"before_json" jsonb,
	"after_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "faq_starter_set_changes_action_check" CHECK ("faq_starter_set_changes"."action" IN ('created','updated')),
	CONSTRAINT "faq_starter_set_changes_before_check" CHECK (("faq_starter_set_changes"."action" = 'created') = ("faq_starter_set_changes"."before_json" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "faq_starter_set_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"set_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"question" text NOT NULL,
	"question_key" text NOT NULL,
	"answer" text,
	"category" text,
	"keywords" text[] DEFAULT '{}'::text[] NOT NULL,
	"sensitive" boolean DEFAULT false NOT NULL,
	CONSTRAINT "faq_starter_set_items_position_check" CHECK ("faq_starter_set_items"."position" >= 1),
	CONSTRAINT "faq_starter_set_items_question_check" CHECK (char_length("faq_starter_set_items"."question") BETWEEN 1 AND 500),
	CONSTRAINT "faq_starter_set_items_answer_check" CHECK ("faq_starter_set_items"."answer" IS NULL OR char_length("faq_starter_set_items"."answer") BETWEEN 1 AND 4000),
	CONSTRAINT "faq_starter_set_items_category_check" CHECK ("faq_starter_set_items"."category" IS NULL OR char_length("faq_starter_set_items"."category") BETWEEN 1 AND 80),
	CONSTRAINT "faq_starter_set_items_keywords_check" CHECK (cardinality("faq_starter_set_items"."keywords") <= 20)
);
--> statement-breakpoint
CREATE TABLE "faq_starter_sets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"niche" text NOT NULL,
	"language" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by_staff_id" text NOT NULL,
	"updated_by_staff_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "faq_starter_sets_name_check" CHECK (char_length("faq_starter_sets"."name") BETWEEN 1 AND 120),
	CONSTRAINT "faq_starter_sets_niche_check" CHECK (char_length("faq_starter_sets"."niche") BETWEEN 1 AND 120),
	CONSTRAINT "faq_starter_sets_description_check" CHECK (char_length("faq_starter_sets"."description") <= 1000),
	CONSTRAINT "faq_starter_sets_revision_check" CHECK ("faq_starter_sets"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "faq_starter_set_changes" ADD CONSTRAINT "faq_starter_set_changes_set_id_faq_starter_sets_id_fk" FOREIGN KEY ("set_id") REFERENCES "public"."faq_starter_sets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_starter_set_items" ADD CONSTRAINT "faq_starter_set_items_set_id_faq_starter_sets_id_fk" FOREIGN KEY ("set_id") REFERENCES "public"."faq_starter_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "faq_starter_set_changes_set_created_idx" ON "faq_starter_set_changes" USING btree ("set_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "faq_starter_set_items_set_position_uniq" ON "faq_starter_set_items" USING btree ("set_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "faq_starter_set_items_set_question_key_uniq" ON "faq_starter_set_items" USING btree ("set_id","question_key");--> statement-breakpoint
CREATE INDEX "faq_starter_sets_active_name_idx" ON "faq_starter_sets" USING btree ("active","name");