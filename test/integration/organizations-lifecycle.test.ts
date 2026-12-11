/**
 * Integration test — the lifecycle of an organization
 * (src/modules/organizations/lifecycle.ts and the audited edits of
 * src/modules/organizations/service.ts): creation with no hidden default,
 * repeatable creation by a partner's identifier, the partner's ceiling,
 * status changes and who may make them, the audit events, and
 * `getOrganizationStatus`.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers, each on its own
 * ephemeral port, and applies the migrations. Redis is there because the
 * organization read is cached and the changes invalidate it. Every case
 * creates its own partners and organizations, so nothing is cleaned between
 * cases.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/organizations-lifecycle.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type * as Lifecycle from "@/modules/organizations/lifecycle.js";
import type * as Service from "@/modules/organizations/service.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099a8001";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099a8003";

const ADMIN: Lifecycle.OrganizationAuthor = {
  kind: "staff",
  staffId: STAFF_ID,
  role: "bevox_admin",
};
const SUPPORT: Lifecycle.OrganizationAuthor = {
  kind: "staff",
  staffId: STAFF_ID,
  role: "bevox_support",
};
const CLI: Lifecycle.OrganizationAuthor = { kind: "cli" };
const USER: Lifecycle.OrganizationAuthor = { kind: "user", userId: USER_ID };

const BASE: Lifecycle.CreateOrganizationInput = {
  name: "Example Organization",
  niche: "clinic",
  timezone: "America/Sao_Paulo",
  currency: "BRL",
  locale: "pt-BR",
};

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let lifecycle: typeof Lifecycle;
let service: typeof Service;
let newId: () => string;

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
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`;

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  const { initDb } = await import("@/db/client.js");
  await initDb();
  lifecycle = await import("@/modules/organizations/lifecycle.js");
  service = await import("@/modules/organizations/service.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
}, 180_000);

afterAll(async () => {
  const { closeDb } = await import("@/db/client.js");
  await closeDb();
  const { closeRedis } = await import("@/lib/redis.js");
  await closeRedis();
  await pool?.end();
  await pgContainer?.stop();
  await redisContainer?.stop();
});

// ----- Helpers -----

async function seedPartner(maxOrganizations = 50): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO partners (id, public_id, name, status, max_organizations)
     VALUES ($1, $2, 'Example Partner', 'active', $3)`,
    [id, `ptn_${id.replace(/-/g, "").slice(-20)}`, maxOrganizations],
  );
  return id;
}

function partnerAuthor(partnerId: string): Lifecycle.OrganizationAuthor {
  return { kind: "partner", partnerId, credentialPrefix: "exampleprefix" };
}

/** Creates an organization through the command line author and returns its id. */
async function seedOrganization(
  overrides: Partial<Lifecycle.CreateOrganizationInput> = {},
): Promise<string> {
  const { organization } = await lifecycle.createOrganization({ ...BASE, ...overrides }, CLI);
  return organization.id;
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

interface AuditRow {
  action: string;
  actor_type: string;
  actor_id: string | null;
  reason_text: string | null;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

async function auditOf(organizationId: string): Promise<AuditRow[]> {
  const res = await pool.query<AuditRow>(
    `SELECT action, actor_type, actor_id, reason_text, before_json, after_json
       FROM audit_events
      WHERE entity_type = 'organization' AND entity_id = $1 AND organization_id = $1
      ORDER BY created_at, id`,
    [organizationId],
  );
  return res.rows;
}

async function statusRow(organizationId: string) {
  const res = await pool.query<{
    status: string;
    status_changed_by: string | null;
    status_changed_at: Date | null;
    status_reason: string | null;
  }>(
    `SELECT status, status_changed_by, status_changed_at, status_reason
       FROM organizations WHERE id = $1`,
    [organizationId],
  );
  return res.rows[0]!;
}

async function countPartnerRows(partnerId: string): Promise<number> {
  const res = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM organizations WHERE partner_id = $1`,
    [partnerId],
  );
  return res.rows[0]!.n;
}

// ----- Creation -----

describe("createOrganization", () => {
  it("stores exactly the given data, with no hidden default; the business name takes the name", async () => {
    const name = `Example Organization ${newId()}`;
    const { organization, created } = await lifecycle.createOrganization(
      { ...BASE, name, timezone: "Europe/London", currency: "GBP", locale: "en-GB" },
      CLI,
      "Example reason",
    );
    expect(created).toBe(true);

    const res = await pool.query(`SELECT * FROM organizations WHERE id = $1`, [organization.id]);
    expect(res.rows[0]).toMatchObject({
      name,
      business_name: name,
      legal_name: null,
      niche: "clinic",
      timezone: "Europe/London",
      currency: "GBP",
      locale: "en-GB",
      status: "active",
      ai_mode: "manual_assisted",
      onboarding_stage: "welcome",
      partner_id: null,
      external_id: null,
      status_changed_by: null,
      status_changed_at: null,
      status_reason: null,
    });
    expect(organization).toMatchObject({ name, business_name: name, status: "active" });

    const audit = await auditOf(organization.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "organization.created",
      actor_type: "system",
      actor_id: null,
      reason_text: "Example reason",
      before_json: null,
    });
    expect(audit[0]!.after_json).toMatchObject({ name, timezone: "Europe/London", via: "cli" });
  });

  it("keeps a given business name and legal name", async () => {
    const { organization } = await lifecycle.createOrganization(
      { ...BASE, businessName: "Example Business", legalName: "Example Legal Name" },
      ADMIN,
    );
    expect(organization.business_name).toBe("Example Business");
    expect(organization.legal_name).toBe("Example Legal Name");
    const audit = await auditOf(organization.id);
    expect(audit[0]).toMatchObject({
      action: "staff.organization.created",
      actor_type: "user",
      actor_id: null,
    });
    expect(audit[0]!.after_json).toMatchObject({ actor_staff_id: STAFF_ID });
  });

  it.each([
    ["timezone", { timezone: "Mars/Phobos" }],
    ["currency", { currency: "brl" }],
    ["locale", { locale: "not a locale" }],
    ["timezone", { timezone: undefined }],
    ["currency", { currency: undefined }],
    ["locale", { locale: undefined }],
  ])("refuses an invalid or missing %s and stores nothing", async (_field, change) => {
    const name = `Example Refused ${newId()}`;
    await rejectsWith(
      lifecycle.createOrganization(
        { ...BASE, name, ...change } as Lifecycle.CreateOrganizationInput,
        ADMIN,
      ),
      "INVALID_INPUT",
    );
    const res = await pool.query(`SELECT 1 FROM organizations WHERE name = $1`, [name]);
    expect(res.rowCount).toBe(0);
  });

  it("a repeated creation with the same partner and identifier returns the same organization, unchanged", async () => {
    const partnerId = await seedPartner();
    const author = partnerAuthor(partnerId);
    const first = await lifecycle.createOrganization(
      { ...BASE, partnerId, externalId: "ext-001" },
      author,
    );
    expect(first.created).toBe(true);
    expect(first.organization).toMatchObject({ partner_id: partnerId, external_id: "ext-001" });

    const second = await lifecycle.createOrganization(
      { ...BASE, name: "Example Different Name", partnerId, externalId: "  ext-001 " },
      author,
    );
    expect(second.created).toBe(false);
    expect(second.organization.id).toBe(first.organization.id);
    expect(second.organization.name).toBe("Example Organization");

    expect(await countPartnerRows(partnerId)).toBe(1);
    const audit = await auditOf(first.organization.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "organization.created",
      actor_type: "partner",
      actor_id: partnerId,
    });
    expect(audit[0]!.after_json).toMatchObject({ credential_prefix: "exampleprefix" });
  });

  it("ten simultaneous creations with the same pair end with one organization", async () => {
    const partnerId = await seedPartner();
    const author = partnerAuthor(partnerId);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        lifecycle.createOrganization({ ...BASE, partnerId, externalId: "ext-race" }, author),
      ),
    );
    const ids = new Set(results.map((r) => r.organization.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(await countPartnerRows(partnerId)).toBe(1);
  });

  it("ten simultaneous staff creations with the same pair end with one organization", async () => {
    const partnerId = await seedPartner();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        lifecycle.createOrganization({ ...BASE, partnerId, externalId: "ext-race" }, ADMIN),
      ),
    );
    expect(new Set(results.map((r) => r.organization.id)).size).toBe(1);
    expect(await countPartnerRows(partnerId)).toBe(1);
  });

  it("the same identifier under two partners makes two organizations", async () => {
    const partnerA = await seedPartner();
    const partnerB = await seedPartner();
    const a = await lifecycle.createOrganization(
      { ...BASE, partnerId: partnerA, externalId: "ext-shared" },
      partnerAuthor(partnerA),
    );
    const b = await lifecycle.createOrganization(
      { ...BASE, partnerId: partnerB, externalId: "ext-shared" },
      partnerAuthor(partnerB),
    );
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(a.organization.id).not.toBe(b.organization.id);
  });

  it("a partner creating for another partner is refused", async () => {
    const partnerA = await seedPartner();
    const partnerB = await seedPartner();
    await rejectsWith(
      lifecycle.createOrganization(
        { ...BASE, partnerId: partnerB, externalId: "ext-001" },
        partnerAuthor(partnerA),
      ),
      "FORBIDDEN",
    );
    expect(await countPartnerRows(partnerB)).toBe(0);
  });

  it("an unknown partner is not found", async () => {
    await rejectsWith(
      lifecycle.createOrganization({ ...BASE, partnerId: newId(), externalId: "ext-001" }, ADMIN),
      "NOT_FOUND",
    );
  });
});

// ----- The ceiling -----

describe("the partner's ceiling", () => {
  it("refuses the partner at the limit, still answers a repeat, and does not refuse staff", async () => {
    const partnerId = await seedPartner(2);
    const author = partnerAuthor(partnerId);
    await lifecycle.createOrganization({ ...BASE, partnerId, externalId: "ext-1" }, author);
    await lifecycle.createOrganization({ ...BASE, partnerId, externalId: "ext-2" }, author);

    await rejectsWith(
      lifecycle.createOrganization({ ...BASE, partnerId, externalId: "ext-3" }, author),
      "PARTNER_ORGANIZATION_LIMIT",
    );
    const repeat = await lifecycle.createOrganization(
      { ...BASE, partnerId, externalId: "ext-1" },
      author,
    );
    expect(repeat.created).toBe(false);

    const byStaff = await lifecycle.createOrganization(
      { ...BASE, partnerId, externalId: "ext-3" },
      ADMIN,
    );
    expect(byStaff.created).toBe(true);
    const byCli = await lifecycle.createOrganization(
      { ...BASE, partnerId, externalId: "ext-4" },
      CLI,
    );
    expect(byCli.created).toBe(true);
    expect(await countPartnerRows(partnerId)).toBe(4);
  });

  it("a deleted organization does not count", async () => {
    const partnerId = await seedPartner(1);
    const author = partnerAuthor(partnerId);
    const first = await lifecycle.createOrganization(
      { ...BASE, partnerId, externalId: "ext-1" },
      author,
    );
    await pool.query(`UPDATE organizations SET status = 'deleted' WHERE id = $1`, [
      first.organization.id,
    ]);
    const second = await lifecycle.createOrganization(
      { ...BASE, partnerId, externalId: "ext-2" },
      author,
    );
    expect(second.created).toBe(true);
  });

  it("simultaneous creations at one below the ceiling end with exactly one more", async () => {
    const partnerId = await seedPartner(3);
    const author = partnerAuthor(partnerId);
    await lifecycle.createOrganization({ ...BASE, partnerId, externalId: "ext-1" }, author);
    await lifecycle.createOrganization({ ...BASE, partnerId, externalId: "ext-2" }, author);

    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        lifecycle.createOrganization({ ...BASE, partnerId, externalId: `ext-race-${i}` }, author),
      ),
    );
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(7);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({
        code: "PARTNER_ORGANIZATION_LIMIT",
      });
    }
    expect(await countPartnerRows(partnerId)).toBe(3);
  });
});

// ----- Status -----

describe("changeOrganizationStatus", () => {
  it("each change writes the four fields and the audit event with its author", async () => {
    const orgId = await seedOrganization();

    const suspended = await lifecycle.changeOrganizationStatus(
      orgId,
      "suspended",
      "  Example suspension  ",
      SUPPORT,
    );
    expect(suspended.status).toBe("suspended");
    expect(suspended.status_changed_by).toBe("staff");
    expect(suspended.status_changed_at).toBeInstanceOf(Date);
    expect(suspended.status_reason).toBe("Example suspension");
    const row = await statusRow(orgId);
    expect(row).toMatchObject({
      status: "suspended",
      status_changed_by: "staff",
      status_reason: "Example suspension",
    });
    expect(row.status_changed_at).toBeInstanceOf(Date);

    await lifecycle.changeOrganizationStatus(orgId, "active", "Example reactivation", CLI);
    await lifecycle.changeOrganizationStatus(orgId, "disabled", "Example disabling", ADMIN);
    expect(await statusRow(orgId)).toMatchObject({
      status: "disabled",
      status_changed_by: "staff",
      status_reason: "Example disabling",
    });

    const audit = (await auditOf(orgId)).slice(1); // after organization.created
    expect(audit).toHaveLength(3);
    expect(audit[0]).toMatchObject({
      action: "staff.organization.suspended",
      actor_type: "user",
      actor_id: null,
      reason_text: "Example suspension",
      before_json: { status: "active" },
    });
    expect(audit[0]!.after_json).toEqual({ status: "suspended", actor_staff_id: STAFF_ID });
    expect(audit[1]).toMatchObject({
      action: "organization.reactivated",
      actor_type: "system",
      actor_id: null,
      before_json: { status: "suspended" },
      after_json: { status: "active", via: "cli" },
    });
    expect(audit[2]).toMatchObject({
      action: "staff.organization.disabled",
      before_json: { status: "active" },
    });
  });

  it("asking for the current status writes nothing and returns the organization", async () => {
    const orgId = await seedOrganization();
    const before = await auditOf(orgId);
    const org = await lifecycle.changeOrganizationStatus(orgId, "active", "Example", USER);
    expect(org.id).toBe(orgId);
    expect(org.status).toBe("active");
    expect(await auditOf(orgId)).toHaveLength(before.length);
    expect(await statusRow(orgId)).toMatchObject({
      status_changed_by: null,
      status_changed_at: null,
      status_reason: null,
    });
  });

  it("requires a reason", async () => {
    const orgId = await seedOrganization();
    await rejectsWith(
      lifecycle.changeOrganizationStatus(orgId, "suspended", "   ", ADMIN),
      "INVALID_INPUT",
    );
    expect((await statusRow(orgId)).status).toBe("active");
  });

  it("an unknown or deleted organization is not found", async () => {
    await rejectsWith(
      lifecycle.changeOrganizationStatus(newId(), "suspended", "Example", ADMIN),
      "NOT_FOUND",
    );
    const orgId = await seedOrganization();
    await pool.query(`UPDATE organizations SET status = 'deleted' WHERE id = $1`, [orgId]);
    await rejectsWith(
      lifecycle.changeOrganizationStatus(orgId, "active", "Example", ADMIN),
      "NOT_FOUND",
    );
  });

  it("a partner suspends and reactivates its own organization", async () => {
    const partnerId = await seedPartner();
    const author = partnerAuthor(partnerId);
    const { organization } = await lifecycle.createOrganization(
      { ...BASE, partnerId, externalId: "ext-1" },
      author,
    );
    const suspended = await lifecycle.changeOrganizationStatus(
      organization.id,
      "suspended",
      "Example unpaid",
      author,
    );
    expect(suspended.status_changed_by).toBe("partner");
    await lifecycle.changeOrganizationStatus(organization.id, "active", "Example paid", author);
    expect((await statusRow(organization.id)).status).toBe("active");

    const audit = (await auditOf(organization.id)).slice(1);
    expect(audit.map((a) => [a.action, a.actor_type, a.actor_id])).toEqual([
      ["organization.suspended", "partner", partnerId],
      ["organization.reactivated", "partner", partnerId],
    ]);
    expect(audit[0]!.after_json).toEqual({
      status: "suspended",
      credential_prefix: "exampleprefix",
    });
  });

  it("a partner cannot reactivate what staff suspended, and cannot disable", async () => {
    const partnerId = await seedPartner();
    const author = partnerAuthor(partnerId);
    const { organization } = await lifecycle.createOrganization(
      { ...BASE, partnerId, externalId: "ext-1" },
      author,
    );
    await rejectsWith(
      lifecycle.changeOrganizationStatus(organization.id, "disabled", "Example", author),
      "ORGANIZATION_STATUS_FORBIDDEN",
    );
    await lifecycle.changeOrganizationStatus(organization.id, "suspended", "Example", SUPPORT);
    await rejectsWith(
      lifecycle.changeOrganizationStatus(organization.id, "active", "Example", author),
      "ORGANIZATION_STATUS_FORBIDDEN",
    );
    expect(await statusRow(organization.id)).toMatchObject({
      status: "suspended",
      status_changed_by: "staff",
    });
  });

  it("a partner gets not found for another partner's organization, even for its current status", async () => {
    const partnerA = await seedPartner();
    const partnerB = await seedPartner();
    const { organization } = await lifecycle.createOrganization(
      { ...BASE, partnerId: partnerB, externalId: "ext-1" },
      partnerAuthor(partnerB),
    );
    await rejectsWith(
      lifecycle.changeOrganizationStatus(
        organization.id,
        "suspended",
        "Example",
        partnerAuthor(partnerA),
      ),
      "NOT_FOUND",
    );
    await rejectsWith(
      lifecycle.changeOrganizationStatus(
        organization.id,
        "active",
        "Example",
        partnerAuthor(partnerA),
      ),
      "NOT_FOUND",
    );
    // An organization with no partner is no partner's own either.
    const platformOrg = await seedOrganization();
    await rejectsWith(
      lifecycle.changeOrganizationStatus(
        platformOrg,
        "suspended",
        "Example",
        partnerAuthor(partnerA),
      ),
      "NOT_FOUND",
    );
  });

  it("support may suspend and reactivate from suspended; not disable, nor reactivate from disabled", async () => {
    const orgId = await seedOrganization();
    await lifecycle.changeOrganizationStatus(orgId, "suspended", "Example", SUPPORT);
    await lifecycle.changeOrganizationStatus(orgId, "active", "Example", SUPPORT);
    await rejectsWith(
      lifecycle.changeOrganizationStatus(orgId, "disabled", "Example", SUPPORT),
      "ORGANIZATION_STATUS_FORBIDDEN",
    );
    await lifecycle.changeOrganizationStatus(orgId, "disabled", "Example", ADMIN);
    await rejectsWith(
      lifecycle.changeOrganizationStatus(orgId, "active", "Example", SUPPORT),
      "ORGANIZATION_STATUS_FORBIDDEN",
    );
    expect((await statusRow(orgId)).status).toBe("disabled");
  });

  it("simultaneous changes from the same status: one change, one event", async () => {
    const orgId = await seedOrganization();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        lifecycle.changeOrganizationStatus(orgId, "suspended", "Example", ADMIN),
      ),
    );
    expect(results.every((r) => r.status === "suspended")).toBe(true);
    const audit = (await auditOf(orgId)).slice(1);
    expect(audit).toHaveLength(1);
  });
});

// ----- Audited edits -----

describe("edits with an author", () => {
  it("patchOrganization writes organization.updated with only the changed fields", async () => {
    const orgId = await seedOrganization();
    const updated = await service.patchOrganization(
      orgId,
      { name: "Example Renamed", niche: "clinic", locale: "pt-BR" },
      USER,
    );
    expect(updated.name).toBe("Example Renamed");
    const audit = (await auditOf(orgId)).slice(1);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "organization.updated",
      actor_type: "user",
      actor_id: USER_ID,
      before_json: { name: "Example Organization" },
      after_json: { name: "Example Renamed" },
    });
    // The cached read sees the change.
    expect((await service.fetchOrganization(orgId)).name).toBe("Example Renamed");
  });

  it("an edit that changes nothing writes no event", async () => {
    const orgId = await seedOrganization();
    await service.patchOrganization(orgId, { name: "Example Organization" }, USER);
    await service.patchSettings(orgId, {}, USER);
    expect(await auditOf(orgId)).toHaveLength(1);
  });

  it("editing without an author writes no event (today's behaviour)", async () => {
    const orgId = await seedOrganization();
    await service.patchOrganization(orgId, { name: "Example Renamed" });
    await service.patchSettings(orgId, { allow_same_day_booking: false });
    await service.advanceOnboardingStage(orgId, "business_profile");
    expect(await auditOf(orgId)).toHaveLength(1);
    expect((await service.fetchOrganization(orgId)).name).toBe("Example Renamed");
  });

  it("patchSettings writes organization.settings_updated with only the changed fields", async () => {
    const orgId = await seedOrganization();
    await service.patchSettings(
      orgId,
      { allow_same_day_booking: false, default_reply_tone: null },
      ADMIN,
    );
    const audit = (await auditOf(orgId)).slice(1);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "staff.organization.settings_updated",
      before_json: { allow_same_day_booking: true },
    });
    expect(audit[0]!.after_json).toEqual({
      allow_same_day_booking: false,
      actor_staff_id: STAFF_ID,
    });
  });

  it("advanceOnboardingStage writes organization.onboarding_advanced, once", async () => {
    const orgId = await seedOrganization();
    expect(await service.advanceOnboardingStage(orgId, "business_profile", CLI)).toEqual({
      stage: "business_profile",
    });
    await service.advanceOnboardingStage(orgId, "business_profile", CLI);
    const audit = (await auditOf(orgId)).slice(1);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "organization.onboarding_advanced",
      actor_type: "system",
      before_json: { onboarding_stage: "welcome" },
      after_json: { onboarding_stage: "business_profile", via: "cli" },
    });
  });

  it("an unknown organization is not found", async () => {
    await rejectsWith(service.patchOrganization(newId(), { name: "Example" }, USER), "NOT_FOUND");
    await rejectsWith(service.patchSettings(newId(), {}, USER), "NOT_FOUND");
    await rejectsWith(service.advanceOnboardingStage(newId(), "welcome", USER), "NOT_FOUND");
  });
});

// ----- getOrganizationStatus -----

describe("getOrganizationStatus", () => {
  it("returns the status, and null for an unknown id", async () => {
    const orgId = await seedOrganization();
    expect(await lifecycle.getOrganizationStatus(orgId)).toBe("active");
    await lifecycle.changeOrganizationStatus(orgId, "suspended", "Example", ADMIN);
    expect(await lifecycle.getOrganizationStatus(orgId)).toBe("suspended");
    expect(await lifecycle.getOrganizationStatus(newId())).toBeNull();
    expect(await lifecycle.getOrganizationStatus("not-a-uuid")).toBeNull();
  });
});
