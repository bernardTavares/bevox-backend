ALTER TABLE "professionals" DROP CONSTRAINT "professionals_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "partner_people" ALTER COLUMN "membership_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "professionals" DROP COLUMN "user_id";