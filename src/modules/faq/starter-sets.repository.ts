/**
 * Repository — the FAQ starter sets (tables `faq_starter_sets`,
 * `faq_starter_set_items`, `faq_starter_set_changes`). Platform data, not
 * scoped by organization: only staff reads and writes it. Parameterized SQL
 * via getDb() (no static @db import — flat-dist alias gate, R3). Every query
 * lists the columns it returns.
 *
 * The writes take a database or a transaction handle; every timestamp is a
 * parameter, never `now()` of the database.
 */

import { type SQL, sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { uuidv7 } from "@/shared/uuid.js";

import type { FaqStarterSetFields, FaqStarterSetItemInput } from "./starter-sets-policy.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type StarterSetDbOrTx = Db | Tx;

export interface FaqStarterSetRow {
  id: string;
  name: string;
  niche: string;
  language: string;
  description: string;
  active: boolean;
  revision: number;
  created_by_staff_id: string;
  updated_by_staff_id: string;
  created_at: Date;
  updated_at: Date;
}

/** One line of the list, with how many items the set has. */
export type FaqStarterSetSummaryRow = Omit<
  FaqStarterSetRow,
  "created_by_staff_id" | "updated_by_staff_id"
> & { item_count: number };

export interface FaqStarterSetItemRow {
  position: number;
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}

export interface FaqStarterSetListFilters {
  active?: boolean | undefined;
  niche?: string | undefined;
}

const SET_COLUMNS = sql`
  id, name, niche, language, description, active, revision, created_by_staff_id,
  updated_by_staff_id, created_at, updated_at`;

/** Items per INSERT statement: 7 parameters each, well under the driver's limit. */
const ITEMS_PER_STATEMENT = 250;

function iso(at: Date): string {
  return at.toISOString();
}

function textArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::text[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
}

/**
 * One page of sets, by name, and the number of sets the filters match.
 * `niche` is compared trimmed and ignoring case.
 */
export async function listStarterSetsPage(
  db: StarterSetDbOrTx,
  filters: FaqStarterSetListFilters,
  page: number,
  perPage: number,
): Promise<{ rows: FaqStarterSetSummaryRow[]; total: number }> {
  const conds: SQL[] = [];
  if (filters.active !== undefined) conds.push(sql`s.active = ${filters.active}`);
  if (filters.niche !== undefined) {
    conds.push(sql`lower(btrim(s.niche)) = lower(btrim(${filters.niche}))`);
  }
  const where = conds.length > 0 ? sql`WHERE ${sql.join(conds, sql` AND `)}` : sql``;
  const offset = (page - 1) * perPage;

  const totalRes = await db.execute(
    sql`SELECT COUNT(*)::int AS total FROM faq_starter_sets s ${where}`,
  );
  const dataRes = await db.execute(
    sql`SELECT s.id, s.name, s.niche, s.language, s.description, s.active, s.revision,
               (SELECT COUNT(*)::int FROM faq_starter_set_items i WHERE i.set_id = s.id)
                 AS item_count,
               s.created_at, s.updated_at
          FROM faq_starter_sets s
          ${where}
         ORDER BY s.name, s.id
         LIMIT ${perPage} OFFSET ${offset}`,
  );
  const total = Number((totalRes.rows[0] as { total: number } | undefined)?.total ?? 0);
  return { rows: dataRes.rows as unknown as FaqStarterSetSummaryRow[], total };
}

/**
 * One set, or null. `forUpdate` locks its row until the transaction ends;
 * `forShare` keeps it from being changed until then, while others may read
 * it the same way (an organization applying it while another does).
 */
export async function getStarterSet(
  db: StarterSetDbOrTx,
  id: string,
  options: { forUpdate?: boolean; forShare?: boolean } = {},
): Promise<FaqStarterSetRow | null> {
  const lock = options.forUpdate ? sql`FOR UPDATE` : options.forShare ? sql`FOR SHARE` : sql``;
  const res = await db.execute(
    sql`SELECT ${SET_COLUMNS} FROM faq_starter_sets WHERE id = ${id} ${lock}`,
  );
  return (res.rows[0] as unknown as FaqStarterSetRow | undefined) ?? null;
}

/** One active set as an organization sees it in the list, with the organization's niche. */
export interface FaqActiveStarterSetRow {
  id: string;
  name: string;
  niche: string;
  language: string;
  description: string;
  item_count: number;
  /** The niche of the organization that asks; null when it does not exist. */
  organization_niche: string | null;
}

/**
 * Every active set, by name, with how many items it has, and the niche of
 * the organization that asks, in one statement. No page: the sets are few.
 */
export async function listActiveStarterSets(
  db: StarterSetDbOrTx,
  organizationId: string,
): Promise<FaqActiveStarterSetRow[]> {
  const res = await db.execute(
    sql`SELECT s.id, s.name, s.niche, s.language, s.description,
               (SELECT COUNT(*)::int FROM faq_starter_set_items i WHERE i.set_id = s.id)
                 AS item_count,
               (SELECT o.niche FROM organizations o WHERE o.id = ${organizationId})
                 AS organization_niche
          FROM faq_starter_sets s
         WHERE s.active
         ORDER BY s.name, s.id`,
  );
  return res.rows as unknown as FaqActiveStarterSetRow[];
}

/** The items of a set, by position. */
export async function listStarterSetItems(
  db: StarterSetDbOrTx,
  setId: string,
): Promise<FaqStarterSetItemRow[]> {
  const res = await db.execute(
    sql`SELECT position, question, answer, category, keywords, sensitive
          FROM faq_starter_set_items
         WHERE set_id = ${setId}
         ORDER BY position`,
  );
  return res.rows as unknown as FaqStarterSetItemRow[];
}

/** Writes a new set at revision 1; returns it. */
export async function insertStarterSet(
  db: StarterSetDbOrTx,
  input: { id: string; fields: FaqStarterSetFields; actorStaffId: string; at: Date },
): Promise<FaqStarterSetRow> {
  const f = input.fields;
  const res = await db.execute(
    sql`INSERT INTO faq_starter_sets
          (id, name, niche, language, description, active, revision, created_by_staff_id,
           updated_by_staff_id, created_at, updated_at)
        VALUES (${input.id}, ${f.name}, ${f.niche}, ${f.language}, ${f.description},
                ${f.active}, 1, ${input.actorStaffId}, ${input.actorStaffId},
                ${iso(input.at)}::timestamptz, ${iso(input.at)}::timestamptz)
     RETURNING ${SET_COLUMNS}`,
  );
  return res.rows[0] as unknown as FaqStarterSetRow;
}

/**
 * Writes the fields of a set, steps its revision by one and records who
 * changed it and when; returns it.
 */
export async function updateStarterSet(
  db: StarterSetDbOrTx,
  input: { id: string; fields: FaqStarterSetFields; actorStaffId: string; at: Date },
): Promise<FaqStarterSetRow> {
  const f = input.fields;
  const res = await db.execute(
    sql`UPDATE faq_starter_sets
           SET name = ${f.name},
               niche = ${f.niche},
               language = ${f.language},
               description = ${f.description},
               active = ${f.active},
               revision = revision + 1,
               updated_by_staff_id = ${input.actorStaffId},
               updated_at = ${iso(input.at)}::timestamptz
         WHERE id = ${input.id}
     RETURNING ${SET_COLUMNS}`,
  );
  return res.rows[0] as unknown as FaqStarterSetRow;
}

/** Removes every item of a set (before its list is replaced). */
export async function deleteStarterSetItems(db: StarterSetDbOrTx, setId: string): Promise<void> {
  await db.execute(sql`DELETE FROM faq_starter_set_items WHERE set_id = ${setId}`);
}

/** Writes the items of a set, a few hundred per statement. */
export async function insertStarterSetItems(
  db: StarterSetDbOrTx,
  setId: string,
  items: readonly FaqStarterSetItemInput[],
): Promise<void> {
  for (let start = 0; start < items.length; start += ITEMS_PER_STATEMENT) {
    const values = items.slice(start, start + ITEMS_PER_STATEMENT).map(
      (item) =>
        sql`(${uuidv7()}, ${setId}, ${item.position}, ${item.question}, ${item.questionKey},
             ${item.answer}::text, ${item.category}::text, ${textArray(item.keywords)},
             ${item.sensitive})`,
    );
    await db.execute(
      sql`INSERT INTO faq_starter_set_items
            (id, set_id, position, question, question_key, answer, category, keywords,
             sensitive)
          VALUES ${sql.join(values, sql`, `)}`,
    );
  }
}

/** Writes one row of the change log of a set. */
export async function insertStarterSetChange(
  db: StarterSetDbOrTx,
  input: {
    setId: string;
    action: "created" | "updated";
    actorStaffId: string;
    reason: string;
    before: unknown;
    after: unknown;
    at: Date;
  },
): Promise<void> {
  const json = (value: unknown) => (value === null ? null : JSON.stringify(value));
  await db.execute(
    sql`INSERT INTO faq_starter_set_changes
          (id, set_id, action, actor_staff_id, reason, before_json, after_json, created_at)
        VALUES (${uuidv7()}, ${input.setId}, ${input.action}, ${input.actorStaffId},
                ${input.reason}, ${json(input.before)}::jsonb, ${json(input.after)}::jsonb,
                ${iso(input.at)}::timestamptz)`,
  );
}
