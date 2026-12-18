DROP INDEX "professionals_membership_idx";--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "professionals_membership_uniq" ON "professionals" USING btree ("membership_id") WHERE membership_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_revision_check" CHECK ("memberships"."revision" >= 1);