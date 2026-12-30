/**
 * Repository of the professionals' routes (`service.ts`). Parameterized SQL
 * with explicit columns; no static `@db` import. Every read and every write
 * is scoped by the organization: another organization's professional is
 * never seen, and is never told apart from one that does not exist.
 *
 *  - `listProfessionalRows`, `findProfessional`: what an answer is built
 *    from. Their statement does not read the e-mail nor the phone, so no
 *    answer can carry them.
 *  - `lockProfessional`: a professional for a write, locked (`FOR UPDATE`),
 *    with the contact a change compares against. Two changes of one
 *    professional run one after the other, so the second one meets the
 *    revision the first one left.
 *  - `insertProfessional`, `writeProfessional`: the writes. A new
 *    professional starts at revision 1; every other write raises it by one.
 *  - `listOrganizationHours`: the working hours of every professional of the
 *    organization in one statement, for the list; `listProfessionalHours`:
 *    one professional's, for the card.
 *  - `listProfessionalServices`: the services a professional is linked to.
 *  - `readBusinessTimezone`: the time zone the hours are read in.
 *
 * The hours and the links are read through the professional's and the
 * service's own organization as well as the row's: a row that names another
 * organization than its professional's is shown to nobody.
 *
 * No function here logs, and none puts a name, an e-mail or a phone in an
 * error.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  PROFESSIONAL_FIELDS,
  type ProfessionalChange,
  type ProfessionalRoleType,
  type ProfessionalStored,
} from "./policy.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A database handle or a transaction. */
export type ProfessionalsDbOrTx = Db | Tx;

/** A professional as an answer shows it: never its e-mail or phone. */
export interface ProfessionalRow {
  id: string;
  organization_id: string;
  name: string;
  role_type: ProfessionalRoleType;
  bio: string | null;
  is_bookable: boolean;
  can_take_handoffs: boolean;
  is_active: boolean;
  revision: number;
}

/** A professional locked for a write: what a change compares against. */
export interface LockedProfessional extends ProfessionalRow {
  email: string | null;
  phone: string | null;
}

/** The working hours of one day of the week, as stored (`HH:MM:SS`). */
export interface ProfessionalHoursRow {
  professional_id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  break_start: string | null;
  break_end: string | null;
}

/** A service a professional is linked to. */
export interface ProfessionalServiceRow {
  id: string;
  name: string;
  is_active: boolean;
}

/** What a creation stores. */
export type NewProfessional = Omit<ProfessionalStored, "is_active">;

const READ_COLUMNS = sql`id, organization_id, name, role_type, bio, is_bookable,
                         can_take_handoffs, is_active, revision`;

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function rowOf(r: Record<string, unknown>): ProfessionalRow {
  return {
    id: String(r["id"]),
    organization_id: String(r["organization_id"]),
    name: String(r["name"]),
    role_type: String(r["role_type"]) as ProfessionalRoleType,
    bio: textOrNull(r["bio"]),
    is_bookable: r["is_bookable"] === true,
    can_take_handoffs: r["can_take_handoffs"] === true,
    is_active: r["is_active"] === true,
    revision: Number(r["revision"]),
  };
}

/**
 * The organization's professionals, by name (ignoring case). `active: true`
 * keeps only the active ones, `active: false` only the inactive ones. No
 * page: an organization has few professionals.
 */
export async function listProfessionalRows(
  organizationId: string,
  filters: { active?: boolean | undefined },
  db: ProfessionalsDbOrTx = getDb(),
): Promise<ProfessionalRow[]> {
  const active = filters.active === undefined ? sql`` : sql` AND is_active = ${filters.active}`;
  const res = await db.execute(
    sql`SELECT ${READ_COLUMNS}
          FROM professionals
         WHERE organization_id = ${organizationId}${active}
         ORDER BY lower(name) ASC, id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map(rowOf);
}

/** One professional of the organization; null when unknown or another organization's. */
export async function findProfessional(
  organizationId: string,
  professionalId: string,
  db: ProfessionalsDbOrTx = getDb(),
): Promise<ProfessionalRow | null> {
  const res = await db.execute(
    sql`SELECT ${READ_COLUMNS}
          FROM professionals
         WHERE organization_id = ${organizationId} AND id = ${professionalId}
         LIMIT 1`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  return row ? rowOf(row) : null;
}

/**
 * A professional of the organization, locked for a write (`FOR UPDATE`);
 * null when unknown or another organization's. Every write of a professional,
 * of its hours or of its services takes this lock first.
 */
export async function lockProfessional(
  db: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
): Promise<LockedProfessional | null> {
  const res = await db.execute(
    sql`SELECT ${READ_COLUMNS}, email, phone
          FROM professionals
         WHERE organization_id = ${organizationId} AND id = ${professionalId}
         FOR UPDATE`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return { ...rowOf(row), email: textOrNull(row["email"]), phone: textOrNull(row["phone"]) };
}

/** Stores a new professional, active, at revision 1. Returns its id. */
export async function insertProfessional(
  db: ProfessionalsDbOrTx,
  organizationId: string,
  values: NewProfessional,
): Promise<string> {
  const id = uuidv7();
  await db.execute(
    sql`INSERT INTO professionals
          (id, organization_id, name, email, phone, role_type, bio,
           is_bookable, can_take_handoffs, is_active, revision)
        VALUES (${id}, ${organizationId}, ${values.name}, ${values.email}, ${values.phone},
                ${values.role_type}, ${values.bio}, ${values.is_bookable},
                ${values.can_take_handoffs}, true, 1)`,
  );
  return id;
}

/**
 * Writes the fields given to a professional of the organization and raises
 * its revision by one. The caller holds the row's lock and gives only the
 * fields that change.
 */
export async function writeProfessional(
  db: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
  change: ProfessionalChange,
): Promise<void> {
  // The column of each field is the field's own name, from a fixed list.
  const sets = PROFESSIONAL_FIELDS.filter((field) => change[field] !== undefined).map(
    (field) => sql`${sql.identifier(field)} = ${change[field]}`,
  );
  sets.push(sql`revision = revision + 1`, sql`updated_at = now()`);
  await db.execute(
    sql`UPDATE professionals
           SET ${sql.join(sets, sql`, `)}
         WHERE organization_id = ${organizationId} AND id = ${professionalId}`,
  );
}

function hoursOf(r: Record<string, unknown>): ProfessionalHoursRow {
  return {
    professional_id: String(r["professional_id"]),
    day_of_week: Number(r["day_of_week"]),
    start_time: String(r["start_time"]),
    end_time: String(r["end_time"]),
    break_start: textOrNull(r["break_start"]),
    break_end: textOrNull(r["break_end"]),
  };
}

async function readHours(
  db: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string | null,
): Promise<ProfessionalHoursRow[]> {
  const one = professionalId === null ? sql`` : sql` AND s.professional_id = ${professionalId}`;
  const res = await db.execute(
    sql`SELECT s.professional_id, s.day_of_week, s.start_time, s.end_time,
               s.break_start, s.break_end
          FROM professional_schedules s
          JOIN professionals p ON p.id = s.professional_id
         WHERE s.organization_id = ${organizationId}
           AND p.organization_id = ${organizationId}${one}
         ORDER BY s.professional_id ASC, s.day_of_week ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map(hoursOf);
}

/**
 * The working hours of every professional of the organization, by
 * professional and day: one statement for the whole list, never one per
 * professional.
 */
export async function listOrganizationHours(
  organizationId: string,
  db: ProfessionalsDbOrTx = getDb(),
): Promise<ProfessionalHoursRow[]> {
  return readHours(db, organizationId, null);
}

/** The working hours of one professional of the organization, by day. */
export async function listProfessionalHours(
  organizationId: string,
  professionalId: string,
  db: ProfessionalsDbOrTx = getDb(),
): Promise<ProfessionalHoursRow[]> {
  return readHours(db, organizationId, professionalId);
}

/** The services of the organization a professional is linked to, by name (ignoring case). */
export async function listProfessionalServices(
  organizationId: string,
  professionalId: string,
  db: ProfessionalsDbOrTx = getDb(),
): Promise<ProfessionalServiceRow[]> {
  const res = await db.execute(
    sql`SELECT s.id, s.name, s.is_active
          FROM professional_services ps
          JOIN services s ON s.id = ps.service_id
         WHERE ps.organization_id = ${organizationId}
           AND ps.professional_id = ${professionalId}
           AND s.organization_id = ${organizationId}
         ORDER BY lower(s.name) ASC, s.id ASC`,
  );
  return (res.rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r["id"]),
    name: String(r["name"]),
    is_active: r["is_active"] === true,
  }));
}

/**
 * The business's time zone, in which the hours are read: the one of the
 * organization's oldest active calendar, or the organization's own while it
 * has none.
 */
export async function readBusinessTimezone(
  organizationId: string,
  db: ProfessionalsDbOrTx = getDb(),
): Promise<string> {
  const res = await db.execute(
    sql`SELECT COALESCE(
                 (SELECT c.timezone
                    FROM calendars c
                   WHERE c.organization_id = o.id AND c.is_active = true
                   ORDER BY c.created_at ASC, c.id ASC
                   LIMIT 1),
                 o.timezone) AS timezone
          FROM organizations o
         WHERE o.id = ${organizationId}`,
  );
  const row = res.rows[0] as { timezone: unknown } | undefined;
  if (!row || typeof row.timezone !== "string") {
    throw errors.internal("professionals: the organization has no time zone to read");
  }
  return row.timezone;
}
