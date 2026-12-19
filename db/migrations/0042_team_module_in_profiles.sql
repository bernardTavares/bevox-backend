-- Hand-written data migration (created with `drizzle-kit generate --custom`):
-- there is no schema change, only data. The module catalog
-- (`src/shared/module-catalog.ts`) gained the module `team`, whose minimum
-- role is `admin`, and the platform profiles `owner` and `admin`
-- (`src/modules/team/platform-profiles.ts`) gained it, with nothing hidden.
-- Migration 0037 wrote those two profiles without it; this gives it to them.
-- `reception` and `professional` do not get it.
--
-- The two profiles are named by their fixed ids (the same in 0037 and in the
-- code). `team` is appended at the end of their modules, after `diagnostic`
-- and `faq`, so the stored list is the code's, and their `revision` goes up
-- by one, as on every write to a profile.
--
-- Idempotent: a profile that already has the module `team` is left as it is,
-- so running this a second time changes nothing.
--
-- Memberships need nothing. Their stored `role` is their effective role, and
-- a module never changes a role: a membership of the profile `owner` or
-- `admin` keeps its role, and sees `team` from now on through its profile
-- (its own `remove_modules` still takes it out).
UPDATE "access_profiles"
   SET "modules" = "modules" || '[{"module": "team", "hidden": []}]'::jsonb,
       "revision" = "revision" + 1,
       "updated_at" = now()
 WHERE "id" IN ('01a28651-b94f-7f5c-84ca-60fcfddfad8b', '01a28651-b950-7b9f-952b-4428731dd7e8')
   AND NOT ("modules" @> '[{"module": "team"}]'::jsonb);
