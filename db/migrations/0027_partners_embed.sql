CREATE TABLE "embed_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"partner_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"person_id" uuid NOT NULL,
	"modules" text[] NOT NULL,
	"delivery" text DEFAULT 'frame' NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_at" timestamp with time zone,
	"redeemed_origin" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embed_grants_delivery_check" CHECK ("embed_grants"."delivery" IN ('frame','direct'))
);
--> statement-breakpoint
CREATE TABLE "partner_people" (
	"id" uuid PRIMARY KEY NOT NULL,
	"partner_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"role" "user_role" NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "partner_credentials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"partner_id" uuid NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "partner_origins" (
	"id" uuid PRIMARY KEY NOT NULL,
	"partner_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "partners" (
	"id" uuid PRIMARY KEY NOT NULL,
	"public_id" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "partners_status_check" CHECK ("partners"."status" IN ('active','disabled'))
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "partner_id" uuid;--> statement-breakpoint
ALTER TABLE "embed_grants" ADD CONSTRAINT "embed_grants_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "embed_grants" ADD CONSTRAINT "embed_grants_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "embed_grants" ADD CONSTRAINT "embed_grants_person_id_partner_people_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."partner_people"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_people" ADD CONSTRAINT "partner_people_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_people" ADD CONSTRAINT "partner_people_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_credentials" ADD CONSTRAINT "partner_credentials_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "partner_origins" ADD CONSTRAINT "partner_origins_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "embed_grants_code_hash_uniq" ON "embed_grants" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "embed_grants_partner_idx" ON "embed_grants" USING btree ("partner_id");--> statement-breakpoint
CREATE INDEX "embed_grants_organization_idx" ON "embed_grants" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "embed_grants_person_idx" ON "embed_grants" USING btree ("person_id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_people_partner_org_external_uniq" ON "partner_people" USING btree ("partner_id","organization_id","external_id");--> statement-breakpoint
CREATE INDEX "partner_people_organization_idx" ON "partner_people" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_credentials_key_prefix_uniq" ON "partner_credentials" USING btree ("key_prefix");--> statement-breakpoint
CREATE INDEX "partner_credentials_partner_idx" ON "partner_credentials" USING btree ("partner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "partner_origins_partner_origin_uniq" ON "partner_origins" USING btree ("partner_id","origin");--> statement-breakpoint
CREATE UNIQUE INDEX "partners_public_id_uniq" ON "partners" USING btree ("public_id");--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_partner_id_partners_id_fk" FOREIGN KEY ("partner_id") REFERENCES "public"."partners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "organizations_partner_idx" ON "organizations" USING btree ("partner_id");