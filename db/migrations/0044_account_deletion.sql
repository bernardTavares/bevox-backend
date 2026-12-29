ALTER TABLE "organizations" DROP CONSTRAINT "organizations_status_changed_by_check";--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "deletion_origin" text;--> statement-breakpoint
ALTER TABLE "people" ADD COLUMN "provider_deleted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "people_deleted_idx" ON "people" USING btree ("deleted_at") WHERE deleted_at IS NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_status_changed_by_check" CHECK ("organizations"."status_changed_by" IN ('staff','partner','user','system'));--> statement-breakpoint
ALTER TABLE "people" ADD CONSTRAINT "people_deletion_origin_check" CHECK ("people"."deletion_origin" IS NULL OR "people"."deletion_origin" IN ('self','provider','operator'));