/**
 * Unit — the statements of the customers repository
 * (src/modules/customers/repository.ts): what each one sends to the database,
 * as text and parameters. The database handle is a recorder; the statements
 * run against a real Postgres in test/integration/customers-routes.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization, as a parameter, and
 *    leaves a deleted customer out;
 *  - a list and a search answer the id, the name and the end of the phone: the
 *    whole phone, the e-mail and the notes do not leave the database;
 *  - the channel's phone is read by one rule, by the channel's own
 *    organization, in the card, the list and the search, and never written;
 *  - the count and the page of a list use one condition, with the same
 *    parameters, and the page has a stable order;
 *  - what a person typed to search is never part of a statement's text: it
 *    travels as a parameter, so a trace of the statement does not hold it;
 *  - a write sets the fields given and nothing else, and raises the revision
 *    by one; a new customer starts at revision 1.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { planCustomerSearch } from "@/modules/customers/policy.js";
import {
  type CustomersDbOrTx,
  findCustomer,
  insertCustomer,
  listCustomerPage,
  lockCustomer,
  writeCustomer,
} from "@/modules/customers/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f7000";
const CUSTOMER = "01890a5d-ac96-774b-bcce-b302099f7005";
const NAME = "Test Customer Zircon";
const PHONE = "+00 (12) 3456-7890";
const EMAIL = "customer.zircon@example.com";
const NOTES = "Synthetic note about the customer";

/**
 * The one rule of a customer's channel phone: `$n` is the organization, and
 * `which` what narrows it to some customers.
 */
const channelPhones = (n: number, which = "") =>
  `SELECT DISTINCT ON (customer_id) customer_id, phone_number FROM customer_channels WHERE organization_id = $${n} AND btrim(phone_number) <> ''${which} ORDER BY customer_id, is_primary DESC, created_at, id`;
/** The card's columns; `$n` is the organization of the channel. */
const cardColumns = (n: number) =>
  `id, organization_id, full_name, preferred_name, primary_phone, (SELECT channel.phone_number FROM (${channelPhones(n, " AND customer_id = customers.id")}) channel ) AS channel_phone, primary_email, notes_internal, ai_opt_out, status, revision`;

const execute = vi.fn();
const db = { execute } as unknown as CustomersDbOrTx;

function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

/** The condition on the customers: from its WHERE to the order of a page, the lock or the end. */
function conditionOf(sql: string): string {
  const match =
    / FROM customers WHERE (.*?)(?: ORDER BY lower\(full_name\).*| FOR UPDATE| RETURNING .*)?$/.exec(
      sql,
    );
  if (!match) throw new Error(`no condition in: ${sql}`);
  return match[1]!;
}

const CARD = {
  id: CUSTOMER,
  organization_id: ORG,
  full_name: NAME,
  preferred_name: null,
  primary_phone: PHONE,
  channel_phone: null,
  primary_email: EMAIL,
  notes_internal: NOTES,
  ai_opt_out: false,
  status: "active",
  revision: 3,
};

/** The database's answers to a list: the count, then the page. */
function answering(total: number, rows: unknown[] = []) {
  execute.mockResolvedValueOnce({ rows: [{ total }] }).mockResolvedValueOnce({ rows });
}

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("a page of the list", () => {
  it("answers the id, the name and the end of the phone, and nothing else of a customer", async () => {
    answering(1, [
      // Whatever the database handed back, a line never carries more.
      {
        id: CUSTOMER,
        full_name: NAME,
        phone_tail: "7890",
        primary_phone: PHONE,
        notes_internal: NOTES,
      },
    ]);
    const page = await listCustomerPage(db, ORG, null, 1, 25);
    expect(page).toEqual({
      rows: [{ id: CUSTOMER, full_name: NAME, phone_tail: "7890" }],
      total: 1,
    });
    const { sql } = sent(1);
    // The page is chosen first; what leaves the database is said after it.
    const answered = sql.slice(sql.indexOf(") SELECT ") + ") SELECT ".length);
    expect(answered.slice(0, answered.indexOf(" FROM page"))).toBe(
      "page.id, page.full_name, substring(regexp_replace(coalesce(nullif(btrim(page.primary_phone), ''), channel.phone_number), '[^0-9]', '', 'g') from '[0-9]{4}$') AS phone_tail",
    );
    expect(sql).not.toMatch(/primary_email|notes_internal|preferred_name|\*/);
  });

  it("reads the channels of the page's customers only, once, by the organization", async () => {
    answering(1);
    await listCustomerPage(db, ORG, null, 1, 25);
    const { sql, params } = sent(1);
    expect(sql).toContain(
      `LEFT JOIN (${channelPhones(4, " AND customer_id IN (SELECT id FROM page)")}) channel ON channel.customer_id = page.id`,
    );
    expect(sql.match(/customer_channels/g)).toHaveLength(1);
    expect(params[3]).toBe(ORG);
    // The count needs no channel.
    expect(sent(0).sql).not.toContain("customer_channels");
  });

  it("is the organization's, without the deleted, as a parameter", async () => {
    answering(40);
    await listCustomerPage(db, ORG, null, 2, 10);
    const count = sent(0);
    const page = sent(1);
    expect(count.sql).toBe(
      "SELECT count(*)::int AS total FROM customers WHERE organization_id = $1 AND deleted_at IS NULL",
    );
    expect(count.params).toEqual([ORG]);
    expect(conditionOf(page.sql)).toBe("organization_id = $1 AND deleted_at IS NULL");
    expect(page.params).toEqual([ORG, 10, 10, ORG]);
  });

  it("orders by the name ignoring case, then the name, then the id", async () => {
    answering(3);
    await listCustomerPage(db, ORG, null, 1, 25);
    expect(sent(1).sql).toContain(
      " ORDER BY lower(full_name), full_name, id LIMIT $2 OFFSET $3 ) SELECT ",
    );
    // The page keeps its order after its channels are read.
    expect(sent(1).sql).toMatch(/ ORDER BY lower\(page\.full_name\), page\.full_name, page\.id$/);
  });

  it("starts each page where the one before ended", async () => {
    for (const [page, perPage, offset] of [
      [1, 25, 0],
      [2, 25, 25],
      [3, 10, 20],
      [7, 100, 600],
    ] as const) {
      execute.mockReset();
      answering(1000);
      await listCustomerPage(db, ORG, null, page, perPage);
      expect(sent(1).params, `page ${page}`).toEqual([ORG, perPage, offset, ORG]);
    }
  });

  it("a page past the last customer is empty with the same total, and is not read", async () => {
    answering(30);
    expect(await listCustomerPage(db, ORG, null, 3, 25)).toEqual({ rows: [], total: 30 });
    expect(execute).toHaveBeenCalledTimes(1);
    execute.mockReset();
    answering(0);
    expect(await listCustomerPage(db, ORG, null, 1, 25)).toEqual({ rows: [], total: 0 });
    expect(execute).toHaveBeenCalledTimes(1);
    // The last page, with one customer on it, is read.
    execute.mockReset();
    answering(51, [{ id: CUSTOMER, full_name: NAME, phone_tail: null }]);
    expect((await listCustomerPage(db, ORG, null, 3, 25)).rows).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("a customer without a phone, or with too few digits, has no end of phone", async () => {
    answering(2, [
      { id: CUSTOMER, full_name: NAME, phone_tail: null },
      { id: ORG, full_name: "Other", phone_tail: undefined },
    ]);
    const { rows } = await listCustomerPage(db, ORG, null, 1, 25);
    expect(rows.map((row) => row.phone_tail)).toEqual([null, null]);
  });
});

describe("a search", () => {
  it("counts and lists by one condition, with the same parameters", async () => {
    for (const term of ["mar", "Ana 123", "(12) 3456", "100%"]) {
      execute.mockReset();
      answering(60);
      await listCustomerPage(db, ORG, planCustomerSearch(term), 2, 25);
      const count = sent(0);
      const page = sent(1);
      expect(conditionOf(page.sql), term).toBe(conditionOf(count.sql));
      // The page's parameters are the count's, then the size, the start and the channels' organization.
      expect(page.params, term).toEqual([...count.params, 25, 25, ORG]);
      expect(
        count.sql.startsWith("SELECT count(*)::int AS total FROM customers WHERE "),
        term,
      ).toBe(true);
    }
  });

  it("by the name only, under three digits", async () => {
    answering(1);
    await listCustomerPage(db, ORG, planCustomerSearch("mar"), 1, 25);
    const { sql, params } = sent(0);
    expect(conditionOf(sql)).toBe(
      "organization_id = $1 AND deleted_at IS NULL AND full_name ILIKE $2 ESCAPE '\\'",
    );
    expect(params).toEqual([ORG, "%mar%"]);
  });

  it("by the name or the digits of either phone, from three digits on, inside the organization", async () => {
    answering(1);
    await listCustomerPage(db, ORG, planCustomerSearch("(12) 3456"), 1, 25);
    const { sql, params } = sent(0);
    // The ways of finding are in one pair of brackets: the organization holds for all,
    // and once more for the channels.
    expect(conditionOf(sql)).toBe(
      `organization_id = $1 AND deleted_at IS NULL AND (full_name ILIKE $2 ESCAPE '\\' OR regexp_replace(coalesce(primary_phone, ''), '[^0-9]', '', 'g') LIKE $3 OR id IN (SELECT channel.customer_id FROM (${channelPhones(4)}) channel WHERE regexp_replace(channel.phone_number, '[^0-9]', '', 'g') LIKE $5))`,
    );
    expect(params).toEqual([ORG, "%(12) 3456%", "%123456%", ORG, "%123456%"]);
  });

  it("what was typed is a parameter, never a part of the statement", async () => {
    const terms = ["Zircon", "zircon' OR '1'='1", "100%", "a_b", "back\\slash", "3456-7890", "%%"];
    for (const term of terms) {
      execute.mockReset();
      answering(5, [{ id: CUSTOMER, full_name: NAME, phone_tail: "7890" }]);
      await listCustomerPage(db, ORG, planCustomerSearch(term), 1, 25);
      for (const call of [0, 1]) {
        const { sql, params } = sent(call);
        expect(sql, `${term} #${call}`).not.toContain(term);
        const digits = term.replace(/[^0-9]/g, "");
        if (digits.length >= 3) expect(sql, `${term} #${call}`).not.toContain(digits);
        // Every value is behind a placeholder: the text has no quoted value of its own
        // but the fixed patterns of the phone's digits and the escape character.
        expect(
          sql.replace(/'\[\^0-9\]'|''|'g'|'\[0-9\]\{4\}\$'|'\\'/g, ""),
          `${term} #${call}`,
        ).not.toContain("'");
        expect(params[0], term).toBe(ORG);
      }
      // The two statements of one search have the same text for every term.
      expect(sent(0).sql).toMatch(/full_name ILIKE \$2 ESCAPE '\\'/);
    }
  });

  it("takes the wildcards a person typed as letters", async () => {
    answering(0);
    await listCustomerPage(db, ORG, planCustomerSearch("50%_\\"), 1, 25);
    expect(sent(0).params).toEqual([ORG, "%50\\%\\_\\\\%"]);
    expect(sent(0).sql).toContain("ESCAPE '\\'");
  });
});

describe("one customer", () => {
  it("is read by the organization and the id, never deleted, with the card's columns", async () => {
    execute.mockResolvedValue({
      rows: [{ ...CARD, created_at: "2026-01-01", risk_flags_json: {} }],
    });
    const row = await findCustomer(db, ORG, CUSTOMER);
    const { sql, params } = sent();
    expect(sql).toBe(
      `SELECT ${cardColumns(1)} FROM customers WHERE id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
    );
    expect(params).toEqual([ORG, CUSTOMER, ORG]);
    // Only the declared fields: nothing else the row holds is passed on.
    expect(row).toEqual(CARD);
    execute.mockResolvedValue({ rows: [] });
    expect(await findCustomer(db, ORG, CUSTOMER)).toBeNull();
  });

  it("is locked for a write by the organization and the id, never deleted", async () => {
    execute.mockResolvedValue({ rows: [CARD] });
    const row = await lockCustomer(db, ORG, CUSTOMER);
    const { sql, params } = sent();
    expect(conditionOf(sql)).toBe("id = $2 AND organization_id = $3 AND deleted_at IS NULL");
    expect(sql.endsWith(" FOR UPDATE")).toBe(true);
    expect(params).toEqual([ORG, CUSTOMER, ORG]);
    expect(row).toEqual(CARD);
    execute.mockResolvedValue({ rows: [] });
    expect(await lockCustomer(db, ORG, CUSTOMER)).toBeNull();
  });
});

describe("the writes", () => {
  const VALUES = {
    full_name: NAME,
    preferred_name: null,
    primary_phone: PHONE,
    primary_email: EMAIL,
    notes_internal: NOTES,
    ai_opt_out: false,
  };

  it("stores a new customer in the organization, at revision 1", async () => {
    execute.mockResolvedValue({ rows: [{ ...CARD, revision: 1 }] });
    const row = await insertCustomer(db, ORG, VALUES);
    const { sql, params } = sent();
    expect(sql).toContain(
      "INSERT INTO customers (id, organization_id, full_name, preferred_name, primary_phone, primary_email, notes_internal, ai_opt_out, revision) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)",
    );
    expect(params.slice(1)).toEqual([ORG, NAME, null, PHONE, EMAIL, NOTES, false, ORG]);
    // The id is made here, a UUID version 7.
    expect(params[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(row.revision).toBe(1);
  });

  it("writes the fields given and no other, and raises the revision by one", async () => {
    execute.mockResolvedValue({ rows: [{ ...CARD, revision: 4 }] });
    const row = await writeCustomer(db, ORG, CUSTOMER, { primary_phone: null });
    const { sql, params } = sent();
    expect(sql).toBe(
      `UPDATE customers SET primary_phone = $1, revision = revision + 1, updated_at = now() WHERE id = $2 AND organization_id = $3 AND deleted_at IS NULL RETURNING ${cardColumns(4)}`,
    );
    expect(params).toEqual([null, CUSTOMER, ORG, ORG]);
    expect(row?.revision).toBe(4);
  });

  it("writes every field a change may write, each as a parameter", async () => {
    await writeCustomer(db, ORG, CUSTOMER, {
      ...VALUES,
      preferred_name: "Tester",
      ai_opt_out: true,
    });
    const { sql, params } = sent();
    expect(sql).toContain(
      "SET full_name = $1, preferred_name = $2, primary_phone = $3, primary_email = $4, notes_internal = $5, ai_opt_out = $6, revision = revision + 1, updated_at = now() WHERE id = $7 AND organization_id = $8",
    );
    expect(params).toEqual([NAME, "Tester", PHONE, EMAIL, NOTES, true, CUSTOMER, ORG, ORG]);
    for (const value of [NAME, PHONE, EMAIL, NOTES]) expect(sql).not.toContain(value);
  });

  it("answers null when the customer is not the organization's", async () => {
    execute.mockResolvedValue({ rows: [] });
    expect(await writeCustomer(db, ORG, CUSTOMER, { full_name: NAME })).toBeNull();
  });
});
