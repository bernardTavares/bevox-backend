-- Hand-written data migration (created with `drizzle-kit generate --custom`):
-- there is no schema change, only data, and a migration generated from the
-- schema cannot write rows. The module catalog
-- (`src/shared/module-catalog.ts`) gained the five areas of a business:
-- `services`, `professionals` and `customers` (minimum role `operator`),
-- `agenda` (`professional_viewer`) and `autonomy` (`admin`). The platform
-- profiles (`src/modules/team/platform-profiles.ts`) gained the ones their
-- role reaches, with nothing hidden: `owner` and `admin` the five,
-- `reception` four (not `autonomy`), `professional` only `agenda`.
-- Migrations 0037 and 0042 wrote those profiles without them; this gives
-- them.
--
-- The four profiles are named by their fixed ids (the same in 0037 and in
-- the code), and only a profile of the platform (no organization) is
-- written. A profile an organization made is never touched: it gains an area
-- only when whoever manages that organization's team gives it.
--
-- Each profile gets the areas of its list that it does not hold yet,
-- appended at the end of its modules in the order of the catalog (the
-- positions below), so the stored list is the code's. Its `revision` goes up
-- by one, as on every write to a profile, whatever the number of areas it
-- gets.
--
-- Idempotent: an area a profile already holds is not added again, and a
-- profile that holds every area of its list is left as it is, revision
-- included, so running this a second time changes nothing.
--
-- Memberships need nothing. Their stored `role` is their effective role, and
-- a module never changes a role: a membership sees the areas from now on
-- through its profile, and its own role and its own `remove_modules` still
-- take out what they took out before.
UPDATE "access_profiles" AS profile
   SET "modules" = profile."modules" || missing."modules",
       "revision" = profile."revision" + 1,
       "updated_at" = now()
  FROM (
    SELECT area."profile_id",
           jsonb_agg(
             jsonb_build_object('module', area."module", 'hidden', '[]'::jsonb)
             ORDER BY area."position"
           ) AS "modules"
      FROM (VALUES
             -- owner
             ('01a28651-b94f-7f5c-84ca-60fcfddfad8b'::uuid, 1, 'services'),
             ('01a28651-b94f-7f5c-84ca-60fcfddfad8b'::uuid, 2, 'professionals'),
             ('01a28651-b94f-7f5c-84ca-60fcfddfad8b'::uuid, 3, 'customers'),
             ('01a28651-b94f-7f5c-84ca-60fcfddfad8b'::uuid, 4, 'agenda'),
             ('01a28651-b94f-7f5c-84ca-60fcfddfad8b'::uuid, 5, 'autonomy'),
             -- admin
             ('01a28651-b950-7b9f-952b-4428731dd7e8'::uuid, 1, 'services'),
             ('01a28651-b950-7b9f-952b-4428731dd7e8'::uuid, 2, 'professionals'),
             ('01a28651-b950-7b9f-952b-4428731dd7e8'::uuid, 3, 'customers'),
             ('01a28651-b950-7b9f-952b-4428731dd7e8'::uuid, 4, 'agenda'),
             ('01a28651-b950-7b9f-952b-4428731dd7e8'::uuid, 5, 'autonomy'),
             -- reception
             ('01a28651-b950-7aac-b424-72c0efb568b7'::uuid, 1, 'services'),
             ('01a28651-b950-7aac-b424-72c0efb568b7'::uuid, 2, 'professionals'),
             ('01a28651-b950-7aac-b424-72c0efb568b7'::uuid, 3, 'customers'),
             ('01a28651-b950-7aac-b424-72c0efb568b7'::uuid, 4, 'agenda'),
             -- professional
             ('01a28651-b950-7f63-82a3-d6f2ff9c3e4d'::uuid, 4, 'agenda')
           ) AS area("profile_id", "position", "module")
      JOIN "access_profiles" AS held ON held."id" = area."profile_id"
     WHERE NOT (held."modules" @> jsonb_build_array(jsonb_build_object('module', area."module")))
     GROUP BY area."profile_id"
  ) AS missing
 WHERE profile."id" = missing."profile_id"
   AND profile."organization_id" IS NULL;
