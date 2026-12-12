ALTER TABLE "faq_items" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "faq_items" ADD CONSTRAINT "faq_items_revision_check" CHECK ("faq_items"."revision" >= 1);