/**
 * Integration test — the partner's door obeys the stored access, against a
 * real Postgres:
 *
 *  - a grant for a person whose membership is disabled answers the same 404
 *    as a grant for an organization the partner cannot open, whether the
 *    partner sent the person before or the person is found by e-mail;
 *  - a grant for a person whose membership is invited makes it active,
 *    changed by the partner; its open invitations become accepted (a revoked
 *    one stays revoked), with the audit event `team.invitation_accepted` by
 *    the partner;
 *  - a new person's first grant creates its membership with one audit event
 *    `team.member_registered_by_partner` by the partner (ids and codes only,
 *    no name and no e-mail); a second grant for the same person writes none;
 *  - a membership disabled between the grant and the redeem: the same
 *    `EMBED_GRANT_INVALID`, and the code is spent;
 *  - the token and the redeem's answer carry the effective access: the
 *    lower role, the modules both have (unknown ones dropped at the grant, a
 *    module removed by the adjustments absent even when asked) and the
 *    hidden parts of the profile (`reception` hides five FAQ parts); then a
 *    FAQ route with that token.
 *
 * Starts Postgres (pg_uuidv7) and Redis with testcontainers on their own
 * ephemeral ports and drives the server through `app.inject`. Partner keys
 * are issued at run time; the two embed secrets are obviously fake values:
 * no key, code or token is written in this file. Every value is synthetic.
 *
 * Run: pnpm vitest run --config vitest.integration.config.ts test/integration/team-partner-door.test.ts
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";

import type * as AccessToken from "@/modules/embed/access-token.js";
import type * as Service from "@/modules/partners/service.js";

import { clearTeam, seedMember, setMemberAdjustments, setMemberStatus } from "./helpers/team.js";

const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
// The author of the partner changes these tests make (recorded in its history).
const CLI = { kind: "cli" } as const;
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";
const REDIS_IMAGE = "redis:7-alpine";

// Obviously fake secrets, 32 characters or more.
const EMBED_JWT_SECRET = "test-embed-jwt-secret-not-a-real-one-000";
const EMBED_SERVICE_SECRET = "test-embed-service-secret-not-real-0000";

const ENV_KEYS = [
  "EMBED_JWT_SECRET",
  "EMBED_SERVICE_SECRET",
  "EMBED_CODE_TTL_SECONDS",
  "EMBED_ACCESS_TTL_SECONDS",
  "PARTNER_RATE_LIMIT_PER_MINUTE",
] as const;

const URL_GRANTS = "/api/v1/partner/embed-grants";
const URL_REDEEM = "/api/v1/embed/grants/redeem";

// What the platform profile `reception` hides, in the catalog's order.
const RECEPTION_HIDDEN = [
  "faq.import",
  "faq.evaluation",
  "faq.audit",
  "faq.audit.chat",
  "faq.starter",
];

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown>; request_id: string };
}

interface AccessBody {
  access_token: string;
  expires_at: string;
  organization: { id: string; name: string };
  person: { id: string; external_id: string; name: string; role: string };
  partner: { id: string; public_id: string };
  modules: string[];
  hidden: string[];
}

let pgContainer: StartedTestContainer;
let redisContainer: StartedTestContainer;
let pool: pg.Pool;
let app: FastifyInstance;
let svc: typeof Service;
let accessToken: typeof AccessToken;
let newId: () => string;
let resetEnvCache: () => void;
let flushRedis: () => Promise<unknown>;

let orgA = "";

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
  process.env.DATABASE_URL = dbUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.LOG_LEVEL = "warn";
  setEnv();

  pool = new pg.Pool({ connectionString: dbUrl, max: 4 });
  await migrate(drizzle(pool), { migrationsFolder: "./db/migrations" });

  ({ __resetEnvCacheForTests: resetEnvCache } = await import("@/config/env.js"));
  const { buildServer } = await import("@/bootstrap/server.js");
  const { initDb } = await import("@/db/client.js");
  await initDb();
  app = await buildServer();
  await app.ready();

  svc = await import("@/modules/partners/service.js");
  accessToken = await import("@/modules/embed/access-token.js");
  const { uuidv7 } = await import("@/shared/uuid.js");
  newId = uuidv7;
  const { getRedis } = await import("@/lib/redis.js");
  flushRedis = () => getRedis().flushdb();

  orgA = await seedOrganization("Example Organization A");
}, 180_000);

afterEach(async () => {
  await pool.query(`UPDATE organizations SET partner_id = NULL, status = 'active'`);
  await pool.query(`DELETE FROM audit_events`);
  await clearTeam(pool);
  await pool.query(`DELETE FROM partner_credentials`);
  await pool.query(`DELETE FROM partner_origins`);
  await pool.query(`DELETE FROM partner_changes`);
  await pool.query(`DELETE FROM partners`);
  await flushRedis();
  setEnv();
  resetEnvCache();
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

function setEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.EMBED_JWT_SECRET = EMBED_JWT_SECRET;
  process.env.EMBED_SERVICE_SECRET = EMBED_SERVICE_SECRET;
}

async function seedOrganization(name: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
     VALUES ($1,$2,$2,'clinic','America/Sao_Paulo','BRL','pt-BR','active')`,
    [id, name],
  );
  await pool.query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
  return id;
}

interface PartnerSetup {
  partnerId: string;
  key: string;
}

/** A partner with one key, owning `organizationId`. */
async function partnerOwning(organizationId: string): Promise<PartnerSetup> {
  const partner = await svc.createPartner("Example Partner", CLI);
  const issued = await svc.issueCredential(partner.id, "test key", CLI);
  await svc.linkOrganization(partner.id, organizationId, CLI);
  return { partnerId: partner.id, key: issued.key };
}

const bearer = (value: string) => ({ authorization: `Bearer ${value}` });
const service = () => bearer(EMBED_SERVICE_SECRET);

function call(
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

/** The error of a response, without its request id. */
function errorOf(res: LightMyRequestResponse): Omit<ErrorBody["error"], "request_id"> {
  const { request_id: _ignored, ...rest } = (res.json() as ErrorBody).error;
  return rest;
}

interface PersonAsked {
  external_id: string;
  name?: string;
  email?: string;
  role: string;
}

/** The partner asks for a grant (direct delivery). */
function grant(
  p: PartnerSetup,
  person: PersonAsked,
  modules: string[] = ["diagnostic", "faq"],
): Promise<LightMyRequestResponse> {
  return call("POST", URL_GRANTS, bearer(p.key), {
    organization_id: orgA,
    person: { name: "Test Person", ...person },
    modules,
    delivery: "direct",
  });
}

/** A grant's code, the grant expected to be made. */
async function codeOf(res: LightMyRequestResponse): Promise<string> {
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { code: string }).code;
}

function redeem(code: string): Promise<LightMyRequestResponse> {
  return call("POST", URL_REDEEM, service(), { code });
}

async function membershipOf(externalId: string) {
  const { rows } = await pool.query<{
    membership_id: string;
    person_id: string;
    status: string;
    role: string;
    status_changed_by_type: string | null;
    status_changed_by_id: string | null;
  }>(
    `SELECT m.id AS membership_id, m.person_id, m.status, m.role,
            m.status_changed_by_type, m.status_changed_by_id
       FROM partner_people pp
       JOIN memberships m ON m.id = pp.membership_id
      WHERE pp.external_id = $1`,
    [externalId],
  );
  return rows[0]!;
}

async function grantCount(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM embed_grants`);
  return rows[0]!.n;
}

async function invitation(membershipId: string, status: string, minutesAgo: number) {
  const id = newId();
  await pool.query(
    `INSERT INTO membership_invitations
       (id, membership_id, organization_id, status, invited_by_type, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'system', now() - make_interval(mins => $5),
             now() - make_interval(mins => $5))`,
    [id, membershipId, orgA, status, minutesAgo],
  );
  return id;
}

// ----- The grant -----

describe("a grant and the membership's status", () => {
  it("a person found by e-mail whose membership is disabled: the same 404 as a closed organization", async () => {
    await seedMember(pool, {
      organizationId: orgA,
      role: "admin",
      status: "disabled",
      clerkUserId: null,
      email: "disabled@example.com",
    });
    const p = await partnerOwning(orgA);

    const refused = await grant(p, {
      external_id: "ext-disabled",
      email: "DISABLED@example.com",
      role: "admin",
    });
    expect(refused.statusCode, refused.body).toBe(404);
    expect(await grantCount()).toBe(0);
    const { rows } = await pool.query(`SELECT 1 FROM partner_people`);
    expect(rows).toEqual([]);

    // The same organization, closed, for a person nobody knows.
    await pool.query(`UPDATE organizations SET status = 'disabled' WHERE id = $1`, [orgA]);
    const closed = await grant(p, { external_id: "ext-other", role: "admin" });
    expect(closed.statusCode, closed.body).toBe(404);
    expect(errorOf(refused)).toEqual(errorOf(closed));
  });

  it("a person the partner sent before, disabled since: the same 404, and no grant", async () => {
    const p = await partnerOwning(orgA);
    await codeOf(await grant(p, { external_id: "ext-again", role: "operator" }));
    const first = await membershipOf("ext-again");
    await setMemberStatus(pool, first.membership_id, "disabled");

    const refused = await grant(p, { external_id: "ext-again", role: "owner" });
    expect(refused.statusCode, refused.body).toBe(404);
    expect(await grantCount()).toBe(1);
    expect(await membershipOf("ext-again")).toMatchObject({
      membership_id: first.membership_id,
      status: "disabled",
      role: "operator",
    });

    // The same organization, no longer the partner's.
    await svc.unlinkOrganization(orgA, CLI);
    const unlinked = await grant(p, { external_id: "ext-again", role: "owner" });
    expect(unlinked.statusCode, unlinked.body).toBe(404);
    expect(errorOf(unlinked)).toEqual(errorOf(refused));
  });

  it("a person found by e-mail whose membership is invited: active by the partner, invitations accepted, audited", async () => {
    const member = await seedMember(pool, {
      organizationId: orgA,
      role: "operator",
      status: "invited",
      clerkUserId: null,
      email: "invited@example.com",
    });
    const older = await invitation(member.membershipId, "failed", 30);
    const revoked = await invitation(member.membershipId, "revoked", 20);
    const latest = await invitation(member.membershipId, "sent", 10);
    const p = await partnerOwning(orgA);

    await codeOf(
      await grant(p, { external_id: "ext-invited", email: "invited@example.com", role: "owner" }),
    );

    expect(await membershipOf("ext-invited")).toEqual({
      membership_id: member.membershipId,
      person_id: member.personId,
      status: "active",
      // The stored role is not the one asked.
      role: "operator",
      status_changed_by_type: "partner",
      status_changed_by_id: p.partnerId,
    });
    const { rows: invitations } = await pool.query(
      `SELECT id, status FROM membership_invitations ORDER BY created_at`,
    );
    expect(invitations).toEqual([
      { id: older, status: "accepted" },
      { id: revoked, status: "revoked" },
      { id: latest, status: "accepted" },
    ]);
    const { rows: audit } = await pool.query(
      `SELECT entity_type, entity_id, action, actor_type, actor_id, before_json, after_json
         FROM audit_events WHERE action = 'team.invitation_accepted'`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      entity_type: "membership",
      entity_id: member.membershipId,
      actor_type: "partner",
      actor_id: p.partnerId,
      before_json: { status: "invited" },
      after_json: {
        status: "active",
        person_id: member.personId,
        invitation_id: latest,
      },
    });
    // No name and no e-mail in the event.
    expect(JSON.stringify(audit[0])).not.toContain("invited@example.com");
    expect(JSON.stringify(audit[0])).not.toContain("Test Person");
  });

  it("a person the partner sent before, its membership invited since: active again by the partner", async () => {
    const p = await partnerOwning(orgA);
    await codeOf(await grant(p, { external_id: "ext-back", role: "operator" }));
    const first = await membershipOf("ext-back");
    await setMemberStatus(pool, first.membership_id, "invited");

    await codeOf(await grant(p, { external_id: "ext-back", role: "operator" }));
    expect(await membershipOf("ext-back")).toMatchObject({
      status: "active",
      status_changed_by_type: "partner",
      status_changed_by_id: p.partnerId,
    });
  });

  it("an active membership is left as it is, and a new person gets an active one", async () => {
    const member = await seedMember(pool, {
      organizationId: orgA,
      role: "admin",
      clerkUserId: null,
      email: "known@example.com",
    });
    const before = await pool.query(`SELECT * FROM memberships WHERE id = $1`, [
      member.membershipId,
    ]);
    const p = await partnerOwning(orgA);
    await codeOf(
      await grant(p, { external_id: "ext-known", email: "known@example.com", role: "owner" }),
    );
    const after = await pool.query(`SELECT * FROM memberships WHERE id = $1`, [
      member.membershipId,
    ]);
    expect(after.rows).toEqual(before.rows);
    // Not created by the grant: no event of the partner for it.
    const { rows: known } = await pool.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'team.member_registered_by_partner'`,
    );
    expect(known[0]).toEqual({ n: 0 });

    await codeOf(await grant(p, { external_id: "ext-new", role: "operator" }));
    expect(await membershipOf("ext-new")).toMatchObject({
      status: "active",
      role: "operator",
      status_changed_by_type: "partner",
    });
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'team.invitation_accepted'`,
    );
    expect(rows[0]).toEqual({ n: 0 });
  });

  it("a new person's first grant is an event of the partner; the second writes none", async () => {
    const p = await partnerOwning(orgA);
    const { rows: credentials } = await pool.query<{ key_prefix: string }>(
      `SELECT key_prefix FROM partner_credentials WHERE partner_id = $1`,
      [p.partnerId],
    );
    const person = {
      external_id: "ext-first",
      name: "First Entry Person",
      email: "first.entry@example.com",
      role: "operator",
    };

    await codeOf(await grant(p, person));
    const created = await membershipOf("ext-first");
    const { rows: profile } = await pool.query<{ profile_id: string }>(
      `SELECT profile_id FROM memberships WHERE id = $1`,
      [created.membership_id],
    );

    const eventsQuery = `SELECT entity_type, entity_id, action, actor_type, actor_id, reason_text,
                                before_json, after_json
                           FROM audit_events WHERE action = 'team.member_registered_by_partner'`;
    const { rows: events } = await pool.query(eventsQuery);
    expect(events).toEqual([
      {
        entity_type: "membership",
        entity_id: created.membership_id,
        action: "team.member_registered_by_partner",
        actor_type: "partner",
        actor_id: p.partnerId,
        reason_text: null,
        before_json: null,
        after_json: {
          person_id: created.person_id,
          membership_id: created.membership_id,
          profile_id: profile[0]!.profile_id,
          role: "operator",
          status: "active",
          credential_prefix: credentials[0]!.key_prefix,
        },
      },
    ]);
    // No name and no e-mail anywhere in the row.
    const { rows: whole } = await pool.query(
      `SELECT * FROM audit_events WHERE action = 'team.member_registered_by_partner'`,
    );
    const text = JSON.stringify(whole).toLowerCase();
    expect(text).not.toContain("first.entry@example.com");
    expect(text).not.toContain("first entry person");

    // The same person again: the membership exists, nothing new is audited.
    await codeOf(await grant(p, person));
    expect(await grantCount()).toBe(2);
    const { rows: again } = await pool.query(eventsQuery);
    expect(again).toHaveLength(1);
  });

  it("drops the modules the catalog does not know", async () => {
    const p = await partnerOwning(orgA);
    await codeOf(
      await grant(p, { external_id: "ext-modules", role: "operator" }, [
        "billing",
        "faq",
        "diagnostic",
      ]),
    );
    const { rows } = await pool.query(`SELECT modules FROM embed_grants`);
    expect(rows).toEqual([{ modules: ["faq", "diagnostic"] }]);
  });

  it("keeps the areas of a business the catalog knows, as the partner named them", async () => {
    const p = await partnerOwning(orgA);
    await codeOf(
      await grant(p, { external_id: "ext-areas", role: "operator" }, [
        "agenda",
        "billing",
        "customers",
        "autonomy",
      ]),
    );
    const { rows } = await pool.query(`SELECT modules FROM embed_grants`);
    expect(rows).toEqual([{ modules: ["agenda", "customers", "autonomy"] }]);
  });
});

// ----- The redeem -----

describe("a redeem and the stored access", () => {
  it("a membership disabled between the grant and the redeem: EMBED_GRANT_INVALID, the code spent", async () => {
    const p = await partnerOwning(orgA);
    const code = await codeOf(await grant(p, { external_id: "ext-cut", role: "operator" }));
    const { membership_id } = await membershipOf("ext-cut");
    await setMemberStatus(pool, membership_id, "disabled");

    const refused = await redeem(code);
    expect(refused.statusCode, refused.body).toBe(400);
    const error = errorOf(refused);
    expect(error.code).toBe("EMBED_GRANT_INVALID");
    expect(error.details).toBeUndefined();
    const { rows } = await pool.query(`SELECT redeemed_at FROM embed_grants`);
    expect(rows[0].redeemed_at).toBeInstanceOf(Date);

    await setMemberStatus(pool, membership_id, "active");
    const again = await redeem(code);
    expect(again.statusCode, again.body).toBe(400);
    expect(errorOf(again)).toEqual(error);
  });

  it("a new person asked as operator: the reception profile's access, with its hidden parts, then a FAQ route", async () => {
    const p = await partnerOwning(orgA);
    const code = await codeOf(
      await grant(p, { external_id: "ext-reception", role: "operator" }, [
        "diagnostic",
        "faq",
        "billing",
      ]),
    );
    const res = await redeem(code);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as AccessBody;
    expect(body.person.role).toBe("operator");
    expect(body.modules).toEqual(["diagnostic", "faq"]);
    expect(body.hidden).toEqual(RECEPTION_HIDDEN);

    const claims = await accessToken.verifyEmbedAccessToken(body.access_token);
    expect(claims).toEqual({
      person_id: body.person.id,
      partner_id: p.partnerId,
      organization_id: orgA,
      role: "operator",
      modules: ["diagnostic", "faq"],
      hidden: RECEPTION_HIDDEN,
    });

    const items = await call(
      "GET",
      `/api/v1/organizations/${orgA}/faq/items`,
      bearer(body.access_token),
    );
    expect(items.statusCode, items.body).toBe(200);
    // The auditor's conversation needs admin: an operator is refused.
    const chat = await call(
      "GET",
      `/api/v1/organizations/${orgA}/faq/audit/messages`,
      bearer(body.access_token),
    );
    expect(chat.statusCode, chat.body).toBe(403);
    expect(errorOf(chat).details).toEqual({ required_role: "admin" });
  });

  it("a new person asked as operator with the five areas: the four of reception, never the autonomy", async () => {
    const p = await partnerOwning(orgA);
    const code = await codeOf(
      await grant(p, { external_id: "ext-areas-reception", role: "operator" }, [
        "services",
        "professionals",
        "customers",
        "agenda",
        "autonomy",
      ]),
    );
    const body = (await redeem(code)).json() as AccessBody;
    expect(body.person.role).toBe("operator");
    expect(body.modules).toEqual(["agenda", "customers", "professionals", "services"]);
    expect(body.hidden).toEqual([]);
    const claims = await accessToken.verifyEmbedAccessToken(body.access_token);
    expect(claims.modules).toEqual(["agenda", "customers", "professionals", "services"]);
  });

  it("a new person asked as a professional with the five areas: the agenda only", async () => {
    const p = await partnerOwning(orgA);
    const code = await codeOf(
      await grant(p, { external_id: "ext-areas-professional", role: "professional_viewer" }, [
        "services",
        "professionals",
        "customers",
        "agenda",
        "autonomy",
      ]),
    );
    const body = (await redeem(code)).json() as AccessBody;
    expect(body.person.role).toBe("professional_viewer");
    expect(body.modules).toEqual(["agenda"]);
  });

  it("a new person asked as a professional with the approvals and the conversations: neither, in the answer and the token", async () => {
    const p = await partnerOwning(orgA);
    const code = await codeOf(
      await grant(p, { external_id: "ext-waiting-professional", role: "professional_viewer" }, [
        "agenda",
        "approvals",
        "conversations",
      ]),
    );
    const body = (await redeem(code)).json() as AccessBody;
    expect(body.person.role).toBe("professional_viewer");
    expect(body.modules).toEqual(["agenda"]);
    const claims = await accessToken.verifyEmbedAccessToken(body.access_token);
    expect(claims.modules).toEqual(["agenda"]);
    // The membership the request made follows the platform's professional profile.
    const { rows } = await pool.query<{ key: string | null }>(
      `SELECT profile.key
         FROM partner_people person
         JOIN memberships membership ON membership.id = person.membership_id
         JOIN access_profiles profile ON profile.id = membership.profile_id
        WHERE person.external_id = $1`,
      ["ext-waiting-professional"],
    );
    expect(rows).toEqual([{ key: "professional" }]);
  });

  it("a professional that is already there asked as an owner with the two: neither", async () => {
    await seedMember(pool, {
      organizationId: orgA,
      role: "professional_viewer",
      clerkUserId: null,
      email: "chair@example.com",
    });
    const p = await partnerOwning(orgA);
    const code = await codeOf(
      await grant(p, { external_id: "ext-chair", email: "chair@example.com", role: "owner" }, [
        "agenda",
        "approvals",
        "conversations",
      ]),
    );
    const body = (await redeem(code)).json() as AccessBody;
    expect(body.person.role).toBe("professional_viewer");
    expect(body.modules).toEqual(["agenda"]);
  });

  it("a new person asked as operator with the two: both, and without asking, neither", async () => {
    const p = await partnerOwning(orgA);
    const asked = await codeOf(
      await grant(p, { external_id: "ext-waiting-desk", role: "operator" }, [
        "approvals",
        "conversations",
      ]),
    );
    const body = (await redeem(asked)).json() as AccessBody;
    expect(body.person.role).toBe("operator");
    expect(body.modules).toEqual(["approvals", "conversations"]);
    expect(body.hidden).toEqual([]);

    // The same person presented with what a partner named before the two existed.
    const older = await codeOf(
      await grant(p, { external_id: "ext-waiting-desk", role: "operator" }, [
        "diagnostic",
        "faq",
        "customers",
        "agenda",
      ]),
    );
    const before = (await redeem(older)).json() as AccessBody;
    expect(before.modules).toEqual(["agenda", "customers", "diagnostic", "faq"]);
  });

  it("asked a higher role than stored: the stored one, in the answer and the token", async () => {
    await seedMember(pool, {
      organizationId: orgA,
      role: "operator",
      clerkUserId: null,
      email: "lower@example.com",
    });
    const p = await partnerOwning(orgA);
    const code = await codeOf(
      await grant(p, { external_id: "ext-lower", email: "lower@example.com", role: "owner" }, [
        "faq",
      ]),
    );
    const body = (await redeem(code)).json() as AccessBody;
    expect(body.person.role).toBe("operator");
    expect(body.modules).toEqual(["faq"]);
    expect(body.hidden).toEqual(RECEPTION_HIDDEN);
    expect((await accessToken.verifyEmbedAccessToken(body.access_token)).role).toBe("operator");
    // The partner's row keeps the role asked.
    const { rows } = await pool.query(`SELECT role FROM partner_people WHERE external_id = $1`, [
      "ext-lower",
    ]);
    expect(rows).toEqual([{ role: "owner" }]);
  });

  it("a module removed by the adjustments is absent, even when asked; and a FAQ route refuses it", async () => {
    const member = await seedMember(pool, {
      organizationId: orgA,
      role: "admin",
      clerkUserId: null,
      email: "adjusted@example.com",
    });
    await setMemberAdjustments(pool, member.membershipId, { remove_modules: ["faq"] });
    const p = await partnerOwning(orgA);
    const code = await codeOf(
      await grant(p, { external_id: "ext-adjusted", email: "adjusted@example.com", role: "admin" }),
    );
    const body = (await redeem(code)).json() as AccessBody;
    expect(body.person.role).toBe("admin");
    expect(body.modules).toEqual(["diagnostic"]);
    expect(body.hidden).toEqual([]);

    const items = await call(
      "GET",
      `/api/v1/organizations/${orgA}/faq/items`,
      bearer(body.access_token),
    );
    expect(items.statusCode, items.body).toBe(403);
    expect(errorOf(items).details).toEqual({ module: "faq" });
  });

  it("the role guard still reads the membership on every request: disabled after the redeem, 403", async () => {
    const p = await partnerOwning(orgA);
    const code = await codeOf(await grant(p, { external_id: "ext-later", role: "operator" }));
    const body = (await redeem(code)).json() as AccessBody;
    const url = `/api/v1/organizations/${orgA}/faq/items`;
    expect((await call("GET", url, bearer(body.access_token))).statusCode).toBe(200);

    await setMemberStatus(pool, (await membershipOf("ext-later")).membership_id, "disabled");
    const refused = await call("GET", url, bearer(body.access_token));
    expect(refused.statusCode, refused.body).toBe(403);
  });
});
