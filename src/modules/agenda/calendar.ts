/**
 * The calendar of the business: the one the agenda books in.
 *
 * The server chooses it, never the caller: the organization's oldest active
 * calendar, the same one the AI's bookings use
 * (`src/modules/calendar/seam-context.ts`).
 *
 * An organization made by the signup has no calendar. Reading the agenda
 * never makes one: a read answers with the organization's own time zone and
 * writes nothing (`readBusinessFrame`, `repository.ts`). The calendar is made
 * by the first write that needs it, through `ensureBusinessCalendar`, with
 * the organization's time zone.
 *
 * Two at the same time make one. The creation runs under an advisory lock of
 * the organization, and looks again under it: whoever comes second finds the
 * calendar the first one made.
 *
 * Parameterized SQL; no static `@db` import. Nothing here logs.
 */
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The calendar the agenda books in. */
export interface BusinessCalendar {
  id: string;
  /** An IANA name. */
  timezone: string;
}

/** The name of the calendar the server makes for a business that has none. */
export const BUSINESS_CALENDAR_NAME = "Agenda";

/** The organization's oldest active calendar; null when it has none. */
export async function findBusinessCalendar(
  organizationId: string,
  db: Db | Tx = getDb(),
): Promise<BusinessCalendar | null> {
  const res = await db.execute(
    sql`SELECT id, timezone
          FROM calendars
         WHERE organization_id = ${organizationId} AND is_active = true
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
  );
  const row = res.rows[0] as { id: unknown; timezone: unknown } | undefined;
  return row ? { id: String(row.id), timezone: String(row.timezone) } : null;
}

/**
 * The calendar of the business, made when the organization has no active one:
 * named `BUSINESS_CALENDAR_NAME`, in the organization's time zone. For the
 * writes of the agenda; a read never calls this.
 *
 * It commits before it answers, so that what books afterwards, in a
 * transaction of its own, finds the calendar.
 */
export async function ensureBusinessCalendar(organizationId: string): Promise<BusinessCalendar> {
  const found = await findBusinessCalendar(organizationId);
  if (found) return found;

  return getDb().transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`agenda_calendar|${organizationId}`}))`,
    );
    // Somebody else may have made it while this one waited for the lock.
    const again = await findBusinessCalendar(organizationId, tx);
    if (again) return again;

    const res = await tx.execute(
      sql`INSERT INTO calendars (id, organization_id, name, timezone)
          SELECT ${uuidv7()}::uuid, o.id, ${BUSINESS_CALENDAR_NAME}::text, o.timezone
            FROM organizations o
           WHERE o.id = ${organizationId}
          RETURNING id, timezone`,
    );
    const row = res.rows[0] as { id: unknown; timezone: unknown } | undefined;
    // The scope guard let the request in: the organization exists.
    if (!row) throw errors.internal("agenda: the organization has no row");
    return { id: String(row.id), timezone: String(row.timezone) };
  });
}
