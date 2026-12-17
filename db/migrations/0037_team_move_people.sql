-- Hand-written data migration (created with `drizzle-kit generate --custom`):
-- there is no schema change, only data. Migration 0036 created the team's
-- tables (people, access_profiles, memberships) empty. This seeds the four
-- platform profiles and brings today's people into them: every `users` row
-- becomes a membership of a person, every partner's person (`partner_people`)
-- is linked to a membership, and every professional linked to a user is
-- linked to that user's membership. `users` stays as it is: nothing is deleted
-- and nothing reads the new tables yet.
--
-- Every statement is idempotent: it only adds a row that is not there yet, or
-- fills a link that is still null, so running them all a second time changes
-- nothing.
--
-- The e-mail of a row is its e-mail without surrounding spaces, compared
-- ignoring case (as `people_email_uniq`, on `lower(email)`); an empty e-mail
-- counts as none. New ids come from `gen_uuid_v7()` (migration 0000), except
-- the platform profiles' and the memberships brought from `users`.
--
-- 1. The four platform profiles. Their ids are fixed literals, so that code
--    (`src/modules/team/platform-profiles.ts`) and tests can name them; a
--    profile whose key is already there is left as it is.
INSERT INTO "access_profiles" ("id", "key", "name", "role", "modules")
VALUES
  ('01a28651-b94f-7f5c-84ca-60fcfddfad8b', 'owner', 'Dono', 'owner',
   '[{"module": "diagnostic", "hidden": []}, {"module": "faq", "hidden": []}]'::jsonb),
  ('01a28651-b950-7b9f-952b-4428731dd7e8', 'admin', 'Admin', 'admin',
   '[{"module": "diagnostic", "hidden": []}, {"module": "faq", "hidden": []}]'::jsonb),
  ('01a28651-b950-7aac-b424-72c0efb568b7', 'reception', 'Recepção', 'operator',
   '[{"module": "diagnostic", "hidden": []}, {"module": "faq", "hidden": ["faq.import", "faq.evaluation", "faq.audit", "faq.audit.chat", "faq.starter"]}]'::jsonb),
  ('01a28651-b950-7f63-82a3-d6f2ff9c3e4d', 'professional', 'Profissional', 'professional_viewer',
   '[{"module": "diagnostic", "hidden": []}]'::jsonb)
ON CONFLICT ("key") WHERE "key" IS NOT NULL DO NOTHING;
--> statement-breakpoint
-- 2a. One person per e-mail among the users that have one. Name, phone, login
--     (`clerk_user_id`) and creation time come from the earliest-created user
--     of that e-mail. Two users with the same e-mail and different logins
--     (nothing creates that today) end as one person with the earliest
--     user's login: the other login is not kept.
INSERT INTO "people" ("id", "name", "email", "phone", "clerk_user_id", "created_at")
SELECT gen_uuid_v7(), u."name", btrim(u."email"), u."phone", u."clerk_user_id", u."created_at"
  FROM (
    SELECT DISTINCT ON (lower(btrim("email"))) *
      FROM "users"
     WHERE NULLIF(btrim("email"), '') IS NOT NULL
     ORDER BY lower(btrim("email")), "created_at", "id"
  ) u
 WHERE NOT EXISTS (
   SELECT 1 FROM "people" p WHERE lower(p."email") = lower(btrim(u."email"))
 );
--> statement-breakpoint
-- 2b. One person per user without an e-mail, with that user's login.
INSERT INTO "people" ("id", "name", "phone", "clerk_user_id", "created_at")
SELECT gen_uuid_v7(), u."name", u."phone", u."clerk_user_id", u."created_at"
  FROM "users" u
 WHERE NULLIF(btrim(u."email"), '') IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM "people" p WHERE p."clerk_user_id" = u."clerk_user_id"
   );
--> statement-breakpoint
-- 3. One membership per user, with the user's id: the authorship already
--    stored (the FAQ's `*_by_id` of type `user`, `audit_events.actor_id`)
--    holds that id and needs no rewrite. A user's person is found by e-mail
--    when the user has one, otherwise by login (`clerk_user_id`, unique and
--    never null in `users`, and the person of 2b carries it). The profile is
--    the platform profile of the user's role; role, status and creation time
--    are the user's. When one person has two users in the same organization
--    (the same e-mail twice there; nothing creates that today), only the
--    earliest user becomes a membership: the other users row keeps its id
--    with no membership, so what it authored points at no membership and a
--    professional linked to it stays unlinked (step 5).
INSERT INTO "memberships"
  ("id", "person_id", "organization_id", "profile_id", "adjustments", "role", "status",
   "created_at")
SELECT DISTINCT ON (p."id", u."organization_id")
       u."id", p."id", u."organization_id", ap."id", '{}'::jsonb, u."role", u."status",
       u."created_at"
  FROM "users" u
  JOIN "people" p
    ON (NULLIF(btrim(u."email"), '') IS NOT NULL AND lower(p."email") = lower(btrim(u."email")))
    OR (NULLIF(btrim(u."email"), '') IS NULL AND p."clerk_user_id" = u."clerk_user_id")
  JOIN "access_profiles" ap
    ON ap."key" = CASE u."role"
                    WHEN 'owner' THEN 'owner'
                    WHEN 'admin' THEN 'admin'
                    WHEN 'operator' THEN 'reception'
                    WHEN 'professional_viewer' THEN 'professional'
                  END
 WHERE NOT EXISTS (SELECT 1 FROM "memberships" m WHERE m."id" = u."id")
   AND NOT EXISTS (
     SELECT 1 FROM "memberships" m
      WHERE m."person_id" = p."id" AND m."organization_id" = u."organization_id"
   )
 ORDER BY p."id", u."organization_id", u."created_at", u."id";
--> statement-breakpoint
-- 4a. Partner's people not linked yet, with an e-mail: a person per e-mail
--     that has none yet, named after the first seen row of that e-mail.
INSERT INTO "people" ("id", "name", "email", "created_at")
SELECT gen_uuid_v7(), pp."name", btrim(pp."email"), pp."first_seen_at"
  FROM (
    SELECT DISTINCT ON (lower(btrim("email"))) *
      FROM "partner_people"
     WHERE "membership_id" IS NULL
       AND NULLIF(btrim("email"), '') IS NOT NULL
     ORDER BY lower(btrim("email")), "first_seen_at", "id"
  ) pp
 WHERE NOT EXISTS (
   SELECT 1 FROM "people" p WHERE lower(p."email") = lower(btrim(pp."email"))
 );
--> statement-breakpoint
-- 4b. A membership for that person in the row's organization, when the person
--     has none there yet (a user of the same organization with the same
--     e-mail already gave one in step 3): a new id, the platform profile of
--     the row's role, that role, `active`, created when the row was first
--     seen. Two rows of one person in one organization (two partners, or two
--     external ids) give one membership, from the first seen row.
INSERT INTO "memberships"
  ("id", "person_id", "organization_id", "profile_id", "adjustments", "role", "status",
   "created_at")
SELECT DISTINCT ON (p."id", pp."organization_id")
       gen_uuid_v7(), p."id", pp."organization_id", ap."id", '{}'::jsonb, pp."role",
       'active'::"user_status", pp."first_seen_at"
  FROM "partner_people" pp
  JOIN "people" p ON lower(p."email") = lower(btrim(pp."email"))
  JOIN "access_profiles" ap
    ON ap."key" = CASE pp."role"
                    WHEN 'owner' THEN 'owner'
                    WHEN 'admin' THEN 'admin'
                    WHEN 'operator' THEN 'reception'
                    WHEN 'professional_viewer' THEN 'professional'
                  END
 WHERE pp."membership_id" IS NULL
   AND NULLIF(btrim(pp."email"), '') IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM "memberships" m
      WHERE m."person_id" = p."id" AND m."organization_id" = pp."organization_id"
   )
 ORDER BY p."id", pp."organization_id", pp."first_seen_at", pp."id";
--> statement-breakpoint
-- 4c. Each of those rows is linked to its person's membership in its
--     organization.
UPDATE "partner_people" pp
   SET "membership_id" = m."id"
  FROM "people" p
  JOIN "memberships" m ON m."person_id" = p."id"
 WHERE pp."membership_id" IS NULL
   AND NULLIF(btrim(pp."email"), '') IS NOT NULL
   AND lower(p."email") = lower(btrim(pp."email"))
   AND m."organization_id" = pp."organization_id";
--> statement-breakpoint
-- 4d. Partner's people not linked yet, without an e-mail: each row is a person
--     of its own, with a membership as in 4b, created and linked in one
--     statement (nothing else tells such a row's person apart).
WITH "pending" AS MATERIALIZED (
  SELECT pp."id" AS "partner_person_id", gen_uuid_v7() AS "person_id",
         gen_uuid_v7() AS "membership_id", pp."organization_id", pp."name", pp."role",
         pp."first_seen_at"
    FROM "partner_people" pp
   WHERE pp."membership_id" IS NULL
     AND NULLIF(btrim(pp."email"), '') IS NULL
),
"new_people" AS (
  INSERT INTO "people" ("id", "name", "created_at")
  SELECT "person_id", "name", "first_seen_at" FROM "pending"
),
"new_memberships" AS (
  INSERT INTO "memberships"
    ("id", "person_id", "organization_id", "profile_id", "adjustments", "role", "status",
     "created_at")
  SELECT pe."membership_id", pe."person_id", pe."organization_id", ap."id", '{}'::jsonb,
         pe."role", 'active'::"user_status", pe."first_seen_at"
    FROM "pending" pe
    JOIN "access_profiles" ap
      ON ap."key" = CASE pe."role"
                      WHEN 'owner' THEN 'owner'
                      WHEN 'admin' THEN 'admin'
                      WHEN 'operator' THEN 'reception'
                      WHEN 'professional_viewer' THEN 'professional'
                    END
)
UPDATE "partner_people" pp
   SET "membership_id" = pe."membership_id"
  FROM "pending" pe
 WHERE pp."id" = pe."partner_person_id";
--> statement-breakpoint
-- 5. A professional linked to a user is linked to the membership with the
--    same id, in the same organization.
UPDATE "professionals" pr
   SET "membership_id" = m."id"
  FROM "memberships" m
 WHERE pr."membership_id" IS NULL
   AND pr."user_id" IS NOT NULL
   AND m."id" = pr."user_id"
   AND m."organization_id" = pr."organization_id";
