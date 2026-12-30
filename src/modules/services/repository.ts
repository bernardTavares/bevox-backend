/**
 * Repository of an organization's services. Every statement is scoped by
 * `organization_id`, and takes the database handle or the transaction the
 * service works in. Parameterized SQL (no static `@db` import: the flat-dist
 * gate).
 *
 * The price column is `numeric(10,2)`. It is read as its decimal text
 * (`price_amount::text`, `"1234.56"`) and written from a decimal text cast to
 * numeric: the exact value, never a JavaScript number. `policy.ts` converts
 * between that text and cents.
 *
 * Every write of an existing service raises its `revision` by one and sets
 * `updated_at`. Nothing here logs.
 */

import { type SQL, sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { uuidv7 } from "@/shared/uuid.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A database handle or a transaction. */
export type ServicesDbOrTx = Db | Tx;

/** A service as stored; `price_amount` is the decimal text of the numeric column. */
export interface ServiceRow {
  id: string;
  organization_id: string;
  name: string;
  category: string | null;
  description: string | null;
  duration_minutes: number;
  price_amount: string | null;
  currency: string;
  max_concurrent: number;
  requires_prepayment: boolean;
  requires_human_approval: boolean;
  is_active: boolean;
  revision: number;
}

/** What a write stores of a service; `price_amount` is a decimal text or null. */
export interface ServiceValues {
  name: string;
  category: string | null;
  description: string | null;
  duration_minutes: number;
  price_amount: string | null;
  currency: string;
  max_concurrent: number;
  requires_prepayment: boolean;
  requires_human_approval: boolean;
  is_active: boolean;
}

const COLUMNS = sql`id, organization_id, name, category, description, duration_minutes,
                    price_amount::text AS price_amount, currency, max_concurrent,
                    requires_prepayment, requires_human_approval, is_active, revision`;

type Raw = Record<string, unknown>;

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

function toRow(raw: Raw): ServiceRow {
  return {
    id: String(raw["id"]),
    organization_id: String(raw["organization_id"]),
    name: String(raw["name"]),
    category: textOrNull(raw["category"]),
    description: textOrNull(raw["description"]),
    duration_minutes: Number(raw["duration_minutes"]),
    price_amount: textOrNull(raw["price_amount"]),
    currency: String(raw["currency"]),
    max_concurrent: Number(raw["max_concurrent"]),
    requires_prepayment: raw["requires_prepayment"] === true,
    requires_human_approval: raw["requires_human_approval"] === true,
    is_active: raw["is_active"] === true,
    revision: Number(raw["revision"]),
  };
}

/**
 * The organization's services, by name ignoring case. `active` keeps only the
 * active ones (`true`) or only the inactive ones (`false`).
 */
export async function listServices(
  db: ServicesDbOrTx,
  organizationId: string,
  active?: boolean,
): Promise<ServiceRow[]> {
  const filter = active === undefined ? sql`` : sql`AND is_active = ${active}`;
  const res = await db.execute(
    sql`SELECT ${COLUMNS}
          FROM services
         WHERE organization_id = ${organizationId} ${filter}
         ORDER BY lower(name), name, id`,
  );
  return res.rows.map((row) => toRow(row as Raw));
}

/** A service of the organization; null when unknown or another's. */
export async function findService(
  db: ServicesDbOrTx,
  organizationId: string,
  serviceId: string,
): Promise<ServiceRow | null> {
  const res = await db.execute(
    sql`SELECT ${COLUMNS}
          FROM services
         WHERE id = ${serviceId} AND organization_id = ${organizationId}`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

/** A service of the organization, locked for a write; null when unknown or another's. */
export async function lockService(
  db: ServicesDbOrTx,
  organizationId: string,
  serviceId: string,
): Promise<ServiceRow | null> {
  const res = await db.execute(
    sql`SELECT ${COLUMNS}
          FROM services
         WHERE id = ${serviceId} AND organization_id = ${organizationId}
           FOR UPDATE`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

/** The organization's currency; null when there is no such organization. */
export async function readOrganizationCurrency(
  db: ServicesDbOrTx,
  organizationId: string,
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT currency FROM organizations WHERE id = ${organizationId}`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? String(row["currency"]) : null;
}

/** Stores a new service, at revision 1. Returns it as stored. */
export async function insertService(
  db: ServicesDbOrTx,
  organizationId: string,
  values: ServiceValues,
): Promise<ServiceRow> {
  const res = await db.execute(
    sql`INSERT INTO services
          (id, organization_id, name, category, description, duration_minutes,
           price_amount, currency, max_concurrent, requires_prepayment,
           requires_human_approval, is_active, revision)
        VALUES (${uuidv7()}, ${organizationId}, ${values.name}, ${values.category},
                ${values.description}, ${values.duration_minutes},
                ${values.price_amount}::numeric, ${values.currency},
                ${values.max_concurrent}, ${values.requires_prepayment},
                ${values.requires_human_approval}, ${values.is_active}, 1)
        RETURNING ${COLUMNS}`,
  );
  return toRow(res.rows[0] as Raw);
}

/**
 * Writes the fields given, and only those, and raises the service's revision
 * by one. `price_amount: null` takes the price away; a field left out is not
 * touched. The caller holds the row's lock (`lockService`) and gives at least
 * one field. Returns the service as stored; null when it is not the
 * organization's.
 */
export async function updateService(
  db: ServicesDbOrTx,
  organizationId: string,
  serviceId: string,
  changed: Partial<ServiceValues>,
): Promise<ServiceRow | null> {
  const sets: SQL[] = [];
  if (changed.name !== undefined) sets.push(sql`name = ${changed.name}`);
  if (changed.category !== undefined) sets.push(sql`category = ${changed.category}`);
  if (changed.description !== undefined) sets.push(sql`description = ${changed.description}`);
  if (changed.duration_minutes !== undefined) {
    sets.push(sql`duration_minutes = ${changed.duration_minutes}`);
  }
  if (changed.price_amount !== undefined) {
    sets.push(sql`price_amount = ${changed.price_amount}::numeric`);
  }
  if (changed.currency !== undefined) sets.push(sql`currency = ${changed.currency}`);
  if (changed.max_concurrent !== undefined) {
    sets.push(sql`max_concurrent = ${changed.max_concurrent}`);
  }
  if (changed.requires_prepayment !== undefined) {
    sets.push(sql`requires_prepayment = ${changed.requires_prepayment}`);
  }
  if (changed.requires_human_approval !== undefined) {
    sets.push(sql`requires_human_approval = ${changed.requires_human_approval}`);
  }
  if (changed.is_active !== undefined) sets.push(sql`is_active = ${changed.is_active}`);
  const res = await db.execute(
    sql`UPDATE services
           SET ${sql.join([...sets, sql`revision = revision + 1`, sql`updated_at = now()`], sql`, `)}
         WHERE id = ${serviceId} AND organization_id = ${organizationId}
        RETURNING ${COLUMNS}`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

/** A professional linked to a service: what the link's list answers. */
export interface ServiceProfessionalRow {
  professional_id: string;
  name: string;
  is_primary: boolean;
}

/**
 * The professionals linked to a service, in the order they were linked. The
 * link, the service and the professional must all be the organization's. Only
 * the id, the name and the primary mark are read: never an e-mail or a phone.
 */
export async function listServiceProfessionals(
  db: ServicesDbOrTx,
  organizationId: string,
  serviceId: string,
): Promise<ServiceProfessionalRow[]> {
  const res = await db.execute(
    sql`SELECT ps.professional_id, p.name, ps.is_primary
          FROM professional_services ps
          JOIN services s
            ON s.id = ps.service_id AND s.organization_id = ${organizationId}
          JOIN professionals p
            ON p.id = ps.professional_id AND p.organization_id = ${organizationId}
         WHERE ps.organization_id = ${organizationId} AND ps.service_id = ${serviceId}
         ORDER BY ps.created_at, ps.id`,
  );
  return res.rows.map((row) => {
    const raw = row as Raw;
    return {
      professional_id: String(raw["professional_id"]),
      name: String(raw["name"]),
      is_primary: raw["is_primary"] === true,
    };
  });
}
