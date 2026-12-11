/**
 * Integration test — the history of a partner (`partner_changes`, written by
 * src/modules/partners/service.ts through src/modules/partners/changes.ts):
 * each change writes one record in the same transaction as the change, with
 * its author, reason, before and after; a refused change writes none; a key
 * leaves only its prefix and label; a link and an unlink also write the
 * organization's own audit trail; the history reads newest first, in pages.
 *
 * Starts Postgres (pg_uuidv7) with testcontainers on its own ephemeral port and
 * applies the migrations. Nothing here uses Redis: `REDIS_URL` only satisfies
 * the environment schema and is never connected to. One staff account is
 * seeded once (the foreign key of a staff author); every case seeds its own
 * organizations, and every partner row, link and audit event is removed after
 * each case.
 *
 * Keys are issued at run time by the service; no partner key is written in
 * this file.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/partner-changes.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type * as Keys from "@/modules/partners/keys.js";
import type * as Service from "@/modules/partners/service.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";

const PARTNER_TABLES = [
  "partners",
  "partner_credentials",
  "partner_origins",
  "partner_changes",
  "partner_people",
  "embed_grants",
] as const;

const CLI: Service.PartnerChangeAuthor = { kind: "cli" };
const REASON = "Example reason";

let pgContainer: StartedTestContainer;
let pool: pg.Pool;
let svc: typeof Service;
let keys: typeof Keys;
let newId: () => string;
let staffId = "";
let staff: Service.PartnerChangeAuthor;

beforeAll(async () => {
  pgContainer = await new GenericContainer(PG_IMAGE)
    .withEnvironment({ POSTGRES_DB: PG_DB, POSTGRES_USER: PG_USER, POSTGRES_PASSWORD: PG_PASSWORD })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(90_000)
    .start();

  const dbUrl = `postgresql://${PG_USER}:${PG_PASSWORD}@${pgContainer.getHost()}:${pgContainer.getMappedPort(5432)}/${PG_DB}`;
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  // Required by the environment schema; never connected to here.
  process.env.REDIS_URL = "redis://localhost:1";

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { initDb } = await import("@/db/client.js");
  await initDb();
  svc = await import("@/modules/partners/service.js");
  keys = await import("@/modules/partners/keys.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;

  staffId = newId();
  await pool.query(
    `INSERT INTO staff_accounts (id, email, full_name, password_hash, role, mfa_secret, active)
     VALUES ($1,'partner-changes-test@example.com','Example Staff','not-a-real-hash',
             'bevox_admin','',true)`,
    [staffId],
  );
  staff = { kind: "staff", staffId, role: "bevox_admin" };
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL, external_id = NULL`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partners`);
});

afterAll(async () => {
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  await pool?.end();
  await pgContainer?.stop();
});

// ----- Helpers -----

interface ChangeRow {
  action: string;
  actor_type: string;
  actor_staff_id: string | null;
  reason: string | null;
  before_json: unknown;
  after_json: unknown;
}

interface AuditRow {
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

async function seedOrganization(name = "Example Organization"): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [id, name],
  );
  return id;
}

/** The partner's history, oldest first. */
async function changesOf(partnerId: string): Promise<ChangeRow[]> {
  const res = await pool.query<ChangeRow>(
    `SELECT action, actor_type, actor_staff_id, reason, before_json, after_json
       FROM partner_changes WHERE partner_id = $1
      ORDER BY created_at, id`,
    [partnerId],
  );
  return res.rows;
}

/** Runs `change` and expects exactly one new record in the partner's history; returns it. */
async function oneNewChange(partnerId: string, change: () => Promise<unknown>): Promise<ChangeRow> {
  const before = (await changesOf(partnerId)).length;
  await change();
  const after = await changesOf(partnerId);
  expect(after.length, "exactly one new history record").toBe(before + 1);
  return after[after.length - 1]!;
}

/** Runs `change` and expects no new record in the partner's history. */
async function noNewChange(partnerId: string, change: () => Promise<unknown>): Promise<void> {
  const before = (await changesOf(partnerId)).length;
  await change();
  expect((await changesOf(partnerId)).length, "no new history record").toBe(before);
}

async function auditOf(organizationId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT action, actor_type, actor_id, reason_text, before_json, after_json
       FROM audit_events WHERE organization_id = $1 AND entity_type = 'organization'
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function organizationLink(
  organizationId: string,
): Promise<{ partner_id: string | null; external_id: string | null }> {
  const res = await pool.query<{ partner_id: string | null; external_id: string | null }>(
    `SELECT partner_id, external_id FROM organizations WHERE id = $1`,
    [organizationId],
  );
  return res.rows[0]!;
}

/** Expects the promise to reject with an AppError of this code. */
async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `expected a rejection with ${code}`).not.toBeNull();
  expect((err as { name?: string }).name).toBe("AppError");
  expect((err as { code?: string }).code).toBe(code);
}

/** How many rows of the partner tables contain `text` anywhere in their columns. */
async function rowsContaining(text: string): Promise<number> {
  let total = 0;
  for (const table of PARTNER_TABLES) {
    const res = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} t WHERE strpos(t::text, $1) > 0`,
      [text],
    );
    total += res.rows[0]!.n;
  }
  return total;
}

async function historyContaining(text: string): Promise<number> {
  const res = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM partner_changes t WHERE strpos(t::text, $1) > 0`,
    [text],
  );
  return res.rows[0]!.n;
}

// ----- Cases -----

describe("each change writes one record", () => {
  it("created: the name, the public id and the ceiling, by the command line", async () => {
    const p = await svc.createPartner("Example Partner", CLI, REASON);
    const rows = await changesOf(p.id);
    expect(rows).toEqual([
      {
        action: "created",
        actor_type: "cli",
        actor_staff_id: null,
        reason: REASON,
        before_json: null,
        after_json: { name: "Example Partner", public_id: p.public_id, max_organizations: 50 },
      },
    ]);
  });

  it("without a reason, the record has none", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    expect((await changesOf(p.id))[0]!.reason).toBeNull();
  });

  it("renamed: the name before and after", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const row = await oneNewChange(p.id, async () => {
      const renamed = await svc.renamePartner(
        p.public_id,
        "  Example Partner Renamed ",
        CLI,
        REASON,
      );
      expect(renamed.name).toBe("Example Partner Renamed");
    });
    expect(row).toEqual({
      action: "renamed",
      actor_type: "cli",
      actor_staff_id: null,
      reason: REASON,
      before_json: { name: "Example Partner" },
      after_json: { name: "Example Partner Renamed" },
    });
  });

  it("limit_changed: the ceiling before and after", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const row = await oneNewChange(p.id, async () => {
      const changed = await svc.setPartnerLimit(p.id, 3, CLI, REASON);
      expect(changed.max_organizations).toBe(3);
    });
    expect(row).toMatchObject({
      action: "limit_changed",
      reason: REASON,
      before_json: { max_organizations: 50 },
      after_json: { max_organizations: 3 },
    });
    const stored = await pool.query(`SELECT max_organizations FROM partners WHERE id = $1`, [p.id]);
    expect(stored.rows[0]).toEqual({ max_organizations: 3 });
  });

  it("disabled and enabled: the status before and after", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const disabled = await oneNewChange(p.id, () =>
      svc.setPartnerStatus(p.id, "disabled", CLI, REASON),
    );
    expect(disabled).toMatchObject({
      action: "disabled",
      reason: REASON,
      before_json: { status: "active" },
      after_json: { status: "disabled" },
    });
    const enabled = await oneNewChange(p.id, () =>
      svc.setPartnerStatus(p.public_id, "active", CLI),
    );
    expect(enabled).toMatchObject({
      action: "enabled",
      reason: null,
      before_json: { status: "disabled" },
      after_json: { status: "active" },
    });
  });

  it("key_issued and key_revoked: the prefix and the label", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    let prefix = "";
    const issued = await oneNewChange(p.id, async () => {
      prefix = (await svc.issueCredential(p.id, "production", CLI, REASON)).prefix;
    });
    expect(issued).toMatchObject({
      action: "key_issued",
      reason: REASON,
      before_json: null,
      after_json: { prefix, label: "production" },
    });

    const revoked = await oneNewChange(p.id, () => svc.revokeCredential(prefix, CLI, REASON));
    expect(revoked).toMatchObject({
      action: "key_revoked",
      reason: REASON,
      after_json: { prefix, label: "production" },
    });

    // Revoking again changes nothing and records nothing.
    await noNewChange(p.id, () => svc.revokeCredential(prefix, CLI, REASON));
  });

  it("a key without a label records a null label", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    let prefix = "";
    const row = await oneNewChange(p.id, async () => {
      prefix = (await svc.issueCredential(p.id, undefined, CLI)).prefix;
    });
    expect(row.after_json).toEqual({ prefix, label: null });
  });

  it("origin_added and origin_removed: the normalized origin", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const added = await oneNewChange(p.id, () =>
      svc.addOrigin(p.id, "https://App.Example.com/", CLI, REASON),
    );
    expect(added).toMatchObject({
      action: "origin_added",
      before_json: null,
      after_json: { origin: "https://app.example.com" },
    });
    const removed = await oneNewChange(p.id, () =>
      svc.removeOrigin(p.id, "https://app.example.com", CLI, REASON),
    );
    expect(removed).toMatchObject({
      action: "origin_removed",
      before_json: { origin: "https://app.example.com" },
      after_json: null,
    });
  });

  it("organization_linked and organization_unlinked: the organization and its external id", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const org = await seedOrganization();
    const linked = await oneNewChange(p.id, () =>
      svc.linkOrganization(p.id, org, CLI, { externalId: "example-1", reason: REASON }),
    );
    expect(linked).toMatchObject({
      action: "organization_linked",
      reason: REASON,
      before_json: null,
      after_json: { organization_id: org, external_id: "example-1" },
    });
    const unlinked = await oneNewChange(p.id, () => svc.unlinkOrganization(org, CLI, REASON));
    expect(unlinked).toMatchObject({
      action: "organization_unlinked",
      reason: REASON,
      before_json: { organization_id: org, external_id: "example-1" },
      after_json: null,
    });
  });
});

describe("a refused change writes nothing", () => {
  it("linking an organization of another partner", async () => {
    const a = await svc.createPartner("Example Partner", CLI);
    const b = await svc.createPartner("Another Example Partner", CLI);
    const org = await seedOrganization();
    await svc.linkOrganization(a.id, org, CLI);
    const auditBefore = (await auditOf(org)).length;

    await noNewChange(b.id, () =>
      rejectsWith(svc.linkOrganization(b.id, org, CLI, { reason: REASON }), "CONFLICT"),
    );
    expect(await organizationLink(org)).toEqual({ partner_id: a.id, external_id: null });
    expect((await auditOf(org)).length).toBe(auditBefore);
  });

  it("a duplicate origin, an origin the partner lacks, an unknown key, an unknown organization", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    await svc.addOrigin(p.id, "https://app.example.com", CLI);
    await noNewChange(p.id, () =>
      rejectsWith(svc.addOrigin(p.id, "https://app.example.com", CLI), "CONFLICT"),
    );
    await noNewChange(p.id, () =>
      rejectsWith(svc.removeOrigin(p.id, "https://other.example.com", CLI), "NOT_FOUND"),
    );
    await noNewChange(p.id, () =>
      rejectsWith(svc.revokeCredential(keys.issuePartnerKey().prefix, CLI), "NOT_FOUND"),
    );
    await noNewChange(p.id, () =>
      rejectsWith(svc.linkOrganization(p.id, newId(), CLI), "NOT_FOUND"),
    );
  });

  it("a staff author whose account does not exist: neither the change nor its record land", async () => {
    const ghost: Service.PartnerChangeAuthor = {
      kind: "staff",
      staffId: newId(),
      role: "bevox_admin",
    };
    await expect(svc.createPartner("Example Rollback Partner", ghost)).rejects.toBeTruthy();
    const res = await pool.query(`SELECT id FROM partners WHERE name = 'Example Rollback Partner'`);
    expect(res.rows).toEqual([]);

    const p = await svc.createPartner("Example Partner", CLI);
    await noNewChange(p.id, () =>
      expect(svc.renamePartner(p.id, "Example Partner Renamed", ghost)).rejects.toBeTruthy(),
    );
    const name = await pool.query(`SELECT name FROM partners WHERE id = $1`, [p.id]);
    expect(name.rows[0]).toEqual({ name: "Example Partner" });
  });
});

describe("a partner key in the history", () => {
  it("the history has the prefix; the key and its hash are in no partner table", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const issued = await svc.issueCredential(p.public_id, "production", CLI, REASON);
    await svc.revokeCredential(issued.prefix, CLI, REASON);
    const hash = keys.hashPartnerKey(issued.key);

    expect(await historyContaining(issued.prefix)).toBe(2);
    expect(await historyContaining(issued.key)).toBe(0);
    expect(await historyContaining(issued.key.slice(18))).toBe(0);
    expect(await historyContaining(hash)).toBe(0);

    // Every column of every partner table: the key in none of them, the hash
    // only in its credential row.
    expect(await rowsContaining(issued.key)).toBe(0);
    expect(await rowsContaining(issued.key.slice(18))).toBe(0);
    expect(await rowsContaining(hash)).toBe(1);
    const credential = await pool.query(
      `SELECT count(*)::int AS n FROM partner_credentials WHERE key_hash = $1`,
      [hash],
    );
    expect(credential.rows[0]).toEqual({ n: 1 });

    const history = await svc.listPartnerChanges(p.id, 1, 10);
    const text = JSON.stringify(history);
    expect(text).not.toContain(issued.key);
    expect(text).not.toContain(hash);
  });
});

describe("linking with an external id", () => {
  it("sets it, and writes the partner's history and the organization's trail", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const org = await seedOrganization();
    const link = await svc.linkOrganization(p.public_id, org, CLI, {
      externalId: "  example-1  ",
      reason: REASON,
    });
    expect(link).toEqual({ organization_id: org, partner_id: p.id, external_id: "example-1" });
    expect(await organizationLink(org)).toEqual({ partner_id: p.id, external_id: "example-1" });

    expect(await changesOf(p.id)).toContainEqual({
      action: "organization_linked",
      actor_type: "cli",
      actor_staff_id: null,
      reason: REASON,
      before_json: null,
      after_json: { organization_id: org, external_id: "example-1" },
    });
    expect(await auditOf(org)).toEqual([
      {
        action: "organization.partner_linked",
        actor_type: "system",
        actor_id: null,
        reason_text: REASON,
        before_json: { partner_id: null, external_id: null },
        after_json: {
          partner_id: p.id,
          partner_public_id: p.public_id,
          external_id: "example-1",
          via: "cli",
        },
      },
    ]);
  });

  it("a second organization with the same external id under the same partner is a conflict", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const first = await seedOrganization("Example Organization One");
    const second = await seedOrganization("Example Organization Two");
    await svc.linkOrganization(p.id, first, CLI, { externalId: "example-1" });

    await noNewChange(p.id, async () => {
      const err = await svc.linkOrganization(p.id, second, CLI, { externalId: "example-1" }).then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as { code?: string }).code).toBe("CONFLICT");
      expect((err as { message?: string }).message).toMatch(/external id/);
    });
    expect(await organizationLink(second)).toEqual({ partner_id: null, external_id: null });
    expect(await auditOf(second)).toEqual([]);

    // Another partner may use the same identifier.
    const other = await svc.createPartner("Another Example Partner", CLI);
    await svc.linkOrganization(other.id, second, CLI, { externalId: "example-1" });
    expect(await organizationLink(second)).toEqual({
      partner_id: other.id,
      external_id: "example-1",
    });
  });

  it("refuses an external id that is blank or too long", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const org = await seedOrganization();
    await noNewChange(p.id, () =>
      rejectsWith(svc.linkOrganization(p.id, org, CLI, { externalId: "   " }), "INVALID_INPUT"),
    );
    await noNewChange(p.id, () =>
      rejectsWith(
        svc.linkOrganization(p.id, org, CLI, { externalId: "x".repeat(201) }),
        "INVALID_INPUT",
      ),
    );
    expect(await organizationLink(org)).toEqual({ partner_id: null, external_id: null });
  });

  it("linking again: the same external id records nothing; a new one records the change", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const org = await seedOrganization();
    await svc.linkOrganization(p.id, org, CLI, { externalId: "example-1" });

    await noNewChange(p.id, () => svc.linkOrganization(p.id, org, CLI));
    await noNewChange(p.id, () =>
      svc.linkOrganization(p.id, org, CLI, { externalId: "example-1" }),
    );
    expect(await organizationLink(org)).toEqual({ partner_id: p.id, external_id: "example-1" });

    const row = await oneNewChange(p.id, () =>
      svc.linkOrganization(p.id, org, CLI, { externalId: "example-2" }),
    );
    expect(row).toMatchObject({
      action: "organization_linked",
      before_json: { organization_id: org, external_id: "example-1" },
      after_json: { organization_id: org, external_id: "example-2" },
    });
    expect(await organizationLink(org)).toEqual({ partner_id: p.id, external_id: "example-2" });
  });

  it("unlinking clears the external id and writes both records with the old value", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const org = await seedOrganization();
    await svc.linkOrganization(p.id, org, CLI, { externalId: "example-1" });

    const link = await svc.unlinkOrganization(org, CLI, REASON);
    expect(link).toEqual({ organization_id: org, partner_id: null, external_id: null });
    expect(await organizationLink(org)).toEqual({ partner_id: null, external_id: null });

    const history = await changesOf(p.id);
    expect(history[history.length - 1]).toEqual({
      action: "organization_unlinked",
      actor_type: "cli",
      actor_staff_id: null,
      reason: REASON,
      before_json: { organization_id: org, external_id: "example-1" },
      after_json: null,
    });
    const audit = await auditOf(org);
    expect(audit[audit.length - 1]).toEqual({
      action: "organization.partner_unlinked",
      actor_type: "system",
      actor_id: null,
      reason_text: REASON,
      before_json: { partner_id: p.id, partner_public_id: p.public_id, external_id: "example-1" },
      after_json: { partner_id: null, external_id: null, via: "cli" },
    });

    // Unlinking an organization with no partner records nothing anywhere.
    await noNewChange(p.id, () => svc.unlinkOrganization(org, CLI));
    expect((await auditOf(org)).length).toBe(audit.length);
  });
});

describe("rename, the ceiling and the status", () => {
  it("renames by public id; the same name records nothing; a bad name is refused", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    await oneNewChange(p.id, () => svc.renamePartner(p.public_id, "Example Partner Two", CLI));
    await noNewChange(p.id, () => svc.renamePartner(p.id, "Example Partner Two", CLI));
    await noNewChange(p.id, () =>
      rejectsWith(svc.renamePartner(p.id, "   ", CLI), "INVALID_INPUT"),
    );
    await noNewChange(p.id, () =>
      rejectsWith(svc.renamePartner(p.id, "x".repeat(201), CLI), "INVALID_INPUT"),
    );
    await rejectsWith(svc.renamePartner(newId(), "Example Partner", CLI), "NOT_FOUND");
  });

  it("refuses a ceiling outside 0 to 100000 or not whole; accepts both bounds", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    for (const bad of [-1, 100_001, 1.5, Number.NaN]) {
      await noNewChange(p.id, () =>
        rejectsWith(svc.setPartnerLimit(p.id, bad, CLI), "INVALID_INPUT"),
      );
    }
    await oneNewChange(p.id, () => svc.setPartnerLimit(p.id, 0, CLI));
    await oneNewChange(p.id, () => svc.setPartnerLimit(p.id, 100_000, CLI));
    await noNewChange(p.id, () => svc.setPartnerLimit(p.id, 100_000, CLI));
    await rejectsWith(svc.setPartnerLimit(newId(), 10, CLI), "NOT_FOUND");
  });

  it("asking for the status the partner already has records nothing", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    await noNewChange(p.id, async () => {
      const same = await svc.setPartnerStatus(p.id, "active", CLI, REASON);
      expect(same.status).toBe("active");
      expect(same.updated_at.getTime()).toBe(p.updated_at.getTime());
    });
    await svc.setPartnerStatus(p.id, "disabled", CLI);
    await noNewChange(p.id, () => svc.setPartnerStatus(p.id, "disabled", CLI));
  });
});

describe("reading the history and the description", () => {
  it("comes newest first, in pages", async () => {
    const p = await svc.createPartner("Example Partner", CLI, "first");
    await svc.renamePartner(p.id, "Example Partner Two", CLI, "second");
    await svc.setPartnerLimit(p.id, 10, CLI, "third");
    await svc.addOrigin(p.id, "https://app.example.com", CLI, "fourth");
    await svc.setPartnerStatus(p.id, "disabled", CLI, "fifth");

    const first = await svc.listPartnerChanges(p.public_id, 1, 2);
    expect(first.total).toBe(5);
    expect(first.data.map((c) => c.action)).toEqual(["disabled", "origin_added"]);
    expect(first.data.map((c) => c.reason)).toEqual(["fifth", "fourth"]);

    const second = await svc.listPartnerChanges(p.id, 2, 2);
    expect(second.total).toBe(5);
    expect(second.data.map((c) => c.action)).toEqual(["limit_changed", "renamed"]);

    const third = await svc.listPartnerChanges(p.id, 3, 2);
    expect(third.data.map((c) => c.action)).toEqual(["created"]);
    expect((await svc.listPartnerChanges(p.id, 4, 2)).data).toEqual([]);

    const view = third.data[0]!;
    expect(Object.keys(view).sort()).toEqual([
      "action",
      "actor_staff_id",
      "actor_type",
      "after",
      "before",
      "created_at",
      "id",
      "reason",
    ]);
    expect(view.created_at).toBeInstanceOf(Date);
    expect(view.before).toBeNull();
    expect(view.after).toEqual({
      name: "Example Partner",
      public_id: p.public_id,
      max_organizations: 50,
    });
    expect(first.data[0]!.before).toEqual({ status: "active" });
    expect(first.data[0]!.created_at.getTime()).toBeGreaterThanOrEqual(view.created_at.getTime());
  });

  it("an unknown partner's history is not found", async () => {
    await rejectsWith(svc.listPartnerChanges(newId(), 1, 20), "NOT_FOUND");
    await rejectsWith(svc.listPartnerChanges("Example Partner", 1, 20), "NOT_FOUND");
  });

  it("describePartner returns the ceiling and how many organizations the partner has", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    await svc.setPartnerLimit(p.id, 7, CLI);
    const empty = await svc.describePartner(p.id);
    expect(empty.partner.max_organizations).toBe(7);
    expect(empty.organization_count).toBe(0);

    await svc.linkOrganization(p.id, await seedOrganization("Example Organization One"), CLI);
    await svc.linkOrganization(p.id, await seedOrganization("Example Organization Two"), CLI);
    const two = await svc.describePartner(p.public_id);
    expect(two.partner.max_organizations).toBe(7);
    expect(two.organization_count).toBe(2);
    expect(two.organizations).toHaveLength(2);
  });
});

describe("a staff author", () => {
  it("records the staff account's id, and writes the organization's trail as staff", async () => {
    const p = await svc.createPartner("Example Partner", staff, REASON);
    expect(await changesOf(p.id)).toEqual([
      expect.objectContaining({
        action: "created",
        actor_type: "staff",
        actor_staff_id: staffId,
        reason: REASON,
      }),
    ]);

    const org = await seedOrganization();
    const row = await oneNewChange(p.id, () =>
      svc.linkOrganization(p.id, org, staff, { externalId: "example-1", reason: REASON }),
    );
    expect(row).toMatchObject({ actor_type: "staff", actor_staff_id: staffId });
    expect(await auditOf(org)).toEqual([
      {
        action: "staff.organization.partner_linked",
        actor_type: "user",
        actor_id: null,
        reason_text: REASON,
        before_json: { partner_id: null, external_id: null },
        after_json: {
          partner_id: p.id,
          partner_public_id: p.public_id,
          external_id: "example-1",
          actor_staff_id: staffId,
        },
      },
    ]);

    const history = await svc.listPartnerChanges(p.id, 1, 1);
    expect(history.data[0]).toMatchObject({ actor_type: "staff", actor_staff_id: staffId });
  });
});
