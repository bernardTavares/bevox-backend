/**
 * Integration test — managing partners through the service
 * (src/modules/partners/service.ts), the functions the partners command line
 * calls: create, issue and revoke keys, origins, organization links, status
 * and the description.
 *
 * Starts Postgres (pg_uuidv7) with testcontainers on its own ephemeral port and
 * applies the migrations. Nothing here uses Redis: `REDIS_URL` only satisfies
 * the environment schema and is never connected to. Two organizations are
 * seeded once; each case removes every partner row and every link afterwards.
 *
 * Keys are issued at run time by the service; no partner key is written in
 * this file.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/partners-admin.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type * as Keys from "@/modules/partners/keys.js";
import type * as Service from "@/modules/partners/service.js";

import { clearTeam } from "./helpers/team.js";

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

// The author of the changes made here (recorded in the partner's history,
// which test/integration/partner-changes.test.ts checks).
const CLI = { kind: "cli" } as const;

let pgContainer: StartedTestContainer;
let pool: pg.Pool;
let svc: typeof Service;
let keys: typeof Keys;
let newId: () => string;
let orgA = "";
let orgB = "";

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

  orgA = await seedOrganization("Org Alpha");
  orgB = await seedOrganization("Org Beta");
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL, external_id = NULL`);
  await pool.query(`DELETE FROM audit_events`);
  await pool.query(`DELETE FROM embed_grants`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
});

afterAll(async () => {
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  await pool?.end();
  await pgContainer?.stop();
});

// ----- Helpers -----

async function seedOrganization(name: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR')`,
    [id, name],
  );
  return id;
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

async function organizationPartner(organizationId: string): Promise<string | null> {
  const res = await pool.query<{ partner_id: string | null }>(
    `SELECT partner_id FROM organizations WHERE id = $1`,
    [organizationId],
  );
  return res.rows[0]!.partner_id;
}

// ----- Cases -----

describe("createPartner", () => {
  it("creates an active partner with a public id in the format", async () => {
    const p = await svc.createPartner("  Example Partner  ", CLI);
    expect(p.public_id).toMatch(/^ptn_[a-z0-9]{20}$/);
    expect(p.name).toBe("Example Partner");
    expect(p.status).toBe("active");
    expect(p.max_organizations).toBe(50);
  });

  it("refuses an empty or too long name", async () => {
    await rejectsWith(svc.createPartner("   ", CLI), "INVALID_INPUT");
    await rejectsWith(svc.createPartner("x".repeat(201), CLI), "INVALID_INPUT");
  });
});

describe("issueCredential", () => {
  it("stores the prefix and the hash of the key, and the key in no column", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const issued = await svc.issueCredential(p.public_id, "production", CLI);
    expect(keys.parsePartnerKey(issued.key)).toEqual({ prefix: issued.prefix });

    const res = await pool.query<{ key_prefix: string; key_hash: string; label: string }>(
      `SELECT key_prefix, key_hash, label FROM partner_credentials WHERE id = $1`,
      [issued.credential_id],
    );
    expect(res.rows[0]!.key_prefix).toBe(issued.prefix);
    expect(res.rows[0]!.key_hash).toBe(keys.hashPartnerKey(issued.key));
    expect(res.rows[0]!.label).toBe("production");

    expect(await rowsContaining(issued.key)).toBe(0);
    expect(await rowsContaining(issued.key.slice(18))).toBe(0);
  });

  it("refuses an unknown partner", async () => {
    await rejectsWith(svc.issueCredential(newId(), undefined, CLI), "NOT_FOUND");
    await rejectsWith(svc.issueCredential(`ptn_${"0".repeat(20)}`, undefined, CLI), "NOT_FOUND");
  });
});

describe("findActiveCredentialByPrefix and revokeCredential", () => {
  it("finds the credential, then reports its revocation", async () => {
    const { getDb } = await import("@/db/client.js");
    const p = await svc.createPartner("Example Partner", CLI);
    const issued = await svc.issueCredential(p.id, undefined, CLI);

    const found = await svc.findActiveCredentialByPrefix(getDb(), issued.prefix);
    expect(found).toMatchObject({
      credential_id: issued.credential_id,
      revoked_at: null,
      partner_id: p.id,
      partner_public_id: p.public_id,
      partner_status: "active",
    });
    expect(keys.sameHash(found!.key_hash, keys.hashPartnerKey(issued.key))).toBe(true);

    const revoked = await svc.revokeCredential(issued.prefix, CLI);
    expect(revoked.revoked_at).toBeInstanceOf(Date);
    const after = await svc.findActiveCredentialByPrefix(getDb(), issued.prefix);
    expect(after!.revoked_at).toBeInstanceOf(Date);

    const again = await svc.revokeCredential(issued.prefix, CLI);
    expect(again.revoked_at!.getTime()).toBe(revoked.revoked_at!.getTime());
  });

  it("an unknown prefix is not found", async () => {
    const { getDb } = await import("@/db/client.js");
    const unknown = keys.issuePartnerKey().prefix;
    expect(await svc.findActiveCredentialByPrefix(getDb(), unknown)).toBeNull();
    await rejectsWith(svc.revokeCredential(unknown, CLI), "NOT_FOUND");
  });
});

describe("origins", () => {
  it("adds a normalized origin, refuses a duplicate and removes it", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const added = await svc.addOrigin(p.public_id, "https://App.Example.com/", CLI);
    expect(added.origin).toBe("https://app.example.com");

    await rejectsWith(svc.addOrigin(p.id, "https://app.example.com", CLI), "CONFLICT");

    await svc.removeOrigin(p.id, "https://app.example.com", CLI);
    const res = await pool.query(`SELECT origin FROM partner_origins WHERE partner_id = $1`, [
      p.id,
    ]);
    expect(res.rows).toEqual([]);
    await rejectsWith(svc.removeOrigin(p.id, "https://app.example.com", CLI), "NOT_FOUND");
  });

  it("refuses an invalid origin", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    await rejectsWith(svc.addOrigin(p.id, "https://app.example.com/embed", CLI), "INVALID_INPUT");
    await rejectsWith(svc.addOrigin(p.id, "http://app.example.com", CLI), "INVALID_INPUT");
    await rejectsWith(svc.addOrigin(p.id, "https://*.example.com", CLI), "INVALID_INPUT");
  });

  it("lets two partners register the same origin", async () => {
    const a = await svc.createPartner("Example Partner", CLI);
    const b = await svc.createPartner("Another Example Partner", CLI);
    await svc.addOrigin(a.id, "http://localhost:3000", CLI);
    await svc.addOrigin(b.id, "http://localhost:3000", CLI);
  });
});

describe("organization links", () => {
  it("links, links again to the same partner, and unlinks", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    await svc.linkOrganization(p.public_id, orgA, CLI);
    expect(await organizationPartner(orgA)).toBe(p.id);

    await svc.linkOrganization(p.id, orgA, CLI);
    expect(await organizationPartner(orgA)).toBe(p.id);

    await svc.unlinkOrganization(orgA, CLI);
    expect(await organizationPartner(orgA)).toBeNull();
    await svc.unlinkOrganization(orgA, CLI);
  });

  it("refuses an organization linked to another partner", async () => {
    const a = await svc.createPartner("Example Partner", CLI);
    const b = await svc.createPartner("Another Example Partner", CLI);
    await svc.linkOrganization(a.id, orgB, CLI);
    await rejectsWith(svc.linkOrganization(b.id, orgB, CLI), "CONFLICT");
    expect(await organizationPartner(orgB)).toBe(a.id);
  });

  it("refuses an unknown organization or partner", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    await rejectsWith(svc.linkOrganization(p.id, newId(), CLI), "NOT_FOUND");
    await rejectsWith(svc.linkOrganization(newId(), orgA, CLI), "NOT_FOUND");
    await rejectsWith(svc.unlinkOrganization(newId(), CLI), "NOT_FOUND");
    expect(await organizationPartner(orgA)).toBeNull();
  });
});

describe("setPartnerStatus", () => {
  it("disables and enables a partner", async () => {
    const { getDb } = await import("@/db/client.js");
    const p = await svc.createPartner("Example Partner", CLI);
    const issued = await svc.issueCredential(p.id, undefined, CLI);

    const disabled = await svc.setPartnerStatus(p.public_id, "disabled", CLI);
    expect(disabled.status).toBe("disabled");
    const lookup = await svc.findActiveCredentialByPrefix(getDb(), issued.prefix);
    expect(lookup!.partner_status).toBe("disabled");

    const enabled = await svc.setPartnerStatus(p.id, "active", CLI);
    expect(enabled.status).toBe("active");
  });
});

describe("describePartner", () => {
  it("returns origins, organizations and key prefixes, by id and by public id, without key or hash", async () => {
    const p = await svc.createPartner("Example Partner", CLI);
    const first = await svc.issueCredential(p.id, "first", CLI);
    const second = await svc.issueCredential(p.id, undefined, CLI);
    await svc.revokeCredential(first.prefix, CLI);
    await svc.addOrigin(p.id, "https://app.example.com", CLI);
    await svc.addOrigin(p.id, "http://localhost:3000", CLI);
    await svc.linkOrganization(p.id, orgA, CLI);

    const byId = await svc.describePartner(p.id);
    const byPublicId = await svc.describePartner(p.public_id);
    expect(byPublicId).toEqual(byId);

    expect(byId.partner.id).toBe(p.id);
    expect(byId.origins.map((o) => o.origin)).toEqual([
      "https://app.example.com",
      "http://localhost:3000",
    ]);
    expect(byId.organizations).toEqual([{ id: orgA, name: "Org Alpha" }]);
    expect(byId.organization_count).toBe(1);
    expect(byId.partner.max_organizations).toBe(50);
    expect(byId.credentials.map((c) => c.prefix)).toEqual([first.prefix, second.prefix]);
    expect(byId.credentials[0]!.label).toBe("first");
    expect(byId.credentials[0]!.revoked_at).toBeInstanceOf(Date);
    expect(byId.credentials[1]!.revoked_at).toBeNull();
    for (const c of byId.credentials) {
      expect(Object.keys(c).sort()).toEqual([
        "created_at",
        "label",
        "last_used_at",
        "prefix",
        "revoked_at",
      ]);
    }

    const text = JSON.stringify(byId);
    for (const issued of [first, second]) {
      expect(text).not.toContain(issued.key);
      expect(text).not.toContain(issued.key.slice(18));
      expect(text).not.toContain(keys.hashPartnerKey(issued.key));
    }
  });

  it("refuses an unknown partner", async () => {
    await rejectsWith(svc.describePartner(newId()), "NOT_FOUND");
    await rejectsWith(svc.describePartner("Example Partner"), "NOT_FOUND");
  });
});
