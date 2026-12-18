CREATE TABLE "membership_invitations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"membership_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"clerk_invitation_id" text,
	"status" text NOT NULL,
	"error_code" text,
	"invited_by_type" text NOT NULL,
	"invited_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_invitations_status_check" CHECK ("membership_invitations"."status" IN ('sent','not_sent','revoked','accepted','failed')),
	CONSTRAINT "membership_invitations_error_code_check" CHECK ("membership_invitations"."error_code" IS NULL OR char_length("membership_invitations"."error_code") BETWEEN 1 AND 40),
	CONSTRAINT "membership_invitations_invited_by_type_check" CHECK ("membership_invitations"."invited_by_type" IN ('user','partner','partner_person','staff','system'))
);
--> statement-breakpoint
ALTER TABLE "membership_invitations" ADD CONSTRAINT "membership_invitations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "membership_invitations_membership_idx" ON "membership_invitations" USING btree ("membership_id","created_at");--> statement-breakpoint
CREATE INDEX "membership_invitations_org_idx" ON "membership_invitations" USING btree ("organization_id");