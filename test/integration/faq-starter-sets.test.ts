/**
 * Integration test — the staff routes of the FAQ starter sets:
 *
 *   GET   /api/v1/staff/faq-starter-sets
 *   GET   /api/v1/staff/faq-starter-sets/{set_id}
 *   POST  /api/v1/staff/faq-starter-sets
 *   PATCH /api/v1/staff/faq-starter-sets/{set_id}
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the real HTTP module through `app.inject`, with
 * real staff sessions for the three roles. Checks the roles on the four
 * routes, a creation read back with its items in order, the list with its
 * filters, a change (stale revision, a change, no change, items replaced,
 * turning a set off), the rows of the change log (action, staff id, reason,
 * before and after), the repeated question, and a set of 500 items at their
 * limits accepted while 501 is refused. Nothing here touches an organization
 * or the audit trail. Each case removes every starter set.
 *
 * Fixtures are an invented bakery.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/faq-starter-sets.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance } from "fastify";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";
const PASSWORD = "correct horse battery staple";

const URL_SETS = "/api/v1/staff/faq-starter-sets";
const UNKNOWN_SET = "01890a5d-ac96-774b-bcce-b302099aff00";

const SET_KEYS = [
  "active",
  "created_at",
  "description",
  "id",
  "item_count",
  "items",
  "language",
  "name",
  "niche",
  "revision",
  "updated_at",
];
const ITEM_KEYS = ["answer", "category", "keywords", "position", "question", "sensitive"];

type Role = "admin" | "support" | "observer";

interface Item {
  position: number;
  question: string;
  answer: string | null;
  category: string | null;
  keywords: string[];
  sensitive: boolean;
}
interface StarterSet {
  id: string;
  name: string;
  niche: string;
  language: string;
  description: string;
  active: boolean;
  revision: number;
  item_count: number;
  created_at: string;
  updated_at: string;
  items: Item[];
}
interface Page {
  data: Array<Omit<StarterSet, "items">>;
  pagination: { page: number; per_page: number; total: number; total_pages: number };
}
interface ChangeRow {
  action: string;
  actor_staff_id: string;
  reason: string;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown>;
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;

const tokens: Record<Role, string> = { admin: "", support: "", observer: "" };
const staffIds: Record<Role, string> = { admin: "", support: "", observer: "" };

beforeAll(async () => {
  pgContainer = await new GenericContainer(PG_IMAGE)
    .withEnvironment({ POSTGRES_DB: PG_DB, POSTGRES_USER: PG_USER, POSTGRES_PASSWORD: PG_PASSWORD })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(90_000)
    .start();
  redisContainer = await new GenericContainer(REDIS_IMAGE)
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .withStartupTimeout(60_000)
    .start();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  const redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;
  process.env.NODE_ENV = "test";
  process.env.TEST_AUTH_BYPASS_ENABLED = "true";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.STAFF_JWT_SECRET = "test-staff-jwt-secret-please-rotate-in-prod";
  process.env.STAFF_JWT_ACCESS_TTL = "900";
  process.env.STAFF_REFRESH_TTL_DAYS = "7";
  process.env.BCRYPT_COST = "4";
  // The default limit of items, whatever the machine's environment says.
  process.env.FAQ_IMPORT_MAX_ITEMS = "500";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  const { hashStaffPassword } = await import("@/plugins/staff-auth.js");
  const { uuidv7 } = await import("@/shared/uuid.js");

  const hash = await hashStaffPassword(PASSWORD);
  for (const role of ["admin", "support", "observer"] as const) {
    const email = `${role}@bevox.test`;
    staffIds[role] = uuidv7();
    await pool.query(
      `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
       VALUES ($1,$2,$3,$4,$5,'',true)`,
      [staffIds[role], email, `Staff ${role}`, hash, `bevox_${role}`],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/staff/sessions",
      payload: { email, password: PASSWORD },
    });
    expect(res.statusCode, res.body).toBe(200);
    tokens[role] = (res.json() as { access_token: string }).access_token;
  }
}, 180_000);

afterEach(async () => {
  await pool.query(`DELETE FROM faq_starter_set_changes`);
  await pool.query(`DELETE FROM faq_starter_sets`);
});

afterAll(async () => {
  await app?.close();
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  const { closeQueues } = await import("@/lib/queues.js");
  await closeQueues();
  const { closeRedis } = await import("@/lib/redis.js");
  await closeRedis();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

// ----- Helpers -----

function auth(role?: Role): Record<string, string> {
  return role ? { authorization: `Bearer ${tokens[role]}` } : {};
}

function listSets(query = "", role?: Role) {
  return app.inject({ method: "GET", url: `${URL_SETS}${query}`, headers: auth(role) });
}

function getSet(id: string, role?: Role) {
  return app.inject({ method: "GET", url: `${URL_SETS}/${id}`, headers: auth(role) });
}

function postSet(payload: unknown, role?: Role) {
  return app.inject({
    method: "POST",
    url: URL_SETS,
    headers: { ...auth(role), "content-type": "application/json" },
    payload: JSON.stringify(payload),
  });
}

function patchSet(id: string, payload: unknown, role?: Role) {
  return app.inject({
    method: "PATCH",
    url: `${URL_SETS}/${id}`,
    headers: { ...auth(role), "content-type": "application/json" },
    payload: JSON.stringify(payload),
  });
}

const SUNDAY = {
  question: "Do you open on Sundays?",
  answer: "Yes, from seven to noon.",
  category: "Hours",
  keywords: ["sunday", "hours"],
  sensitive: false,
};
const CROISSANT = { question: "Do you sell croissants?", answer: "Every morning." };
const GLUTEN = { question: "Do you have gluten-free bread?", sensitive: true };

function body(patch: Record<string, unknown> = {}) {
  return {
    reason: "First set for bakeries",
    name: "Bakery basics",
    niche: "bakery",
    language: "pt-BR",
    items: [SUNDAY, CROISSANT],
    ...patch,
  };
}

async function create(patch: Record<string, unknown> = {}): Promise<StarterSet> {
  const res = await postSet(body(patch), "admin");
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as StarterSet;
}

async function changesOf(setId: string): Promise<ChangeRow[]> {
  const { rows } = await pool.query<ChangeRow>(
    `SELECT action, actor_staff_id, reason, before_json, after_json
       FROM faq_starter_set_changes
      WHERE set_id = $1
      ORDER BY created_at, id`,
    [setId],
  );
  return rows;
}

/** `count` items at every limit of a FAQ item, each question distinct. */
function itemsAtLimits(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    question: `Bakery question ${i} `.padEnd(500, "q"),
    answer: "a".repeat(4000),
    category: "c".repeat(80),
    keywords: Array.from({ length: 20 }, (_, k) => `${k}`.padEnd(60, "k")),
    sensitive: i % 2 === 0,
  }));
}

// ----- Roles -----

describe("roles on the four routes", () => {
  it("the three staff roles read; only bevox_admin writes; no token is 401", async () => {
    const set = await create();
    for (const role of ["admin", "support", "observer"] as const) {
      expect((await listSets("", role)).statusCode, role).toBe(200);
      expect((await getSet(set.id, role)).statusCode, role).toBe(200);
    }
    for (const role of ["support", "observer"] as const) {
      expect((await postSet(body({ name: `By ${role}` }), role)).statusCode, role).toBe(403);
      expect(
        (await patchSet(set.id, { reason: "try", base_revision: 1, active: false }, role))
          .statusCode,
        role,
      ).toBe(403);
    }
    expect((await listSets()).statusCode).toBe(401);
    expect((await getSet(set.id)).statusCode).toBe(401);
    expect((await postSet(body())).statusCode).toBe(401);
    expect(
      (await patchSet(set.id, { reason: "x", base_revision: 1, active: false })).statusCode,
    ).toBe(401);

    // Nothing the refused writes asked for was written.
    const { rows } = await pool.query(`SELECT name, revision, active FROM faq_starter_sets`);
    expect(rows).toEqual([{ name: "Bakery basics", revision: 1, active: true }]);
    expect(await changesOf(set.id)).toHaveLength(1);
  });
});

// ----- Creation and read -----

describe("POST and GET one", () => {
  it("creates a set and reads it back with its items in order", async () => {
    const created = await create({
      description: "  What a bakery is asked.  ",
      items: [GLUTEN, SUNDAY, CROISSANT],
    });
    expect(Object.keys(created).sort()).toEqual(SET_KEYS);
    expect(created).toMatchObject({
      name: "Bakery basics",
      niche: "bakery",
      language: "pt-BR",
      description: "What a bakery is asked.",
      active: true,
      revision: 1,
      item_count: 3,
    });
    expect(Object.keys(created.items[0]!).sort()).toEqual(ITEM_KEYS);
    expect(created.items).toEqual([
      {
        position: 1,
        question: GLUTEN.question,
        answer: null,
        category: null,
        keywords: [],
        sensitive: true,
      },
      { position: 2, ...SUNDAY },
      {
        position: 3,
        question: CROISSANT.question,
        answer: "Every morning.",
        category: null,
        keywords: [],
        sensitive: false,
      },
    ]);

    const read = await getSet(created.id, "observer");
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toEqual(created);

    const { rows } = await pool.query(
      `SELECT position, question_key FROM faq_starter_set_items WHERE set_id = $1 ORDER BY position`,
      [created.id],
    );
    expect(rows).toEqual([
      { position: 1, question_key: "do you have gluten-free bread?" },
      { position: 2, question_key: "do you open on sundays?" },
      { position: 3, question_key: "do you sell croissants?" },
    ]);
    const { rows: setRows } = await pool.query(
      `SELECT created_by_staff_id, updated_by_staff_id FROM faq_starter_sets WHERE id = $1`,
      [created.id],
    );
    expect(setRows).toEqual([
      { created_by_staff_id: staffIds.admin, updated_by_staff_id: staffIds.admin },
    ]);
  });

  it("creates a set with no item, turned off", async () => {
    const created = await create({ items: [], active: false });
    expect(created).toMatchObject({ active: false, item_count: 0, items: [] });
  });

  it("logs the creation: created, the staff id, the reason, nothing before, the set after", async () => {
    const created = await create();
    const changes = await changesOf(created.id);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual({
      action: "created",
      actor_staff_id: staffIds.admin,
      reason: "First set for bakeries",
      before_json: null,
      after_json: {
        revision: 1,
        name: "Bakery basics",
        niche: "bakery",
        language: "pt-BR",
        description: "",
        active: true,
        items: created.items,
      },
    });
  });

  it("answers 404 for an unknown set and 400 for a set_id that is not a UUID", async () => {
    expect((await getSet(UNKNOWN_SET, "admin")).statusCode).toBe(404);
    expect((await getSet("not-a-uuid", "admin")).statusCode).toBe(400);
    expect(
      (await patchSet(UNKNOWN_SET, { reason: "x", base_revision: 1, active: false }, "admin"))
        .statusCode,
    ).toBe(404);
    expect(
      (await patchSet("not-a-uuid", { reason: "x", base_revision: 1, active: false }, "admin"))
        .statusCode,
    ).toBe(400);
  });

  it("refuses a body without reason, with an unknown field or a bad language, and writes nothing", async () => {
    const { reason: _reason, ...withoutReason } = body();
    for (const sent of [
      withoutReason,
      body({ reason: "   " }),
      body({ organization_id: UNKNOWN_SET }),
      body({ language: "not a tag" }),
      body({ name: "" }),
      body({ items: [{ question: "Do you deliver?", price: 3 }] }),
    ]) {
      const res = await postSet(sent, "admin");
      expect(res.statusCode, JSON.stringify(sent)).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe("INVALID_INPUT");
    }
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM faq_starter_sets`);
    expect(rows[0].n).toBe(0);
  });

  it("refuses a question repeated in the set, with the positions and no text", async () => {
    const res = await postSet(
      body({ items: [SUNDAY, CROISSANT, { question: "  do you OPEN on   sundays? " }] }),
      "admin",
    );
    expect(res.statusCode).toBe(400);
    const error = (res.json() as { error: { code: string; details: unknown } }).error;
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.details).toEqual({ field: "items", repeated_positions: [[1, 3]] });
    expect(res.body).not.toContain("Sundays");
    expect(res.body).not.toContain("sundays");
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM faq_starter_set_items`);
    expect(rows[0].n).toBe(0);
  });

  it("accepts a set of 500 items at their limits and refuses 501", async () => {
    const created = await create({ items: itemsAtLimits(500) });
    expect(created.item_count).toBe(500);
    expect(created.items.map((i) => i.position)).toEqual(
      Array.from({ length: 500 }, (_, i) => i + 1),
    );
    const read = (await getSet(created.id, "observer")).json() as StarterSet;
    expect(read.items).toHaveLength(500);
    expect(read.items[499]!.question).toHaveLength(500);
    expect(read.items[499]!.answer).toHaveLength(4000);

    const refused = await postSet(body({ items: itemsAtLimits(501) }), "admin");
    expect(refused.statusCode).toBe(400);
    expect((refused.json() as { error: { details: unknown } }).error.details).toEqual({
      field: "items",
      limit: 500,
      items: 501,
    });

    // A change to 500 items at their limits fits too; to 501 does not.
    const changed = await patchSet(
      created.id,
      { reason: "Replace them all", base_revision: 1, items: itemsAtLimits(500).reverse() },
      "admin",
    );
    expect(changed.statusCode, changed.body.slice(0, 200)).toBe(200);
    const tooMany = await patchSet(
      created.id,
      { reason: "One too many", base_revision: 2, items: itemsAtLimits(501) },
      "admin",
    );
    expect(tooMany.statusCode).toBe(400);
  });
});

// ----- List -----

describe("GET the list", () => {
  it("lists by name with the item count and no items, filtered by active and niche, a page at a time", async () => {
    await create({ name: "Bakery basics", items: [SUNDAY] });
    await create({ name: "Advanced bakery", niche: "Bakery", items: [SUNDAY, CROISSANT] });
    await create({ name: "Cafe set", niche: "Coffee shop", active: false, items: [] });

    const all = await listSets("", "observer");
    expect(all.statusCode, all.body).toBe(200);
    const page = all.json() as Page;
    expect(page.data.map((s) => s.name)).toEqual(["Advanced bakery", "Bakery basics", "Cafe set"]);
    expect(page.data.map((s) => s.item_count)).toEqual([2, 1, 0]);
    expect(Object.keys(page.data[0]!).sort()).toEqual(SET_KEYS.filter((k) => k !== "items"));
    expect(page.pagination).toEqual({ page: 1, per_page: 20, total: 3, total_pages: 1 });

    const off = (await listSets("?active=false", "support")).json() as Page;
    expect(off.data.map((s) => s.name)).toEqual(["Cafe set"]);
    const on = (await listSets("?active=true", "support")).json() as Page;
    expect(on.pagination.total).toBe(2);

    const niche = (await listSets("?niche=%20BAKERY%20", "admin")).json() as Page;
    expect(niche.data.map((s) => s.name)).toEqual(["Advanced bakery", "Bakery basics"]);
    const coffee = (await listSets("?niche=coffee%20shop&active=false", "admin")).json() as Page;
    expect(coffee.data.map((s) => s.name)).toEqual(["Cafe set"]);
    expect(((await listSets("?niche=coffee", "admin")).json() as Page).data).toEqual([]);

    const second = (await listSets("?niche=bakery&page=2&per_page=1", "admin")).json() as Page;
    expect(second.data.map((s) => s.name)).toEqual(["Bakery basics"]);
    expect(second.pagination).toEqual({ page: 2, per_page: 1, total: 2, total_pages: 2 });

    expect((await listSets("?active=maybe", "admin")).statusCode).toBe(400);
  });
});

// ----- Change -----

describe("PATCH", () => {
  it("refuses a stale revision with 409 and the current revision, writing nothing", async () => {
    const set = await create();
    const first = await patchSet(
      set.id,
      { reason: "Rename", base_revision: 1, name: "Bakery essentials" },
      "admin",
    );
    expect(first.statusCode, first.body).toBe(200);

    const stale = await patchSet(
      set.id,
      { reason: "Late rename", base_revision: 1, name: "Other name" },
      "admin",
    );
    expect(stale.statusCode).toBe(409);
    const error = (stale.json() as { error: { code: string; details: Record<string, unknown> } })
      .error;
    expect(error.code).toBe("FAQ_VERSION_CONFLICT");
    expect(error.details).toEqual({ set_id: set.id, current_revision: 2 });

    const read = (await getSet(set.id, "admin")).json() as StarterSet;
    expect(read).toMatchObject({ name: "Bakery essentials", revision: 2 });
    expect(await changesOf(set.id)).toHaveLength(2);
  });

  it("changes the fields, steps the revision, records who and when, and logs before and after", async () => {
    const set = await create();
    const res = await patchSet(
      set.id,
      {
        reason: "Widen it to patisseries",
        base_revision: 1,
        name: "Bakery and patisserie",
        niche: "patisserie",
        language: "en",
        description: "Questions bakeries and patisseries get.",
      },
      "admin",
    );
    expect(res.statusCode, res.body).toBe(200);
    const changed = res.json() as StarterSet;
    expect(changed).toMatchObject({
      name: "Bakery and patisserie",
      niche: "patisserie",
      language: "en",
      description: "Questions bakeries and patisseries get.",
      revision: 2,
      items: set.items,
    });
    expect(new Date(changed.updated_at).getTime()).toBeGreaterThanOrEqual(
      new Date(set.updated_at).getTime(),
    );
    expect(changed.created_at).toBe(set.created_at);

    const changes = await changesOf(set.id);
    expect(changes.map((c) => c.action)).toEqual(["created", "updated"]);
    expect(changes[1]).toMatchObject({
      actor_staff_id: staffIds.admin,
      reason: "Widen it to patisseries",
    });
    expect(changes[1]!.before_json).toEqual(changes[0]!.after_json);
    expect(changes[1]!.after_json).toEqual({
      revision: 2,
      name: "Bakery and patisserie",
      niche: "patisserie",
      language: "en",
      description: "Questions bakeries and patisseries get.",
      active: true,
      items: set.items,
    });
  });

  it("writes nothing for a change that changes nothing, and answers the set as it is", async () => {
    const set = await create();
    const res = await patchSet(
      set.id,
      {
        reason: "Nothing to see",
        base_revision: 1,
        name: set.name,
        niche: set.niche,
        active: true,
        items: [SUNDAY, CROISSANT],
      },
      "admin",
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual(set);
    expect(await changesOf(set.id)).toHaveLength(1);
    const { rows } = await pool.query(
      `SELECT revision, updated_at FROM faq_starter_sets WHERE id = $1`,
      [set.id],
    );
    expect(rows[0].revision).toBe(1);
    expect(new Date(rows[0].updated_at).toISOString()).toBe(set.updated_at);
  });

  it("replaces the whole list of items", async () => {
    const set = await create();
    const res = await patchSet(
      set.id,
      {
        reason: "New questions",
        base_revision: 1,
        items: [GLUTEN, { ...SUNDAY, answer: "Only until ten." }],
      },
      "admin",
    );
    expect(res.statusCode, res.body).toBe(200);
    const changed = res.json() as StarterSet;
    expect(changed.revision).toBe(2);
    expect(changed.items.map((i) => [i.position, i.question, i.answer])).toEqual([
      [1, GLUTEN.question, null],
      [2, SUNDAY.question, "Only until ten."],
    ]);
    expect((await getSet(set.id, "observer")).json()).toEqual(changed);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM faq_starter_set_items WHERE set_id = $1`,
      [set.id],
    );
    expect(rows[0].n).toBe(2);

    const changes = await changesOf(set.id);
    expect((changes[1]!.before_json as { items: unknown }).items).toEqual(set.items);
    expect((changes[1]!.after_json as { items: unknown }).items).toEqual(changed.items);

    // A repeated question in the new list is refused and the old list stays.
    const repeated = await patchSet(
      set.id,
      { reason: "Oops", base_revision: 2, items: [CROISSANT, CROISSANT] },
      "admin",
    );
    expect(repeated.statusCode).toBe(400);
    expect((repeated.json() as { error: { details: unknown } }).error.details).toEqual({
      field: "items",
      repeated_positions: [[1, 2]],
    });
    expect((await getSet(set.id, "admin")).json()).toEqual(changed);
  });

  it("turns a set off (there is no deletion) and the list's filter sees it", async () => {
    const set = await create();
    const res = await patchSet(
      set.id,
      { reason: "Not offered any more", base_revision: 1, active: false },
      "admin",
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ active: false, revision: 2, item_count: 2 });
    expect(
      ((await listSets("?active=false", "observer")).json() as Page).data.map((s) => s.id),
    ).toEqual([set.id]);
    expect(((await listSets("?active=true", "observer")).json() as Page).data).toEqual([]);
    const del = await app.inject({
      method: "DELETE",
      url: `${URL_SETS}/${set.id}`,
      headers: auth("admin"),
    });
    expect(del.statusCode).toBe(404);
    const changes = await changesOf(set.id);
    expect(changes[1]).toMatchObject({
      action: "updated",
      actor_staff_id: staffIds.admin,
      reason: "Not offered any more",
    });
    expect(changes[1]!.before_json?.["active"]).toBe(true);
    expect(changes[1]!.after_json["active"]).toBe(false);
  });

  it("refuses a change without a field, without base_revision or with an unknown field", async () => {
    const set = await create();
    for (const sent of [
      { reason: "Nothing", base_revision: 1 },
      { reason: "No revision", active: false },
      { reason: "Unknown", base_revision: 1, active: false, revision: 9 },
      { base_revision: 1, active: false },
    ]) {
      const res = await patchSet(set.id, sent, "admin");
      expect(res.statusCode, JSON.stringify(sent)).toBe(400);
    }
    expect(await changesOf(set.id)).toHaveLength(1);
  });
});

describe("nothing touches an organization", () => {
  it("writes no audit event", async () => {
    const count = async () =>
      (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_events`)).rows[0]!.n;
    const before = await count();
    const set = await create();
    const res = await patchSet(
      set.id,
      { reason: "Turn off", base_revision: 1, active: false },
      "admin",
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(await count()).toBe(before);
  });
});
