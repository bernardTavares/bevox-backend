/**
 * Unit — the statements of the customers repository
 * (src/modules/customers/repository.ts): what each one sends to the database,
 * as text and parameters. The database handle is a recorder; the statements
 * run against a real Postgres in test/integration/customers-routes.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization, as a parameter, and
 *    leaves a deleted customer out;
 *  - a list and a search read the id, the name and the end of the phone: the
 *    whole phone, the e-mail and the notes are not among the columns read;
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

const execute = vi.fn();
const db = { execute } as unknown as CustomersDbOrTx;

function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

/** The condition of a statement: what stands between its WHERE and what follows it. */
function conditionOf(sql: string): string {
  const match = / WHERE (.*?)(?: ORDER BY | FOR UPDATE| RETURNING |$)/.exec(sql);
  if (!match) throw new Error(`no condition in: ${sql}`);
  return match[1]!;
}

const CARD = {
  id: CUSTOMER,
  organization_id: ORG,
  full_name: NAME,
  preferred_name: null,
  primary_phone: PHONE,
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
  it("reads the id, the name and the end of the phone, and nothing else of a customer", async () => {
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
    const columns = sql.slice("SELECT ".length, sql.indexOf(" FROM customers"));
    expect(columns).toBe(
      "id, full_name, substring(regexp_replace(primary_phone, '[^0-9]', '', 'g') from '[0-9]{4}$') AS phone_tail",
    );
    expect(sql).not.toMatch(/primary_email|notes_internal|preferred_name|\*/);
    // The phone appears once, inside the expression that keeps four digits of it.
    expect(sql.match(/primary_phone/g)).toHaveLength(1);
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
    expect(page.params).toEqual([ORG, 10, 10]);
  });

  it("orders by the name ignoring case, then the name, then the id", async () => {
    answering(3);
    await listCustomerPage(db, ORG, null, 1, 25);
    expect(sent(1).sql).toMatch(
      / ORDER BY lower\(full_name\), full_name, id LIMIT \$2 OFFSET \$3$/,
    );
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
      expect(sent(1).params, `page ${page}`).toEqual([ORG, perPage, offset]);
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
      // The page's parameters are the count's, then the size and the start.
      expect(page.params, term).toEqual([...count.params, 25, 25]);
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

  it("by the name or the digits of the phone, from three digits on, inside the organization", async () => {
    answering(1);
    await listCustomerPage(db, ORG, planCustomerSearch("(12) 3456"), 1, 25);
    const { sql, params } = sent(0);
    // The two ways of finding are in one pair of brackets: the organization holds for both.
    expect(conditionOf(sql)).toBe(
      "organization_id = $1 AND deleted_at IS NULL AND (full_name ILIKE $2 ESCAPE '\\' OR regexp_replace(coalesce(primary_phone, ''), '[^0-9]', '', 'g') LIKE $3)",
    );
    expect(params).toEqual([ORG, "%(12) 3456%", "%123456%"]);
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
      "SELECT id, organization_id, full_name, preferred_name, primary_phone, primary_email, notes_internal, ai_opt_out, status, revision FROM customers WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL",
    );
    expect(params).toEqual([CUSTOMER, ORG]);
    // Only the declared fields: nothing else the row holds is passed on.
    expect(row).toEqual(CARD);
    execute.mockResolvedValue({ rows: [] });
    expect(await findCustomer(db, ORG, CUSTOMER)).toBeNull();
  });

  it("is locked for a write by the organization and the id, never deleted", async () => {
    execute.mockResolvedValue({ rows: [CARD] });
    const row = await lockCustomer(db, ORG, CUSTOMER);
    const { sql, params } = sent();
    expect(conditionOf(sql)).toBe("id = $1 AND organization_id = $2 AND deleted_at IS NULL");
    expect(sql.endsWith(" FOR UPDATE")).toBe(true);
    expect(params).toEqual([CUSTOMER, ORG]);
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
    expect(params.slice(1)).toEqual([ORG, NAME, null, PHONE, EMAIL, NOTES, false]);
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
      "UPDATE customers SET primary_phone = $1, revision = revision + 1, updated_at = now() WHERE id = $2 AND organization_id = $3 AND deleted_at IS NULL RETURNING id, organization_id, full_name, preferred_name, primary_phone, primary_email, notes_internal, ai_opt_out, status, revision",
    );
    expect(params).toEqual([null, CUSTOMER, ORG]);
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
    expect(params).toEqual([NAME, "Tester", PHONE, EMAIL, NOTES, true, CUSTOMER, ORG]);
    for (const value of [NAME, PHONE, EMAIL, NOTES]) expect(sql).not.toContain(value);
  });

  it("answers null when the customer is not the organization's", async () => {
    execute.mockResolvedValue({ rows: [] });
    expect(await writeCustomer(db, ORG, CUSTOMER, { full_name: NAME })).toBeNull();
  });
});
