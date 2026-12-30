/**
 * The appointments of one customer, for its card: a page of them, the newest
 * first, the cancelled ones included. A read; nothing here writes or logs.
 *
 * Every table is read by the organization, not only the appointments: the
 * customer (one of another organization, a deleted one and one that does not
 * exist are the same 404), and the service and the professional whose names
 * are shown. An appointment that points at another organization's service or
 * professional is not shown, and not counted: its name would be that
 * organization's.
 *
 * The date and the time are the business's: the database converts them to the
 * one time zone the professionals' hours are read in (`readBusinessTimezone`),
 * so the hours of the week and the appointments never disagree.
 *
 * The count and the page use one condition (`appointmentsOf`). The order is
 * the start, the newest first, then the id, so that two appointments with one
 * start keep their places from a page to the next. The index
 * `appointments_customer_start_idx` serves both.
 */
import { type SQL, sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { readBusinessTimezone } from "@/modules/professionals/repository.js";
import { errors } from "@/shared/errors.js";

import { type CustomersCaller, requireCustomersMinimum } from "./policy.js";
import type { CustomersDbOrTx } from "./repository.js";

/** An appointment as the card lists it: in the business's time, with names and no contact. */
export interface CustomerAppointmentRow {
  id: string;
  /** `YYYY-MM-DD`. */
  date: string;
  /** `HH:MM`. */
  start_time: string;
  service_name: string;
  professional_name: string;
  status: string;
}

/** Whether the organization has the customer, and it is not deleted. */
async function hasCustomer(
  db: CustomersDbOrTx,
  organizationId: string,
  customerId: string,
): Promise<boolean> {
  const res = await db.execute(
    sql`SELECT 1 AS found
          FROM customers
         WHERE id = ${customerId} AND organization_id = ${organizationId}
           AND deleted_at IS NULL`,
  );
  return res.rows.length > 0;
}

/** The customer's appointments, each join held to the organization. */
function appointmentsOf(organizationId: string, customerId: string): SQL {
  return sql`FROM appointments a
          JOIN services s ON s.id = a.service_id AND s.organization_id = ${organizationId}
          JOIN professionals p
            ON p.id = a.professional_id AND p.organization_id = ${organizationId}
         WHERE a.organization_id = ${organizationId} AND a.customer_id = ${customerId}`;
}

/**
 * A page of the customer's appointments, and how many there are in all. A
 * page past the last one is empty, with the same total.
 */
export async function listCustomerAppointments(
  organizationId: string,
  customerId: string,
  page: number,
  perPage: number,
  caller: CustomersCaller,
): Promise<{ rows: CustomerAppointmentRow[]; total: number }> {
  requireCustomersMinimum(caller, "appointments");
  const db = getDb();
  if (!(await hasCustomer(db, organizationId, customerId))) {
    throw errors.notFound("Customer", customerId);
  }
  const from = appointmentsOf(organizationId, customerId);
  const counted = await db.execute(sql`SELECT count(*)::int AS total ${from}`);
  const total = Number((counted.rows[0] as { total?: unknown } | undefined)?.total ?? 0);
  const offset = (page - 1) * perPage;
  // Nothing can be on a page that starts at or after the last appointment.
  if (offset >= total) return { rows: [], total };

  const timezone = await readBusinessTimezone(organizationId, db);
  const res = await db.execute(
    sql`SELECT a.id,
               to_char(a.start_at AT TIME ZONE ${timezone}, 'YYYY-MM-DD') AS date,
               to_char(a.start_at AT TIME ZONE ${timezone}, 'HH24:MI') AS start_time,
               s.name AS service_name, p.name AS professional_name, a.status
          ${from}
         ORDER BY a.start_at DESC, a.id DESC
         LIMIT ${perPage} OFFSET ${offset}`,
  );
  const rows = (res.rows as Array<Record<string, unknown>>).map((row) => ({
    id: String(row["id"]),
    date: String(row["date"]),
    start_time: String(row["start_time"]),
    service_name: String(row["service_name"]),
    professional_name: String(row["professional_name"]),
    status: String(row["status"]),
  }));
  return { rows, total };
}
