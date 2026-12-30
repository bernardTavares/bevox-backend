/**
 * Repository of an organization's customers. Every statement is scoped by
 * `organization_id`, as a parameter, and a deleted customer is in none of
 * them. Parameterized SQL (no static `@db` import: the flat-dist gate).
 *
 * Two shapes are read, and a list never reads the second:
 *
 *  - a line of a list or of a search (`CustomerSummaryRow`): the id, the name
 *    and the last four digits of the phone, cut by the database. The whole
 *    phone, the e-mail and the notes do not leave the database, so no list
 *    can answer them, whatever is done with its rows afterwards;
 *  - the card (`CustomerRow`): the contact and the team's notes, read for one
 *    customer by its id.
 *
 * A customer may have two phones: the card's (`primary_phone`), which the
 * team types, and its channel's (`customer_channels.phone_number`), which
 * comes with its first message. Which channel's is one rule (`channelPhones`),
 * used by the card, by the end of the phone in a list and by a search. A
 * channel is read by its own organization as well as through its customer: a
 * row that names another organization than its customer's is shown to nobody.
 * No statement here writes a channel.
 *
 * A page and its total come from one rule (`matching`): the same condition,
 * with the same parameters, counts and lists. The order is the name ignoring
 * case, then the name, then the id, so that two customers with one name keep
 * their places from a page to the next.
 *
 * What a person typed to search arrives here as two patterns
 * (`CustomerSearch`, `policy.ts`) and leaves only as parameters of the
 * statement: never as part of its text.
 *
 * Every write of an existing customer raises its `revision` by one and sets
 * `updated_at`. Nothing here logs.
 */

import { type SQL, sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { uuidv7 } from "@/shared/uuid.js";

import type { CustomerSearch } from "./policy.js";
import type { FactCreate } from "./schemas.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** A database handle or a transaction. */
export type CustomersDbOrTx = Db | Tx;

/** A customer as the card shows it. */
export interface CustomerRow {
  id: string;
  organization_id: string;
  full_name: string;
  preferred_name: string | null;
  primary_phone: string | null;
  /** The phone of the customer's channel; null without one. Read only. */
  channel_phone: string | null;
  primary_email: string | null;
  notes_internal: string | null;
  ai_opt_out: boolean;
  status: string;
  revision: number;
}

/** A customer as a list shows it: never the whole phone. */
export interface CustomerSummaryRow {
  id: string;
  full_name: string;
  /**
   * The last four digits of the card's phone or, when the card has none, of
   * the channel's; null without a phone, or with fewer than four digits.
   */
  phone_tail: string | null;
}

/** What a write stores of a customer. */
export interface CustomerValues {
  full_name: string;
  preferred_name: string | null;
  primary_phone: string | null;
  primary_email: string | null;
  notes_internal: string | null;
  ai_opt_out: boolean;
}

/**
 * The phone of each customer's channel, one line a customer: the primary
 * channel's, then the oldest one's, among the organization's channels that
 * have a phone (an Instagram channel has none). `which` narrows it to some
 * customers.
 *
 * Exported for whoever else shows a customer's phone (the agenda): the choice
 * of the channel is made here and nowhere else.
 */
export function channelPhones(organizationId: string, which: SQL = sql``): SQL {
  return sql`SELECT DISTINCT ON (customer_id) customer_id, phone_number
               FROM customer_channels
              WHERE organization_id = ${organizationId} AND btrim(phone_number) <> ''${which}
              ORDER BY customer_id, is_primary DESC, created_at, id`;
}

/**
 * The phone a customer is reached at: the card's own when it has one,
 * otherwise its channel's (`channelPhone`, a column of `channelPhones`). A
 * card's phone of spaces only is none.
 */
export function cardOrChannelPhone(cardPhone: SQL, channelPhone: SQL): SQL {
  return sql`coalesce(nullif(btrim(${cardPhone}), ''), ${channelPhone})`;
}

/** The digits of a phone, whatever else it was written with. */
const digits = (phone: SQL): SQL => sql`regexp_replace(${phone}, '[^0-9]', '', 'g')`;

/**
 * The last four digits of a phone: null for none, and for one with fewer
 * than four digits. What a list shows of a phone, here and wherever else a
 * customer is listed (the approvals): only this ever leaves the database.
 */
export function phoneTail(phone: SQL): SQL {
  return sql`substring(${digits(phone)} from '[0-9]{4}$')`;
}

/** The columns of the card, in a statement whose table is `customers`. */
function cardColumns(organizationId: string): SQL {
  return sql`id, organization_id, full_name, preferred_name, primary_phone,
             (SELECT channel.phone_number
                FROM (${channelPhones(organizationId, sql` AND customer_id = customers.id`)}) channel
             ) AS channel_phone,
             primary_email, notes_internal, ai_opt_out, status, revision`;
}

type Raw = Record<string, unknown>;

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

function toRow(raw: Raw): CustomerRow {
  return {
    id: String(raw["id"]),
    organization_id: String(raw["organization_id"]),
    full_name: String(raw["full_name"]),
    preferred_name: textOrNull(raw["preferred_name"]),
    primary_phone: textOrNull(raw["primary_phone"]),
    channel_phone: textOrNull(raw["channel_phone"]),
    primary_email: textOrNull(raw["primary_email"]),
    notes_internal: textOrNull(raw["notes_internal"]),
    ai_opt_out: raw["ai_opt_out"] === true,
    status: String(raw["status"]),
    revision: Number(raw["revision"]),
  };
}

function toSummaryRow(raw: Raw): CustomerSummaryRow {
  return {
    id: String(raw["id"]),
    full_name: String(raw["full_name"]),
    phone_tail: textOrNull(raw["phone_tail"]),
  };
}

/**
 * The one rule of which customers a list holds: the organization's, not
 * deleted and, for a search, those the term finds: by the name, or by the
 * digits of the card's phone or of the channel's when the term has enough of
 * them. The count and the page both use it.
 *
 * The channels are looked up once for the statement, not once a customer:
 * there is no index of them by customer, and a list would read them all again
 * for each of its lines.
 */
function matching(organizationId: string, search: CustomerSearch | null): SQL {
  const own = sql`organization_id = ${organizationId} AND deleted_at IS NULL`;
  if (search === null) return own;
  const byName = sql`full_name ILIKE ${search.namePattern} ESCAPE '\\'`;
  if (search.phonePattern === null) return sql`${own} AND ${byName}`;
  const byCardPhone = sql`${digits(sql`coalesce(primary_phone, '')`)} LIKE ${search.phonePattern}`;
  const byChannelPhone = sql`id IN (SELECT channel.customer_id
                                      FROM (${channelPhones(organizationId)}) channel
                                     WHERE ${digits(sql`channel.phone_number`)}
                                           LIKE ${search.phonePattern})`;
  return sql`${own} AND (${byName} OR ${byCardPhone} OR ${byChannelPhone})`;
}

/**
 * A page of the organization's customers, by name, and how many there are in
 * all: every customer, or those a search finds. A page past the last one is
 * empty, with the same total.
 *
 * The page is chosen first, and only then are the channels of its customers
 * read. A phone is reduced to its digits and only the last four leave the
 * database; a phone with fewer than four digits gives null, and so does none.
 */
export async function listCustomerPage(
  db: CustomersDbOrTx,
  organizationId: string,
  search: CustomerSearch | null,
  page: number,
  perPage: number,
): Promise<{ rows: CustomerSummaryRow[]; total: number }> {
  const where = matching(organizationId, search);
  const counted = await db.execute(
    sql`SELECT count(*)::int AS total FROM customers WHERE ${where}`,
  );
  const total = Number((counted.rows[0] as Raw | undefined)?.["total"] ?? 0);
  const offset = (page - 1) * perPage;
  // Nothing can be on a page that starts at or after the last customer.
  if (offset >= total) return { rows: [], total };
  const res = await db.execute(
    sql`WITH page AS MATERIALIZED (
          SELECT id, full_name, primary_phone
            FROM customers
           WHERE ${where}
           ORDER BY lower(full_name), full_name, id
           LIMIT ${perPage} OFFSET ${offset}
        )
        SELECT page.id, page.full_name,
               ${phoneTail(
                 cardOrChannelPhone(sql`page.primary_phone`, sql`channel.phone_number`),
               )} AS phone_tail
          FROM page
          LEFT JOIN (${channelPhones(
            organizationId,
            sql` AND customer_id IN (SELECT id FROM page)`,
          )}) channel ON channel.customer_id = page.id
         ORDER BY lower(page.full_name), page.full_name, page.id`,
  );
  return { rows: res.rows.map((row) => toSummaryRow(row as Raw)), total };
}

/** A customer of the organization; null when unknown, deleted or another's. */
export async function findCustomer(
  db: CustomersDbOrTx,
  organizationId: string,
  customerId: string,
): Promise<CustomerRow | null> {
  const res = await db.execute(
    sql`SELECT ${cardColumns(organizationId)}
          FROM customers
         WHERE id = ${customerId} AND organization_id = ${organizationId}
           AND deleted_at IS NULL`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

/** A customer of the organization, locked for a write; null when unknown, deleted or another's. */
export async function lockCustomer(
  db: CustomersDbOrTx,
  organizationId: string,
  customerId: string,
): Promise<CustomerRow | null> {
  const res = await db.execute(
    sql`SELECT ${cardColumns(organizationId)}
          FROM customers
         WHERE id = ${customerId} AND organization_id = ${organizationId}
           AND deleted_at IS NULL
           FOR UPDATE`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

/** Stores a new customer, at revision 1. Returns it as stored. */
export async function insertCustomer(
  db: CustomersDbOrTx,
  organizationId: string,
  values: CustomerValues,
): Promise<CustomerRow> {
  const res = await db.execute(
    sql`INSERT INTO customers
          (id, organization_id, full_name, preferred_name, primary_phone,
           primary_email, notes_internal, ai_opt_out, revision)
        VALUES (${uuidv7()}, ${organizationId}, ${values.full_name}, ${values.preferred_name},
                ${values.primary_phone}, ${values.primary_email}, ${values.notes_internal},
                ${values.ai_opt_out}, 1)
        RETURNING ${cardColumns(organizationId)}`,
  );
  return toRow(res.rows[0] as Raw);
}

/**
 * Writes the fields given, and only those, and raises the customer's revision
 * by one. Null clears a field that may be empty; a field left out is not
 * touched. The caller holds the row's lock (`lockCustomer`) and gives at
 * least one field. Returns the customer as stored; null when it is not the
 * organization's.
 */
export async function writeCustomer(
  db: CustomersDbOrTx,
  organizationId: string,
  customerId: string,
  changed: Partial<CustomerValues>,
): Promise<CustomerRow | null> {
  const sets: SQL[] = [];
  if (changed.full_name !== undefined) sets.push(sql`full_name = ${changed.full_name}`);
  if (changed.preferred_name !== undefined) {
    sets.push(sql`preferred_name = ${changed.preferred_name}`);
  }
  if (changed.primary_phone !== undefined) sets.push(sql`primary_phone = ${changed.primary_phone}`);
  if (changed.primary_email !== undefined) sets.push(sql`primary_email = ${changed.primary_email}`);
  if (changed.notes_internal !== undefined) {
    sets.push(sql`notes_internal = ${changed.notes_internal}`);
  }
  if (changed.ai_opt_out !== undefined) sets.push(sql`ai_opt_out = ${changed.ai_opt_out}`);
  const res = await db.execute(
    sql`UPDATE customers
           SET ${sql.join([...sets, sql`revision = revision + 1`, sql`updated_at = now()`], sql`, `)}
         WHERE id = ${customerId} AND organization_id = ${organizationId}
           AND deleted_at IS NULL
        RETURNING ${cardColumns(organizationId)}`,
  );
  const row = res.rows[0] as Raw | undefined;
  return row ? toRow(row) : null;
}

// ---------------------------------------------------------------------------
// A customer's facts
// ---------------------------------------------------------------------------

export interface FactRow {
  id: string;
  organization_id: string;
  customer_id: string;
  fact_key: string;
  fact_value: string;
  category: string | null;
  confidence: string | null;
  source_type: string;
  is_private: boolean;
}

export async function listFacts(orgId: string, customerId: string): Promise<FactRow[]> {
  const res = await getDb().execute(
    sql`SELECT id, organization_id, customer_id, fact_key, fact_value,
               category, confidence, source_type, is_private
          FROM customer_facts
         WHERE organization_id = ${orgId} AND customer_id = ${customerId}
           AND superseded_by IS NULL
         ORDER BY created_at ASC`,
  );
  return res.rows as unknown as FactRow[];
}

export async function createFact(
  orgId: string,
  customerId: string,
  input: FactCreate,
): Promise<FactRow> {
  const id = uuidv7();
  await getDb().execute(
    sql`INSERT INTO customer_facts
          (id, organization_id, customer_id, fact_key, fact_value, category,
           confidence, source_type, is_private)
        VALUES (${id}, ${orgId}, ${customerId}, ${input.fact_key},
                ${input.fact_value}, ${input.category ?? null},
                ${input.confidence ?? null}, ${input.source_type},
                ${input.is_private ?? false})`,
  );
  const res = await getDb().execute(
    sql`SELECT id, organization_id, customer_id, fact_key, fact_value,
               category, confidence, source_type, is_private
          FROM customer_facts WHERE id = ${id} LIMIT 1`,
  );
  return res.rows[0] as unknown as FactRow;
}
