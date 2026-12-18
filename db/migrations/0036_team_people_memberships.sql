CREATE TABLE "access_profiles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid,
	"key" text,
	"name" text NOT NULL,
	"role" "user_role" NOT NULL,
	"modules" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_profiles_scope_check" CHECK (("access_profiles"."organization_id" IS NULL) = ("access_profiles"."key" IS NOT NULL)),
	CONSTRAINT "access_profiles_key_check" CHECK ("access_profiles"."key" IS NULL OR char_length("access_profiles"."key") BETWEEN 1 AND 80),
	CONSTRAINT "access_profiles_name_check" CHECK (char_length("access_profiles"."name") BETWEEN 1 AND 80),
	CONSTRAINT "access_profiles_modules_check" CHECK (jsonb_typeof("access_profiles"."modules") = 'array'),
	CONSTRAINT "access_profiles_revision_check" CHECK ("access_profiles"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"id" uuid PRIMARY KEY NOT NULL,
	"person_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"adjustments" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"role" "user_role" NOT NULL,
	"business_function" text,
	"status" "user_status" DEFAULT 'invited' NOT NULL,
	"status_changed_at" timestamp with time zone,
	"status_changed_by_type" text,
	"status_changed_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_adjustments_check" CHECK (jsonb_typeof("memberships"."adjustments") = 'object'),
	CONSTRAINT "memberships_business_function_check" CHECK ("memberships"."business_function" IS NULL OR char_length("memberships"."business_function") BETWEEN 1 AND 80),
	CONSTRAINT "memberships_status_changed_by_type_check" CHECK ("memberships"."status_changed_by_type" IS NULL OR "memberships"."status_changed_by_type" IN ('user','partner','partner_person','staff','system'))
);
--> statement-breakpoint
CREATE TABLE "people" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"phone" text,
	"clerk_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "people_name_check" CHECK (char_length("people"."name") BETWEEN 1 AND 200)
);
--> statement-breakpoint
ALTER TABLE "professionals" ADD COLUMN "membership_id" uuid;--> statement-breakpoint
ALTER TABLE "partner_people" ADD COLUMN "membership_id" uuid;--> statement-breakpoint
ALTER TABLE "access_profiles" ADD CONSTRAINT "access_profiles_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_person_id_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."people"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_profile_id_access_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."access_profiles"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "access_profiles_key_uniq" ON "access_profiles" USING btree ("key") WHERE key IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "access_profiles_org_name_uniq" ON "access_profiles" USING btree ("organization_id",lower("name")) WHERE organization_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "memberships_person_org_uniq" ON "memberships" USING btree ("person_id","organization_id");--> statement-breakpoint
CREATE INDEX "memberships_org_status_idx" ON "memberships" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "memberships_profile_idx" ON "memberships" USING btree ("profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "people_email_uniq" ON "people" USING btree (lower("email")) WHERE email IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "people_clerk_user_id_uniq" ON "people" USING btree ("clerk_user_id") WHERE clerk_user_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "professionals" ADD CONSTRAINT "professionals_membership_id_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."memberships"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_people" ADD CONSTRAINT "partner_people_membership_id_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "public"."memberships"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "professionals_membership_idx" ON "professionals" USING btree ("membership_id");--> statement-breakpoint
CREATE INDEX "partner_people_membership_idx" ON "partner_people" USING btree ("membership_id");