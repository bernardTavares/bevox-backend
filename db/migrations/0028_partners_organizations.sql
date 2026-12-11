ALTER TYPE "public"."audit_actor_type" ADD VALUE 'partner';--> statement-breakpoint
CREATE TABLE "partner_changes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"partner_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_staff_id" uuid,
	"reason" text,
	"before_json" jsonb,
	"after_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "partner_changes_action_check" CHECK ("partner_changes"."action" IN ('created','renamed','limit_changed','disabled','enabled','key_issued','key_revoked','origin_added','origin_removed','organization_linked','organization_unlinked')),
	CONSTRAINT "partner_changes_actor_type_check" CHECK ("partner_changes"."actor_type" IN ('staff','cli'))
);
--> statement-breakpoint
ALTER TABLE "partners" ADD COLUMN "max_organizations" integer DEFAULT 50 NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "external_id" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "status_changed_by" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "status_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "status_reason" text;--> statement-breakpoint
ALTER TABLE "partner_changes" ADD CONSTRAINT "partner_changes_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_changes" ADD CONSTRAINT "partner_changes_actor_staff_id_staff_accounts_id_fk" FOREIGN KEY ("actor_staff_id") REFERENCES "public"."staff_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "partner_changes_partner_created_idx" ON "partner_changes" USING btree ("partner_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "organizations_partner_external_uniq" ON "organizations" USING btree ("partner_id","external_id") WHERE partner_id IS NOT NULL AND external_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "partners" ADD CONSTRAINT "partners_max_organizations_check" CHECK ("partners"."max_organizations" >= 0);--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_status_changed_by_check" CHECK ("organizations"."status_changed_by" IN ('staff','partner'));