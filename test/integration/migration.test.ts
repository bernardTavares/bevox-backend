/**
 * Teste de integração da migration de fundação (Task 4).
 *
 * Sobe um Postgres 16 (imagem com extensão `pg_uuidv7` empacotada) via
 * testcontainers — porta efêmera própria, NÃO depende do compose local
 * nem das portas 5432/6379 do host. Aplica a(s) migration(s) geradas e
 * valida fidelidade ao PRD §11.2 + ADR-021. O DB é `organization_id`-
 * native e tem ZERO `workspace_id` — coerente com SP-3 Phase 2 / ADR-019
 * (ponte resolveOrganizationId colapsada; workspace_id retirado).
 *
 * Executa: pnpm test:integration test/integration/migration.test.ts
 * (precisa Docker).
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";

// PG16 + pg_uuidv7 empacotado (gen_uuid_v7()). uuid-ossp e pg_trgm vêm do
// contrib padrão do Postgres, presentes nesta imagem.
const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";

const EXPECTED_TABLES = [
  "organizations",
  "organization_settings",
  // `users` was dropped by migration 0039: its people are in these three.
  "people",
  "access_profiles",
  "memberships",
  "professionals",
  "services",
  "professional_services",
  "service_policies",
  "customers",
  "customer_channels",
  "customer_facts",
  "executions",
  "audit_events",
  "staff_accounts",
  "staff_impersonations",
  "staff_refresh_tokens",
  "agent_configs",
  "agent_profiles",
  // `ai_suggestions` was dropped by migration 0005 (audit A21). Removed.
];

let container: StartedTestContainer;
let pool: pg.Pool;

function databaseUrl(database: string): string {
  return `postgresql://${PG_USER}:${PG_PASSWORD}@${container.getHost()}:${container.getMappedPort(
    5432,
  )}/${database}`;
}

/** The modules migration 0037 wrote in the platform profiles. */
const WRITTEN_BY_0037: readonly string[] = ["diagnostic", "faq"];
/** Those and the one migration 0042 added to owner and admin. */
const WRITTEN_BY_0042: readonly string[] = ["diagnostic", "faq", "team"];
/** Those and the five areas migration 0046 added, each to the profiles whose role reaches it. */
const WRITTEN_BY_0046: readonly string[] = [
  ...WRITTEN_BY_0042,
  "services",
  "professionals",
  "customers",
  "agenda",
  "autonomy",
];

/** A copy of the migrations folder whose journal stops before `tag`. */
function migrationsBefore(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bevox-migrations-"));
  cpSync("./db/migrations", dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  const stop = journal.entries.findIndex((e) => e.tag === tag);
  expect(stop, `migration ${tag} is not in the journal`).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, stop);
  writeFileSync(journalPath, JSON.stringify(journal));
  return dir;
}

beforeAll(async () => {
  container = await new GenericContainer(PG_IMAGE)
    .withEnvironment({
      POSTGRES_DB: PG_DB,
      POSTGRES_USER: PG_USER,
      POSTGRES_PASSWORD: PG_PASSWORD,
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(90_000)
    .start();

  pool = new pg.Pool({ connectionString: databaseUrl(PG_DB), max: 2 });
  const db = drizzle(pool);
  await migrate(db, { migrationsFolder: "./db/migrations" });
}, 120_000);

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

describe("foundation migration (PRD §11.2, ADR-021)", () => {
  it("creates all Marco-1 tables", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const names = new Set(rows.map((r) => r.table_name));
    for (const t of EXPECTED_TABLES) {
      expect(names, `tabela ausente: ${t}`).toContain(t);
    }
  });

  it("agent_profiles is unique per organization and name, and agent_configs holds the routing", async () => {
    const { rows: index } = await pool.query(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'agent_profiles'
          AND indexname = 'agent_profiles_organization_id_name_uniq'`,
    );
    expect(index).toHaveLength(1);
    expect(index[0].indexdef).toContain("UNIQUE");

    const { rows: column } = await pool.query(
      `SELECT data_type FROM information_schema.columns
        WHERE table_name = 'agent_configs' AND column_name = 'routing_json'`,
    );
    expect(column).toEqual([{ data_type: "jsonb" }]);
  });

  it("has the pg_uuidv7 extension installed", async () => {
    const { rows } = await pool.query<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname = 'pg_uuidv7'`,
    );
    expect(rows.map((r) => r.extname)).toContain("pg_uuidv7");
  });

  it("idx_executions_token_hash is a PARTIAL UNIQUE index", async () => {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = 'idx_executions_token_hash'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisunique).toBe(true);
    // Partial: definição contém a cláusula WHERE.
    expect(rows[0]!.indexdef).toMatch(/WHERE /i);
    expect(rows[0]!.indexdef).toMatch(/done.*error.*cancelled.*dead_letter/i);
  });

  it("idx_customer_facts_active is a PARTIAL index", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_customer_facts_active'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/WHERE .*superseded_by IS NULL/i);
  });

  it("has ZERO column named workspace_id in any table (ADR-021)", async () => {
    const { rows } = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'workspace_id'`,
    );
    expect(rows, `workspace_id encontrado: ${JSON.stringify(rows)}`).toHaveLength(0);
  });

  it("uses organization_id as the tenant column on tenant-scoped tables", async () => {
    const { rows } = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'executions'
          AND column_name = 'organization_id'`,
    );
    expect(rows).toHaveLength(1);
  });
});

describe("0022 links past executions to their window", () => {
  const BACKFILL_TAG = "0022_executions_buffer_window_backfill";
  const BACKFILL_DB = "bevox_backfill_test";

  it("gives a dispatched execution and its replay the window that points at the execution", async () => {
    await pool.query(`CREATE DATABASE ${BACKFILL_DB}`);
    const backfillPool = new pg.Pool({ connectionString: databaseUrl(BACKFILL_DB), max: 2 });
    const before = migrationsBefore(BACKFILL_TAG);
    try {
      const db = drizzle(backfillPool);
      await migrate(db, { migrationsFolder: before });

      const ids = (
        await backfillPool.query<
          Record<
            "org" | "customer" | "conversation" | "win" | "root" | "replay" | "unlinked",
            string
          >
        >(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS customer,
                  uuid_generate_v7() AS conversation, uuid_generate_v7() AS win,
                  uuid_generate_v7() AS root, uuid_generate_v7() AS replay,
                  uuid_generate_v7() AS unlinked`,
        )
      ).rows[0]!;
      await backfillPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Backfill','Org Backfill','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await backfillPool.query(
        `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Test Customer')`,
        [ids.customer, ids.org],
      );
      await backfillPool.query(
        `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
         VALUES ($1,$2,$3,'open','ai')`,
        [ids.conversation, ids.org, ids.customer],
      );
      // As the dispatcher wrote them before the fix: no buffer_window_id.
      for (const [id, original, hash] of [
        [ids.root, null, "a".repeat(64)],
        [ids.replay, ids.root, "b".repeat(64)],
        [ids.unlinked, null, "c".repeat(64)],
      ] as const) {
        await backfillPool.query(
          `INSERT INTO executions
             (id, organization_id, conversation_id, execution_mode, status,
              execution_token_hash, processing_endpoint_url, processing_timeout_ms,
              original_execution_id)
           VALUES ($1,$2,$3,'autonomous_supervised','error',$4,'http://h.local',120000,$5)`,
          [id, ids.org, ids.conversation, hash, original],
        );
      }
      await backfillPool.query(
        `INSERT INTO buffer_windows
           (id, organization_id, conversation_id, conversation_key, window_sequence, state,
            message_count, latest_execution_id, latest_execution_status)
         VALUES ($1,$2,$3,'channel:wa:acc-test:conversation-test',1,'closed',1,$4,'dispatching')`,
        [ids.win, ids.org, ids.conversation, ids.root],
      );

      await migrate(db, { migrationsFolder: "./db/migrations" });

      const { rows } = await backfillPool.query<{ id: string; buffer_window_id: string | null }>(
        `SELECT id, buffer_window_id FROM executions`,
      );
      const windowOf = new Map(rows.map((r) => [r.id, r.buffer_window_id]));
      expect(windowOf.get(ids.root)).toBe(ids.win);
      expect(windowOf.get(ids.replay)).toBe(ids.win);
      // No window points at it and it replays nothing: it stays without one.
      expect(windowOf.get(ids.unlinked)).toBeNull();
    } finally {
      rmSync(before, { recursive: true, force: true });
      await backfillPool.end();
    }
  });
});

describe("0023 stores trace steps once per execution, attempt and step", () => {
  const TRACES_TAG = "0023_execution_traces_steps";
  const TRACES_DB = "bevox_traces_test";

  it("the unique index is partial: only rows with step_at", async () => {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = 'execution_traces_step_uniq'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisunique).toBe(true);
    expect(rows[0]!.indexdef).toMatch(/\(execution_id, attempt_number, step_index\)/);
    expect(rows[0]!.indexdef).toMatch(/WHERE \(?step_at IS NOT NULL\)?/i);
  });

  it("applies on a table that already holds traces of one execution", async () => {
    await pool.query(`CREATE DATABASE ${TRACES_DB}`);
    const tracesPool = new pg.Pool({ connectionString: databaseUrl(TRACES_DB), max: 2 });
    const before = migrationsBefore(TRACES_TAG);
    try {
      const db = drizzle(tracesPool);
      await migrate(db, { migrationsFolder: before });

      const ids = (
        await tracesPool.query<Record<"org" | "customer" | "conversation" | "exec", string>>(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS customer,
                  uuid_generate_v7() AS conversation, uuid_generate_v7() AS exec`,
        )
      ).rows[0]!;
      await tracesPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Traces','Org Traces','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await tracesPool.query(
        `INSERT INTO customers (id, organization_id, full_name) VALUES ($1,$2,'Test Customer')`,
        [ids.customer, ids.org],
      );
      await tracesPool.query(
        `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
         VALUES ($1,$2,$3,'open','ai')`,
        [ids.conversation, ids.org, ids.customer],
      );
      await tracesPool.query(
        `INSERT INTO executions
           (id, organization_id, conversation_id, execution_mode, status,
            execution_token_hash, processing_endpoint_url, processing_timeout_ms)
         VALUES ($1,$2,$3,'autonomous_supervised','done',$4,'http://h.local',120000)`,
        [ids.exec, ids.org, ids.conversation, "d".repeat(64)],
      );
      // Two traces of one execution, as written before the steps were numbered.
      for (let i = 0; i < 2; i++) {
        await tracesPool.query(
          `INSERT INTO execution_traces
             (id, execution_id, organization_id, step_type, step_name, duration_ms)
           VALUES (uuid_generate_v7(), $1, $2, 'thought', 'unknown', 0)`,
          [ids.exec, ids.org],
        );
      }

      await migrate(db, { migrationsFolder: "./db/migrations" });

      const traces = await tracesPool.query(
        `SELECT step_index, attempt_number, is_error, step_at FROM execution_traces`,
      );
      expect(traces.rows).toEqual([
        { step_index: 0, attempt_number: 1, is_error: false, step_at: null },
        { step_index: 0, attempt_number: 1, is_error: false, step_at: null },
      ]);
      const execution = await tracesPool.query(
        `SELECT rejected_trace_count FROM executions WHERE id = $1`,
        [ids.exec],
      );
      expect(execution.rows).toEqual([{ rejected_trace_count: 0 }]);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await tracesPool.end();
    }
  });
});

describe("0024 records each attempt of an execution once", () => {
  it("execution_attempts is unique per execution and attempt number", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'execution_attempts_number_uniq'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toContain("UNIQUE");
    expect(rows[0]!.indexdef).toMatch(/\(execution_id, attempt_number\)/);
  });

  it("an attempt goes with its execution and its organization", async () => {
    const { rows } = await pool.query<{ column: string; target: string; on_delete: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target, rc.delete_rule AS on_delete
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
        WHERE tc.table_name = 'execution_attempts' AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
    );
    expect(rows).toEqual([
      { column: "execution_id", target: "executions", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "CASCADE" },
    ]);
  });

  it("a new attempt is open: outcome running, no end", async () => {
    const { rows } = await pool.query<{ column_name: string; column_default: string | null }>(
      `SELECT column_name, column_default FROM information_schema.columns
        WHERE table_name = 'execution_attempts'
          AND column_name IN ('outcome', 'ended_at', 'error_summary')
        ORDER BY column_name`,
    );
    expect(rows).toEqual([
      { column_name: "ended_at", column_default: null },
      { column_name: "error_summary", column_default: null },
      { column_name: "outcome", column_default: "'running'::text" },
    ]);
  });
});

describe("0028 organizations, partner limit and partner history", () => {
  const CHECK_VIOLATION = "23514";
  const UNIQUE_VIOLATION = "23505";

  async function newPartner(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO partners (id, public_id, name)
       VALUES (uuid_generate_v7(), 'ptn_' || substr(md5(random()::text), 1, 20), 'Test Partner')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  async function newOrganization(
    fields: { partnerId?: string | null; externalId?: string | null } = {},
  ): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations
         (id, name, business_name, niche, timezone, currency, locale, partner_id, external_id)
       VALUES (uuid_generate_v7(),'Org Test','Org Test','clinic','America/Sao_Paulo','BRL','pt-BR',$1,$2)
       RETURNING id`,
      [fields.partnerId ?? null, fields.externalId ?? null],
    );
    return rows[0]!.id;
  }

  it("organizations has the external id and the status author, time and reason, all nullable", async () => {
    const { rows } = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'organizations'
          AND column_name IN ('external_id', 'status_changed_by', 'status_changed_at', 'status_reason')
        ORDER BY column_name`,
    );
    expect(rows).toEqual([
      { column_name: "external_id", data_type: "text", is_nullable: "YES", column_default: null },
      {
        column_name: "status_changed_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "status_changed_by",
        data_type: "text",
        is_nullable: "YES",
        column_default: null,
      },
      { column_name: "status_reason", data_type: "text", is_nullable: "YES", column_default: null },
    ]);
  });

  it("status_changed_by is staff, partner, user, system or null", async () => {
    const org = await newOrganization();
    // 0044: `user` and `system` are an organization disabled because its only
    // owner's account was deleted.
    for (const author of ["staff", "partner", "user", "system", null]) {
      await pool.query(
        `UPDATE organizations
            SET status_changed_by = $2, status_changed_at = now(), status_reason = 'test'
          WHERE id = $1`,
        [org, author],
      );
    }
    for (const author of ["robot", "cli", "partner_person", ""]) {
      await expect(
        pool.query(`UPDATE organizations SET status_changed_by = $2 WHERE id = $1`, [org, author]),
        author,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "organizations_status_changed_by_check",
      });
    }
  });

  it("the unique index on partner and external id is partial: both not null", async () => {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = 'organizations_partner_external_uniq'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisunique).toBe(true);
    expect(rows[0]!.indexdef).toMatch(/\(partner_id, external_id\)/);
    expect(rows[0]!.indexdef).toMatch(/WHERE .*partner_id IS NOT NULL.*external_id IS NOT NULL/i);
  });

  it("a partner's external id names one of its organizations; other rows are free", async () => {
    const partnerA = await newPartner();
    const partnerB = await newPartner();

    await newOrganization({ partnerId: partnerA, externalId: "ext-1" });
    // Two organizations of one partner cannot share an identifier.
    await expect(
      newOrganization({ partnerId: partnerA, externalId: "ext-1" }),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
    // Another partner can use the same identifier.
    await newOrganization({ partnerId: partnerB, externalId: "ext-1" });
    // A partner's organizations without an identifier are not constrained.
    await newOrganization({ partnerId: partnerA });
    await newOrganization({ partnerId: partnerA });
    // Organizations without a partner are not constrained, with or without one.
    await newOrganization({ externalId: "ext-1" });
    await newOrganization({ externalId: "ext-1" });
    await newOrganization();
  });

  it("partners.max_organizations defaults to 50 and is never negative", async () => {
    const { rows: column } = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'partners' AND column_name = 'max_organizations'`,
    );
    expect(column).toEqual([{ data_type: "integer", is_nullable: "NO", column_default: "50" }]);

    const partner = await newPartner();
    const { rows } = await pool.query(`SELECT max_organizations FROM partners WHERE id = $1`, [
      partner,
    ]);
    expect(rows).toEqual([{ max_organizations: 50 }]);

    await pool.query(`UPDATE partners SET max_organizations = 0 WHERE id = $1`, [partner]);
    await expect(
      pool.query(`UPDATE partners SET max_organizations = -1 WHERE id = $1`, [partner]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it("audit_actor_type has the partner value", async () => {
    const { rows } = await pool.query<{ value: string }>(
      `SELECT unnest(enum_range(NULL::audit_actor_type))::text AS value`,
    );
    expect(rows.map((r) => r.value)).toEqual(["user", "ai", "system", "webhook", "partner"]);
  });

  it("partner_changes has its columns, foreign keys and index", async () => {
    const { rows: columns } = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_name = 'partner_changes'
        ORDER BY column_name`,
    );
    expect(columns).toEqual([
      { column_name: "action", data_type: "text", is_nullable: "NO" },
      { column_name: "actor_staff_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "actor_type", data_type: "text", is_nullable: "NO" },
      { column_name: "after_json", data_type: "jsonb", is_nullable: "YES" },
      { column_name: "before_json", data_type: "jsonb", is_nullable: "YES" },
      { column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      { column_name: "id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "partner_id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "reason", data_type: "text", is_nullable: "YES" },
    ]);

    const { rows: fks } = await pool.query<{ column: string; target: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
        WHERE tc.table_name = 'partner_changes' AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
    );
    expect(fks).toEqual([
      { column: "actor_staff_id", target: "staff_accounts" },
      { column: "partner_id", target: "partners" },
    ]);

    const { rows: index } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'partner_changes_partner_created_idx'`,
    );
    expect(index).toHaveLength(1);
    expect(index[0]!.indexdef).toMatch(/\(partner_id, created_at\)/);
  });

  it("partner_changes accepts only the listed actions and actor types", async () => {
    const partner = await newPartner();
    const record = (action: string, actorType: string) =>
      pool.query(
        `INSERT INTO partner_changes (id, partner_id, action, actor_type, reason, after_json)
         VALUES (uuid_generate_v7(), $1, $2, $3, 'test', '{"key_prefix":"test"}'::jsonb)`,
        [partner, action, actorType],
      );

    for (const action of [
      "created",
      "renamed",
      "limit_changed",
      "disabled",
      "enabled",
      "key_issued",
      "key_revoked",
      "origin_added",
      "origin_removed",
      "organization_linked",
      "organization_unlinked",
    ]) {
      await record(action, "cli");
    }
    await record("created", "staff");

    await expect(record("deleted", "cli")).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await expect(record("created", "partner")).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });
});

describe("0029 FAQ items and versions", () => {
  const CHECK_VIOLATION = "23514";
  const UNIQUE_VIOLATION = "23505";

  async function newOrganization(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES (uuid_generate_v7(),'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  async function newItem(organizationId: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_items (id, organization_id, source, created_by_type)
       VALUES (uuid_generate_v7(), $1, 'form', 'system')
       RETURNING id`,
      [organizationId],
    );
    return rows[0]!.id;
  }

  type VersionFields = {
    number?: number;
    state?: string;
    question?: string;
    answer?: string | null;
    category?: string | null;
    createdByType?: string;
    submittedByType?: string | null;
    publishedByType?: string | null;
  };

  function newVersion(itemId: string, organizationId: string, fields: VersionFields = {}) {
    const question = fields.question ?? "What are your opening hours?";
    return pool.query(
      `INSERT INTO faq_item_versions
         (id, item_id, organization_id, number, state, question, question_key, answer, category,
          created_by_type, submitted_by_type, published_by_type)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5, lower($5), $6, $7, $8, $9, $10)`,
      [
        itemId,
        organizationId,
        fields.number ?? 1,
        fields.state ?? "draft",
        question,
        fields.answer === undefined ? "From 9 to 18, Monday to Friday." : fields.answer,
        fields.category ?? null,
        fields.createdByType ?? "user",
        fields.submittedByType ?? null,
        fields.publishedByType ?? null,
      ],
    );
  }

  type ColumnRow = { column_name: string; data_type: string; is_nullable: string };

  async function columnsOf(table: string): Promise<ColumnRow[]> {
    const { rows } = await pool.query<ColumnRow>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_name = $1
        ORDER BY column_name`,
      [table],
    );
    return rows;
  }

  async function foreignKeysOf(table: string) {
    const { rows } = await pool.query<{ column: string; target: string; on_delete: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target, rc.delete_rule AS on_delete
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
      [table],
    );
    return rows;
  }

  async function indexDef(name: string) {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = $1`,
      [name],
    );
    expect(rows, `index ${name}`).toHaveLength(1);
    return rows[0]!;
  }

  it("faq_items has its columns", async () => {
    expect(await columnsOf("faq_items")).toEqual([
      { column_name: "archived_at", data_type: "timestamp with time zone", is_nullable: "YES" },
      { column_name: "archived_by_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "archived_by_type", data_type: "text", is_nullable: "YES" },
      // Added by 0032, with `last_asked_at` (see below).
      { column_name: "asked_count", data_type: "integer", is_nullable: "NO" },
      { column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      { column_name: "created_by_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "created_by_type", data_type: "text", is_nullable: "NO" },
      { column_name: "id", data_type: "uuid", is_nullable: "NO" },
      // The seven index columns were added by 0031 (see below).
      { column_name: "index_attempts", data_type: "integer", is_nullable: "NO" },
      { column_name: "index_error", data_type: "text", is_nullable: "YES" },
      { column_name: "index_request_id", data_type: "uuid", is_nullable: "YES" },
      {
        column_name: "index_requested_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      },
      { column_name: "index_state", data_type: "text", is_nullable: "NO" },
      { column_name: "indexed_at", data_type: "timestamp with time zone", is_nullable: "YES" },
      { column_name: "indexed_version_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "last_asked_at", data_type: "timestamp with time zone", is_nullable: "YES" },
      { column_name: "organization_id", data_type: "uuid", is_nullable: "NO" },
      // Added by 0030 (see below).
      { column_name: "revision", data_type: "integer", is_nullable: "NO" },
      { column_name: "source", data_type: "text", is_nullable: "NO" },
      { column_name: "updated_at", data_type: "timestamp with time zone", is_nullable: "NO" },
    ]);
  });

  it("faq_item_versions has its columns, with keywords empty and sensitive false by default", async () => {
    expect(await columnsOf("faq_item_versions")).toEqual([
      { column_name: "answer", data_type: "text", is_nullable: "YES" },
      // The two columns of the auditor, this one and `merge_archive_item_ids`,
      // were added by 0034 (see below).
      { column_name: "audit_finding_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "category", data_type: "text", is_nullable: "YES" },
      { column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      { column_name: "created_by_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "created_by_type", data_type: "text", is_nullable: "NO" },
      // The two evaluation columns were added by 0033 (see below).
      { column_name: "evaluation_run_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "evaluation_skip", data_type: "text", is_nullable: "YES" },
      { column_name: "id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "item_id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "keywords", data_type: "ARRAY", is_nullable: "NO" },
      { column_name: "merge_archive_item_ids", data_type: "ARRAY", is_nullable: "YES" },
      { column_name: "number", data_type: "integer", is_nullable: "NO" },
      { column_name: "organization_id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "published_at", data_type: "timestamp with time zone", is_nullable: "YES" },
      { column_name: "published_by_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "published_by_type", data_type: "text", is_nullable: "YES" },
      { column_name: "question", data_type: "text", is_nullable: "NO" },
      { column_name: "question_key", data_type: "text", is_nullable: "NO" },
      { column_name: "sensitive", data_type: "boolean", is_nullable: "NO" },
      { column_name: "state", data_type: "text", is_nullable: "NO" },
      { column_name: "submitted_at", data_type: "timestamp with time zone", is_nullable: "YES" },
      { column_name: "submitted_by_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "submitted_by_type", data_type: "text", is_nullable: "YES" },
      { column_name: "updated_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      // The four validation columns were added by 0032 (see below).
      { column_name: "validated_at", data_type: "timestamp with time zone", is_nullable: "YES" },
      { column_name: "validation_json", data_type: "jsonb", is_nullable: "YES" },
      { column_name: "validation_request_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "validation_state", data_type: "text", is_nullable: "YES" },
    ]);

    const { rows: keywords } = await pool.query(
      `SELECT udt_name, column_default FROM information_schema.columns
        WHERE table_name = 'faq_item_versions' AND column_name = 'keywords'`,
    );
    expect(keywords).toEqual([{ udt_name: "_text", column_default: "'{}'::text[]" }]);

    const { rows: sensitive } = await pool.query(
      `SELECT column_default FROM information_schema.columns
        WHERE table_name = 'faq_item_versions' AND column_name = 'sensitive'`,
    );
    expect(sensitive).toEqual([{ column_default: "false" }]);

    const org = await newOrganization();
    const item = await newItem(org);
    await newVersion(item, org);
    const { rows } = await pool.query(
      `SELECT keywords, sensitive FROM faq_item_versions WHERE item_id = $1`,
      [item],
    );
    expect(rows).toEqual([{ keywords: [], sensitive: false }]);
  });

  it("an item belongs to its organization; a version to its item and its organization", async () => {
    expect(await foreignKeysOf("faq_items")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
    expect(await foreignKeysOf("faq_item_versions")).toEqual([
      { column: "item_id", target: "faq_items", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
  });

  it("has the indexes, the two partial unique ones with their predicates", async () => {
    const number = await indexDef("faq_item_versions_item_number_uniq");
    expect(number.indisunique).toBe(true);
    expect(number.indexdef).toMatch(/\(item_id, number\)/);

    const published = await indexDef("faq_item_versions_one_published_uniq");
    expect(published.indisunique).toBe(true);
    expect(published.indexdef).toMatch(/\(item_id\)/);
    expect(published.indexdef).toMatch(/WHERE \(?state = 'published'/i);

    const pending = await indexDef("faq_item_versions_one_pending_uniq");
    expect(pending.indisunique).toBe(true);
    expect(pending.indexdef).toMatch(/\(item_id\)/);
    expect(pending.indexdef).toMatch(/WHERE .*state.*'draft'.*'in_review'/i);

    expect((await indexDef("faq_items_org_archived_idx")).indexdef).toMatch(
      /\(organization_id, archived_at\)/,
    );
    expect((await indexDef("faq_item_versions_org_state_idx")).indexdef).toMatch(
      /\(organization_id, state\)/,
    );
    expect((await indexDef("faq_item_versions_org_question_key_idx")).indexdef).toMatch(
      /\(organization_id, question_key\)/,
    );
  });

  it("the question has a trigram gin index", async () => {
    const trgm = await indexDef("faq_item_versions_question_trgm_idx");
    expect(trgm.indisunique).toBe(false);
    expect(trgm.indexdef).toMatch(/USING gin \(question gin_trgm_ops\)/);
  });

  it("faq_items accepts only the listed sources and author types", async () => {
    const org = await newOrganization();
    const record = (source: string, createdByType: string, archivedByType: string | null) =>
      pool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type, archived_by_type)
         VALUES (uuid_generate_v7(), $1, $2, $3, $4)`,
        [org, source, createdByType, archivedByType],
      );

    for (const source of ["form", "import", "usage", "preset"]) {
      await record(source, "user", null);
    }
    for (const author of ["user", "partner", "partner_person", "staff", "system"]) {
      await record("form", author, author);
    }

    await expect(record("chat", "user", null)).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await expect(record("form", "customer", null)).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
    await expect(record("form", "user", "customer")).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
  });

  it("faq_item_versions refuses an unknown state or author type", async () => {
    const org = await newOrganization();
    const item = await newItem(org);
    let number = 0;
    const next = (fields: VersionFields) => newVersion(item, org, { number: ++number, ...fields });

    for (const state of ["superseded", "discarded", "published", "in_review"]) {
      await next({ state });
    }
    await next({ state: "superseded", submittedByType: "staff", publishedByType: "partner" });

    await expect(next({ state: "archived" })).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await expect(next({ state: "superseded", createdByType: "customer" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
    await expect(next({ state: "superseded", submittedByType: "customer" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
    await expect(next({ state: "superseded", publishedByType: "customer" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
  });

  it("faq_item_versions refuses a question, answer or category out of its length", async () => {
    const org = await newOrganization();
    const item = await newItem(org);
    let number = 0;
    const next = (fields: VersionFields) =>
      newVersion(item, org, { number: ++number, state: "superseded", ...fields });

    await next({ question: "q".repeat(500), answer: "a".repeat(4000), category: "c".repeat(80) });
    await next({ answer: null, category: null });

    for (const fields of [
      { question: "" },
      { question: "q".repeat(501) },
      { answer: "" },
      { answer: "a".repeat(4001) },
      { category: "" },
      { category: "c".repeat(81) },
    ]) {
      await expect(next(fields), JSON.stringify(Object.keys(fields))).rejects.toMatchObject({
        code: CHECK_VIOLATION,
      });
    }
  });

  it("an item has one version per number", async () => {
    const org = await newOrganization();
    const item = await newItem(org);
    await newVersion(item, org, { number: 1, state: "superseded" });
    await expect(newVersion(item, org, { number: 1, state: "discarded" })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
    });
  });

  it("an item has at most one published version", async () => {
    const org = await newOrganization();
    const item = await newItem(org);
    await newVersion(item, org, { number: 1, state: "published" });
    await expect(newVersion(item, org, { number: 2, state: "published" })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
    });
    // Another item can have its own published version.
    const other = await newItem(org);
    await newVersion(other, org, { number: 1, state: "published" });
  });

  it("an item has at most one pending version, next to its published one", async () => {
    const org = await newOrganization();
    const item = await newItem(org);
    await newVersion(item, org, { number: 1, state: "published" });
    await newVersion(item, org, { number: 2, state: "in_review" });
    await expect(newVersion(item, org, { number: 3, state: "draft" })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
    });
    await expect(newVersion(item, org, { number: 3, state: "in_review" })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
    });
    // Versions that are no longer current do not count.
    await newVersion(item, org, { number: 3, state: "superseded" });
    await newVersion(item, org, { number: 4, state: "discarded" });
    await newVersion(item, org, { number: 5, state: "discarded" });
  });
});

describe("0030 FAQ item revision", () => {
  const CHECK_VIOLATION = "23514";

  async function newOrganization(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES (uuid_generate_v7(),'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  it("faq_items.revision is an integer, not null, 1 by default", async () => {
    const { rows } = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'faq_items' AND column_name = 'revision'`,
    );
    expect(rows).toEqual([{ data_type: "integer", is_nullable: "NO", column_default: "1" }]);

    const org = await newOrganization();
    const { rows: inserted } = await pool.query<{ revision: number }>(
      `INSERT INTO faq_items (id, organization_id, source, created_by_type)
       VALUES (uuid_generate_v7(), $1, 'form', 'system')
       RETURNING revision`,
      [org],
    );
    expect(inserted).toEqual([{ revision: 1 }]);
  });

  it("the revision is never below 1, and cannot be null", async () => {
    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname = 'faq_items_revision_check'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.def).toMatch(/revision >= 1/);

    const org = await newOrganization();
    const record = (revision: number | null) =>
      pool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type, revision)
         VALUES (uuid_generate_v7(), $1, 'form', 'system', $2)`,
        [org, revision],
      );
    await record(1);
    await record(42);
    await expect(record(0)).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await expect(record(-1)).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await expect(record(null)).rejects.toMatchObject({ code: "23502" });
  });
});

describe("0031 FAQ index columns and the unanswered searches", () => {
  const INDEX_TAG = "0031_faq_index_and_unanswered";
  const INDEX_DB = "bevox_faq_index_test";
  const CHECK_VIOLATION = "23514";
  const NOT_NULL_VIOLATION = "23502";
  const FOREIGN_KEY_VIOLATION = "23503";

  type ColumnRow = {
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  };

  async function columnsOf(table: string, names?: string[]): Promise<ColumnRow[]> {
    const { rows } = await pool.query<ColumnRow>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = $1 AND ($2::text[] IS NULL OR column_name::text = ANY($2::text[]))
        ORDER BY column_name`,
      [table, names ?? null],
    );
    return rows;
  }

  async function foreignKeysOf(table: string) {
    const { rows } = await pool.query<{ column: string; target: string; on_delete: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target, rc.delete_rule AS on_delete
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
      [table],
    );
    return rows;
  }

  async function indexDef(name: string) {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = $1`,
      [name],
    );
    expect(rows, `index ${name}`).toHaveLength(1);
    return rows[0]!;
  }

  async function constraintDef(name: string): Promise<string> {
    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`,
      [name],
    );
    expect(rows, `constraint ${name}`).toHaveLength(1);
    return rows[0]!.def;
  }

  async function newOrganization(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES (uuid_generate_v7(),'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  /** An organization with a conversation and one execution of it. */
  async function newExecution(): Promise<{ org: string; conversation: string; exec: string }> {
    const org = await newOrganization();
    const customer = await pool.query<{ id: string }>(
      `INSERT INTO customers (id, organization_id, full_name)
       VALUES (uuid_generate_v7(), $1, 'Test Customer') RETURNING id`,
      [org],
    );
    const conversation = await pool.query<{ id: string }>(
      `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
       VALUES (uuid_generate_v7(), $1, $2, 'open', 'ai') RETURNING id`,
      [org, customer.rows[0]!.id],
    );
    const exec = await pool.query<{ id: string }>(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES (uuid_generate_v7(), $1, $2, 'autonomous_supervised', 'done',
               md5(random()::text) || md5(random()::text), 'http://h.local', 120000)
       RETURNING id`,
      [org, conversation.rows[0]!.id],
    );
    return { org, conversation: conversation.rows[0]!.id, exec: exec.rows[0]!.id };
  }

  type UnansweredFields = {
    mode?: string;
    queryText?: string | null;
    bestScore?: number | null;
    status?: string;
    conversation?: string | null;
  };

  function newUnanswered(org: string, exec: string, fields: UnansweredFields = {}) {
    return pool.query<{ id: string }>(
      `INSERT INTO faq_unanswered
         (id, organization_id, execution_id, conversation_id, mode, query_text, best_score, status)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        org,
        exec,
        fields.conversation ?? null,
        fields.mode ?? "tool",
        fields.queryText === undefined ? "Do you accept credit cards?" : fields.queryText,
        fields.bestScore ?? null,
        fields.status ?? "waiting",
      ],
    );
  }

  it("faq_items has the index columns: not_indexed and zero attempts by default", async () => {
    expect(
      await columnsOf("faq_items", [
        "index_state",
        "index_request_id",
        "index_requested_at",
        "index_attempts",
        "index_error",
        "indexed_version_id",
        "indexed_at",
      ]),
    ).toEqual([
      {
        column_name: "index_attempts",
        data_type: "integer",
        is_nullable: "NO",
        column_default: "0",
      },
      { column_name: "index_error", data_type: "text", is_nullable: "YES", column_default: null },
      {
        column_name: "index_request_id",
        data_type: "uuid",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "index_requested_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "index_state",
        data_type: "text",
        is_nullable: "NO",
        column_default: "'not_indexed'::text",
      },
      {
        column_name: "indexed_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "indexed_version_id",
        data_type: "uuid",
        is_nullable: "YES",
        column_default: null,
      },
    ]);

    const org = await newOrganization();
    const { rows } = await pool.query(
      `INSERT INTO faq_items (id, organization_id, source, created_by_type)
       VALUES (uuid_generate_v7(), $1, 'form', 'system')
       RETURNING index_state, index_request_id, index_requested_at, index_attempts,
                 index_error, indexed_version_id, indexed_at`,
      [org],
    );
    expect(rows).toEqual([
      {
        index_state: "not_indexed",
        index_request_id: null,
        index_requested_at: null,
        index_attempts: 0,
        index_error: null,
        indexed_version_id: null,
        indexed_at: null,
      },
    ]);
  });

  it("the index columns add no foreign key: the indexed version is only recorded", async () => {
    expect(await foreignKeysOf("faq_items")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
    // A version id that names no row is accepted.
    const org = await newOrganization();
    await pool.query(
      `INSERT INTO faq_items
         (id, organization_id, source, created_by_type, index_state, indexed_version_id, indexed_at)
       VALUES (uuid_generate_v7(), $1, 'form', 'system', 'indexed', uuid_generate_v7(), now())`,
      [org],
    );
  });

  it("the index state is one of four, and the attempts are never negative", async () => {
    expect(await constraintDef("faq_items_index_state_check")).toMatch(
      /index_state.*'not_indexed'.*'pending'.*'indexed'.*'failed'/s,
    );
    expect(await constraintDef("faq_items_index_attempts_check")).toMatch(/index_attempts >= 0/);

    const org = await newOrganization();
    const record = (state: string | null, attempts: number | null) =>
      pool.query(
        `INSERT INTO faq_items
           (id, organization_id, source, created_by_type, index_state, index_attempts)
         VALUES (uuid_generate_v7(), $1, 'form', 'system', $2, $3)`,
        [org, state, attempts],
      );
    for (const state of ["not_indexed", "pending", "indexed", "failed"]) {
      await record(state, 0);
    }
    await record("failed", 3);

    await expect(record("queued", 0)).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await expect(record("", 0)).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await expect(record("pending", -1)).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await expect(record(null, 0)).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    await expect(record("pending", null)).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("faq_items has the index on the state and the time of the request", async () => {
    const index = await indexDef("faq_items_index_state_requested_idx");
    expect(index.indisunique).toBe(false);
    expect(index.indexdef).toMatch(/\(index_state, index_requested_at\)/);
  });

  it("applies on a database that already holds FAQ items", async () => {
    await pool.query(`CREATE DATABASE ${INDEX_DB}`);
    const indexPool = new pg.Pool({ connectionString: databaseUrl(INDEX_DB), max: 2 });
    const before = migrationsBefore(INDEX_TAG);
    try {
      const db = drizzle(indexPool);
      await migrate(db, { migrationsFolder: before });

      const ids = (
        await indexPool.query<Record<"org" | "item", string>>(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS item`,
        )
      ).rows[0]!;
      await indexPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await indexPool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type, revision)
         VALUES ($1, $2, 'form', 'system', 4)`,
        [ids.item, ids.org],
      );

      await migrate(db, { migrationsFolder: "./db/migrations" });

      const { rows } = await indexPool.query(
        `SELECT revision, index_state, index_request_id, index_requested_at, index_attempts,
                index_error, indexed_version_id, indexed_at
           FROM faq_items WHERE id = $1`,
        [ids.item],
      );
      expect(rows).toEqual([
        {
          revision: 4,
          index_state: "not_indexed",
          index_request_id: null,
          index_requested_at: null,
          index_attempts: 0,
          index_error: null,
          indexed_version_id: null,
          indexed_at: null,
        },
      ]);
      const unanswered = await indexPool.query(`SELECT count(*)::int AS n FROM faq_unanswered`);
      expect(unanswered.rows).toEqual([{ n: 0 }]);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await indexPool.end();
    }
  });

  it("faq_unanswered has its columns, waiting by default", async () => {
    expect(await columnsOf("faq_unanswered")).toEqual([
      {
        column_name: "best_score",
        data_type: "double precision",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "conversation_id",
        data_type: "uuid",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "created_at",
        data_type: "timestamp with time zone",
        is_nullable: "NO",
        column_default: "now()",
      },
      // `discard_reason`, `item_id` and `triage_attempts` were added by 0032
      // (see below).
      {
        column_name: "discard_reason",
        data_type: "text",
        is_nullable: "YES",
        column_default: null,
      },
      { column_name: "execution_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "item_id", data_type: "uuid", is_nullable: "YES", column_default: null },
      { column_name: "mode", data_type: "text", is_nullable: "NO", column_default: null },
      {
        column_name: "organization_id",
        data_type: "uuid",
        is_nullable: "NO",
        column_default: null,
      },
      { column_name: "query_text", data_type: "text", is_nullable: "YES", column_default: null },
      {
        column_name: "status",
        data_type: "text",
        is_nullable: "NO",
        column_default: "'waiting'::text",
      },
      {
        column_name: "text_erased_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "triage_attempts",
        data_type: "integer",
        is_nullable: "NO",
        column_default: "0",
      },
    ]);

    const { org, conversation, exec } = await newExecution();
    const { rows } = await pool.query(
      `INSERT INTO faq_unanswered
         (id, organization_id, execution_id, conversation_id, mode, query_text, best_score)
       VALUES (uuid_generate_v7(), $1, $2, $3, 'auto', 'Is there parking nearby?', 0.41)
       RETURNING status, best_score, text_erased_at, created_at IS NOT NULL AS has_created_at`,
      [org, exec, conversation],
    );
    expect(rows).toEqual([
      { status: "waiting", best_score: 0.41, text_erased_at: null, has_created_at: true },
    ]);
  });

  it("a search belongs to its organization and goes with its execution", async () => {
    expect(await foreignKeysOf("faq_unanswered")).toEqual([
      { column: "execution_id", target: "executions", on_delete: "CASCADE" },
      // Added by 0032 (see below).
      { column: "item_id", target: "faq_items", on_delete: "SET NULL" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);

    const { org, exec } = await newExecution();
    await newUnanswered(org, exec);
    // An execution that does not exist is refused.
    const missing = await pool.query<{ id: string }>(`SELECT uuid_generate_v7() AS id`);
    await expect(newUnanswered(org, missing.rows[0]!.id)).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    // The search goes with its execution.
    await pool.query(`DELETE FROM executions WHERE id = $1`, [exec]);
    const left = await pool.query(
      `SELECT count(*)::int AS n FROM faq_unanswered WHERE execution_id = $1`,
      [exec],
    );
    expect(left.rows).toEqual([{ n: 0 }]);
  });

  it("faq_unanswered has the indexes of the organization, the age and the execution", async () => {
    const orgStatus = await indexDef("faq_unanswered_org_status_idx");
    expect(orgStatus.indisunique).toBe(false);
    expect(orgStatus.indexdef).toMatch(/\(organization_id, status\)/);

    const statusCreated = await indexDef("faq_unanswered_status_created_idx");
    expect(statusCreated.indisunique).toBe(false);
    expect(statusCreated.indexdef).toMatch(/\(status, created_at\)/);

    const execution = await indexDef("faq_unanswered_execution_idx");
    expect(execution.indisunique).toBe(false);
    expect(execution.indexdef).toMatch(/\(execution_id\)/);
  });

  it("the mode is auto or tool, and the status waiting or expired", async () => {
    const { org, exec } = await newExecution();
    await newUnanswered(org, exec, { mode: "auto" });
    await newUnanswered(org, exec, { mode: "tool" });
    // Since 0032 a row that does not wait has no text, and there are three
    // more statuses (see below).
    await newUnanswered(org, exec, { status: "expired", queryText: null });

    await expect(newUnanswered(org, exec, { mode: "manual" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
    await expect(newUnanswered(org, exec, { status: "answered" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
  });

  it("the text has at most 1000 characters", async () => {
    expect(await constraintDef("faq_unanswered_query_text_check")).toMatch(
      /char_length\(query_text\) <= 1000/,
    );
    const { org, exec } = await newExecution();
    await newUnanswered(org, exec, { queryText: "q".repeat(1000) });
    await expect(newUnanswered(org, exec, { queryText: "q".repeat(1001) })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
  });

  it("a waiting row has its text; only a row that no longer waits can lose it", async () => {
    expect(await constraintDef("faq_unanswered_waiting_text_check")).toMatch(
      /status <> 'waiting'.*query_text IS NOT NULL/s,
    );
    const { org, exec } = await newExecution();
    await expect(newUnanswered(org, exec, { queryText: null })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });

    const { rows } = await newUnanswered(org, exec);
    const id = rows[0]!.id;
    // The text cannot be erased while the row waits.
    await expect(
      pool.query(`UPDATE faq_unanswered SET query_text = NULL WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    // It can once the row is expired.
    await pool.query(
      `UPDATE faq_unanswered
          SET status = 'expired', query_text = NULL, text_erased_at = now()
        WHERE id = $1`,
      [id],
    );
    const erased = await pool.query(
      `SELECT status, query_text, text_erased_at IS NOT NULL AS erased
         FROM faq_unanswered WHERE id = $1`,
      [id],
    );
    expect(erased.rows).toEqual([{ status: "expired", query_text: null, erased: true }]);
    // And it cannot wait again without a text.
    await expect(
      pool.query(`UPDATE faq_unanswered SET status = 'waiting' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });
});

describe("0032 FAQ requests that call a model, and what triage and validation store", () => {
  const AI_TAG = "0032_faq_ai_requests";
  const AI_DB = "bevox_faq_ai_test";
  const CHECK_VIOLATION = "23514";
  const NOT_NULL_VIOLATION = "23502";
  const FOREIGN_KEY_VIOLATION = "23503";
  const FINISHED = "2026-01-01T00:00:00.000Z";

  type Column = { type: string; nullable: boolean; fallback: string | null };

  /** The columns of a table by name, whatever their order. */
  async function columnsOf(table: string, names?: string[]): Promise<Record<string, Column>> {
    const { rows } = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = $1 AND ($2::text[] IS NULL OR column_name::text = ANY($2::text[]))`,
      [table, names ?? null],
    );
    return Object.fromEntries(
      rows.map((r) => [
        r.column_name,
        { type: r.data_type, nullable: r.is_nullable === "YES", fallback: r.column_default },
      ]),
    );
  }

  const nullable = (type: string): Column => ({ type, nullable: true, fallback: null });
  const required = (type: string, fallback: string | null = null): Column => ({
    type,
    nullable: false,
    fallback,
  });
  const TIMESTAMP = "timestamp with time zone";

  async function foreignKeysOf(table: string) {
    const { rows } = await pool.query<{ column: string; target: string; on_delete: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target, rc.delete_rule AS on_delete
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
      [table],
    );
    return rows;
  }

  async function indexDef(name: string) {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = $1`,
      [name],
    );
    expect(rows, `index ${name}`).toHaveLength(1);
    return rows[0]!;
  }

  async function constraintDef(name: string): Promise<string> {
    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`,
      [name],
    );
    expect(rows, `constraint ${name}`).toHaveLength(1);
    return rows[0]!.def;
  }

  async function countOf(table: string, id: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE id = $1`,
      [id],
    );
    return rows[0]!.n;
  }

  async function newOrganization(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES (uuid_generate_v7(),'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  /** One execution of a conversation of the organization. */
  async function newExecution(org: string): Promise<string> {
    const customer = await pool.query<{ id: string }>(
      `INSERT INTO customers (id, organization_id, full_name)
       VALUES (uuid_generate_v7(), $1, 'Test Customer') RETURNING id`,
      [org],
    );
    const conversation = await pool.query<{ id: string }>(
      `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
       VALUES (uuid_generate_v7(), $1, $2, 'open', 'ai') RETURNING id`,
      [org, customer.rows[0]!.id],
    );
    const exec = await pool.query<{ id: string }>(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms)
       VALUES (uuid_generate_v7(), $1, $2, 'autonomous_supervised', 'done',
               md5(random()::text) || md5(random()::text), 'http://h.local', 120000)
       RETURNING id`,
      [org, conversation.rows[0]!.id],
    );
    return exec.rows[0]!.id;
  }

  async function newItem(org: string, askedCount?: number | null): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      askedCount === undefined
        ? `INSERT INTO faq_items (id, organization_id, source, created_by_type)
           VALUES (uuid_generate_v7(), $1, 'usage', 'system') RETURNING id`
        : `INSERT INTO faq_items (id, organization_id, source, created_by_type, asked_count)
           VALUES (uuid_generate_v7(), $1, 'usage', 'system', $2) RETURNING id`,
      askedCount === undefined ? [org] : [org, askedCount],
    );
    return rows[0]!.id;
  }

  async function newVersion(item: string, org: string, number = 1): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_item_versions
         (id, item_id, organization_id, number, state, question, question_key, created_by_type)
       VALUES (uuid_generate_v7(), $1, $2, $3, 'superseded', 'Do you open on Saturdays?',
               'do you open on saturdays?', 'system')
       RETURNING id`,
      [item, org, number],
    );
    return rows[0]!.id;
  }

  type UnansweredFields = {
    status?: string;
    queryText?: string | null;
    item?: string | null;
    triageAttempts?: number;
    discardReason?: string | null;
  };

  async function newUnanswered(
    org: string,
    exec: string,
    fields: UnansweredFields = {},
  ): Promise<string> {
    const status = fields.status ?? "waiting";
    // By default a row has its text only while it waits.
    const queryText =
      fields.queryText === undefined
        ? status === "waiting"
          ? "Do you accept credit cards?"
          : null
        : fields.queryText;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_unanswered
         (id, organization_id, execution_id, mode, query_text, status, item_id, triage_attempts,
          discard_reason)
       VALUES (uuid_generate_v7(), $1, $2, 'tool', $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        org,
        exec,
        queryText,
        status,
        fields.item ?? null,
        fields.triageAttempts ?? 0,
        fields.discardReason ?? null,
      ],
    );
    return rows[0]!.id;
  }

  type AiRequestFields = {
    kind?: string | null;
    state?: string | null;
    requestedByType?: string | null;
    item?: string | null;
    version?: string | null;
    unanswered?: string | null;
    result?: unknown;
    errorCode?: string | null;
    finishedAt?: string | null;
  };

  async function newAiRequest(org: string, fields: AiRequestFields = {}): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_ai_requests
         (id, organization_id, kind, state, requested_by_type, item_id, version_id,
          unanswered_id, result_json, error_code, deadline_at, finished_at)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9,
               now() + interval '2 minutes', $10)
       RETURNING id`,
      [
        org,
        fields.kind === undefined ? "suggest_answer" : fields.kind,
        fields.state === undefined ? "queued" : fields.state,
        fields.requestedByType === undefined ? "user" : fields.requestedByType,
        fields.item ?? null,
        fields.version ?? null,
        fields.unanswered ?? null,
        fields.result === undefined ? null : JSON.stringify(fields.result),
        fields.errorCode ?? null,
        fields.finishedAt ?? null,
      ],
    );
    return rows[0]!.id;
  }

  // ----- faq_ai_requests -----

  it("faq_ai_requests has its columns, and none for the text a request is about", async () => {
    expect(await columnsOf("faq_ai_requests")).toEqual({
      id: required("uuid"),
      organization_id: required("uuid"),
      kind: required("text"),
      state: required("text", "'queued'::text"),
      requested_by_type: required("text"),
      requested_by_id: nullable("uuid"),
      item_id: nullable("uuid"),
      version_id: nullable("uuid"),
      version_updated_at: nullable(TIMESTAMP),
      unanswered_id: nullable("uuid"),
      result_json: nullable("jsonb"),
      error_code: nullable("text"),
      input_tokens: nullable("integer"),
      output_tokens: nullable("integer"),
      cost_usd_micros: nullable("bigint"),
      model: nullable("text"),
      deadline_at: required(TIMESTAMP),
      created_at: required(TIMESTAMP, "now()"),
      finished_at: nullable(TIMESTAMP),
    });

    const { rows: key } = await pool.query<{ column_name: string }>(
      `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
        WHERE tc.table_name = 'faq_ai_requests' AND tc.constraint_type = 'PRIMARY KEY'`,
    );
    expect(key).toEqual([{ column_name: "id" }]);
  });

  it("a new request is queued, with nothing of its result yet", async () => {
    const org = await newOrganization();
    const { rows } = await pool.query(
      `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
       VALUES (uuid_generate_v7(), $1, 'suggest_answer', 'user', now() + interval '2 minutes')
       RETURNING state, requested_by_id, item_id, version_id, version_updated_at, unanswered_id,
                 result_json, error_code, input_tokens, output_tokens, cost_usd_micros, model,
                 finished_at, created_at IS NOT NULL AS has_created_at,
                 deadline_at > created_at AS deadline_ahead`,
      [org],
    );
    expect(rows).toEqual([
      {
        state: "queued",
        requested_by_id: null,
        item_id: null,
        version_id: null,
        version_updated_at: null,
        unanswered_id: null,
        result_json: null,
        error_code: null,
        input_tokens: null,
        output_tokens: null,
        cost_usd_micros: null,
        model: null,
        finished_at: null,
        has_created_at: true,
        deadline_ahead: true,
      },
    ]);
  });

  it("a request needs its organization, its kind, who asked and its deadline", async () => {
    const org = await newOrganization();
    await expect(newAiRequest(org, { kind: null })).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
    await expect(newAiRequest(org, { state: null })).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
    await expect(newAiRequest(org, { requestedByType: null })).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
    await expect(
      pool.query(
        `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type)
         VALUES (uuid_generate_v7(), $1, 'validate', 'user')`,
        [org],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    await expect(
      pool.query(
        `INSERT INTO faq_ai_requests (id, kind, requested_by_type, deadline_at)
         VALUES (uuid_generate_v7(), 'validate', 'user', now())`,
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("stores what the model consumed, with a cost above the 32-bit range", async () => {
    const org = await newOrganization();
    const { rows } = await pool.query(
      `INSERT INTO faq_ai_requests
         (id, organization_id, kind, state, requested_by_type, result_json, input_tokens,
          output_tokens, cost_usd_micros, model, deadline_at, finished_at)
       VALUES (uuid_generate_v7(), $1, 'suggest_answer', 'done', 'user', $2::jsonb, 1200, 85,
               5000000000, 'example/model-small', now(), now())
       RETURNING result_json, input_tokens, output_tokens, cost_usd_micros::text AS cost, model`,
      [org, JSON.stringify({ suggestion: "From nine to one.", compared: 0 })],
    );
    expect(rows).toEqual([
      {
        result_json: { suggestion: "From nine to one.", compared: 0 },
        input_tokens: 1200,
        output_tokens: 85,
        cost: "5000000000",
        model: "example/model-small",
      },
    ]);
  });

  it("a request belongs to its organization and points at an item, a version or a search", async () => {
    expect(await foreignKeysOf("faq_ai_requests")).toEqual([
      { column: "item_id", target: "faq_items", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
      { column: "unanswered_id", target: "faq_unanswered", on_delete: "CASCADE" },
      { column: "version_id", target: "faq_item_versions", on_delete: "CASCADE" },
    ]);

    // An item, a version or a search that does not exist is refused.
    const org = await newOrganization();
    const missing = (await pool.query<{ id: string }>(`SELECT uuid_generate_v7() AS id`)).rows[0]!
      .id;
    for (const fields of [{ item: missing }, { version: missing }, { unanswered: missing }]) {
      await expect(
        newAiRequest(org, fields),
        JSON.stringify(Object.keys(fields)),
      ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
    }
    // Who asked has no foreign key: the id points at different tables.
    await pool.query(
      `INSERT INTO faq_ai_requests
         (id, organization_id, kind, requested_by_type, requested_by_id, deadline_at)
       VALUES (uuid_generate_v7(), $1, 'suggest_answer', 'staff', uuid_generate_v7(), now())`,
      [org],
    );
  });

  it("an organization with a request cannot be deleted", async () => {
    const org = await newOrganization();
    const request = await newAiRequest(org);
    await expect(
      pool.query(`DELETE FROM organizations WHERE id = $1`, [org]),
    ).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
      constraint: "faq_ai_requests_organization_id_organizations_id_fk",
    });
    expect(await countOf("faq_ai_requests", request)).toBe(1);
  });

  it("a request goes with its version, and with its item", async () => {
    const org = await newOrganization();
    const item = await newItem(org);
    const version = await newVersion(item, org, 1);
    const other = await newVersion(item, org, 2);
    const ofVersion = await newAiRequest(org, { kind: "validate", item, version });
    const ofOther = await newAiRequest(org, { kind: "validate", item, version: other });
    const ofItem = await newAiRequest(org, { kind: "validate", item });
    const ofNothing = await newAiRequest(org);

    // Only the request about the version that is deleted goes.
    await pool.query(`DELETE FROM faq_item_versions WHERE id = $1`, [version]);
    expect(await countOf("faq_ai_requests", ofVersion)).toBe(0);
    expect(await countOf("faq_ai_requests", ofOther)).toBe(1);
    expect(await countOf("faq_ai_requests", ofItem)).toBe(1);

    // The item takes its versions and every request about it or about them.
    await pool.query(`DELETE FROM faq_items WHERE id = $1`, [item]);
    expect(await countOf("faq_ai_requests", ofOther)).toBe(0);
    expect(await countOf("faq_ai_requests", ofItem)).toBe(0);
    // A request about nothing of the kind stays.
    expect(await countOf("faq_ai_requests", ofNothing)).toBe(1);
  });

  it("a request goes with its unanswered search, and with the execution of that search", async () => {
    const org = await newOrganization();
    const exec = await newExecution(org);
    const first = await newUnanswered(org, exec);
    const second = await newUnanswered(org, exec);
    const ofFirst = await newAiRequest(org, { kind: "triage", unanswered: first });
    const ofSecond = await newAiRequest(org, {
      kind: "triage",
      requestedByType: "system",
      unanswered: second,
    });

    await pool.query(`DELETE FROM faq_unanswered WHERE id = $1`, [first]);
    expect(await countOf("faq_ai_requests", ofFirst)).toBe(0);
    expect(await countOf("faq_ai_requests", ofSecond)).toBe(1);

    // The search goes with its execution, and the request with the search.
    await pool.query(`DELETE FROM executions WHERE id = $1`, [exec]);
    expect(await countOf("faq_unanswered", second)).toBe(0);
    expect(await countOf("faq_ai_requests", ofSecond)).toBe(0);
  });

  it("faq_ai_requests has its six indexes, the one of the deadline only for queued rows", async () => {
    const window = await indexDef("faq_ai_requests_org_kind_created_idx");
    expect(window.indisunique).toBe(false);
    expect(window.indexdef).toMatch(/\(organization_id, kind, created_at\)/);

    const inFlight = await indexDef("faq_ai_requests_org_kind_state_idx");
    expect(inFlight.indisunique).toBe(false);
    expect(inFlight.indexdef).toMatch(/\(organization_id, kind, state\)/);

    const deadline = await indexDef("faq_ai_requests_queued_deadline_idx");
    expect(deadline.indisunique).toBe(false);
    expect(deadline.indexdef).toMatch(/\(deadline_at\)/);
    expect(deadline.indexdef).toMatch(/WHERE \(?state = 'queued'/i);

    for (const [name, column] of [
      ["faq_ai_requests_item_idx", "item_id"],
      ["faq_ai_requests_version_idx", "version_id"],
      ["faq_ai_requests_unanswered_idx", "unanswered_id"],
    ] as const) {
      const index = await indexDef(name);
      expect(index.indisunique, name).toBe(false);
      expect(index.indexdef, name).toContain(`(${column})`);
      expect(index.indexdef, name).not.toMatch(/WHERE/i);
    }

    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'faq_ai_requests'`,
    );
    expect(rows.map((r) => r.indexname).sort()).toEqual([
      "faq_ai_requests_item_idx",
      "faq_ai_requests_org_kind_created_idx",
      "faq_ai_requests_org_kind_state_idx",
      "faq_ai_requests_pkey",
      "faq_ai_requests_queued_deadline_idx",
      "faq_ai_requests_unanswered_idx",
      "faq_ai_requests_version_idx",
    ]);
  });

  // 0033 added `generate_questions` and `evaluation` to the kinds (see below).
  it("the kind is one of the three of 0032, without the prefix of the queue", async () => {
    expect(await constraintDef("faq_ai_requests_kind_check")).toMatch(
      /kind.*'suggest_answer'.*'validate'.*'triage'/s,
    );
    const org = await newOrganization();
    for (const kind of ["suggest_answer", "validate", "triage"]) {
      await newAiRequest(org, { kind });
    }
    for (const kind of ["ai.triage", "index.upsert", "summarize", ""]) {
      await expect(newAiRequest(org, { kind }), kind).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_ai_requests_kind_check",
      });
    }
  });

  it("the state is queued, done or failed", async () => {
    expect(await constraintDef("faq_ai_requests_state_check")).toMatch(
      /state.*'queued'.*'done'.*'failed'/s,
    );
    const org = await newOrganization();
    await newAiRequest(org, { state: "queued" });
    await newAiRequest(org, { state: "done", result: {}, finishedAt: FINISHED });
    await newAiRequest(org, { state: "failed", errorCode: "timeout", finishedAt: FINISHED });
    for (const state of ["pending", "running", "cancelled", ""]) {
      await expect(
        newAiRequest(org, { state, result: {}, errorCode: "internal" }),
        state,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_ai_requests_state_check",
      });
    }
  });

  it("who asked is one of the five author types", async () => {
    expect(await constraintDef("faq_ai_requests_requested_by_type_check")).toMatch(
      /requested_by_type.*'user'.*'partner'.*'partner_person'.*'staff'.*'system'/s,
    );
    const org = await newOrganization();
    for (const requestedByType of ["user", "partner", "partner_person", "staff", "system"]) {
      await newAiRequest(org, { requestedByType });
    }
    for (const requestedByType of ["customer", "ai", ""]) {
      await expect(newAiRequest(org, { requestedByType }), requestedByType).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_ai_requests_requested_by_type_check",
      });
    }
  });

  it("a request that was done has its result", async () => {
    expect(await constraintDef("faq_ai_requests_done_result_check")).toMatch(
      /state <> 'done'.*result_json IS NOT NULL/s,
    );
    const org = await newOrganization();
    await expect(newAiRequest(org, { state: "done", finishedAt: FINISHED })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_ai_requests_done_result_check",
    });
    const id = await newAiRequest(org, {
      state: "done",
      result: { outcome: "discard", reason: "unclear" },
      finishedAt: FINISHED,
    });
    // The result cannot be taken away from a request that was done.
    await expect(
      pool.query(`UPDATE faq_ai_requests SET result_json = NULL WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    // A queued request becomes done only together with its result.
    const queued = await newAiRequest(org);
    await expect(
      pool.query(`UPDATE faq_ai_requests SET state = 'done', finished_at = now() WHERE id = $1`, [
        queued,
      ]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await pool.query(
      `UPDATE faq_ai_requests
          SET state = 'done', result_json = '{"compared": 0}'::jsonb, finished_at = now()
        WHERE id = $1`,
      [queued],
    );
  });

  it("a request that failed says why, with a code of the harness or of the backend", async () => {
    expect(await constraintDef("faq_ai_requests_failed_error_check")).toMatch(
      /state <> 'failed'.*error_code IS NOT NULL/s,
    );
    const org = await newOrganization();
    await expect(
      newAiRequest(org, { state: "failed", finishedAt: FINISHED }),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_ai_requests_failed_error_check",
    });
    for (const errorCode of [
      "invalid_payload",
      "embedding_failed",
      "store_failed",
      "internal",
      "llm_failed",
      "llm_invalid_output",
      "timeout",
      "not_queued",
    ]) {
      await newAiRequest(org, { state: "failed", errorCode, finishedAt: FINISHED });
    }
    // The code cannot be taken away from a request that failed.
    const id = await newAiRequest(org, { state: "failed", errorCode: "llm_invalid_output" });
    await expect(
      pool.query(`UPDATE faq_ai_requests SET error_code = NULL WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it("a request still queued has not finished", async () => {
    expect(await constraintDef("faq_ai_requests_queued_open_check")).toMatch(
      /state <> 'queued'.*finished_at IS NULL/s,
    );
    const org = await newOrganization();
    await expect(newAiRequest(org, { finishedAt: FINISHED })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_ai_requests_queued_open_check",
    });
    const id = await newAiRequest(org);
    await expect(
      pool.query(`UPDATE faq_ai_requests SET finished_at = now() WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    // It finishes together with its new state.
    await pool.query(
      `UPDATE faq_ai_requests
          SET state = 'failed', error_code = 'timeout', finished_at = now()
        WHERE id = $1`,
      [id],
    );
  });

  // ----- faq_items -----

  it("faq_items counts how many times customers asked: zero and no date by default", async () => {
    expect(await columnsOf("faq_items", ["asked_count", "last_asked_at"])).toEqual({
      asked_count: required("integer", "0"),
      last_asked_at: nullable(TIMESTAMP),
    });
    expect(await constraintDef("faq_items_asked_count_check")).toMatch(/asked_count >= 0/);

    const org = await newOrganization();
    const item = await newItem(org);
    const { rows } = await pool.query(
      `SELECT asked_count, last_asked_at FROM faq_items WHERE id = $1`,
      [item],
    );
    expect(rows).toEqual([{ asked_count: 0, last_asked_at: null }]);

    await pool.query(
      `UPDATE faq_items SET asked_count = asked_count + 1, last_asked_at = now() WHERE id = $1`,
      [item],
    );
    await newItem(org, 7);
    await expect(newItem(org, -1)).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_items_asked_count_check",
    });
    await expect(newItem(org, null)).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    await expect(
      pool.query(`UPDATE faq_items SET asked_count = asked_count - 2 WHERE id = $1`, [item]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    // The two columns add no foreign key to the item.
    expect(await foreignKeysOf("faq_items")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
  });

  // ----- faq_item_versions -----

  it("faq_item_versions has the four validation columns, all null on a new version", async () => {
    expect(
      await columnsOf("faq_item_versions", [
        "validation_state",
        "validation_json",
        "validated_at",
        "validation_request_id",
      ]),
    ).toEqual({
      validation_state: nullable("text"),
      validation_json: nullable("jsonb"),
      validated_at: nullable(TIMESTAMP),
      validation_request_id: nullable("uuid"),
    });

    const org = await newOrganization();
    const item = await newItem(org);
    const version = await newVersion(item, org);
    const { rows } = await pool.query(
      `SELECT validation_state, validation_json, validated_at, validation_request_id
         FROM faq_item_versions WHERE id = $1`,
      [version],
    );
    expect(rows).toEqual([
      {
        validation_state: null,
        validation_json: null,
        validated_at: null,
        validation_request_id: null,
      },
    ]);

    // The request that validated is only recorded: no foreign key was added.
    expect(await foreignKeysOf("faq_item_versions")).toEqual([
      { column: "item_id", target: "faq_items", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
    await pool.query(
      `UPDATE faq_item_versions
          SET validation_state = 'consistent', validated_at = now(),
              validation_json = '{"compared": 3, "findings": []}'::jsonb,
              validation_request_id = uuid_generate_v7()
        WHERE id = $1`,
      [version],
    );
  });

  it("the validation state is consistent or findings, and comes together with its date", async () => {
    expect(await constraintDef("faq_item_versions_validation_state_check")).toMatch(
      /validation_state.*'consistent'.*'findings'/s,
    );
    expect(await constraintDef("faq_item_versions_validation_date_check")).toMatch(
      /validation_state IS NULL\) = \(validated_at IS NULL/,
    );

    const org = await newOrganization();
    const item = await newItem(org);
    const version = await newVersion(item, org);
    const set = (state: string | null, validated: boolean) =>
      pool.query(
        `UPDATE faq_item_versions
            SET validation_state = $2, validated_at = CASE WHEN $3::boolean THEN now() END
          WHERE id = $1`,
        [version, state, validated],
      );

    await set("consistent", true);
    await set("findings", true);
    await set(null, false);

    for (const state of ["inconsistent", "pending", ""]) {
      await expect(set(state, true), state).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_item_versions_validation_state_check",
      });
    }
    // A state without its date, and a date without its state.
    await expect(set("consistent", false)).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_item_versions_validation_date_check",
    });
    await expect(set(null, true)).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_item_versions_validation_date_check",
    });
  });

  // ----- faq_unanswered -----

  it("faq_unanswered has the candidate, the triage attempts and the reason of a discard", async () => {
    expect(
      await columnsOf("faq_unanswered", ["item_id", "triage_attempts", "discard_reason"]),
    ).toEqual({
      item_id: nullable("uuid"),
      triage_attempts: required("integer", "0"),
      discard_reason: nullable("text"),
    });
    expect(await constraintDef("faq_unanswered_triage_attempts_check")).toMatch(
      /triage_attempts >= 0/,
    );

    const org = await newOrganization();
    const exec = await newExecution(org);
    const { rows } = await pool.query(
      `INSERT INTO faq_unanswered (id, organization_id, execution_id, mode, query_text)
       VALUES (uuid_generate_v7(), $1, $2, 'auto', 'Is there parking nearby?')
       RETURNING status, item_id, triage_attempts, discard_reason`,
      [org, exec],
    );
    expect(rows).toEqual([
      { status: "waiting", item_id: null, triage_attempts: 0, discard_reason: null },
    ]);

    await newUnanswered(org, exec, { triageAttempts: 2 });
    await expect(newUnanswered(org, exec, { triageAttempts: -1 })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_unanswered_triage_attempts_check",
    });
  });

  it("the status is one of five", async () => {
    expect(await constraintDef("faq_unanswered_status_check")).toMatch(
      /status.*'waiting'.*'matched'.*'created'.*'discarded'.*'expired'/s,
    );
    const org = await newOrganization();
    const exec = await newExecution(org);
    for (const status of ["waiting", "matched", "created", "discarded", "expired"]) {
      await newUnanswered(org, exec, { status });
    }
    for (const status of ["answered", "triaged", "new", ""]) {
      await expect(
        newUnanswered(org, exec, { status, queryText: null }),
        status,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_unanswered_status_check",
      });
    }
  });

  it("only a row that waits has its text: with it while waiting, without it afterwards", async () => {
    expect(await constraintDef("faq_unanswered_waiting_text_check")).toMatch(
      /status <> 'waiting'.*query_text IS NOT NULL/s,
    );
    expect(await constraintDef("faq_unanswered_text_only_waiting_check")).toMatch(
      /status = 'waiting'.*query_text IS NULL/s,
    );
    const org = await newOrganization();
    const exec = await newExecution(org);

    // A row that waits has its text.
    await newUnanswered(org, exec, { status: "waiting", queryText: "Do you take cards?" });
    await expect(
      newUnanswered(org, exec, { status: "waiting", queryText: null }),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_unanswered_waiting_text_check",
    });

    // A row in any other status has none.
    for (const status of ["matched", "created", "discarded", "expired"]) {
      await newUnanswered(org, exec, { status, queryText: null });
      await expect(
        newUnanswered(org, exec, { status, queryText: "Do you take cards?" }),
        status,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_unanswered_text_only_waiting_check",
      });
    }

    // Leaving the line means losing the text in the same statement.
    const id = await newUnanswered(org, exec);
    for (const status of ["matched", "created", "discarded", "expired"]) {
      await expect(
        pool.query(`UPDATE faq_unanswered SET status = $2 WHERE id = $1`, [id, status]),
        status,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_unanswered_text_only_waiting_check",
      });
    }
    await pool.query(
      `UPDATE faq_unanswered
          SET status = 'discarded', discard_reason = 'not_a_question', query_text = NULL,
              text_erased_at = now()
        WHERE id = $1`,
      [id],
    );
    const { rows } = await pool.query(
      `SELECT status, discard_reason, query_text, text_erased_at IS NOT NULL AS erased
         FROM faq_unanswered WHERE id = $1`,
      [id],
    );
    expect(rows).toEqual([
      { status: "discarded", discard_reason: "not_a_question", query_text: null, erased: true },
    ]);
    // And it cannot wait again without a text.
    await expect(
      pool.query(`UPDATE faq_unanswered SET status = 'waiting' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_unanswered_waiting_text_check",
    });
  });

  it("a search points at the candidate it matched or created, and outlives it", async () => {
    expect(await foreignKeysOf("faq_unanswered")).toEqual([
      { column: "execution_id", target: "executions", on_delete: "CASCADE" },
      { column: "item_id", target: "faq_items", on_delete: "SET NULL" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
    const index = await indexDef("faq_unanswered_item_idx");
    expect(index.indisunique).toBe(false);
    expect(index.indexdef).toMatch(/\(item_id\)/);

    const org = await newOrganization();
    const exec = await newExecution(org);
    const item = await newItem(org);
    const matched = await newUnanswered(org, exec, { status: "matched", item });
    const created = await newUnanswered(org, exec, { status: "created", item });

    // An item that does not exist is refused.
    const missing = (await pool.query<{ id: string }>(`SELECT uuid_generate_v7() AS id`)).rows[0]!
      .id;
    await expect(
      newUnanswered(org, exec, { status: "matched", item: missing }),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });

    // The item goes; the two rows stay, without it.
    await pool.query(`DELETE FROM faq_items WHERE id = $1`, [item]);
    const { rows } = await pool.query(
      `SELECT status, item_id FROM faq_unanswered WHERE id = ANY($1::uuid[]) ORDER BY status`,
      [[matched, created]],
    );
    expect(rows).toEqual([
      { status: "created", item_id: null },
      { status: "matched", item_id: null },
    ]);
  });

  // ----- On a database that already holds rows -----

  it("applies on a database that already holds items, versions and unanswered searches", async () => {
    await pool.query(`CREATE DATABASE ${AI_DB}`);
    const aiPool = new pg.Pool({ connectionString: databaseUrl(AI_DB), max: 2 });
    const before = migrationsBefore(AI_TAG);
    try {
      const db = drizzle(aiPool);
      await migrate(db, { migrationsFolder: before });

      const ids = (
        await aiPool.query<
          Record<
            | "org"
            | "item"
            | "version"
            | "customer"
            | "conversation"
            | "exec"
            | "waiting"
            | "expired",
            string
          >
        >(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS item,
                  uuid_generate_v7() AS version, uuid_generate_v7() AS customer,
                  uuid_generate_v7() AS conversation, uuid_generate_v7() AS exec,
                  uuid_generate_v7() AS waiting, uuid_generate_v7() AS expired`,
        )
      ).rows[0]!;
      await aiPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await aiPool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type, revision)
         VALUES ($1, $2, 'form', 'system', 3)`,
        [ids.item, ids.org],
      );
      await aiPool.query(
        `INSERT INTO faq_item_versions
           (id, item_id, organization_id, number, state, question, question_key, answer,
            created_by_type)
         VALUES ($1, $2, $3, 1, 'published', 'What are your opening hours?',
                 'what are your opening hours?', 'From 9 to 18.', 'system')`,
        [ids.version, ids.item, ids.org],
      );
      await aiPool.query(
        `INSERT INTO customers (id, organization_id, full_name) VALUES ($1, $2, 'Test Customer')`,
        [ids.customer, ids.org],
      );
      await aiPool.query(
        `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
         VALUES ($1, $2, $3, 'open', 'ai')`,
        [ids.conversation, ids.org, ids.customer],
      );
      await aiPool.query(
        `INSERT INTO executions
           (id, organization_id, conversation_id, execution_mode, status,
            execution_token_hash, processing_endpoint_url, processing_timeout_ms)
         VALUES ($1, $2, $3, 'autonomous_supervised', 'done',
                 md5(random()::text) || md5(random()::text), 'http://h.local', 120000)`,
        [ids.exec, ids.org, ids.conversation],
      );
      // What the code before this migration leaves: a row that waits, with
      // its text, and a row that expired, without it.
      await aiPool.query(
        `INSERT INTO faq_unanswered (id, organization_id, execution_id, mode, query_text, status)
         VALUES ($1, $2, $3, 'tool', 'Do you accept credit cards?', 'waiting')`,
        [ids.waiting, ids.org, ids.exec],
      );
      await aiPool.query(
        `INSERT INTO faq_unanswered
           (id, organization_id, execution_id, mode, query_text, status, text_erased_at)
         VALUES ($1, $2, $3, 'auto', NULL, 'expired', now())`,
        [ids.expired, ids.org, ids.exec],
      );

      await migrate(db, { migrationsFolder: "./db/migrations" });

      const item = await aiPool.query(
        `SELECT revision, asked_count, last_asked_at FROM faq_items WHERE id = $1`,
        [ids.item],
      );
      expect(item.rows).toEqual([{ revision: 3, asked_count: 0, last_asked_at: null }]);

      const version = await aiPool.query(
        `SELECT state, validation_state, validation_json, validated_at, validation_request_id
           FROM faq_item_versions WHERE id = $1`,
        [ids.version],
      );
      expect(version.rows).toEqual([
        {
          state: "published",
          validation_state: null,
          validation_json: null,
          validated_at: null,
          validation_request_id: null,
        },
      ]);

      const unanswered = await aiPool.query(
        `SELECT status, query_text, item_id, triage_attempts, discard_reason
           FROM faq_unanswered WHERE organization_id = $1 ORDER BY status`,
        [ids.org],
      );
      expect(unanswered.rows).toEqual([
        {
          status: "expired",
          query_text: null,
          item_id: null,
          triage_attempts: 0,
          discard_reason: null,
        },
        {
          status: "waiting",
          query_text: "Do you accept credit cards?",
          item_id: null,
          triage_attempts: 0,
          discard_reason: null,
        },
      ]);

      // The status check was replaced, not lost: the new values are in, and
      // an unknown one is still refused.
      await aiPool.query(
        `UPDATE faq_unanswered SET status = 'matched', query_text = NULL, item_id = $2
          WHERE id = $1`,
        [ids.waiting, ids.item],
      );
      await expect(
        aiPool.query(`UPDATE faq_unanswered SET status = 'answered' WHERE id = $1`, [ids.expired]),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "faq_unanswered_status_check" });

      const requests = await aiPool.query(`SELECT count(*)::int AS n FROM faq_ai_requests`);
      expect(requests.rows).toEqual([{ n: 0 }]);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await aiPool.end();
    }
  });
});

describe("0033 FAQ test questions, evaluation rounds and what they store", () => {
  const EVALUATION_TAG = "0033_faq_evaluation";
  const EVALUATION_DB = "bevox_faq_evaluation_test";
  const CHECK_VIOLATION = "23514";
  const NOT_NULL_VIOLATION = "23502";
  const FOREIGN_KEY_VIOLATION = "23503";
  const UNIQUE_VIOLATION = "23505";
  const AUTHOR_TYPES = ["user", "partner", "partner_person", "staff", "system"];

  type Column = { type: string; nullable: boolean; fallback: string | null };

  /** The columns of a table by name, whatever their order. */
  async function columnsOf(table: string, names?: string[]): Promise<Record<string, Column>> {
    const { rows } = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = $1 AND ($2::text[] IS NULL OR column_name::text = ANY($2::text[]))`,
      [table, names ?? null],
    );
    return Object.fromEntries(
      rows.map((r) => [
        r.column_name,
        { type: r.data_type, nullable: r.is_nullable === "YES", fallback: r.column_default },
      ]),
    );
  }

  const nullable = (type: string): Column => ({ type, nullable: true, fallback: null });
  const required = (type: string, fallback: string | null = null): Column => ({
    type,
    nullable: false,
    fallback,
  });
  const TIMESTAMP = "timestamp with time zone";

  async function foreignKeysOf(table: string) {
    const { rows } = await pool.query<{ column: string; target: string; on_delete: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target, rc.delete_rule AS on_delete
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
      [table],
    );
    return rows;
  }

  /** The columns of the primary key of a table, in the order of the key. */
  async function primaryKeyOf(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ column_name: string }>(
      `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'PRIMARY KEY'
        ORDER BY kcu.ordinal_position`,
      [table],
    );
    return rows.map((r) => r.column_name);
  }

  async function indexDef(name: string) {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = $1`,
      [name],
    );
    expect(rows, `index ${name}`).toHaveLength(1);
    return rows[0]!;
  }

  async function indexNamesOf(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = $1`,
      [table],
    );
    return rows.map((r) => r.indexname).sort();
  }

  async function constraintDef(name: string): Promise<string> {
    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`,
      [name],
    );
    expect(rows, `constraint ${name}`).toHaveLength(1);
    return rows[0]!.def;
  }

  async function newId(): Promise<string> {
    return (await pool.query<{ id: string }>(`SELECT uuid_generate_v7() AS id`)).rows[0]!.id;
  }

  async function newOrganization(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES (uuid_generate_v7(),'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  async function newItem(org: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_items (id, organization_id, source, created_by_type)
       VALUES (uuid_generate_v7(), $1, 'form', 'system') RETURNING id`,
      [org],
    );
    return rows[0]!.id;
  }

  async function newVersion(item: string, org: string, number = 1): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_item_versions
         (id, item_id, organization_id, number, state, question, question_key, created_by_type)
       VALUES (uuid_generate_v7(), $1, $2, $3, 'superseded', 'Do you open on Saturdays?',
               'do you open on saturdays?', 'system')
       RETURNING id`,
      [item, org, number],
    );
    return rows[0]!.id;
  }

  /** A request that calls a model, queued. */
  async function newAiRequest(org: string, kind = "evaluation"): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
       VALUES (uuid_generate_v7(), $1, $2, 'system', now() + interval '30 minutes')
       RETURNING id`,
      [org, kind],
    );
    return rows[0]!.id;
  }

  let sequence = 0;

  type QuestionFields = {
    text?: string | null;
    textKey?: string | null;
    expectation?: string | null;
    item?: string | null;
    expectedText?: string | null;
    origin?: string | null;
    createdByType?: string | null;
    lastPassed?: boolean | null;
    lastOutcome?: string | null;
    lastEvaluated?: boolean;
  };

  /** A test question; by default one that expects a handoff, with a text of its own. */
  async function newQuestion(org: string, fields: QuestionFields = {}): Promise<string> {
    sequence += 1;
    const text = fields.text === undefined ? `Do you sell gift cards? (${sequence})` : fields.text;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_evaluation_questions
         (id, organization_id, "text", text_key, expectation, item_id, expected_text, origin,
          created_by_type, last_passed, last_outcome, last_evaluated_at)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
               CASE WHEN $11::boolean THEN now() END)
       RETURNING id`,
      [
        org,
        text,
        fields.textKey === undefined ? (text === null ? null : text.toLowerCase()) : fields.textKey,
        fields.expectation === undefined ? "handoff" : fields.expectation,
        fields.item ?? null,
        fields.expectedText ?? null,
        fields.origin === undefined ? "manual" : fields.origin,
        fields.createdByType === undefined ? "user" : fields.createdByType,
        fields.lastPassed ?? null,
        fields.lastOutcome ?? null,
        fields.lastEvaluated ?? false,
      ],
    );
    return rows[0]!.id;
  }

  type RunFields = {
    id?: string;
    mode?: string | null;
    trigger?: string | null;
    contentVersion?: number | null;
    questionCount?: number | null;
  };

  /** An evaluation round, on a request of its own unless `id` names one. */
  async function newRun(org: string, fields: RunFields = {}): Promise<string> {
    const id = fields.id ?? (await newAiRequest(org));
    await pool.query(
      `INSERT INTO faq_evaluation_runs
         (id, organization_id, mode, "trigger", content_version, question_count)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        id,
        org,
        fields.mode === undefined ? "full" : fields.mode,
        fields.trigger === undefined ? "requested" : fields.trigger,
        fields.contentVersion === undefined ? 0 : fields.contentVersion,
        fields.questionCount === undefined ? 1 : fields.questionCount,
      ],
    );
    return id;
  }

  type ResultFields = {
    expect?: string | null;
    passedBefore?: boolean | null;
    outcome?: string | null;
    handoffCause?: string | null;
    reason?: string | null;
    answer?: string | null;
  };

  function newResult(org: string, run: string, question: string, fields: ResultFields = {}) {
    return pool.query(
      `INSERT INTO faq_evaluation_results
         (run_id, question_id, organization_id, expect, passed_before, outcome, handoff_cause,
          reason, answer)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        run,
        question,
        org,
        fields.expect === undefined ? "answer" : fields.expect,
        fields.passedBefore ?? null,
        fields.outcome ?? null,
        fields.handoffCause ?? null,
        fields.reason ?? null,
        fields.answer ?? null,
      ],
    );
  }

  async function countWhere(table: string, column: string, id: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`,
      [id],
    );
    return rows[0]!.n;
  }

  it("creates the four tables", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'faq_evaluation_%'
        ORDER BY table_name`,
    );
    expect(rows.map((r) => r.table_name)).toEqual([
      "faq_evaluation_questions",
      "faq_evaluation_results",
      "faq_evaluation_runs",
      "faq_evaluation_state",
    ]);
  });

  // ----- faq_evaluation_questions -----

  it("faq_evaluation_questions has its columns, active by default", async () => {
    expect(await columnsOf("faq_evaluation_questions")).toEqual({
      id: required("uuid"),
      organization_id: required("uuid"),
      text: required("text"),
      text_key: required("text"),
      expectation: required("text"),
      item_id: nullable("uuid"),
      expected_text: nullable("text"),
      origin: required("text"),
      active: required("boolean", "true"),
      last_run_id: nullable("uuid"),
      last_passed: nullable("boolean"),
      last_outcome: nullable("text"),
      last_evaluated_at: nullable(TIMESTAMP),
      created_by_type: required("text"),
      created_by_id: nullable("uuid"),
      created_at: required(TIMESTAMP, "now()"),
      updated_at: required(TIMESTAMP, "now()"),
    });
    expect(await primaryKeyOf("faq_evaluation_questions")).toEqual(["id"]);
  });

  it("a new question is active and has no result yet", async () => {
    const org = await newOrganization();
    const { rows } = await pool.query(
      `INSERT INTO faq_evaluation_questions
         (id, organization_id, "text", text_key, expectation, origin, created_by_type)
       VALUES (uuid_generate_v7(), $1, 'Do you sell gift cards?', 'do you sell gift cards?',
               'handoff', 'manual', 'user')
       RETURNING active, item_id, expected_text, last_run_id, last_passed, last_outcome,
                 last_evaluated_at, created_by_id, created_at IS NOT NULL AS has_created_at,
                 updated_at IS NOT NULL AS has_updated_at`,
      [org],
    );
    expect(rows).toEqual([
      {
        active: true,
        item_id: null,
        expected_text: null,
        last_run_id: null,
        last_passed: null,
        last_outcome: null,
        last_evaluated_at: null,
        created_by_id: null,
        has_created_at: true,
        has_updated_at: true,
      },
    ]);
  });

  it("a question needs its organization, its text and key, its expectation, its origin and its author", async () => {
    const org = await newOrganization();
    for (const fields of [
      { text: null, textKey: "a question" },
      { textKey: null },
      { expectation: null },
      { origin: null },
      { createdByType: null },
    ] as QuestionFields[]) {
      await expect(
        newQuestion(org, fields),
        JSON.stringify(Object.keys(fields)),
      ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    }
    await expect(
      pool.query(
        `INSERT INTO faq_evaluation_questions
           (id, "text", text_key, expectation, origin, created_by_type)
         VALUES (uuid_generate_v7(), 'A question?', 'a question?', 'handoff', 'manual', 'user')`,
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("a question belongs to its organization and goes with the item it refers to", async () => {
    expect(await foreignKeysOf("faq_evaluation_questions")).toEqual([
      { column: "item_id", target: "faq_items", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);

    const org = await newOrganization();
    const item = await newItem(org);
    const ofItem = await newQuestion(org, { expectation: "item", item });
    const withText = await newQuestion(org, {
      expectation: "text",
      item,
      expectedText: "From nine to one.",
    });
    const alone = await newQuestion(org);

    // An item that does not exist is refused.
    await expect(
      newQuestion(org, { expectation: "item", item: await newId() }),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });

    // An organization with a question cannot be deleted.
    await expect(
      pool.query(`DELETE FROM organizations WHERE id = $1`, [org]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });

    // The item takes the questions that refer to it, whatever they expect.
    await pool.query(`DELETE FROM faq_items WHERE id = $1`, [item]);
    expect(await countWhere("faq_evaluation_questions", "id", ofItem)).toBe(0);
    expect(await countWhere("faq_evaluation_questions", "id", withText)).toBe(0);
    expect(await countWhere("faq_evaluation_questions", "id", alone)).toBe(1);
  });

  it("the round of the last result and the author are only recorded: no foreign key", async () => {
    const org = await newOrganization();
    const question = await newQuestion(org);
    await pool.query(
      `UPDATE faq_evaluation_questions
          SET last_run_id = uuid_generate_v7(), last_passed = true, last_outcome = 'handoff',
              last_evaluated_at = now(), created_by_id = uuid_generate_v7()
        WHERE id = $1`,
      [question],
    );
  });

  it("the text has 1 to 500 characters, and the expected text 1 to 4000", async () => {
    expect(await constraintDef("faq_evaluation_questions_text_check")).toMatch(
      /char_length\("?text"?\).*1.*500/s,
    );
    expect(await constraintDef("faq_evaluation_questions_expected_text_check")).toMatch(
      /expected_text IS NULL.*char_length\(expected_text\).*1.*4000/s,
    );
    const org = await newOrganization();
    await newQuestion(org, { text: "q".repeat(500) });
    for (const text of ["", "q".repeat(501)]) {
      await expect(newQuestion(org, { text, textKey: `key ${text.length}` })).rejects.toMatchObject(
        { code: CHECK_VIOLATION, constraint: "faq_evaluation_questions_text_check" },
      );
    }
    await newQuestion(org, { expectation: "text", expectedText: "e".repeat(4000) });
    for (const expectedText of ["", "e".repeat(4001)]) {
      await expect(
        newQuestion(org, { expectation: "text", expectedText }),
        String(expectedText.length),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_questions_expected_text_check",
      });
    }
  });

  it("the expectation is item, text or handoff, and each carries what it is held against", async () => {
    expect(await constraintDef("faq_evaluation_questions_expectation_check")).toMatch(
      /expectation.*'item'.*'text'.*'handoff'/s,
    );
    expect(await constraintDef("faq_evaluation_questions_item_expectation_check")).toMatch(
      /expectation <> 'item'.*item_id IS NOT NULL.*expected_text IS NULL/s,
    );
    expect(await constraintDef("faq_evaluation_questions_text_expectation_check")).toMatch(
      /expectation <> 'text'.*expected_text IS NOT NULL/s,
    );
    expect(await constraintDef("faq_evaluation_questions_handoff_expectation_check")).toMatch(
      /expectation <> 'handoff'.*item_id IS NULL.*expected_text IS NULL/s,
    );

    const org = await newOrganization();
    const item = await newItem(org);
    const refused = (fields: QuestionFields, constraint: string) =>
      expect(newQuestion(org, fields), JSON.stringify(fields)).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint,
      });

    for (const expectation of ["answer", "none", ""]) {
      await refused({ expectation }, "faq_evaluation_questions_expectation_check");
    }

    // item: the item, and no text of its own.
    await newQuestion(org, { expectation: "item", item });
    await refused({ expectation: "item" }, "faq_evaluation_questions_item_expectation_check");
    await refused(
      { expectation: "item", item, expectedText: "From nine to one." },
      "faq_evaluation_questions_item_expectation_check",
    );

    // text: the text; the item is optional.
    await newQuestion(org, { expectation: "text", expectedText: "From nine to one." });
    await newQuestion(org, { expectation: "text", item, expectedText: "From nine to one." });
    await refused({ expectation: "text" }, "faq_evaluation_questions_text_expectation_check");
    await refused({ expectation: "text", item }, "faq_evaluation_questions_text_expectation_check");

    // handoff: neither.
    await newQuestion(org, { expectation: "handoff" });
    await refused(
      { expectation: "handoff", item },
      "faq_evaluation_questions_handoff_expectation_check",
    );
    await refused(
      { expectation: "handoff", expectedText: "We do not sell them." },
      "faq_evaluation_questions_handoff_expectation_check",
    );

    // A question cannot change what it expects without what goes with it.
    const question = await newQuestion(org, { expectation: "item", item });
    await expect(
      pool.query(`UPDATE faq_evaluation_questions SET expectation = 'handoff' WHERE id = $1`, [
        question,
      ]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
    await pool.query(
      `UPDATE faq_evaluation_questions SET expectation = 'handoff', item_id = NULL WHERE id = $1`,
      [question],
    );
  });

  it("the origin is generated, usage or manual, and the author one of the five types", async () => {
    expect(await constraintDef("faq_evaluation_questions_origin_check")).toMatch(
      /origin.*'generated'.*'usage'.*'manual'/s,
    );
    expect(await constraintDef("faq_evaluation_questions_created_by_type_check")).toMatch(
      /created_by_type.*'user'.*'partner'.*'partner_person'.*'staff'.*'system'/s,
    );
    const org = await newOrganization();
    for (const origin of ["generated", "usage", "manual"]) await newQuestion(org, { origin });
    for (const origin of ["form", "import", ""]) {
      await expect(newQuestion(org, { origin }), origin).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_questions_origin_check",
      });
    }
    for (const createdByType of AUTHOR_TYPES) await newQuestion(org, { createdByType });
    for (const createdByType of ["customer", "ai", ""]) {
      await expect(newQuestion(org, { createdByType }), createdByType).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_questions_created_by_type_check",
      });
    }
  });

  it("the last outcome is answered or handoff, and passed comes together with its date", async () => {
    expect(await constraintDef("faq_evaluation_questions_last_outcome_check")).toMatch(
      /last_outcome IS NULL.*'answered'.*'handoff'/s,
    );
    expect(await constraintDef("faq_evaluation_questions_last_result_check")).toMatch(
      /last_passed IS NULL\) = \(last_evaluated_at IS NULL/,
    );
    const org = await newOrganization();
    await newQuestion(org, { lastPassed: true, lastOutcome: "answered", lastEvaluated: true });
    await newQuestion(org, { lastPassed: false, lastOutcome: "handoff", lastEvaluated: true });
    // Measured, with no outcome recorded.
    await newQuestion(org, { lastPassed: false, lastEvaluated: true });
    for (const lastOutcome of ["answer", "passed", ""]) {
      await expect(
        newQuestion(org, { lastPassed: true, lastOutcome, lastEvaluated: true }),
        lastOutcome,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_questions_last_outcome_check",
      });
    }
    // Passed without its date, and a date without passed.
    await expect(newQuestion(org, { lastPassed: true })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_evaluation_questions_last_result_check",
    });
    await expect(newQuestion(org, { lastEvaluated: true })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_evaluation_questions_last_result_check",
    });
  });

  it("an organization has one question per text key; another organization may have the same", async () => {
    const index = await indexDef("faq_evaluation_questions_org_text_key_uniq");
    expect(index.indisunique).toBe(true);
    expect(index.indexdef).toMatch(/\(organization_id, text_key\)/);
    expect(index.indexdef).not.toMatch(/WHERE/i);

    const org = await newOrganization();
    const other = await newOrganization();
    await newQuestion(org, { text: "Do you open on Sundays?", textKey: "do you open on sundays?" });
    await expect(
      newQuestion(org, { text: "do you open  on Sundays?", textKey: "do you open on sundays?" }),
    ).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "faq_evaluation_questions_org_text_key_uniq",
    });
    await newQuestion(other, {
      text: "Do you open on Sundays?",
      textKey: "do you open on sundays?",
    });
  });

  it("faq_evaluation_questions has its indexes", async () => {
    const active = await indexDef("faq_evaluation_questions_org_active_idx");
    expect(active.indisunique).toBe(false);
    expect(active.indexdef).toMatch(/\(organization_id, active\)/);
    const item = await indexDef("faq_evaluation_questions_item_idx");
    expect(item.indisunique).toBe(false);
    expect(item.indexdef).toMatch(/\(item_id\)/);
    expect(await indexNamesOf("faq_evaluation_questions")).toEqual([
      "faq_evaluation_questions_item_idx",
      "faq_evaluation_questions_org_active_idx",
      "faq_evaluation_questions_org_text_key_uniq",
      "faq_evaluation_questions_pkey",
    ]);
  });

  // ----- faq_evaluation_runs -----

  it("faq_evaluation_runs has its columns, and none for the state, the deadline or the consumption", async () => {
    expect(await columnsOf("faq_evaluation_runs")).toEqual({
      id: required("uuid"),
      organization_id: required("uuid"),
      mode: required("text"),
      trigger: required("text"),
      content_version: required("integer"),
      question_count: required("integer"),
      evaluated_count: nullable("integer"),
      passed_before: nullable("integer"),
      measured_before: nullable("integer"),
      passed_after: nullable("integer"),
      measured_after: nullable("integer"),
      worsened_count: nullable("integer"),
      profile: nullable("text"),
      answer_model: nullable("text"),
      judge_model: nullable("text"),
      created_at: required(TIMESTAMP, "now()"),
    });
    expect(await primaryKeyOf("faq_evaluation_runs")).toEqual(["id"]);
  });

  it("a round is the request of the same id, and goes with it", async () => {
    expect(await foreignKeysOf("faq_evaluation_runs")).toEqual([
      { column: "id", target: "faq_ai_requests", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);

    const org = await newOrganization();
    // A round without a request of that id is refused, and so is one without an id.
    await expect(newRun(org, { id: await newId() })).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
      constraint: "faq_evaluation_runs_id_faq_ai_requests_id_fk",
    });
    await expect(
      pool.query(
        `INSERT INTO faq_evaluation_runs
           (organization_id, mode, "trigger", content_version, question_count)
         VALUES ($1, 'full', 'requested', 0, 1)`,
        [org],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });

    const request = await newAiRequest(org);
    const run = await newRun(org, { id: request });
    expect(run).toBe(request);
    // One round per request.
    await expect(newRun(org, { id: request })).rejects.toMatchObject({ code: UNIQUE_VIOLATION });

    // An organization with a round cannot be deleted.
    await expect(
      pool.query(`DELETE FROM organizations WHERE id = $1`, [org]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });

    await pool.query(`DELETE FROM faq_ai_requests WHERE id = $1`, [request]);
    expect(await countWhere("faq_evaluation_runs", "id", run)).toBe(0);
  });

  it("a new round has nothing of its result yet", async () => {
    const org = await newOrganization();
    const run = await newRun(org, { mode: "review", trigger: "submit", questionCount: 12 });
    const { rows } = await pool.query(
      `SELECT mode, "trigger", content_version, question_count, evaluated_count, passed_before,
              measured_before, passed_after, measured_after, worsened_count, profile,
              answer_model, judge_model, created_at IS NOT NULL AS has_created_at
         FROM faq_evaluation_runs WHERE id = $1`,
      [run],
    );
    expect(rows).toEqual([
      {
        mode: "review",
        trigger: "submit",
        content_version: 0,
        question_count: 12,
        evaluated_count: null,
        passed_before: null,
        measured_before: null,
        passed_after: null,
        measured_after: null,
        worsened_count: null,
        profile: null,
        answer_model: null,
        judge_model: null,
        has_created_at: true,
      },
    ]);
  });

  it("a round needs its organization, its mode, its trigger, its content version and its question count", async () => {
    const org = await newOrganization();
    for (const fields of [
      { mode: null },
      { trigger: null },
      { contentVersion: null },
      { questionCount: null },
    ] as RunFields[]) {
      await expect(newRun(org, fields), JSON.stringify(fields)).rejects.toMatchObject({
        code: NOT_NULL_VIOLATION,
      });
    }
    const request = await newAiRequest(org);
    await expect(
      pool.query(
        `INSERT INTO faq_evaluation_runs (id, mode, "trigger", content_version, question_count)
         VALUES ($1, 'full', 'requested', 0, 1)`,
        [request],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("the mode is full or review, and the trigger requested, generator or submit", async () => {
    expect(await constraintDef("faq_evaluation_runs_mode_check")).toMatch(
      /mode.*'full'.*'review'/s,
    );
    expect(await constraintDef("faq_evaluation_runs_trigger_check")).toMatch(
      /trigger.*'requested'.*'generator'.*'submit'/s,
    );
    const org = await newOrganization();
    for (const mode of ["full", "review"]) await newRun(org, { mode });
    for (const mode of ["partial", "ai.evaluate", ""]) {
      await expect(newRun(org, { mode }), mode).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_runs_mode_check",
      });
    }
    for (const trigger of ["requested", "generator", "submit"]) await newRun(org, { trigger });
    for (const trigger of ["manual", "publish", ""]) {
      await expect(newRun(org, { trigger }), trigger).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_runs_trigger_check",
      });
    }
  });

  it("no count of a round is negative", async () => {
    const org = await newOrganization();
    await expect(newRun(org, { contentVersion: -1 })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_evaluation_runs_content_version_check",
    });
    await expect(newRun(org, { questionCount: -1 })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_evaluation_runs_question_count_check",
    });
    await newRun(org, { contentVersion: 0, questionCount: 0 });

    const run = await newRun(org, { contentVersion: 7, questionCount: 200 });
    for (const column of [
      "evaluated_count",
      "passed_before",
      "measured_before",
      "passed_after",
      "measured_after",
      "worsened_count",
    ]) {
      expect(await constraintDef(`faq_evaluation_runs_${column}_check`), column).toMatch(
        new RegExp(`${column} IS NULL.*${column} >= 0`, "s"),
      );
      await expect(
        pool.query(`UPDATE faq_evaluation_runs SET ${column} = -1 WHERE id = $1`, [run]),
        column,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: `faq_evaluation_runs_${column}_check`,
      });
      await pool.query(`UPDATE faq_evaluation_runs SET ${column} = 0 WHERE id = $1`, [run]);
    }
    // What a result brings.
    await pool.query(
      `UPDATE faq_evaluation_runs
          SET evaluated_count = 200, passed_before = 150, measured_before = 180,
              passed_after = 170, measured_after = 200, worsened_count = 3,
              profile = 'attendant', answer_model = 'example/model-small',
              judge_model = 'example/model-large'
        WHERE id = $1`,
      [run],
    );
  });

  it("faq_evaluation_runs has its indexes", async () => {
    const created = await indexDef("faq_evaluation_runs_org_created_idx");
    expect(created.indisunique).toBe(false);
    expect(created.indexdef).toMatch(/\(organization_id, created_at\)/);
    const window = await indexDef("faq_evaluation_runs_org_mode_trigger_created_idx");
    expect(window.indisunique).toBe(false);
    expect(window.indexdef).toMatch(/\(organization_id, mode, "?trigger"?, created_at\)/);
    expect(await indexNamesOf("faq_evaluation_runs")).toEqual([
      "faq_evaluation_runs_org_created_idx",
      "faq_evaluation_runs_org_mode_trigger_created_idx",
      "faq_evaluation_runs_pkey",
    ]);
  });

  // ----- faq_evaluation_results -----

  it("faq_evaluation_results has its columns, with no item found by default", async () => {
    expect(await columnsOf("faq_evaluation_results")).toEqual({
      run_id: required("uuid"),
      question_id: required("uuid"),
      organization_id: required("uuid"),
      expect: required("text"),
      passed_before: nullable("boolean"),
      evaluated: nullable("boolean"),
      outcome: nullable("text"),
      handoff_cause: nullable("text"),
      passed: nullable("boolean"),
      judged: nullable("boolean"),
      reason: nullable("text"),
      answer: nullable("text"),
      reference_retrieved: nullable("boolean"),
      best_score: nullable("double precision"),
      retrieved_item_ids: required("ARRAY", "'{}'::uuid[]"),
    });
    const { rows } = await pool.query(
      `SELECT udt_name FROM information_schema.columns
        WHERE table_name = 'faq_evaluation_results' AND column_name = 'retrieved_item_ids'`,
    );
    expect(rows).toEqual([{ udt_name: "_uuid" }]);
    expect(await primaryKeyOf("faq_evaluation_results")).toEqual(["run_id", "question_id"]);
  });

  it("a row written when the round is asked for has nothing of the result yet", async () => {
    const org = await newOrganization();
    const run = await newRun(org);
    const question = await newQuestion(org);
    await newResult(org, run, question, { expect: "handoff", passedBefore: true });
    const { rows } = await pool.query(
      `SELECT expect, passed_before, evaluated, outcome, handoff_cause, passed, judged, reason,
              answer, reference_retrieved, best_score, retrieved_item_ids
         FROM faq_evaluation_results WHERE run_id = $1 AND question_id = $2`,
      [run, question],
    );
    expect(rows).toEqual([
      {
        expect: "handoff",
        passed_before: true,
        evaluated: null,
        outcome: null,
        handoff_cause: null,
        passed: null,
        judged: null,
        reason: null,
        answer: null,
        reference_retrieved: null,
        best_score: null,
        retrieved_item_ids: [],
      },
    ]);

    // What the result brings, with the items the search found.
    const found = [await newId(), await newId()];
    await pool.query(
      `UPDATE faq_evaluation_results
          SET evaluated = true, outcome = 'answered', passed = false, judged = true,
              reason = 'The answer gives another time.', answer = 'We open at ten.',
              reference_retrieved = true, best_score = 0.82, retrieved_item_ids = $3::uuid[]
        WHERE run_id = $1 AND question_id = $2`,
      [run, question, found],
    );
    const after = await pool.query(
      `SELECT best_score, retrieved_item_ids FROM faq_evaluation_results
        WHERE run_id = $1 AND question_id = $2`,
      [run, question],
    );
    // The items found are only recorded: they need not exist.
    expect(after.rows).toEqual([{ best_score: 0.82, retrieved_item_ids: found }]);
  });

  it("a round has one row per question, and a row needs its round, its question, its organization and what was expected", async () => {
    const org = await newOrganization();
    const run = await newRun(org);
    const other = await newRun(org);
    const question = await newQuestion(org);
    await newResult(org, run, question);
    await expect(newResult(org, run, question)).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "faq_evaluation_results_run_id_question_id_pk",
    });
    // The same question in another round is another row.
    await newResult(org, other, question);

    await expect(
      newResult(org, run, await newQuestion(org), { expect: null }),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    await expect(
      pool.query(
        `INSERT INTO faq_evaluation_results (run_id, question_id, expect) VALUES ($1, $2, 'answer')`,
        [run, await newQuestion(org)],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    await expect(
      pool.query(`UPDATE faq_evaluation_results SET retrieved_item_ids = NULL WHERE run_id = $1`, [
        run,
      ]),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("a row goes with its round and with its question, and belongs to its organization", async () => {
    expect(await foreignKeysOf("faq_evaluation_results")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
      { column: "question_id", target: "faq_evaluation_questions", on_delete: "CASCADE" },
      { column: "run_id", target: "faq_evaluation_runs", on_delete: "CASCADE" },
    ]);

    const org = await newOrganization();
    const run = await newRun(org);
    const kept = await newRun(org);
    const first = await newQuestion(org);
    const second = await newQuestion(org);
    await newResult(org, run, first);
    await newResult(org, run, second);
    await newResult(org, kept, first);
    await newResult(org, kept, second);

    // A round or a question that does not exist is refused.
    await expect(newResult(org, await newId(), first)).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    await expect(newResult(org, run, await newId())).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });

    // The question takes its rows in every round.
    await pool.query(`DELETE FROM faq_evaluation_questions WHERE id = $1`, [first]);
    expect(await countWhere("faq_evaluation_results", "question_id", first)).toBe(0);
    expect(await countWhere("faq_evaluation_results", "question_id", second)).toBe(2);

    // The request takes its round, and the round its rows.
    await pool.query(`DELETE FROM faq_ai_requests WHERE id = $1`, [run]);
    expect(await countWhere("faq_evaluation_results", "run_id", run)).toBe(0);
    expect(await countWhere("faq_evaluation_results", "run_id", kept)).toBe(1);
  });

  it("what was expected is answer or handoff; the outcome and the cause are of the contract", async () => {
    expect(await constraintDef("faq_evaluation_results_expect_check")).toMatch(
      /expect.*'answer'.*'handoff'/s,
    );
    expect(await constraintDef("faq_evaluation_results_outcome_check")).toMatch(
      /outcome IS NULL.*'answered'.*'handoff'/s,
    );
    expect(await constraintDef("faq_evaluation_results_handoff_cause_check")).toMatch(
      /handoff_cause IS NULL.*'no_match'.*'sensitive'/s,
    );
    const org = await newOrganization();
    const run = await newRun(org);
    const row = async (fields: ResultFields) => newResult(org, run, await newQuestion(org), fields);

    for (const expectation of ["answer", "handoff"]) await row({ expect: expectation });
    for (const expectation of ["item", "text", ""]) {
      await expect(row({ expect: expectation }), expectation).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_results_expect_check",
      });
    }
    for (const outcome of ["answered", "handoff"]) await row({ outcome });
    for (const outcome of ["answer", "failed", ""]) {
      await expect(row({ outcome }), outcome).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_results_outcome_check",
      });
    }
    for (const handoffCause of ["no_match", "sensitive"]) {
      await row({ outcome: "handoff", handoffCause });
    }
    for (const handoffCause of ["timeout", "sensitive_topic", ""]) {
      await expect(row({ outcome: "handoff", handoffCause }), handoffCause).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_evaluation_results_handoff_cause_check",
      });
    }
  });

  it("the judge's sentence has at most 300 characters, and the answer at most 2000", async () => {
    expect(await constraintDef("faq_evaluation_results_reason_check")).toMatch(
      /reason IS NULL.*char_length\(reason\) <= 300/s,
    );
    expect(await constraintDef("faq_evaluation_results_answer_check")).toMatch(
      /answer IS NULL.*char_length\(answer\) <= 2000/s,
    );
    const org = await newOrganization();
    const run = await newRun(org);
    const row = async (fields: ResultFields) => newResult(org, run, await newQuestion(org), fields);

    await row({ reason: "r".repeat(300), answer: "a".repeat(2000) });
    await expect(row({ reason: "r".repeat(301) })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_evaluation_results_reason_check",
    });
    await expect(row({ answer: "a".repeat(2001) })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_evaluation_results_answer_check",
    });
  });

  it("faq_evaluation_results has the indexes of its question and of its organization", async () => {
    const question = await indexDef("faq_evaluation_results_question_idx");
    expect(question.indisunique).toBe(false);
    expect(question.indexdef).toMatch(/\(question_id\)/);
    const organization = await indexDef("faq_evaluation_results_org_idx");
    expect(organization.indisunique).toBe(false);
    expect(organization.indexdef).toMatch(/\(organization_id\)/);
    // The primary key leads with the round: it is the index of that foreign key.
    const key = await indexDef("faq_evaluation_results_run_id_question_id_pk");
    expect(key.indisunique).toBe(true);
    expect(key.indexdef).toMatch(/\(run_id, question_id\)/);
    expect(await indexNamesOf("faq_evaluation_results")).toEqual([
      "faq_evaluation_results_org_idx",
      "faq_evaluation_results_question_idx",
      "faq_evaluation_results_run_id_question_id_pk",
    ]);
  });

  // ----- faq_evaluation_state -----

  it("faq_evaluation_state has its columns, with the content version at zero by default", async () => {
    expect(await columnsOf("faq_evaluation_state")).toEqual({
      organization_id: required("uuid"),
      content_version: required("integer", "0"),
      content_changed_at: nullable(TIMESTAMP),
      results_content_version: nullable("integer"),
      results_run_id: nullable("uuid"),
      updated_at: required(TIMESTAMP, "now()"),
    });
    expect(await primaryKeyOf("faq_evaluation_state")).toEqual(["organization_id"]);
    expect(await indexNamesOf("faq_evaluation_state")).toEqual(["faq_evaluation_state_pkey"]);
  });

  it("an organization has one row of state, which starts at zero with no result", async () => {
    expect(await foreignKeysOf("faq_evaluation_state")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);

    const org = await newOrganization();
    const { rows } = await pool.query(
      `INSERT INTO faq_evaluation_state (organization_id) VALUES ($1)
       RETURNING content_version, content_changed_at, results_content_version, results_run_id,
                 updated_at IS NOT NULL AS has_updated_at`,
      [org],
    );
    expect(rows).toEqual([
      {
        content_version: 0,
        content_changed_at: null,
        results_content_version: null,
        results_run_id: null,
        has_updated_at: true,
      },
    ]);
    await expect(
      pool.query(`INSERT INTO faq_evaluation_state (organization_id) VALUES ($1)`, [org]),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION });
    await expect(
      pool.query(`INSERT INTO faq_evaluation_state (organization_id) VALUES ($1)`, [await newId()]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
    await expect(
      pool.query(
        `UPDATE faq_evaluation_state SET content_version = NULL WHERE organization_id = $1`,
        [org],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });

    // The content version goes up, and the round of the results is only recorded.
    await pool.query(
      `UPDATE faq_evaluation_state
          SET content_version = content_version + 1, content_changed_at = now(),
              results_content_version = 1, results_run_id = uuid_generate_v7()
        WHERE organization_id = $1`,
      [org],
    );
    // An organization with its state cannot be deleted.
    await expect(
      pool.query(`DELETE FROM organizations WHERE id = $1`, [org]),
    ).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
      constraint: "faq_evaluation_state_organization_id_organizations_id_fk",
    });
  });

  // ----- faq_item_versions -----

  it("faq_item_versions has the two evaluation columns, both null on a new version", async () => {
    expect(await columnsOf("faq_item_versions", ["evaluation_run_id", "evaluation_skip"])).toEqual({
      evaluation_run_id: nullable("uuid"),
      evaluation_skip: nullable("text"),
    });

    const org = await newOrganization();
    const item = await newItem(org);
    const version = await newVersion(item, org);
    const { rows } = await pool.query(
      `SELECT evaluation_run_id, evaluation_skip FROM faq_item_versions WHERE id = $1`,
      [version],
    );
    expect(rows).toEqual([{ evaluation_run_id: null, evaluation_skip: null }]);

    // The round is only recorded: no foreign key was added.
    expect(await foreignKeysOf("faq_item_versions")).toEqual([
      { column: "item_id", target: "faq_items", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
    await pool.query(
      `UPDATE faq_item_versions SET evaluation_run_id = uuid_generate_v7() WHERE id = $1`,
      [version],
    );
  });

  it("a version has its round or the reason it has none, never both", async () => {
    expect(await constraintDef("faq_item_versions_evaluation_skip_check")).toMatch(
      /evaluation_skip IS NULL.*'limit'.*'ai_disabled'/s,
    );
    expect(await constraintDef("faq_item_versions_evaluation_run_or_skip_check")).toMatch(
      /evaluation_run_id IS NULL.*evaluation_skip IS NULL/s,
    );

    const org = await newOrganization();
    const item = await newItem(org);
    const version = await newVersion(item, org);
    const set = (run: boolean, skip: string | null) =>
      pool.query(
        `UPDATE faq_item_versions
            SET evaluation_run_id = CASE WHEN $2::boolean THEN uuid_generate_v7() END,
                evaluation_skip = $3
          WHERE id = $1`,
        [version, run, skip],
      );

    await set(true, null);
    await set(false, "limit");
    await set(false, "ai_disabled");
    await set(false, null);

    for (const skip of ["disabled", "no_questions", ""]) {
      await expect(set(false, skip), skip).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_item_versions_evaluation_skip_check",
      });
    }
    for (const skip of ["limit", "ai_disabled"]) {
      await expect(set(true, skip), skip).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_item_versions_evaluation_run_or_skip_check",
      });
    }
  });

  // ----- faq_ai_requests -----

  // 0034 added `audit` and `audit_chat` to the kinds (see below).
  it("the kind of a request is one of the five of 0033: the two long ones were added", async () => {
    expect(await constraintDef("faq_ai_requests_kind_check")).toMatch(
      /kind.*'suggest_answer'.*'validate'.*'triage'.*'generate_questions'.*'evaluation'/s,
    );
    const org = await newOrganization();
    for (const kind of [
      "suggest_answer",
      "validate",
      "triage",
      "generate_questions",
      "evaluation",
    ]) {
      await newAiRequest(org, kind);
    }
    // The name of the row is not the name on the queue.
    for (const kind of ["evaluate", "ai.evaluate", "ai.generate_questions", "generate", ""]) {
      await expect(newAiRequest(org, kind), kind).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_ai_requests_kind_check",
      });
    }
    // Nothing else of the table changed: the same nineteen columns.
    expect(Object.keys(await columnsOf("faq_ai_requests"))).toHaveLength(19);
  });

  // ----- On a database that already holds rows -----

  it("applies on a database that already holds items, versions and requests", async () => {
    await pool.query(`CREATE DATABASE ${EVALUATION_DB}`);
    const evaluationPool = new pg.Pool({ connectionString: databaseUrl(EVALUATION_DB), max: 2 });
    const before = migrationsBefore(EVALUATION_TAG);
    try {
      const db = drizzle(evaluationPool);
      await migrate(db, { migrationsFolder: before });

      const ids = (
        await evaluationPool.query<
          Record<"org" | "item" | "version" | "validated" | "suggest" | "validate", string>
        >(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS item,
                  uuid_generate_v7() AS version, uuid_generate_v7() AS validated,
                  uuid_generate_v7() AS suggest, uuid_generate_v7() AS validate`,
        )
      ).rows[0]!;
      await evaluationPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await evaluationPool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type, revision)
         VALUES ($1, $2, 'form', 'system', 3)`,
        [ids.item, ids.org],
      );
      await evaluationPool.query(
        `INSERT INTO faq_item_versions
           (id, item_id, organization_id, number, state, question, question_key, answer,
            created_by_type)
         VALUES ($1, $2, $3, 1, 'published', 'What are your opening hours?',
                 'what are your opening hours?', 'From 9 to 18.', 'system')`,
        [ids.version, ids.item, ids.org],
      );
      // A pending version that was validated before this migration.
      await evaluationPool.query(
        `INSERT INTO faq_item_versions
           (id, item_id, organization_id, number, state, question, question_key, answer,
            created_by_type, validation_state, validated_at, validation_request_id)
         VALUES ($1, $2, $3, 2, 'in_review', 'What are your opening hours?',
                 'what are your opening hours?', 'From 9 to 19.', 'system', 'consistent', now(),
                 $4)`,
        [ids.validated, ids.item, ids.org, ids.validate],
      );
      // What the code before this migration leaves: requests of the three kinds it knew.
      await evaluationPool.query(
        `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
         VALUES ($1, $2, 'suggest_answer', 'user', now() + interval '2 minutes')`,
        [ids.suggest, ids.org],
      );
      await evaluationPool.query(
        `INSERT INTO faq_ai_requests
           (id, organization_id, kind, state, requested_by_type, item_id, version_id,
            result_json, deadline_at, finished_at)
         VALUES ($1, $2, 'validate', 'done', 'user', $3, $4, '{"compared": 1}'::jsonb, now(),
                 now())`,
        [ids.validate, ids.org, ids.item, ids.validated],
      );
      // Before the migration the two long kinds are refused.
      await expect(
        evaluationPool.query(
          `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
           VALUES (uuid_generate_v7(), $1, 'evaluation', 'system', now())`,
          [ids.org],
        ),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "faq_ai_requests_kind_check" });

      await migrate(db, { migrationsFolder: "./db/migrations" });

      // Every existing version has the two new columns null, and keeps the rest.
      const versions = await evaluationPool.query(
        `SELECT number, state, validation_state, validation_request_id, evaluation_run_id,
                evaluation_skip
           FROM faq_item_versions WHERE item_id = $1 ORDER BY number`,
        [ids.item],
      );
      expect(versions.rows).toEqual([
        {
          number: 1,
          state: "published",
          validation_state: null,
          validation_request_id: null,
          evaluation_run_id: null,
          evaluation_skip: null,
        },
        {
          number: 2,
          state: "in_review",
          validation_state: "consistent",
          validation_request_id: ids.validate,
          evaluation_run_id: null,
          evaluation_skip: null,
        },
      ]);

      // The requests are as they were.
      const requests = await evaluationPool.query(
        `SELECT kind, state FROM faq_ai_requests WHERE organization_id = $1 ORDER BY kind`,
        [ids.org],
      );
      expect(requests.rows).toEqual([
        { kind: "suggest_answer", state: "queued" },
        { kind: "validate", state: "done" },
      ]);

      // The kind check was replaced, not lost: the new kinds are in, and an
      // unknown one is still refused.
      const round = await evaluationPool.query<{ id: string }>(
        `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
         VALUES (uuid_generate_v7(), $1, 'evaluation', 'system', now() + interval '30 minutes')
         RETURNING id`,
        [ids.org],
      );
      await evaluationPool.query(
        `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
         VALUES (uuid_generate_v7(), $1, 'generate_questions', 'user', now())`,
        [ids.org],
      );
      await expect(
        evaluationPool.query(
          `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
           VALUES (uuid_generate_v7(), $1, 'summarize', 'system', now())`,
          [ids.org],
        ),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "faq_ai_requests_kind_check" });

      // The new tables are there and empty, and take a round of the organization.
      for (const table of [
        "faq_evaluation_questions",
        "faq_evaluation_runs",
        "faq_evaluation_results",
        "faq_evaluation_state",
      ]) {
        const count = await evaluationPool.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(count.rows, table).toEqual([{ n: 0 }]);
      }
      await evaluationPool.query(
        `INSERT INTO faq_evaluation_runs
           (id, organization_id, mode, "trigger", content_version, question_count)
         VALUES ($1, $2, 'full', 'requested', 0, 0)`,
        [round.rows[0]!.id, ids.org],
      );
      await evaluationPool.query(
        `UPDATE faq_item_versions SET evaluation_run_id = $2 WHERE id = $1`,
        [ids.validated, round.rows[0]!.id],
      );
    } finally {
      rmSync(before, { recursive: true, force: true });
      await evaluationPool.end();
    }
  });
});

describe("0034 FAQ auditor: reports, findings, the conversation and what a version stores", () => {
  const AUDITOR_TAG = "0034_faq_auditor";
  const AUDITOR_DB = "bevox_faq_auditor_test";
  const CHECK_VIOLATION = "23514";
  const NOT_NULL_VIOLATION = "23502";
  const FOREIGN_KEY_VIOLATION = "23503";
  const UNIQUE_VIOLATION = "23505";
  const AUTHOR_TYPES = ["user", "partner", "partner_person", "staff", "system"];

  type Column = { type: string; nullable: boolean; fallback: string | null };

  /** The columns of a table by name, whatever their order. */
  async function columnsOf(table: string, names?: string[]): Promise<Record<string, Column>> {
    const { rows } = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = $1 AND ($2::text[] IS NULL OR column_name::text = ANY($2::text[]))`,
      [table, names ?? null],
    );
    return Object.fromEntries(
      rows.map((r) => [
        r.column_name,
        { type: r.data_type, nullable: r.is_nullable === "YES", fallback: r.column_default },
      ]),
    );
  }

  const nullable = (type: string): Column => ({ type, nullable: true, fallback: null });
  const required = (type: string, fallback: string | null = null): Column => ({
    type,
    nullable: false,
    fallback,
  });
  const TIMESTAMP = "timestamp with time zone";

  /** The type of the elements of an array column, as the catalog names it. */
  async function arrayTypeOf(table: string, column: string): Promise<string | undefined> {
    const { rows } = await pool.query<{ udt_name: string }>(
      `SELECT udt_name FROM information_schema.columns
        WHERE table_name = $1 AND column_name::text = $2`,
      [table, column],
    );
    expect(rows, `${table}.${column}`).toHaveLength(1);
    return rows[0]?.udt_name;
  }

  async function foreignKeysOf(table: string) {
    const { rows } = await pool.query<{ column: string; target: string; on_delete: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target, rc.delete_rule AS on_delete
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
      [table],
    );
    return rows;
  }

  /** The columns of the primary key of a table, in the order of the key. */
  async function primaryKeyOf(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ column_name: string }>(
      `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'PRIMARY KEY'
        ORDER BY kcu.ordinal_position`,
      [table],
    );
    return rows.map((r) => r.column_name);
  }

  async function indexDef(name: string) {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = $1`,
      [name],
    );
    expect(rows, `index ${name}`).toHaveLength(1);
    return rows[0]!;
  }

  async function indexNamesOf(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = $1`,
      [table],
    );
    return rows.map((r) => r.indexname).sort();
  }

  async function constraintDef(name: string): Promise<string> {
    const { rows } = await pool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`,
      [name],
    );
    expect(rows, `constraint ${name}`).toHaveLength(1);
    return rows[0]!.def;
  }

  async function newId(): Promise<string> {
    return (await pool.query<{ id: string }>(`SELECT uuid_generate_v7() AS id`)).rows[0]!.id;
  }

  /** `count` ids of no row: what a finding, a message and a merge name is only recorded. */
  async function newIds(count: number): Promise<string[]> {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT uuid_generate_v7() AS id FROM generate_series(1, $1::int)`,
      [count],
    );
    return rows.map((r) => r.id);
  }

  async function newOrganization(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES (uuid_generate_v7(),'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  async function newItem(org: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_items (id, organization_id, source, created_by_type)
       VALUES (uuid_generate_v7(), $1, 'form', 'system') RETURNING id`,
      [org],
    );
    return rows[0]!.id;
  }

  async function newVersion(item: string, org: string, number = 1): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_item_versions
         (id, item_id, organization_id, number, state, question, question_key, created_by_type)
       VALUES (uuid_generate_v7(), $1, $2, $3, 'superseded', 'Do you open on Saturdays?',
               'do you open on saturdays?', 'system')
       RETURNING id`,
      [item, org, number],
    );
    return rows[0]!.id;
  }

  /** A request that calls a model, queued. */
  async function newAiRequest(org: string, kind = "audit"): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
       VALUES (uuid_generate_v7(), $1, $2, 'system', now() + interval '15 minutes')
       RETURNING id`,
      [org, kind],
    );
    return rows[0]!.id;
  }

  type RunFields = {
    id?: string;
    publishedCount?: number | null;
    inReviewCount?: number | null;
    inReviewLeftOut?: number | null;
  };

  /** A report of the auditor, on a request of its own unless `id` names one. */
  async function newRun(org: string, fields: RunFields = {}): Promise<string> {
    const id = fields.id ?? (await newAiRequest(org));
    await pool.query(
      `INSERT INTO faq_audit_runs
         (id, organization_id, published_count, in_review_count, in_review_left_out)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        id,
        org,
        fields.publishedCount === undefined ? 2 : fields.publishedCount,
        fields.inReviewCount === undefined ? 0 : fields.inReviewCount,
        fields.inReviewLeftOut === undefined ? 0 : fields.inReviewLeftOut,
      ],
    );
    return id;
  }

  type FindingFields = {
    origin?: string | null;
    runId?: string | null;
    messageId?: string | null;
    type?: string | null;
    severity?: string | null;
    explanation?: string | null;
    itemIds?: string[] | null;
    versionIds?: string[] | null;
    itemsKey?: string | null;
    fixKind?: string | null;
    fixItemId?: string | null;
    fixArchiveItemIds?: string[] | null;
    fixQuestion?: string | null;
    fixAnswer?: string | null;
    state?: string;
    stateChangedByType?: string | null;
  };

  let sequence = 0;

  /**
   * A finding; by default an open one of a report, about two items at one
   * version each, with no fix and a key of its own.
   */
  async function newFinding(org: string, fields: FindingFields = {}): Promise<string> {
    sequence += 1;
    const itemIds = fields.itemIds === undefined ? await newIds(2) : fields.itemIds;
    const versionIds =
      fields.versionIds === undefined ? await newIds(itemIds?.length ?? 2) : fields.versionIds;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_audit_findings
         (id, organization_id, origin, run_id, message_id, "type", severity, explanation,
          item_ids, version_ids, items_key, fix_kind, fix_item_id, fix_archive_item_ids,
          fix_question, fix_answer, state, state_changed_by_type)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9::uuid[], $10, $11,
               $12, $13::uuid[], $14, $15, $16, $17)
       RETURNING id`,
      [
        org,
        fields.origin === undefined ? "report" : fields.origin,
        fields.runId ?? null,
        fields.messageId ?? null,
        fields.type === undefined ? "contradiction" : fields.type,
        fields.severity === undefined ? "high" : fields.severity,
        fields.explanation === undefined
          ? "The two items give different opening hours."
          : fields.explanation,
        itemIds,
        versionIds,
        fields.itemsKey === undefined ? `key ${sequence}` : fields.itemsKey,
        fields.fixKind ?? null,
        fields.fixItemId ?? null,
        fields.fixArchiveItemIds ?? null,
        fields.fixQuestion ?? null,
        fields.fixAnswer ?? null,
        fields.state ?? "open",
        fields.stateChangedByType ?? null,
      ],
    );
    return rows[0]!.id;
  }

  const FIX_QUESTION = "What are your opening hours?";
  const FIX_ANSWER = "From nine to six, Monday to Friday.";

  /** The new text of `item`. */
  const rewrite = (item: string): FindingFields => ({
    fixKind: "rewrite",
    fixItemId: item,
    fixQuestion: FIX_QUESTION,
    fixAnswer: FIX_ANSWER,
  });

  /** One text for `item`, which stays, while the ones of `archive` are archived. */
  const merge = (item: string, archive: string[]): FindingFields => ({
    fixKind: "merge",
    fixItemId: item,
    fixArchiveItemIds: archive,
    fixQuestion: FIX_QUESTION,
    fixAnswer: FIX_ANSWER,
  });

  type MessageFields = {
    role?: string | null;
    text?: string | null;
    authorType?: string | null;
    authorId?: string | null;
    itemIds?: string[];
    findingId?: string | null;
  };

  /**
   * A message of the conversation with the auditor, on the request of its
   * turn; by default one of a person, written by a user, about no item.
   */
  async function newMessage(
    org: string,
    request: string | null,
    fields: MessageFields = {},
  ): Promise<string> {
    const role = fields.role === undefined ? "user" : fields.role;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_audit_messages
         (id, organization_id, "role", "text", request_id, author_type, author_id, item_ids,
          finding_id)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5, $6, $7::uuid[], $8)
       RETURNING id`,
      [
        org,
        role,
        fields.text === undefined ? "Do these two items say the same thing?" : fields.text,
        request,
        fields.authorType === undefined
          ? role === "assistant"
            ? null
            : "user"
          : fields.authorType,
        fields.authorId ?? null,
        fields.itemIds ?? [],
        fields.findingId ?? null,
      ],
    );
    return rows[0]!.id;
  }

  async function countWhere(table: string, column: string, id: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`,
      [id],
    );
    return rows[0]!.n;
  }

  it("creates the three tables", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'faq_audit_%'
        ORDER BY table_name`,
    );
    expect(rows.map((r) => r.table_name)).toEqual([
      "faq_audit_findings",
      "faq_audit_messages",
      "faq_audit_runs",
    ]);
  });

  // ----- faq_audit_runs -----

  it("faq_audit_runs has its columns, and none for the state, the deadline or the consumption", async () => {
    expect(await columnsOf("faq_audit_runs")).toEqual({
      id: required("uuid"),
      organization_id: required("uuid"),
      published_count: required("integer"),
      in_review_count: required("integer"),
      in_review_left_out: required("integer"),
      audited: nullable("integer"),
      skipped: nullable("integer"),
      groups: nullable("integer"),
      groups_left_out: nullable("integer"),
      findings_left_out: nullable("integer"),
      findings_new: nullable("integer"),
      findings_known: nullable("integer"),
      findings_stale: nullable("integer"),
      created_at: required(TIMESTAMP, "now()"),
    });
    expect(await primaryKeyOf("faq_audit_runs")).toEqual(["id"]);
  });

  it("a report is the request of the same id, and goes with it", async () => {
    expect(await foreignKeysOf("faq_audit_runs")).toEqual([
      { column: "id", target: "faq_ai_requests", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);

    const org = await newOrganization();
    // A report without a request of that id is refused, and so is one without an id.
    await expect(newRun(org, { id: await newId() })).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
      constraint: "faq_audit_runs_id_faq_ai_requests_id_fk",
    });
    await expect(
      pool.query(
        `INSERT INTO faq_audit_runs
           (organization_id, published_count, in_review_count, in_review_left_out)
         VALUES ($1, 2, 0, 0)`,
        [org],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });

    const request = await newAiRequest(org);
    const run = await newRun(org, { id: request });
    expect(run).toBe(request);
    // One report per request.
    await expect(newRun(org, { id: request })).rejects.toMatchObject({ code: UNIQUE_VIOLATION });

    // An organization with a report cannot be deleted.
    await expect(
      pool.query(`DELETE FROM organizations WHERE id = $1`, [org]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });

    await pool.query(`DELETE FROM faq_ai_requests WHERE id = $1`, [request]);
    expect(await countWhere("faq_audit_runs", "id", run)).toBe(0);
  });

  it("a new report says what was sent, and has nothing of its result yet", async () => {
    const org = await newOrganization();
    const run = await newRun(org, { publishedCount: 40, inReviewCount: 3, inReviewLeftOut: 1 });
    const { rows } = await pool.query(
      `SELECT published_count, in_review_count, in_review_left_out, audited, skipped, "groups",
              groups_left_out, findings_left_out, findings_new, findings_known, findings_stale,
              created_at IS NOT NULL AS has_created_at
         FROM faq_audit_runs WHERE id = $1`,
      [run],
    );
    expect(rows).toEqual([
      {
        published_count: 40,
        in_review_count: 3,
        in_review_left_out: 1,
        audited: null,
        skipped: null,
        groups: null,
        groups_left_out: null,
        findings_left_out: null,
        findings_new: null,
        findings_known: null,
        findings_stale: null,
        has_created_at: true,
      },
    ]);
  });

  it("a report needs its organization and the three counts of what was sent", async () => {
    const org = await newOrganization();
    for (const fields of [
      { publishedCount: null },
      { inReviewCount: null },
      { inReviewLeftOut: null },
    ] as RunFields[]) {
      await expect(newRun(org, fields), JSON.stringify(fields)).rejects.toMatchObject({
        code: NOT_NULL_VIOLATION,
      });
    }
    const request = await newAiRequest(org);
    await expect(
      pool.query(
        `INSERT INTO faq_audit_runs (id, published_count, in_review_count, in_review_left_out)
         VALUES ($1, 2, 0, 0)`,
        [request],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("no count of a report is negative", async () => {
    const org = await newOrganization();
    const sent: Array<[RunFields, string]> = [
      [{ publishedCount: -1 }, "published_count"],
      [{ inReviewCount: -1 }, "in_review_count"],
      [{ inReviewLeftOut: -1 }, "in_review_left_out"],
    ];
    for (const [fields, column] of sent) {
      expect(await constraintDef(`faq_audit_runs_${column}_check`), column).toMatch(
        new RegExp(`${column} >= 0`),
      );
      await expect(newRun(org, fields), column).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: `faq_audit_runs_${column}_check`,
      });
    }
    // Nothing published, nothing in review and nothing left out is still a row.
    await newRun(org, { publishedCount: 0, inReviewCount: 0, inReviewLeftOut: 0 });

    const run = await newRun(org, {
      publishedCount: 2000,
      inReviewCount: 200,
      inReviewLeftOut: 35,
    });
    for (const column of [
      "audited",
      "skipped",
      "groups",
      "groups_left_out",
      "findings_left_out",
      "findings_new",
      "findings_known",
      "findings_stale",
    ]) {
      expect(await constraintDef(`faq_audit_runs_${column}_check`), column).toMatch(
        new RegExp(`"?${column}"? IS NULL.*"?${column}"? >= 0`, "s"),
      );
      await expect(
        pool.query(`UPDATE faq_audit_runs SET "${column}" = -1 WHERE id = $1`, [run]),
        column,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: `faq_audit_runs_${column}_check`,
      });
      await pool.query(`UPDATE faq_audit_runs SET "${column}" = 0 WHERE id = $1`, [run]);
    }
    // What a result brings, and what was done with its findings.
    await pool.query(
      `UPDATE faq_audit_runs
          SET audited = 2190, skipped = 10, "groups" = 180, groups_left_out = 20,
              findings_left_out = 4, findings_new = 31, findings_known = 6, findings_stale = 2
        WHERE id = $1`,
      [run],
    );
  });

  it("faq_audit_runs has its indexes", async () => {
    const created = await indexDef("faq_audit_runs_org_created_idx");
    expect(created.indisunique).toBe(false);
    expect(created.indexdef).toMatch(/\(organization_id, created_at\)/);
    expect(await indexNamesOf("faq_audit_runs")).toEqual([
      "faq_audit_runs_org_created_idx",
      "faq_audit_runs_pkey",
    ]);
  });

  // ----- faq_audit_findings -----

  it("faq_audit_findings has its columns, open by default", async () => {
    expect(await columnsOf("faq_audit_findings")).toEqual({
      id: required("uuid"),
      organization_id: required("uuid"),
      origin: required("text"),
      run_id: nullable("uuid"),
      message_id: nullable("uuid"),
      type: required("text"),
      severity: required("text"),
      explanation: required("text"),
      item_ids: required("ARRAY"),
      version_ids: required("ARRAY"),
      items_key: required("text"),
      fix_kind: nullable("text"),
      fix_item_id: nullable("uuid"),
      fix_archive_item_ids: nullable("ARRAY"),
      fix_question: nullable("text"),
      fix_answer: nullable("text"),
      state: required("text", "'open'::text"),
      state_changed_at: nullable(TIMESTAMP),
      state_changed_by_type: nullable("text"),
      state_changed_by_id: nullable("uuid"),
      applied_version_id: nullable("uuid"),
      created_at: required(TIMESTAMP, "now()"),
      updated_at: required(TIMESTAMP, "now()"),
    });
    expect(await primaryKeyOf("faq_audit_findings")).toEqual(["id"]);
    for (const column of ["item_ids", "version_ids", "fix_archive_item_ids"]) {
      expect(await arrayTypeOf("faq_audit_findings", column), column).toBe("_uuid");
    }
  });

  it("a new finding is open, with no fix and nobody who changed its state", async () => {
    const org = await newOrganization();
    const items = await newIds(2);
    const versions = await newIds(2);
    const { rows } = await pool.query(
      `INSERT INTO faq_audit_findings
         (id, organization_id, origin, "type", severity, explanation, item_ids, version_ids,
          items_key)
       VALUES (uuid_generate_v7(), $1, 'report', 'overlap', 'low', 'The two items say the same.',
               $2::uuid[], $3::uuid[], 'a key')
       RETURNING run_id, message_id, item_ids, version_ids, fix_kind, fix_item_id,
                 fix_archive_item_ids, fix_question, fix_answer, state, state_changed_at,
                 state_changed_by_type, state_changed_by_id, applied_version_id,
                 created_at IS NOT NULL AS has_created_at,
                 updated_at IS NOT NULL AS has_updated_at`,
      [org, items, versions],
    );
    // The items and the versions come back in the order they were written:
    // the version of an item is the one at its position.
    expect(rows).toEqual([
      {
        run_id: null,
        message_id: null,
        item_ids: items,
        version_ids: versions,
        fix_kind: null,
        fix_item_id: null,
        fix_archive_item_ids: null,
        fix_question: null,
        fix_answer: null,
        state: "open",
        state_changed_at: null,
        state_changed_by_type: null,
        state_changed_by_id: null,
        applied_version_id: null,
        has_created_at: true,
        has_updated_at: true,
      },
    ]);
  });

  it("a finding needs its organization, where it came from, its type, its severity, its explanation, its items, their versions and its key", async () => {
    const org = await newOrganization();
    for (const fields of [
      { origin: null },
      { type: null },
      { severity: null },
      { explanation: null },
      { itemIds: null },
      { versionIds: null },
      { itemsKey: null },
    ] as FindingFields[]) {
      await expect(
        newFinding(org, fields),
        JSON.stringify(Object.keys(fields)),
      ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    }
    await expect(
      pool.query(
        `INSERT INTO faq_audit_findings
           (id, origin, "type", severity, explanation, item_ids, version_ids, items_key)
         VALUES (uuid_generate_v7(), 'report', 'overlap', 'low', 'The two items say the same.',
                 $1::uuid[], $2::uuid[], 'a key')`,
        [await newIds(2), await newIds(2)],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    const finding = await newFinding(org);
    await expect(
      pool.query(`UPDATE faq_audit_findings SET state = NULL WHERE id = $1`, [finding]),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("a finding belongs to its organization; where it came from and what it points at are only recorded", async () => {
    expect(await foreignKeysOf("faq_audit_findings")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);

    const org = await newOrganization();
    // A report, a message, an item and a version that do not exist: no foreign key.
    const finding = await newFinding(org, { runId: await newId(), ...rewrite(await newId()) });
    await newFinding(org, { origin: "chat", messageId: await newId() });
    await pool.query(
      `UPDATE faq_audit_findings
          SET state = 'applied', state_changed_at = now(), state_changed_by_type = 'user',
              state_changed_by_id = uuid_generate_v7(), applied_version_id = uuid_generate_v7()
        WHERE id = $1`,
      [finding],
    );

    // An organization that does not exist is refused.
    await expect(newFinding(await newId())).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
      constraint: "faq_audit_findings_organization_id_organizations_id_fk",
    });
    // An organization with a finding cannot be deleted.
    await expect(
      pool.query(`DELETE FROM organizations WHERE id = $1`, [org]),
    ).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
      constraint: "faq_audit_findings_organization_id_organizations_id_fk",
    });
  });

  it("a finding came from a report or from the conversation, and its type and its severity are of the contract", async () => {
    expect(await constraintDef("faq_audit_findings_origin_check")).toMatch(
      /origin.*'report'.*'chat'/s,
    );
    expect(await constraintDef("faq_audit_findings_type_check")).toMatch(
      /type.*'contradiction'.*'overlap'.*'ambiguity'/s,
    );
    expect(await constraintDef("faq_audit_findings_severity_check")).toMatch(
      /severity.*'high'.*'medium'.*'low'/s,
    );
    const org = await newOrganization();

    for (const origin of ["report", "chat"]) await newFinding(org, { origin });
    for (const origin of ["audit", "validation", ""]) {
      await expect(newFinding(org, { origin }), origin).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_origin_check",
      });
    }
    for (const type of ["contradiction", "overlap", "ambiguity"]) await newFinding(org, { type });
    for (const type of ["typo", "duplicate", ""]) {
      await expect(newFinding(org, { type }), type).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_type_check",
      });
    }
    for (const severity of ["high", "medium", "low"]) await newFinding(org, { severity });
    for (const severity of ["critical", "info", ""]) {
      await expect(newFinding(org, { severity }), severity).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_severity_check",
      });
    }
  });

  it("the explanation has 1 to 500 characters", async () => {
    expect(await constraintDef("faq_audit_findings_explanation_check")).toMatch(
      /char_length\(explanation\).*1.*500/s,
    );
    const org = await newOrganization();
    await newFinding(org, { explanation: "e" });
    await newFinding(org, { explanation: "e".repeat(500) });
    for (const explanation of ["", "e".repeat(501)]) {
      await expect(
        newFinding(org, { explanation }),
        String(explanation.length),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_explanation_check",
      });
    }
  });

  it("a finding is about 2 to 6 items, with one version for each", async () => {
    expect(await constraintDef("faq_audit_findings_item_ids_check")).toMatch(
      /cardinality\(item_ids\).*2.*6/s,
    );
    expect(await constraintDef("faq_audit_findings_version_ids_check")).toMatch(
      /cardinality\(version_ids\) = cardinality\(item_ids\)/,
    );
    const org = await newOrganization();

    for (const count of [2, 6]) await newFinding(org, { itemIds: await newIds(count) });
    // As many versions as items each time: only the number of items is refused.
    for (const count of [0, 1, 7]) {
      await expect(
        newFinding(org, { itemIds: await newIds(count) }),
        `${count} items`,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_item_ids_check",
      });
    }
    // One version for each item: not fewer, not more.
    for (const [items, versions] of [
      [2, 1],
      [2, 3],
      [6, 5],
      [3, 0],
    ] as const) {
      await expect(
        newFinding(org, { itemIds: await newIds(items), versionIds: await newIds(versions) }),
        `${items} items, ${versions} versions`,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_version_ids_check",
      });
    }
  });

  it("a fix is a rewrite or a merge; a finding with none has nothing of one, and one with a fix has its item and its text", async () => {
    expect(await constraintDef("faq_audit_findings_fix_kind_check")).toMatch(
      /fix_kind IS NULL.*'rewrite'.*'merge'/s,
    );
    expect(await constraintDef("faq_audit_findings_no_fix_check")).toMatch(
      /fix_kind IS NOT NULL.*fix_item_id IS NULL.*fix_archive_item_ids IS NULL.*fix_question IS NULL.*fix_answer IS NULL/s,
    );
    expect(await constraintDef("faq_audit_findings_fix_text_check")).toMatch(
      /fix_kind IS NULL.*fix_item_id IS NOT NULL.*fix_question IS NOT NULL.*fix_answer IS NOT NULL/s,
    );
    const org = await newOrganization();
    const item = await newId();
    const other = await newId();

    await newFinding(org);
    await newFinding(org, rewrite(item));
    await newFinding(org, merge(item, [other]));
    for (const fixKind of ["delete", "split", ""]) {
      await expect(newFinding(org, { ...rewrite(item), fixKind }), fixKind).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_fix_kind_check",
      });
    }

    // With no kind, nothing of a fix.
    const loose: FindingFields[] = [
      { fixItemId: item },
      { fixQuestion: FIX_QUESTION },
      { fixAnswer: FIX_ANSWER },
    ];
    for (const fields of loose) {
      await expect(
        newFinding(org, fields),
        JSON.stringify(Object.keys(fields)),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_no_fix_check",
      });
    }
    // Nor the items to archive, which the rule of a merge refuses as well.
    await expect(newFinding(org, { fixArchiveItemIds: [other] })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });

    // With a kind, the item that takes the text, the question and the answer.
    const lacking = (
      fix: FindingFields,
      key: "fixItemId" | "fixQuestion" | "fixAnswer",
    ): FindingFields => {
      const copy = { ...fix };
      copy[key] = null;
      return copy;
    };
    for (const fix of [rewrite(item), merge(item, [other])]) {
      for (const key of ["fixItemId", "fixQuestion", "fixAnswer"] as const) {
        await expect(
          newFinding(org, lacking(fix, key)),
          `${fix.fixKind} without ${key}`,
        ).rejects.toMatchObject({
          code: CHECK_VIOLATION,
          constraint: "faq_audit_findings_fix_text_check",
        });
      }
    }
  });

  it("the question of a fix has 1 to 500 characters, and its answer 1 to 4000", async () => {
    expect(await constraintDef("faq_audit_findings_fix_question_check")).toMatch(
      /fix_question IS NULL.*char_length\(fix_question\).*1.*500/s,
    );
    expect(await constraintDef("faq_audit_findings_fix_answer_check")).toMatch(
      /fix_answer IS NULL.*char_length\(fix_answer\).*1.*4000/s,
    );
    const org = await newOrganization();
    const item = await newId();

    await newFinding(org, { ...rewrite(item), fixQuestion: "q", fixAnswer: "a" });
    await newFinding(org, {
      ...rewrite(item),
      fixQuestion: "q".repeat(500),
      fixAnswer: "a".repeat(4000),
    });
    for (const fixQuestion of ["", "q".repeat(501)]) {
      await expect(
        newFinding(org, { ...rewrite(item), fixQuestion }),
        String(fixQuestion.length),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_fix_question_check",
      });
    }
    for (const fixAnswer of ["", "a".repeat(4001)]) {
      await expect(
        newFinding(org, { ...rewrite(item), fixAnswer }),
        String(fixAnswer.length),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_fix_answer_check",
      });
    }
  });

  it("the items to archive are there, and not empty, exactly when the fix is a merge", async () => {
    expect(await constraintDef("faq_audit_findings_fix_merge_archive_check")).toMatch(
      /fix_archive_item_ids IS NOT NULL.*fix_kind IS NOT NULL.*fix_kind = 'merge'/s,
    );
    expect(await constraintDef("faq_audit_findings_fix_archive_item_ids_check")).toMatch(
      /fix_archive_item_ids IS NULL.*cardinality\(fix_archive_item_ids\) >= 1/s,
    );
    const org = await newOrganization();
    const item = await newId();
    const others = await newIds(5);

    await newFinding(org, merge(item, others.slice(0, 1)));
    await newFinding(org, merge(item, others));
    // A merge without them.
    await expect(newFinding(org, { ...rewrite(item), fixKind: "merge" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_audit_findings_fix_merge_archive_check",
    });
    // A rewrite with them.
    await expect(
      newFinding(org, { ...rewrite(item), fixArchiveItemIds: others.slice(0, 1) }),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_audit_findings_fix_merge_archive_check",
    });
    // A merge that archives nothing.
    await expect(newFinding(org, merge(item, []))).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_audit_findings_fix_archive_item_ids_check",
    });
  });

  it("the state is open, ignored, applied or outdated, and whoever changed it one of the five author types", async () => {
    expect(await constraintDef("faq_audit_findings_state_check")).toMatch(
      /state.*'open'.*'ignored'.*'applied'.*'outdated'/s,
    );
    expect(await constraintDef("faq_audit_findings_state_changed_by_type_check")).toMatch(
      /state_changed_by_type IS NULL.*'user'.*'partner'.*'partner_person'.*'staff'.*'system'/s,
    );
    const org = await newOrganization();

    for (const state of ["open", "ignored", "applied", "outdated"]) {
      await newFinding(org, { state });
    }
    for (const state of ["closed", "done", ""]) {
      await expect(newFinding(org, { state }), state).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_state_check",
      });
    }
    for (const stateChangedByType of AUTHOR_TYPES) {
      await newFinding(org, { state: "ignored", stateChangedByType });
    }
    for (const stateChangedByType of ["customer", "ai", ""]) {
      await expect(
        newFinding(org, { state: "ignored", stateChangedByType }),
        stateChangedByType,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_findings_state_changed_by_type_check",
      });
    }
  });

  it("faq_audit_findings has its indexes: the state and the time, the items, and the open finding of a type and a key", async () => {
    const byState = await indexDef("faq_audit_findings_org_state_created_idx");
    expect(byState.indisunique).toBe(false);
    expect(byState.indexdef).toMatch(/\(organization_id, state, created_at\)/);
    const byItem = await indexDef("faq_audit_findings_item_ids_idx");
    expect(byItem.indisunique).toBe(false);
    expect(byItem.indexdef).toMatch(/USING gin \(item_ids\)/);
    const oneOpen = await indexDef("faq_audit_findings_one_open_uniq");
    expect(oneOpen.indisunique).toBe(true);
    expect(oneOpen.indexdef).toMatch(/\(organization_id, "?type"?, items_key\)/);
    expect(oneOpen.indexdef).toMatch(/WHERE \(?state = 'open'/i);
    expect(await indexNamesOf("faq_audit_findings")).toEqual([
      "faq_audit_findings_item_ids_idx",
      "faq_audit_findings_one_open_uniq",
      "faq_audit_findings_org_state_created_idx",
      "faq_audit_findings_pkey",
    ]);
  });

  it("the findings an item is in are found by the item", async () => {
    const org = await newOrganization();
    const [a, b, c] = (await newIds(3)) as [string, string, string];
    const first = await newFinding(org, { itemIds: [a, b] });
    const second = await newFinding(org, { itemIds: [b, c] });
    const findingsOf = async (item: string): Promise<string[]> => {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM faq_audit_findings
          WHERE organization_id = $1 AND item_ids @> ARRAY[$2::uuid]`,
        [org, item],
      );
      return rows.map((r) => r.id).sort();
    };
    expect(await findingsOf(a)).toEqual([first]);
    expect(await findingsOf(b)).toEqual([first, second].sort());
    expect(await findingsOf(c)).toEqual([second]);
    expect(await findingsOf(await newId())).toEqual([]);
  });

  it("an organization never has two open findings of one type about the same versions of the same items", async () => {
    const org = await newOrganization();
    const other = await newOrganization();
    const same = { type: "overlap", itemsKey: "the same items at the same versions" };
    const refused = { code: UNIQUE_VIOLATION, constraint: "faq_audit_findings_one_open_uniq" };

    const first = await newFinding(org, same);
    await expect(newFinding(org, same)).rejects.toMatchObject(refused);
    // Whatever else differs: where it came from, its severity, its explanation.
    await expect(
      newFinding(org, {
        ...same,
        origin: "chat",
        severity: "low",
        explanation: "Said in other words.",
      }),
    ).rejects.toMatchObject(refused);
    // Another type, another key and another organization are other findings.
    await newFinding(org, { ...same, type: "contradiction" });
    await newFinding(org, { ...same, itemsKey: "other versions of the same items" });
    await newFinding(other, same);
    // A finding that is not open does not hold the type and the key.
    for (const state of ["ignored", "applied", "outdated"]) {
      await newFinding(org, { ...same, state });
    }

    // Once the first is ignored, a new open one is accepted.
    await pool.query(
      `UPDATE faq_audit_findings
          SET state = 'ignored', state_changed_at = now(), state_changed_by_type = 'user',
              state_changed_by_id = uuid_generate_v7()
        WHERE id = $1`,
      [first],
    );
    const second = await newFinding(org, same);
    // And the ignored one is not opened again while that one is open.
    await expect(
      pool.query(`UPDATE faq_audit_findings SET state = 'open' WHERE id = $1`, [first]),
    ).rejects.toMatchObject(refused);

    // An applied finding and an outdated one free the type and the key as well.
    await pool.query(`UPDATE faq_audit_findings SET state = 'applied' WHERE id = $1`, [second]);
    const third = await newFinding(org, same);
    await pool.query(`UPDATE faq_audit_findings SET state = 'outdated' WHERE id = $1`, [third]);
    await newFinding(org, same);
  });

  // ----- faq_audit_messages -----

  it("faq_audit_messages has its columns, with no item named by default", async () => {
    expect(await columnsOf("faq_audit_messages")).toEqual({
      id: required("uuid"),
      organization_id: required("uuid"),
      role: required("text"),
      text: required("text"),
      request_id: required("uuid"),
      author_type: nullable("text"),
      author_id: nullable("uuid"),
      item_ids: required("ARRAY", "'{}'::uuid[]"),
      finding_id: nullable("uuid"),
      created_at: required(TIMESTAMP, "now()"),
    });
    expect(await primaryKeyOf("faq_audit_messages")).toEqual(["id"]);
    expect(await arrayTypeOf("faq_audit_messages", "item_ids")).toBe("_uuid");
  });

  it("a new message names no item and proposes no finding", async () => {
    const org = await newOrganization();
    const request = await newAiRequest(org, "audit_chat");
    const { rows } = await pool.query(
      `INSERT INTO faq_audit_messages
         (id, organization_id, "role", "text", request_id, author_type)
       VALUES (uuid_generate_v7(), $1, 'user', 'Do these two items say the same thing?', $2,
               'user')
       RETURNING author_id, item_ids, finding_id, created_at IS NOT NULL AS has_created_at`,
      [org, request],
    );
    expect(rows).toEqual([
      { author_id: null, item_ids: [], finding_id: null, has_created_at: true },
    ]);
  });

  it("a message needs its organization, its role, its text and its request", async () => {
    const org = await newOrganization();
    const request = await newAiRequest(org, "audit_chat");
    for (const fields of [{ role: null }, { text: null }] as MessageFields[]) {
      await expect(
        newMessage(org, request, fields),
        JSON.stringify(Object.keys(fields)),
      ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    }
    await expect(newMessage(org, null)).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    await expect(
      pool.query(
        `INSERT INTO faq_audit_messages (id, "role", "text", request_id, author_type)
         VALUES (uuid_generate_v7(), 'user', 'A question?', $1, 'user')`,
        [request],
      ),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    // The list of the items is never null.
    const message = await newMessage(org, request);
    await expect(
      pool.query(`UPDATE faq_audit_messages SET item_ids = NULL WHERE id = $1`, [message]),
    ).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("a message belongs to its organization and goes with the request of its turn", async () => {
    expect(await foreignKeysOf("faq_audit_messages")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
      { column: "request_id", target: "faq_ai_requests", on_delete: "CASCADE" },
    ]);

    const org = await newOrganization();
    const request = await newAiRequest(org, "audit_chat");
    const kept = await newAiRequest(org, "audit_chat");
    // The author, the items and the finding are only recorded: they need not exist.
    const named = await newIds(2);
    const asked = await newMessage(org, request, { authorId: await newId(), itemIds: named });
    const answered = await newMessage(org, request, {
      role: "assistant",
      text: "No: they give different closing hours.",
      itemIds: named,
      findingId: await newId(),
    });
    const other = await newMessage(org, kept);
    const { rows } = await pool.query(`SELECT item_ids FROM faq_audit_messages WHERE id = $1`, [
      asked,
    ]);
    expect(rows).toEqual([{ item_ids: named }]);

    // A request that does not exist is refused.
    await expect(newMessage(org, await newId())).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
      constraint: "faq_audit_messages_request_id_faq_ai_requests_id_fk",
    });
    // An organization with a message cannot be deleted.
    await expect(
      pool.query(`DELETE FROM organizations WHERE id = $1`, [org]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });

    // The request takes the message of the person and the answer to it.
    await pool.query(`DELETE FROM faq_ai_requests WHERE id = $1`, [request]);
    expect(await countWhere("faq_audit_messages", "id", asked)).toBe(0);
    expect(await countWhere("faq_audit_messages", "id", answered)).toBe(0);
    expect(await countWhere("faq_audit_messages", "id", other)).toBe(1);
  });

  it("the role is user or assistant, and the text has 1 to 2000 characters", async () => {
    expect(await constraintDef("faq_audit_messages_role_check")).toMatch(
      /role.*'user'.*'assistant'/s,
    );
    expect(await constraintDef("faq_audit_messages_text_check")).toMatch(
      /char_length\("?text"?\).*1.*2000/s,
    );
    const org = await newOrganization();
    const turn = (): Promise<string> => newAiRequest(org, "audit_chat");

    await newMessage(org, await turn(), { role: "user" });
    await newMessage(org, await turn(), { role: "assistant" });
    for (const role of ["system", "tool", ""]) {
      await expect(newMessage(org, await turn(), { role }), role).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_messages_role_check",
      });
    }
    await newMessage(org, await turn(), { text: "t" });
    await newMessage(org, await turn(), { text: "t".repeat(2000) });
    for (const text of ["", "t".repeat(2001)]) {
      await expect(
        newMessage(org, await turn(), { text }),
        String(text.length),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_audit_messages_text_check",
      });
    }
  });

  it("the message of a person says who wrote it, and the one of the auditor has no author", async () => {
    expect(await constraintDef("faq_audit_messages_author_type_check")).toMatch(
      /author_type IS NULL.*'user'.*'partner'.*'partner_person'.*'staff'.*'system'/s,
    );
    expect(await constraintDef("faq_audit_messages_author_role_check")).toMatch(
      /role"? <> 'user'.*author_type IS NOT NULL.*role"? <> 'assistant'.*author_type IS NULL.*author_id IS NULL/s,
    );
    const org = await newOrganization();
    const turn = (): Promise<string> => newAiRequest(org, "audit_chat");
    const refused = { code: CHECK_VIOLATION, constraint: "faq_audit_messages_author_role_check" };

    // The id of the author is null for the system, as everywhere in the module.
    for (const authorType of AUTHOR_TYPES) {
      await newMessage(org, await turn(), {
        authorType,
        authorId: authorType === "system" ? null : await newId(),
      });
    }
    for (const authorType of ["customer", "ai", ""]) {
      await expect(newMessage(org, await turn(), { authorType }), authorType).rejects.toMatchObject(
        {
          code: CHECK_VIOLATION,
          constraint: "faq_audit_messages_author_type_check",
        },
      );
    }

    // The message of a person with nobody who wrote it.
    await expect(newMessage(org, await turn(), { authorType: null })).rejects.toMatchObject(
      refused,
    );
    await expect(
      newMessage(org, await turn(), { authorType: null, authorId: await newId() }),
    ).rejects.toMatchObject(refused);
    // The message of the auditor with an author.
    await newMessage(org, await turn(), { role: "assistant" });
    await expect(
      newMessage(org, await turn(), { role: "assistant", authorType: "system" }),
    ).rejects.toMatchObject(refused);
    await expect(
      newMessage(org, await turn(), { role: "assistant", authorId: await newId() }),
    ).rejects.toMatchObject(refused);
  });

  it("faq_audit_messages has its indexes, and a request has one message of each role", async () => {
    const inOrder = await indexDef("faq_audit_messages_org_created_idx");
    expect(inOrder.indisunique).toBe(false);
    expect(inOrder.indexdef).toMatch(/\(organization_id, created_at, id\)/);
    const perRole = await indexDef("faq_audit_messages_request_role_uniq");
    expect(perRole.indisunique).toBe(true);
    expect(perRole.indexdef).toMatch(/\(request_id, "?role"?\)/);
    expect(perRole.indexdef).not.toMatch(/WHERE/i);
    expect(await indexNamesOf("faq_audit_messages")).toEqual([
      "faq_audit_messages_org_created_idx",
      "faq_audit_messages_pkey",
      "faq_audit_messages_request_role_uniq",
    ]);

    const org = await newOrganization();
    const request = await newAiRequest(org, "audit_chat");
    const refused = { code: UNIQUE_VIOLATION, constraint: "faq_audit_messages_request_role_uniq" };
    await newMessage(org, request);
    await expect(newMessage(org, request, { text: "And these other two?" })).rejects.toMatchObject(
      refused,
    );
    await newMessage(org, request, { role: "assistant" });
    await expect(newMessage(org, request, { role: "assistant" })).rejects.toMatchObject(refused);
    // Another request is another turn.
    await newMessage(org, await newAiRequest(org, "audit_chat"));
  });

  // ----- faq_item_versions -----

  it("faq_item_versions has the two columns of the auditor, both null on a new version", async () => {
    expect(
      await columnsOf("faq_item_versions", ["audit_finding_id", "merge_archive_item_ids"]),
    ).toEqual({
      audit_finding_id: nullable("uuid"),
      merge_archive_item_ids: nullable("ARRAY"),
    });
    expect(await arrayTypeOf("faq_item_versions", "merge_archive_item_ids")).toBe("_uuid");

    const org = await newOrganization();
    const item = await newItem(org);
    const version = await newVersion(item, org);
    const { rows } = await pool.query(
      `SELECT audit_finding_id, merge_archive_item_ids FROM faq_item_versions WHERE id = $1`,
      [version],
    );
    expect(rows).toEqual([{ audit_finding_id: null, merge_archive_item_ids: null }]);

    // The finding and the items to archive are only recorded: no foreign key was added.
    expect(await foreignKeysOf("faq_item_versions")).toEqual([
      { column: "item_id", target: "faq_items", on_delete: "CASCADE" },
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
    const archived = await newIds(2);
    await pool.query(
      `UPDATE faq_item_versions
          SET audit_finding_id = uuid_generate_v7(), merge_archive_item_ids = $2::uuid[]
        WHERE id = $1`,
      [version, archived],
    );
    const after = await pool.query(
      `SELECT merge_archive_item_ids FROM faq_item_versions WHERE id = $1`,
      [version],
    );
    expect(after.rows).toEqual([{ merge_archive_item_ids: archived }]);
  });

  it("the items the publication of a version archives are null or at least one, never an empty list", async () => {
    expect(await constraintDef("faq_item_versions_merge_archive_item_ids_check")).toMatch(
      /merge_archive_item_ids IS NULL.*cardinality\(merge_archive_item_ids\) >= 1/s,
    );

    const org = await newOrganization();
    const item = await newItem(org);
    const version = await newVersion(item, org);
    const set = (ids: string[] | null) =>
      pool.query(`UPDATE faq_item_versions SET merge_archive_item_ids = $2::uuid[] WHERE id = $1`, [
        version,
        ids,
      ]);

    await set(await newIds(1));
    await set(await newIds(5));
    await set(null);
    await expect(set([])).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_item_versions_merge_archive_item_ids_check",
    });
  });

  // ----- faq_ai_requests -----

  it("the kind of a request is one of seven: the two of the auditor were added", async () => {
    expect(await constraintDef("faq_ai_requests_kind_check")).toMatch(
      /kind.*'suggest_answer'.*'validate'.*'triage'.*'generate_questions'.*'evaluation'.*'audit'.*'audit_chat'/s,
    );
    const org = await newOrganization();
    for (const kind of [
      "suggest_answer",
      "validate",
      "triage",
      "generate_questions",
      "evaluation",
      "audit",
      "audit_chat",
    ]) {
      await newAiRequest(org, kind);
    }
    // The name of the row is not the name on the queue.
    for (const kind of ["ai.audit", "ai.audit_chat", "auditor", "chat", ""]) {
      await expect(newAiRequest(org, kind), kind).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "faq_ai_requests_kind_check",
      });
    }
    // Nothing else of the table changed: the same nineteen columns.
    expect(Object.keys(await columnsOf("faq_ai_requests"))).toHaveLength(19);
  });

  // ----- On a database that already holds rows -----

  it("applies on a database that already holds items, versions, requests and a round", async () => {
    await pool.query(`CREATE DATABASE ${AUDITOR_DB}`);
    const auditorPool = new pg.Pool({ connectionString: databaseUrl(AUDITOR_DB), max: 2 });
    const before = migrationsBefore(AUDITOR_TAG);
    try {
      const db = drizzle(auditorPool);
      await migrate(db, { migrationsFolder: before });

      const ids = (
        await auditorPool.query<
          Record<"org" | "item" | "published" | "pending" | "suggest" | "round", string>
        >(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS item,
                  uuid_generate_v7() AS published, uuid_generate_v7() AS pending,
                  uuid_generate_v7() AS suggest, uuid_generate_v7() AS round`,
        )
      ).rows[0]!;
      await auditorPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org FAQ','Org FAQ','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await auditorPool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type, revision)
         VALUES ($1, $2, 'form', 'system', 3)`,
        [ids.item, ids.org],
      );
      await auditorPool.query(
        `INSERT INTO faq_item_versions
           (id, item_id, organization_id, number, state, question, question_key, answer,
            created_by_type)
         VALUES ($1, $2, $3, 1, 'published', 'What are your opening hours?',
                 'what are your opening hours?', 'From 9 to 18.', 'system')`,
        [ids.published, ids.item, ids.org],
      );
      // What the code before this migration leaves: requests of the kinds it
      // knew, a round, and a pending version that round evaluated.
      await auditorPool.query(
        `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
         VALUES ($1, $2, 'suggest_answer', 'user', now() + interval '2 minutes')`,
        [ids.suggest, ids.org],
      );
      await auditorPool.query(
        `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
         VALUES ($1, $2, 'evaluation', 'system', now() + interval '30 minutes')`,
        [ids.round, ids.org],
      );
      await auditorPool.query(
        `INSERT INTO faq_evaluation_runs
           (id, organization_id, mode, "trigger", content_version, question_count)
         VALUES ($1, $2, 'review', 'submit', 1, 0)`,
        [ids.round, ids.org],
      );
      await auditorPool.query(
        `INSERT INTO faq_item_versions
           (id, item_id, organization_id, number, state, question, question_key, answer,
            created_by_type, evaluation_run_id)
         VALUES ($1, $2, $3, 2, 'in_review', 'What are your opening hours?',
                 'what are your opening hours?', 'From 9 to 19.', 'system', $4)`,
        [ids.pending, ids.item, ids.org, ids.round],
      );
      // Before the migration the two kinds of the auditor are refused.
      for (const kind of ["audit", "audit_chat"]) {
        await expect(
          auditorPool.query(
            `INSERT INTO faq_ai_requests
               (id, organization_id, kind, requested_by_type, deadline_at)
             VALUES (uuid_generate_v7(), $1, $2, 'user', now())`,
            [ids.org, kind],
          ),
          kind,
        ).rejects.toMatchObject({
          code: CHECK_VIOLATION,
          constraint: "faq_ai_requests_kind_check",
        });
      }

      await migrate(db, { migrationsFolder: "./db/migrations" });

      // Every existing version has the two new columns null, and keeps the rest.
      const versions = await auditorPool.query(
        `SELECT number, state, evaluation_run_id, evaluation_skip, audit_finding_id,
                merge_archive_item_ids
           FROM faq_item_versions WHERE item_id = $1 ORDER BY number`,
        [ids.item],
      );
      expect(versions.rows).toEqual([
        {
          number: 1,
          state: "published",
          evaluation_run_id: null,
          evaluation_skip: null,
          audit_finding_id: null,
          merge_archive_item_ids: null,
        },
        {
          number: 2,
          state: "in_review",
          evaluation_run_id: ids.round,
          evaluation_skip: null,
          audit_finding_id: null,
          merge_archive_item_ids: null,
        },
      ]);

      // The requests and the round are as they were.
      const requests = await auditorPool.query(
        `SELECT kind, state FROM faq_ai_requests WHERE organization_id = $1 ORDER BY kind`,
        [ids.org],
      );
      expect(requests.rows).toEqual([
        { kind: "evaluation", state: "queued" },
        { kind: "suggest_answer", state: "queued" },
      ]);
      const rounds = await auditorPool.query(
        `SELECT mode, "trigger" FROM faq_evaluation_runs WHERE id = $1`,
        [ids.round],
      );
      expect(rounds.rows).toEqual([{ mode: "review", trigger: "submit" }]);

      // The kind check was replaced, not lost: the new kinds are in, and an
      // unknown one is still refused.
      const report = await auditorPool.query<{ id: string }>(
        `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
         VALUES (uuid_generate_v7(), $1, 'audit', 'user', now() + interval '15 minutes')
         RETURNING id`,
        [ids.org],
      );
      const turn = await auditorPool.query<{ id: string }>(
        `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
         VALUES (uuid_generate_v7(), $1, 'audit_chat', 'user', now() + interval '2 minutes')
         RETURNING id`,
        [ids.org],
      );
      await expect(
        auditorPool.query(
          `INSERT INTO faq_ai_requests (id, organization_id, kind, requested_by_type, deadline_at)
           VALUES (uuid_generate_v7(), $1, 'summarize', 'system', now())`,
          [ids.org],
        ),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "faq_ai_requests_kind_check" });

      // The new tables are there and empty, and take a report, a finding of
      // it and a turn of the conversation of the organization.
      for (const table of ["faq_audit_runs", "faq_audit_findings", "faq_audit_messages"]) {
        const count = await auditorPool.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(count.rows, table).toEqual([{ n: 0 }]);
      }
      await auditorPool.query(
        `INSERT INTO faq_audit_runs
           (id, organization_id, published_count, in_review_count, in_review_left_out)
         VALUES ($1, $2, 1, 1, 0)`,
        [report.rows[0]!.id, ids.org],
      );
      const finding = await auditorPool.query<{ id: string }>(
        `INSERT INTO faq_audit_findings
           (id, organization_id, origin, run_id, "type", severity, explanation, item_ids,
            version_ids, items_key, fix_kind, fix_item_id, fix_question, fix_answer)
         VALUES (uuid_generate_v7(), $1, 'report', $2, 'contradiction', 'high',
                 'The two items give different closing hours.',
                 ARRAY[$3::uuid, uuid_generate_v7()], ARRAY[$4::uuid, uuid_generate_v7()],
                 'a key', 'rewrite', $3::uuid, 'What are your opening hours?', 'From 9 to 19.')
         RETURNING id`,
        [ids.org, report.rows[0]!.id, ids.item, ids.published],
      );
      await auditorPool.query(
        `INSERT INTO faq_audit_messages
           (id, organization_id, "role", "text", request_id, author_type)
         VALUES (uuid_generate_v7(), $1, 'user', 'Do these two items say the same thing?', $2,
                 'user')`,
        [ids.org, turn.rows[0]!.id],
      );
      await auditorPool.query(
        `INSERT INTO faq_audit_messages
           (id, organization_id, "role", "text", request_id, finding_id)
         VALUES (uuid_generate_v7(), $1, 'assistant', 'No: they give different closing hours.',
                 $2, $3)`,
        [ids.org, turn.rows[0]!.id, finding.rows[0]!.id],
      );
      // And a version takes the finding it was created from, and the items
      // its publication archives.
      await auditorPool.query(
        `UPDATE faq_item_versions
            SET audit_finding_id = $2, merge_archive_item_ids = ARRAY[uuid_generate_v7()]
          WHERE id = $1`,
        [ids.pending, finding.rows[0]!.id],
      );
    } finally {
      rmSync(before, { recursive: true, force: true });
      await auditorPool.end();
    }
  });
});

describe("0035 FAQ starter sets: the sets of the platform, their items and their log", () => {
  const STARTER_TAG = "0035_faq_starter_sets";
  const STARTER_DB = "bevox_faq_starter_sets_test";
  const CHECK_VIOLATION = "23514";
  const NOT_NULL_VIOLATION = "23502";
  const FOREIGN_KEY_VIOLATION = "23503";
  const UNIQUE_VIOLATION = "23505";
  const TIMESTAMP = "timestamp with time zone";
  const STAFF = "01890a5d-ac96-774b-bcce-b302099a0000";

  type Column = { type: string; nullable: boolean; fallback: string | null };
  const nullable = (type: string): Column => ({ type, nullable: true, fallback: null });
  const required = (type: string, fallback: string | null = null): Column => ({
    type,
    nullable: false,
    fallback,
  });

  async function columnsOf(table: string): Promise<Record<string, Column>> {
    const { rows } = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = $1`,
      [table],
    );
    return Object.fromEntries(
      rows.map((r) => [
        r.column_name,
        { type: r.data_type, nullable: r.is_nullable === "YES", fallback: r.column_default },
      ]),
    );
  }

  async function foreignKeysOf(table: string) {
    const { rows } = await pool.query<{ column: string; target: string; on_delete: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target, rc.delete_rule AS on_delete
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
      [table],
    );
    return rows;
  }

  async function indexDef(name: string) {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = $1`,
      [name],
    );
    expect(rows, `index ${name}`).toHaveLength(1);
    return rows[0]!;
  }

  async function indexNamesOf(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = $1`,
      [table],
    );
    return rows.map((r) => r.indexname).sort();
  }

  async function checksOf(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ conname: string }>(
      `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = $1 AND c.contype = 'c'`,
      [table],
    );
    return rows.map((r) => r.conname).sort();
  }

  interface SetFields {
    name?: string | null;
    niche?: string | null;
    language?: string | null;
    description?: string | null;
    revision?: number | null;
    createdBy?: string | null;
  }

  /** A set of an invented bakery; a field set to null is left null on purpose. */
  async function newSet(fields: SetFields = {}): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO faq_starter_sets
         (id, name, niche, language, description, revision, created_by_staff_id,
          updated_by_staff_id)
       VALUES (uuid_generate_v7(), $1, $2, $3, COALESCE($4, ''), COALESCE($5, 1), $6, $7)
       RETURNING id`,
      [
        fields.name === undefined ? "Bakery basics" : fields.name,
        fields.niche === undefined ? "bakery" : fields.niche,
        fields.language === undefined ? "pt-BR" : fields.language,
        fields.description ?? null,
        fields.revision ?? null,
        fields.createdBy === undefined ? STAFF : fields.createdBy,
        STAFF,
      ],
    );
    return rows[0]!.id;
  }

  interface ItemFields {
    position?: number | null;
    question?: string | null;
    questionKey?: string | null;
    answer?: string | null;
    category?: string | null;
    keywords?: string[];
  }

  async function newSetItem(setId: string, fields: ItemFields = {}): Promise<void> {
    const question = fields.question === undefined ? "Do you open on Sundays?" : fields.question;
    await pool.query(
      `INSERT INTO faq_starter_set_items
         (id, set_id, position, question, question_key, answer, category, keywords)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5, $6, COALESCE($7, '{}'::text[]))`,
      [
        setId,
        fields.position === undefined ? 1 : fields.position,
        question,
        fields.questionKey === undefined ? (question?.toLowerCase() ?? null) : fields.questionKey,
        fields.answer ?? null,
        fields.category ?? null,
        fields.keywords ?? null,
      ],
    );
  }

  async function newChange(
    setId: string,
    action: string,
    before: unknown,
    after: unknown = { name: "Bakery basics", items: [] },
  ): Promise<void> {
    await pool.query(
      `INSERT INTO faq_starter_set_changes
         (id, set_id, action, actor_staff_id, reason, before_json, after_json)
       VALUES (uuid_generate_v7(), $1, $2, $3, 'A reason', $4::jsonb, $5::jsonb)`,
      [
        setId,
        action,
        STAFF,
        before === null ? null : JSON.stringify(before),
        after === null ? null : JSON.stringify(after),
      ],
    );
  }

  it("creates the three tables", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'faq_starter_set%'
        ORDER BY table_name`,
    );
    expect(rows.map((r) => r.table_name)).toEqual([
      "faq_starter_set_changes",
      "faq_starter_set_items",
      "faq_starter_sets",
    ]);
  });

  // ----- faq_starter_sets -----

  it("faq_starter_sets has its columns, offered and empty by default, and no organization", async () => {
    expect(await columnsOf("faq_starter_sets")).toEqual({
      id: required("uuid"),
      name: required("text"),
      niche: required("text"),
      language: required("text"),
      description: required("text", "''::text"),
      active: required("boolean", "true"),
      revision: required("integer", "1"),
      created_by_staff_id: required("text"),
      updated_by_staff_id: required("text"),
      created_at: required(TIMESTAMP, "now()"),
      updated_at: required(TIMESTAMP, "now()"),
    });
    expect(await foreignKeysOf("faq_starter_sets")).toEqual([]);
  });

  it("a new set is offered, at revision 1, with an empty description", async () => {
    const id = await newSet();
    const { rows } = await pool.query(
      `SELECT active, revision, description FROM faq_starter_sets WHERE id = $1`,
      [id],
    );
    expect(rows).toEqual([{ active: true, revision: 1, description: "" }]);
  });

  it("a set needs its name, niche, language and who created it", async () => {
    for (const fields of [
      { name: null },
      { niche: null },
      { language: null },
      { createdBy: null },
    ] as SetFields[]) {
      await expect(newSet(fields), JSON.stringify(fields)).rejects.toMatchObject({
        code: NOT_NULL_VIOLATION,
      });
    }
  });

  it("the name and the niche have 1 to 120 characters, the description at most 1000, the revision at least 1", async () => {
    expect(await checksOf("faq_starter_sets")).toEqual([
      "faq_starter_sets_description_check",
      "faq_starter_sets_name_check",
      "faq_starter_sets_niche_check",
      "faq_starter_sets_revision_check",
    ]);
    const broken: Array<[SetFields, string]> = [
      [{ name: "" }, "faq_starter_sets_name_check"],
      [{ name: "n".repeat(121) }, "faq_starter_sets_name_check"],
      [{ niche: "" }, "faq_starter_sets_niche_check"],
      [{ niche: "b".repeat(121) }, "faq_starter_sets_niche_check"],
      [{ description: "d".repeat(1001) }, "faq_starter_sets_description_check"],
      [{ revision: 0 }, "faq_starter_sets_revision_check"],
    ];
    for (const [fields, constraint] of broken) {
      await expect(newSet(fields), JSON.stringify(fields).slice(0, 60)).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint,
      });
    }
    await newSet({ name: "n".repeat(120), niche: "b".repeat(120), description: "d".repeat(1000) });
  });

  it("faq_starter_sets has the index of the list: active, then name", async () => {
    const list = await indexDef("faq_starter_sets_active_name_idx");
    expect(list.indisunique).toBe(false);
    expect(list.indexdef).toMatch(/\(active, name\)/);
    expect(await indexNamesOf("faq_starter_sets")).toEqual([
      "faq_starter_sets_active_name_idx",
      "faq_starter_sets_pkey",
    ]);
  });

  // ----- faq_starter_set_items -----

  it("faq_starter_set_items has its columns", async () => {
    expect(await columnsOf("faq_starter_set_items")).toEqual({
      id: required("uuid"),
      set_id: required("uuid"),
      position: required("integer"),
      question: required("text"),
      question_key: required("text"),
      answer: nullable("text"),
      category: nullable("text"),
      keywords: required("ARRAY", "'{}'::text[]"),
      sensitive: required("boolean", "false"),
    });
  });

  it("an item belongs to its set and goes with it", async () => {
    expect(await foreignKeysOf("faq_starter_set_items")).toEqual([
      { column: "set_id", target: "faq_starter_sets", on_delete: "CASCADE" },
    ]);
    await expect(newSetItem("01890a5d-ac96-774b-bcce-b302099a0fff")).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    const set = await newSet();
    await newSetItem(set, { position: 1, question: "Do you open on Sundays?" });
    await newSetItem(set, { position: 2, question: "Do you sell croissants?" });
    await pool.query(`DELETE FROM faq_starter_sets WHERE id = $1`, [set]);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM faq_starter_set_items WHERE set_id = $1`,
      [set],
    );
    expect(rows[0].n).toBe(0);
  });

  it("an item needs its position, question and normalized question", async () => {
    const set = await newSet();
    for (const fields of [
      { position: null },
      { question: null, questionKey: "do you deliver?" },
      { question: "Do you deliver?", questionKey: null },
    ] as ItemFields[]) {
      await expect(newSetItem(set, fields), JSON.stringify(fields)).rejects.toMatchObject({
        code: NOT_NULL_VIOLATION,
      });
    }
  });

  it("the limits of an item are a version's: position from 1, question, answer, category and keywords", async () => {
    expect(await checksOf("faq_starter_set_items")).toEqual([
      "faq_starter_set_items_answer_check",
      "faq_starter_set_items_category_check",
      "faq_starter_set_items_keywords_check",
      "faq_starter_set_items_position_check",
      "faq_starter_set_items_question_check",
    ]);
    const set = await newSet();
    const broken: Array<[ItemFields, string]> = [
      [{ position: 0 }, "faq_starter_set_items_position_check"],
      [{ question: "", questionKey: "x" }, "faq_starter_set_items_question_check"],
      [{ question: "q".repeat(501) }, "faq_starter_set_items_question_check"],
      [{ answer: "" }, "faq_starter_set_items_answer_check"],
      [{ answer: "a".repeat(4001) }, "faq_starter_set_items_answer_check"],
      [{ category: "" }, "faq_starter_set_items_category_check"],
      [{ category: "c".repeat(81) }, "faq_starter_set_items_category_check"],
      [
        { keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) },
        "faq_starter_set_items_keywords_check",
      ],
    ];
    for (const [fields, constraint] of broken) {
      await expect(newSetItem(set, fields), constraint).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint,
      });
    }
    await newSetItem(set, {
      question: "q".repeat(500),
      answer: "a".repeat(4000),
      category: "c".repeat(80),
      keywords: Array.from({ length: 20 }, (_, i) => `k${i}`),
    });
  });

  it("a position and a normalized question appear once in a set, and again in another set", async () => {
    const position = await indexDef("faq_starter_set_items_set_position_uniq");
    expect(position.indisunique).toBe(true);
    expect(position.indexdef).toMatch(/\(set_id, "?position"?\)/);
    const key = await indexDef("faq_starter_set_items_set_question_key_uniq");
    expect(key.indisunique).toBe(true);
    expect(key.indexdef).toMatch(/\(set_id, question_key\)/);
    expect(await indexNamesOf("faq_starter_set_items")).toEqual([
      "faq_starter_set_items_pkey",
      "faq_starter_set_items_set_position_uniq",
      "faq_starter_set_items_set_question_key_uniq",
    ]);

    const set = await newSet();
    await newSetItem(set, { position: 1, question: "Do you open on Sundays?" });
    await expect(
      newSetItem(set, { position: 1, question: "Do you sell croissants?" }),
    ).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "faq_starter_set_items_set_position_uniq",
    });
    await expect(
      newSetItem(set, {
        position: 2,
        question: "DO YOU OPEN ON SUNDAYS?",
        questionKey: "do you open on sundays?",
      }),
    ).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "faq_starter_set_items_set_question_key_uniq",
    });
    const other = await newSet({ name: "Another bakery set" });
    await newSetItem(other, { position: 1, question: "Do you open on Sundays?" });
  });

  // ----- faq_starter_set_changes -----

  it("faq_starter_set_changes has its columns", async () => {
    expect(await columnsOf("faq_starter_set_changes")).toEqual({
      id: required("uuid"),
      set_id: required("uuid"),
      action: required("text"),
      actor_staff_id: required("text"),
      reason: required("text"),
      before_json: nullable("jsonb"),
      after_json: required("jsonb"),
      created_at: required(TIMESTAMP, "now()"),
    });
  });

  it("a change belongs to its set, which cannot be deleted while it has a log", async () => {
    expect(await foreignKeysOf("faq_starter_set_changes")).toEqual([
      { column: "set_id", target: "faq_starter_sets", on_delete: "NO ACTION" },
    ]);
    await expect(
      newChange("01890a5d-ac96-774b-bcce-b302099a0fff", "created", null),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
    const set = await newSet();
    await newChange(set, "created", null);
    await expect(
      pool.query(`DELETE FROM faq_starter_sets WHERE id = $1`, [set]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
  });

  it("the action is created or updated; a creation has nothing before, an edit has what was there", async () => {
    expect(await checksOf("faq_starter_set_changes")).toEqual([
      "faq_starter_set_changes_action_check",
      "faq_starter_set_changes_before_check",
    ]);
    const set = await newSet();
    await newChange(set, "created", null);
    await newChange(set, "updated", { name: "Bakery basics", items: [] });
    await expect(newChange(set, "deleted", { name: "x" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_starter_set_changes_action_check",
    });
    await expect(newChange(set, "created", { name: "x" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_starter_set_changes_before_check",
    });
    await expect(newChange(set, "updated", null)).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "faq_starter_set_changes_before_check",
    });
    await expect(newChange(set, "created", null, null)).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
  });

  it("faq_starter_set_changes has the index of a set's log, by time", async () => {
    const log = await indexDef("faq_starter_set_changes_set_created_idx");
    expect(log.indisunique).toBe(false);
    expect(log.indexdef).toMatch(/\(set_id, created_at\)/);
    expect(await indexNamesOf("faq_starter_set_changes")).toEqual([
      "faq_starter_set_changes_pkey",
      "faq_starter_set_changes_set_created_idx",
    ]);
  });

  it("applies on a database that already holds an organization's FAQ", async () => {
    await pool.query(`CREATE DATABASE ${STARTER_DB}`);
    const starterPool = new pg.Pool({ connectionString: databaseUrl(STARTER_DB), max: 2 });
    const before = migrationsBefore(STARTER_TAG);
    try {
      await migrate(drizzle(starterPool), { migrationsFolder: before });
      const ids = (
        await starterPool.query<Record<"org" | "item", string>>(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS item`,
        )
      ).rows[0]!;
      await starterPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Bakery','Org Bakery','bakery','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await starterPool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type)
         VALUES ($1, $2, 'preset', 'system')`,
        [ids.item, ids.org],
      );

      await migrate(drizzle(starterPool), { migrationsFolder: "./db/migrations" });

      const { rows: items } = await starterPool.query(
        `SELECT source FROM faq_items WHERE id = $1`,
        [ids.item],
      );
      expect(items).toEqual([{ source: "preset" }]);
      const set = await starterPool.query<{ id: string }>(
        `INSERT INTO faq_starter_sets (id, name, niche, language, created_by_staff_id,
                                       updated_by_staff_id)
         VALUES (uuid_generate_v7(), 'Bakery basics', 'bakery', 'pt-BR', $1, $1)
         RETURNING id`,
        [STAFF],
      );
      await starterPool.query(
        `INSERT INTO faq_starter_set_items (id, set_id, position, question, question_key)
         VALUES (uuid_generate_v7(), $1, 1, 'Do you open on Sundays?', 'do you open on sundays?')`,
        [set.rows[0]!.id],
      );
      await starterPool.query(
        `INSERT INTO faq_starter_set_changes (id, set_id, action, actor_staff_id, reason, after_json)
         VALUES (uuid_generate_v7(), $1, 'created', $2, 'First set', '{"items": []}'::jsonb)`,
        [set.rows[0]!.id, STAFF],
      );
    } finally {
      rmSync(before, { recursive: true, force: true });
      await starterPool.end();
    }
  });
});

describe("0036 team: people, access profiles and memberships", () => {
  const TEAM_TAG = "0036_team_people_memberships";
  const TEAM_DB = "bevox_team_people_memberships_test";
  const CHECK_VIOLATION = "23514";
  const NOT_NULL_VIOLATION = "23502";
  const FOREIGN_KEY_VIOLATION = "23503";
  const UNIQUE_VIOLATION = "23505";
  const INVALID_TEXT = "22P02";
  const TIMESTAMP = "timestamp with time zone";
  const UNKNOWN = "01890a5d-ac96-774b-bcce-b302099a0fff";

  type Column = { type: string; nullable: boolean; fallback: string | null };
  const nullable = (type: string): Column => ({ type, nullable: true, fallback: null });
  const required = (type: string, fallback: string | null = null): Column => ({
    type,
    nullable: false,
    fallback,
  });

  /** The columns of a table; an enum column shows the name of its type. */
  async function columnsOf(table: string): Promise<Record<string, Column>> {
    const { rows } = await pool.query<{
      column_name: string;
      type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name,
              CASE WHEN data_type = 'USER-DEFINED' THEN udt_name ELSE data_type END AS type,
              is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = $1`,
      [table],
    );
    return Object.fromEntries(
      rows.map((r) => [
        r.column_name,
        { type: r.type, nullable: r.is_nullable === "YES", fallback: r.column_default },
      ]),
    );
  }

  async function foreignKeysOf(table: string) {
    const { rows } = await pool.query<{ column: string; target: string; on_delete: string }>(
      `SELECT kcu.column_name AS column, ccu.table_name AS target, rc.delete_rule AS on_delete
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
        WHERE tc.table_name = $1 AND tc.constraint_type = 'FOREIGN KEY'
        ORDER BY kcu.column_name`,
      [table],
    );
    return rows;
  }

  async function indexDef(name: string) {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = $1`,
      [name],
    );
    expect(rows, `index ${name}`).toHaveLength(1);
    return rows[0]!;
  }

  async function indexNamesOf(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = $1`,
      [table],
    );
    return rows.map((r) => r.indexname).sort();
  }

  async function checksOf(table: string): Promise<string[]> {
    const { rows } = await pool.query<{ conname: string }>(
      `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = $1 AND c.contype = 'c'`,
      [table],
    );
    return rows.map((r) => r.conname).sort();
  }

  let sequence = 0;
  /** A value no other row of this block has. */
  function unique(prefix: string): string {
    sequence += 1;
    return `${prefix}-${sequence}-${Math.random().toString(36).slice(2, 8)}`;
  }

  async function newOrganization(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES (uuid_generate_v7(),'Org Team','Org Team','clinic','America/Sao_Paulo','BRL','pt-BR')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  async function newPartner(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO partners (id, public_id, name)
       VALUES (uuid_generate_v7(), 'ptn_' || substr(md5(random()::text), 1, 20), 'Test Partner')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  interface PersonFields {
    name?: string | null;
    email?: string | null;
    phone?: string | null;
    clerkUserId?: string | null;
  }

  /** An invented person; a field set to null is left null on purpose. */
  async function newPerson(fields: PersonFields = {}): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO people (id, name, email, phone, clerk_user_id)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4)
       RETURNING id`,
      [
        fields.name === undefined ? "Ana Example" : fields.name,
        fields.email ?? null,
        fields.phone ?? null,
        fields.clerkUserId ?? null,
      ],
    );
    return rows[0]!.id;
  }

  interface ProfileFields {
    organizationId?: string | null;
    key?: string | null;
    name?: string | null;
    role?: string | null;
    modules?: unknown;
    revision?: number | null;
  }

  /**
   * An access profile: by default one of the platform, with a key of its
   * own. A field set to null is left null on purpose.
   */
  async function newProfile(fields: ProfileFields = {}): Promise<string> {
    const organizationId = fields.organizationId ?? null;
    const key =
      fields.key !== undefined ? fields.key : organizationId === null ? unique("profile") : null;
    const modules = fields.modules === undefined ? [] : fields.modules;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO access_profiles (id, organization_id, key, name, role, modules, revision)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4::user_role, $5::jsonb, COALESCE($6, 1))
       RETURNING id`,
      [
        organizationId,
        key,
        fields.name === undefined ? "Front desk" : fields.name,
        fields.role === undefined ? "operator" : fields.role,
        modules === null ? null : JSON.stringify(modules),
        fields.revision ?? null,
      ],
    );
    return rows[0]!.id;
  }

  interface MembershipFields {
    id?: string | null;
    personId?: string;
    organizationId?: string;
    profileId?: string;
    adjustments?: unknown;
    role?: string | null;
    businessFunction?: string | null;
    status?: string;
    statusChangedByType?: string | null;
    revision?: number | null;
  }

  /**
   * A membership, with a new person, organization and platform profile
   * unless given. The id is given by the caller: the table generates none.
   */
  async function newMembership(fields: MembershipFields = {}): Promise<{
    id: string;
    personId: string;
    organizationId: string;
    profileId: string;
  }> {
    const personId = fields.personId ?? (await newPerson());
    const organizationId = fields.organizationId ?? (await newOrganization());
    const profileId = fields.profileId ?? (await newProfile());
    const columns = ["id", "person_id", "organization_id", "profile_id", "role"];
    const values: unknown[] = [
      fields.id === undefined
        ? (await pool.query<{ id: string }>(`SELECT uuid_generate_v7() AS id`)).rows[0]!.id
        : fields.id,
      personId,
      organizationId,
      profileId,
      fields.role === undefined ? "operator" : fields.role,
    ];
    if (fields.adjustments !== undefined) {
      columns.push("adjustments");
      // null is a SQL null, not the JSON value null.
      values.push(fields.adjustments === null ? null : JSON.stringify(fields.adjustments));
    }
    if (fields.businessFunction !== undefined) {
      columns.push("business_function");
      values.push(fields.businessFunction);
    }
    if (fields.status !== undefined) {
      columns.push("status");
      values.push(fields.status);
    }
    if (fields.statusChangedByType !== undefined) {
      columns.push("status_changed_by_type");
      values.push(fields.statusChangedByType);
    }
    if (fields.revision !== undefined) {
      columns.push("revision");
      values.push(fields.revision);
    }
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO memberships (${columns.join(", ")})
       VALUES (${values.map((_, i) => `$${i + 1}`).join(", ")})
       RETURNING id`,
      values,
    );
    return { id: rows[0]!.id, personId, organizationId, profileId };
  }

  it("creates the three tables", async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('people', 'access_profiles', 'memberships')
        ORDER BY table_name`,
    );
    expect(rows.map((r) => r.table_name)).toEqual(["access_profiles", "memberships", "people"]);
  });

  // ----- people -----

  it("people has its columns, and no organization", async () => {
    expect(await columnsOf("people")).toEqual({
      id: required("uuid"),
      name: required("text"),
      email: nullable("text"),
      phone: nullable("text"),
      clerk_user_id: nullable("text"),
      // 0043: the language the person chose, null until they choose.
      language: nullable("text"),
      // 0044: a deleted account, who asked, and the provider's confirmation.
      deleted_at: nullable(TIMESTAMP),
      deletion_origin: nullable("text"),
      provider_deleted_at: nullable(TIMESTAMP),
      created_at: required(TIMESTAMP, "now()"),
      updated_at: required(TIMESTAMP, "now()"),
    });
    expect(await foreignKeysOf("people")).toEqual([]);
  });

  it("a person needs a name of 1 to 200 characters", async () => {
    // 0044 added the check of who asked for a deletion.
    expect(await checksOf("people")).toEqual(["people_deletion_origin_check", "people_name_check"]);
    await expect(newPerson({ name: null })).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
    for (const name of ["", "n".repeat(201)]) {
      await expect(newPerson({ name }), `${name.length} characters`).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "people_name_check",
      });
    }
    await newPerson({ name: "n".repeat(200) });
    await newPerson({ name: "N" });
  });

  it("one person per e-mail on the platform, ignoring case; people without one are free", async () => {
    const email = `${unique("ana")}@example.com`;
    await newPerson({ email });
    await expect(newPerson({ email: email.toUpperCase() })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "people_email_uniq",
    });
    await expect(newPerson({ email })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "people_email_uniq",
    });
    await newPerson({ email: `other.${email}` });
    await newPerson({ email: null });
    await newPerson({ email: null });
  });

  it("one person per login; people without one are free", async () => {
    const login = unique("user_login");
    await newPerson({ clerkUserId: login });
    await expect(newPerson({ clerkUserId: login })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "people_clerk_user_id_uniq",
    });
    // Unlike the e-mail, the login's id is compared as it is.
    await newPerson({ clerkUserId: login.toUpperCase() });
    await newPerson({ clerkUserId: null });
    await newPerson({ clerkUserId: null });
  });

  it("people has the two partial unique indexes, the e-mail on lower(email)", async () => {
    const email = await indexDef("people_email_uniq");
    expect(email.indisunique).toBe(true);
    expect(email.indexdef).toMatch(/\(lower\(email\)\) WHERE \(email IS NOT NULL\)/);
    const login = await indexDef("people_clerk_user_id_uniq");
    expect(login.indisunique).toBe(true);
    expect(login.indexdef).toMatch(/\(clerk_user_id\) WHERE \(clerk_user_id IS NOT NULL\)/);
    // 0044 added the index of the deleted accounts.
    expect(await indexNamesOf("people")).toEqual([
      "people_clerk_user_id_uniq",
      "people_deleted_idx",
      "people_email_uniq",
      "people_pkey",
    ]);
  });

  // ----- access_profiles -----

  it("access_profiles has its columns, at revision 1 by default", async () => {
    expect(await columnsOf("access_profiles")).toEqual({
      id: required("uuid"),
      organization_id: nullable("uuid"),
      key: nullable("text"),
      name: required("text"),
      role: required("user_role"),
      modules: required("jsonb"),
      revision: required("integer", "1"),
      created_at: required(TIMESTAMP, "now()"),
      updated_at: required(TIMESTAMP, "now()"),
    });
    const id = await newProfile({ modules: [{ module: "faq", hidden: ["faq.audit"] }] });
    const { rows } = await pool.query(
      `SELECT revision, modules, organization_id FROM access_profiles WHERE id = $1`,
      [id],
    );
    expect(rows).toEqual([
      { revision: 1, modules: [{ module: "faq", hidden: ["faq.audit"] }], organization_id: null },
    ]);
  });

  it("a profile belongs to its organization, which cannot be deleted while it has one", async () => {
    expect(await foreignKeysOf("access_profiles")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "RESTRICT" },
    ]);
    await expect(newProfile({ organizationId: UNKNOWN })).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    const org = await newOrganization();
    await newProfile({ organizationId: org });
    await expect(
      pool.query(`DELETE FROM organizations WHERE id = $1`, [org]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
  });

  it("a profile needs its name, role and modules", async () => {
    for (const fields of [{ name: null }, { role: null }, { modules: null }] as ProfileFields[]) {
      await expect(newProfile(fields), JSON.stringify(fields)).rejects.toMatchObject({
        code: NOT_NULL_VIOLATION,
      });
    }
    await expect(newProfile({ role: "member" })).rejects.toMatchObject({ code: INVALID_TEXT });
  });

  it("a platform profile has a key and an organization's has none; the limits of the key, name, modules and revision", async () => {
    expect(await checksOf("access_profiles")).toEqual([
      "access_profiles_key_check",
      "access_profiles_modules_check",
      "access_profiles_name_check",
      "access_profiles_revision_check",
      "access_profiles_scope_check",
    ]);
    const org = await newOrganization();
    const broken: Array<[ProfileFields, string]> = [
      [{ key: null }, "access_profiles_scope_check"],
      [{ organizationId: org, key: unique("org-key") }, "access_profiles_scope_check"],
      [{ key: "" }, "access_profiles_key_check"],
      [{ key: "k".repeat(81) }, "access_profiles_key_check"],
      [{ name: "" }, "access_profiles_name_check"],
      [{ name: "n".repeat(81) }, "access_profiles_name_check"],
      [{ modules: { faq: [] } }, "access_profiles_modules_check"],
      [{ modules: "faq" }, "access_profiles_modules_check"],
      [{ revision: 0 }, "access_profiles_revision_check"],
    ];
    for (const [fields, constraint] of broken) {
      await expect(newProfile(fields), JSON.stringify(fields).slice(0, 60)).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint,
      });
    }
    await newProfile({ key: unique("k").padEnd(80, "k"), name: "n".repeat(80) });
    await newProfile({ organizationId: org, name: "n".repeat(80) });
  });

  it("one platform profile per key", async () => {
    const key = unique("platform");
    await newProfile({ key, name: "Owner" });
    await expect(newProfile({ key, name: "Another owner" })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "access_profiles_key_uniq",
    });
    // Platform profiles may share a name: their key is what tells them apart.
    await newProfile({ name: "Owner" });
  });

  it("one profile per name in an organization, ignoring case; again in another organization", async () => {
    const org = await newOrganization();
    await newProfile({ organizationId: org, name: "Front desk" });
    await expect(newProfile({ organizationId: org, name: "FRONT DESK" })).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "access_profiles_org_name_uniq",
    });
    await newProfile({ organizationId: org, name: "Front desk, mornings" });
    await newProfile({ organizationId: await newOrganization(), name: "Front desk" });
    await newProfile({ name: "Front desk" });
  });

  it("access_profiles has the two partial unique indexes, the name on lower(name)", async () => {
    const key = await indexDef("access_profiles_key_uniq");
    expect(key.indisunique).toBe(true);
    expect(key.indexdef).toMatch(/\(key\) WHERE \(key IS NOT NULL\)/);
    const name = await indexDef("access_profiles_org_name_uniq");
    expect(name.indisunique).toBe(true);
    expect(name.indexdef).toMatch(
      /\(organization_id, lower\(name\)\) WHERE \(organization_id IS NOT NULL\)/,
    );
    expect(await indexNamesOf("access_profiles")).toEqual([
      "access_profiles_key_uniq",
      "access_profiles_org_name_uniq",
      "access_profiles_pkey",
    ]);
  });

  // ----- memberships -----

  it("memberships has its columns: no default id, empty adjustments, invited", async () => {
    expect(await columnsOf("memberships")).toEqual({
      id: required("uuid"),
      person_id: required("uuid"),
      organization_id: required("uuid"),
      profile_id: required("uuid"),
      adjustments: required("jsonb", "'{}'::jsonb"),
      role: required("user_role"),
      business_function: nullable("text"),
      status: required("user_status", "'invited'::user_status"),
      status_changed_at: nullable(TIMESTAMP),
      status_changed_by_type: nullable("text"),
      status_changed_by_id: nullable("uuid"),
      // Since 0041.
      revision: required("integer", "1"),
      created_at: required(TIMESTAMP, "now()"),
      updated_at: required(TIMESTAMP, "now()"),
    });
    const { id } = await newMembership();
    const { rows } = await pool.query(
      `SELECT adjustments, status, business_function, status_changed_at FROM memberships
        WHERE id = $1`,
      [id],
    );
    expect(rows).toEqual([
      { adjustments: {}, status: "invited", business_function: null, status_changed_at: null },
    ]);
  });

  it("a membership keeps the id it is given, and needs one", async () => {
    const { rows } = await pool.query<{ id: string }>(`SELECT uuid_generate_v7() AS id`);
    const given = rows[0]!.id;
    expect((await newMembership({ id: given })).id).toBe(given);
    await expect(newMembership({ id: null })).rejects.toMatchObject({ code: NOT_NULL_VIOLATION });
  });

  it("a membership needs its effective role, and a role and a status that exist", async () => {
    await expect(newMembership({ role: null })).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
    await expect(newMembership({ role: "member" })).rejects.toMatchObject({ code: INVALID_TEXT });
    await expect(newMembership({ status: "archived" })).rejects.toMatchObject({
      code: INVALID_TEXT,
    });
    for (const status of ["active", "invited", "disabled"]) {
      await newMembership({ status });
    }
  });

  it("the adjustments are an object, the business function 1 to 80 characters, the author type one of the FAQ's", async () => {
    expect(await checksOf("memberships")).toEqual([
      "memberships_adjustments_check",
      "memberships_business_function_check",
      // Since 0041.
      "memberships_revision_check",
      "memberships_status_changed_by_type_check",
    ]);
    const broken: Array<[MembershipFields, string]> = [
      [{ adjustments: [] }, "memberships_adjustments_check"],
      [{ adjustments: "admin" }, "memberships_adjustments_check"],
      [{ businessFunction: "" }, "memberships_business_function_check"],
      [{ businessFunction: "b".repeat(81) }, "memberships_business_function_check"],
      [{ statusChangedByType: "robot" }, "memberships_status_changed_by_type_check"],
    ];
    for (const [fields, constraint] of broken) {
      await expect(newMembership(fields), constraint).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint,
      });
    }
    await expect(newMembership({ adjustments: null })).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
    await newMembership({
      adjustments: { role: "admin", add_modules: ["faq"], hide: ["faq.audit"] },
      businessFunction: "b".repeat(80),
    });
    for (const type of ["user", "partner", "partner_person", "staff", "system"]) {
      await newMembership({ statusChangedByType: type });
    }
  });

  it("one membership per person and organization; the same person in another organization", async () => {
    const first = await newMembership();
    await expect(
      newMembership({ personId: first.personId, organizationId: first.organizationId }),
    ).rejects.toMatchObject({ code: UNIQUE_VIOLATION, constraint: "memberships_person_org_uniq" });
    await newMembership({ personId: first.personId });
    await newMembership({ organizationId: first.organizationId });
  });

  it("a membership points at its person, organization and profile", async () => {
    expect(await foreignKeysOf("memberships")).toEqual([
      { column: "organization_id", target: "organizations", on_delete: "CASCADE" },
      { column: "person_id", target: "people", on_delete: "RESTRICT" },
      { column: "profile_id", target: "access_profiles", on_delete: "RESTRICT" },
    ]);
    await expect(newMembership({ personId: UNKNOWN })).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    await expect(newMembership({ organizationId: UNKNOWN })).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    await expect(newMembership({ profileId: UNKNOWN })).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
  });

  it("a person or a profile with a membership cannot be deleted", async () => {
    const { personId, profileId } = await newMembership();
    await expect(pool.query(`DELETE FROM people WHERE id = $1`, [personId])).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    await expect(
      pool.query(`DELETE FROM access_profiles WHERE id = $1`, [profileId]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
  });

  it("an organization takes its memberships with it, and leaves the person and the profile", async () => {
    const { id, personId, organizationId, profileId } = await newMembership();
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [organizationId]);
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM memberships WHERE id = $1) AS memberships,
              (SELECT count(*)::int FROM people WHERE id = $2) AS people,
              (SELECT count(*)::int FROM access_profiles WHERE id = $3) AS profiles`,
      [id, personId, profileId],
    );
    expect(rows).toEqual([{ memberships: 0, people: 1, profiles: 1 }]);
  });

  it("memberships has the unique index of person and organization, and the indexes of status and profile", async () => {
    const personOrg = await indexDef("memberships_person_org_uniq");
    expect(personOrg.indisunique).toBe(true);
    expect(personOrg.indexdef).toMatch(/\(person_id, organization_id\)$/);
    const orgStatus = await indexDef("memberships_org_status_idx");
    expect(orgStatus.indisunique).toBe(false);
    expect(orgStatus.indexdef).toMatch(/\(organization_id, status\)/);
    const profile = await indexDef("memberships_profile_idx");
    expect(profile.indisunique).toBe(false);
    expect(profile.indexdef).toMatch(/\(profile_id\)/);
    expect(await indexNamesOf("memberships")).toEqual([
      "memberships_org_status_idx",
      "memberships_person_org_uniq",
      "memberships_pkey",
      "memberships_profile_idx",
    ]);
  });

  // ----- partner_people.membership_id and professionals.membership_id -----

  it("partner_people.membership_id (required since 0038) points at a membership and has its index", async () => {
    expect((await columnsOf("partner_people")).membership_id).toEqual(required("uuid"));
    expect(await foreignKeysOf("partner_people")).toEqual([
      { column: "membership_id", target: "memberships", on_delete: "RESTRICT" },
      { column: "organization_id", target: "organizations", on_delete: "CASCADE" },
      { column: "partner_id", target: "partners", on_delete: "NO ACTION" },
    ]);
    const idx = await indexDef("partner_people_membership_idx");
    expect(idx.indisunique).toBe(false);
    expect(idx.indexdef).toMatch(/\(membership_id\)/);
  });

  it("a membership with a partner's person cannot be deleted", async () => {
    const membership = await newMembership();
    const partner = await newPartner();
    const insertPerson = (membershipId: string | null, externalId: string) =>
      pool.query(
        `INSERT INTO partner_people (id, partner_id, organization_id, external_id, name, role,
                                     membership_id)
         VALUES (uuid_generate_v7(), $1, $2, $3, 'Ana Example', 'operator', $4)`,
        [partner, membership.organizationId, externalId, membershipId],
      );
    await expect(insertPerson(null, unique("ext"))).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
    await expect(insertPerson(UNKNOWN, unique("ext"))).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    await insertPerson(membership.id, unique("ext"));
    await expect(
      pool.query(`DELETE FROM memberships WHERE id = $1`, [membership.id]),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
  });

  it("professionals.membership_id is nullable (user_id is gone since 0038), and goes back to null with the membership", async () => {
    const columns = await columnsOf("professionals");
    expect(columns.membership_id).toEqual(nullable("uuid"));
    expect(columns.user_id).toBeUndefined();
    expect(await foreignKeysOf("professionals")).toEqual([
      { column: "membership_id", target: "memberships", on_delete: "SET NULL" },
      { column: "organization_id", target: "organizations", on_delete: "CASCADE" },
    ]);
    // The index of the membership FK is the partial unique index of 0041,
    // which replaced professionals_membership_idx.
    const idx = await indexDef("professionals_membership_uniq");
    expect(idx.indisunique).toBe(true);
    expect(idx.indexdef).toMatch(/\(membership_id\) WHERE \(membership_id IS NOT NULL\)$/);
    expect(await indexNamesOf("professionals")).toEqual([
      "professionals_membership_uniq",
      "professionals_pkey",
    ]);

    const membership = await newMembership();
    await expect(
      pool.query(
        `INSERT INTO professionals (id, organization_id, name, role_type, membership_id)
         VALUES (uuid_generate_v7(), $1, 'Bruno Example', 'provider', $2)`,
        [membership.organizationId, UNKNOWN],
      ),
    ).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION });
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO professionals (id, organization_id, name, role_type, membership_id)
       VALUES (uuid_generate_v7(), $1, 'Bruno Example', 'provider', $2)
       RETURNING id`,
      [membership.organizationId, membership.id],
    );
    await pool.query(`DELETE FROM memberships WHERE id = $1`, [membership.id]);
    const after = await pool.query(`SELECT membership_id FROM professionals WHERE id = $1`, [
      rows[0]!.id,
    ]);
    expect(after.rows).toEqual([{ membership_id: null }]);
  });

  // ----- 0041: memberships.revision and one professional per membership -----

  it("0041: a membership starts at revision 1, which is never null and never below 1", async () => {
    const { id } = await newMembership();
    const { rows } = await pool.query(`SELECT revision FROM memberships WHERE id = $1`, [id]);
    expect(rows).toEqual([{ revision: 1 }]);
    await newMembership({ revision: 7 });
    for (const revision of [0, -1]) {
      await expect(newMembership({ revision }), String(revision)).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "memberships_revision_check",
      });
    }
    await expect(newMembership({ revision: null })).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
    await expect(
      pool.query(`UPDATE memberships SET revision = 0 WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint: "memberships_revision_check" });
    await pool.query(`UPDATE memberships SET revision = revision + 1 WHERE id = $1`, [id]);
    const after = await pool.query(`SELECT revision FROM memberships WHERE id = $1`, [id]);
    expect(after.rows).toEqual([{ revision: 2 }]);
  });

  it("0041: a membership links at most one professional; professionals without one are free", async () => {
    const first = await newMembership();
    const second = await newMembership({ organizationId: first.organizationId });
    const insertProfessional = (membershipId: string | null) =>
      pool.query<{ id: string }>(
        `INSERT INTO professionals (id, organization_id, name, role_type, membership_id)
         VALUES (uuid_generate_v7(), $1, 'Bruno Example', 'provider', $2)
         RETURNING id`,
        [first.organizationId, membershipId],
      );

    // Two memberships, one professional each.
    const pro = (await insertProfessional(first.id)).rows[0]!.id;
    await insertProfessional(second.id);
    // Two professionals, one membership: refused, on insert and on update.
    await expect(insertProfessional(first.id)).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "professionals_membership_uniq",
    });
    const free = (await insertProfessional(null)).rows[0]!.id;
    await expect(
      pool.query(`UPDATE professionals SET membership_id = $1 WHERE id = $2`, [second.id, free]),
    ).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "professionals_membership_uniq",
    });
    // Many professionals without a membership.
    await insertProfessional(null);
    await insertProfessional(null);
    // Unlinked, the membership can be linked to another professional.
    await pool.query(`UPDATE professionals SET membership_id = NULL WHERE id = $1`, [pro]);
    await pool.query(`UPDATE professionals SET membership_id = $1 WHERE id = $2`, [first.id, free]);
  });

  it("applies on a database that already holds users, professionals and a partner's people", async () => {
    await pool.query(`CREATE DATABASE ${TEAM_DB}`);
    const teamPool = new pg.Pool({ connectionString: databaseUrl(TEAM_DB), max: 2 });
    const before = migrationsBefore(TEAM_TAG);
    // Up to 0036 only: 0037 moves the data, and its own block covers that.
    const through = migrationsBefore("0037_team_move_people");
    try {
      await migrate(drizzle(teamPool), { migrationsFolder: before });
      const ids = (
        await teamPool.query<Record<"org" | "owner" | "pro" | "partner" | "person", string>>(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS owner,
                  uuid_generate_v7() AS pro, uuid_generate_v7() AS partner,
                  uuid_generate_v7() AS person`,
        )
      ).rows[0]!;
      await teamPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Clinic','Org Clinic','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await teamPool.query(
        `INSERT INTO users (id, organization_id, name, email, role, clerk_user_id)
         VALUES ($1, $2, 'Ana Example', 'ana@example.com', 'owner', 'user_test_owner')`,
        [ids.owner, ids.org],
      );
      await teamPool.query(
        `INSERT INTO professionals (id, organization_id, name, role_type, user_id)
         VALUES ($1, $2, 'Ana Example', 'provider_operator', $3)`,
        [ids.pro, ids.org, ids.owner],
      );
      await teamPool.query(
        `INSERT INTO partners (id, public_id, name)
         VALUES ($1, 'ptn_' || substr(md5(random()::text), 1, 20), 'Test Partner')`,
        [ids.partner],
      );
      await teamPool.query(
        `INSERT INTO partner_people (id, partner_id, organization_id, external_id, name, role)
         VALUES ($1, $2, $3, 'ext-1', 'Bruno Example', 'operator')`,
        [ids.person, ids.partner, ids.org],
      );

      await migrate(drizzle(teamPool), { migrationsFolder: through });

      const { rows: pros } = await teamPool.query(
        `SELECT user_id, membership_id FROM professionals WHERE id = $1`,
        [ids.pro],
      );
      expect(pros).toEqual([{ user_id: ids.owner, membership_id: null }]);
      const { rows: people } = await teamPool.query(
        `SELECT role, membership_id FROM partner_people WHERE id = $1`,
        [ids.person],
      );
      expect(people).toEqual([{ role: "operator", membership_id: null }]);
      const { rows: users } = await teamPool.query(`SELECT role FROM users WHERE id = $1`, [
        ids.owner,
      ]);
      expect(users).toEqual([{ role: "owner" }]);

      // A membership brought from the user keeps the user's id.
      const person = await teamPool.query<{ id: string }>(
        `INSERT INTO people (id, name, email, clerk_user_id)
         VALUES (uuid_generate_v7(), 'Ana Example', 'ana@example.com', 'user_test_owner')
         RETURNING id`,
      );
      const profile = await teamPool.query<{ id: string }>(
        `INSERT INTO access_profiles (id, key, name, role, modules)
         VALUES (uuid_generate_v7(), 'owner', 'Owner', 'owner',
                 '[{"module": "faq", "hidden": []}]'::jsonb)
         RETURNING id`,
      );
      await teamPool.query(
        `INSERT INTO memberships (id, person_id, organization_id, profile_id, role, status)
         VALUES ($1, $2, $3, $4, 'owner', 'active')`,
        [ids.owner, person.rows[0]!.id, ids.org, profile.rows[0]!.id],
      );
      await teamPool.query(`UPDATE professionals SET membership_id = $1 WHERE id = $2`, [
        ids.owner,
        ids.pro,
      ]);
    } finally {
      rmSync(before, { recursive: true, force: true });
      rmSync(through, { recursive: true, force: true });
      await teamPool.end();
    }
  });
});

describe("0037 moves users and partner people into people and memberships", () => {
  const MOVE_TAG = "0037_team_move_people";
  const MOVE_DB = "bevox_team_move_people_test";
  const MOVE_SQL = "./db/migrations/0037_team_move_people.sql";

  const PROFILE_OF_ROLE: Record<string, string> = {
    owner: PLATFORM_PROFILES.find((p) => p.key === "owner")!.id,
    admin: PLATFORM_PROFILES.find((p) => p.key === "admin")!.id,
    operator: PLATFORM_PROFILES.find((p) => p.key === "reception")!.id,
    professional_viewer: PLATFORM_PROFILES.find((p) => p.key === "professional")!.id,
  };

  it("brings every user, partner's person and professional into the team, keeping the users' ids, and runs twice without a change", async () => {
    await pool.query(`CREATE DATABASE ${MOVE_DB}`);
    const movePool = new pg.Pool({ connectionString: databaseUrl(MOVE_DB), max: 2 });
    const before = migrationsBefore(MOVE_TAG);
    const through = migrationsBefore("0038_team_drop_professional_user");
    try {
      await migrate(drizzle(movePool), { migrationsFolder: before });
      const ids = (
        await movePool.query<
          Record<
            | "orgA"
            | "orgB"
            | "anaA"
            | "brunoA"
            | "carlaA"
            | "davi"
            | "anaB"
            | "partner"
            | "ppSame"
            | "ppOther"
            | "ppNone"
            | "ppNew"
            | "pro"
            | "proAlone"
            | "item"
            | "version"
            | "audit",
            string
          >
        >(
          `SELECT uuid_generate_v7() AS "orgA", uuid_generate_v7() AS "orgB",
                  uuid_generate_v7() AS "anaA", uuid_generate_v7() AS "brunoA",
                  uuid_generate_v7() AS "carlaA", uuid_generate_v7() AS "davi",
                  uuid_generate_v7() AS "anaB", uuid_generate_v7() AS "partner",
                  uuid_generate_v7() AS "ppSame", uuid_generate_v7() AS "ppOther",
                  uuid_generate_v7() AS "ppNone", uuid_generate_v7() AS "ppNew",
                  uuid_generate_v7() AS "pro", uuid_generate_v7() AS "proAlone",
                  uuid_generate_v7() AS "item", uuid_generate_v7() AS "version",
                  uuid_generate_v7() AS "audit"`,
        )
      ).rows[0]!;

      for (const org of [ids.orgA, ids.orgB]) {
        await movePool.query(
          `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
           VALUES ($1,'Org Move','Org Move','clinic','America/Sao_Paulo','BRL','pt-BR')`,
          [org],
        );
      }
      // One user of each role; with and without an e-mail (a blank one counts
      // as none); one disabled; the same e-mail, in another case, in the
      // second organization, created later.
      const users: Array<[string, string, string, string | null, string, string, string, string]> =
        [
          [
            ids.anaA,
            ids.orgA,
            "Ana Example",
            "ana@example.com",
            "owner",
            "active",
            "user_test_ana_a",
            "2026-01-01T10:00:00Z",
          ],
          [
            ids.brunoA,
            ids.orgA,
            "Bruno Example",
            null,
            "admin",
            "active",
            "user_test_bruno",
            "2026-01-02T10:00:00Z",
          ],
          [
            ids.carlaA,
            ids.orgA,
            "Carla Example",
            "carla@example.com",
            "operator",
            "disabled",
            "user_test_carla",
            "2026-01-03T10:00:00Z",
          ],
          [
            ids.davi,
            ids.orgA,
            "Davi Example",
            "   ",
            "professional_viewer",
            "invited",
            "user_test_davi",
            "2026-01-04T10:00:00Z",
          ],
          [
            ids.anaB,
            ids.orgB,
            "Ana B. Example",
            "ANA@example.com",
            "professional_viewer",
            "active",
            "user_test_ana_b",
            "2026-02-01T10:00:00Z",
          ],
        ];
      for (const [id, org, name, email, role, status, clerk, createdAt] of users) {
        await movePool.query(
          `INSERT INTO users (id, organization_id, name, email, role, status, clerk_user_id,
                              created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [id, org, name, email, role, status, clerk, createdAt],
        );
      }

      await movePool.query(
        `INSERT INTO partners (id, public_id, name)
         VALUES ($1, 'ptn_' || substr(md5(random()::text), 1, 20), 'Test Partner')`,
        [ids.partner],
      );
      // The same e-mail as a user of the same organization; the e-mail of a
      // user of another organization; no e-mail; an e-mail no user has.
      const partnerPeople: Array<[string, string, string, string, string | null, string]> = [
        [ids.ppSame, ids.orgA, "ext-same", "Carla P. Example", " Carla@Example.com", "admin"],
        [ids.ppOther, ids.orgB, "ext-other", "Carla Example", "carla@example.com", "operator"],
        [ids.ppNone, ids.orgA, "ext-none", "Eva Example", null, "professional_viewer"],
        [ids.ppNew, ids.orgB, "ext-new", "Fabio Example", "fabio@example.com", "admin"],
      ];
      for (const [id, org, externalId, name, email, role] of partnerPeople) {
        await movePool.query(
          `INSERT INTO partner_people (id, partner_id, organization_id, external_id, name, email,
                                       role, first_seen_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-03-01T10:00:00Z')`,
          [id, ids.partner, org, externalId, name, email, role],
        );
      }

      await movePool.query(
        `INSERT INTO professionals (id, organization_id, name, role_type, user_id)
         VALUES ($1, $2, 'Ana Example', 'provider_operator', $3),
                ($4, $2, 'Gil Example', 'provider', NULL)`,
        [ids.pro, ids.orgA, ids.anaA, ids.proAlone],
      );

      // Authorship already stored: a FAQ item and version by Bruno, an audit
      // event by Ana.
      await movePool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type, created_by_id)
         VALUES ($1, $2, 'form', 'user', $3)`,
        [ids.item, ids.orgA, ids.brunoA],
      );
      await movePool.query(
        `INSERT INTO faq_item_versions
           (id, item_id, organization_id, number, state, question, question_key, answer,
            created_by_type, created_by_id)
         VALUES ($1, $2, $3, 1, 'draft', 'What are your opening hours?',
                 'what are your opening hours?', 'From 9 to 18.', 'user', $4)`,
        [ids.version, ids.item, ids.orgA, ids.brunoA],
      );
      await movePool.query(
        `INSERT INTO audit_events (id, organization_id, entity_type, entity_id, action,
                                   actor_type, actor_id)
         VALUES ($1, $2, 'faq_item', $3, 'faq.item_created', 'user', $4)`,
        [ids.audit, ids.orgA, ids.item, ids.anaA],
      );

      // Through 0037 only: 0038 and 0039 drop what this block reads, and their
      // own block covers that.
      await migrate(drizzle(movePool), { migrationsFolder: through });

      // The four platform profiles, as the code names them, with only the
      // modules 0037 wrote: 0042 gives the team to owner and admin, 0046 the
      // areas of a business, and each has its own block.
      const { rows: profiles } = await movePool.query(
        `SELECT id, key, name, role, modules, organization_id FROM access_profiles ORDER BY key`,
      );
      expect(profiles).toEqual(
        [...PLATFORM_PROFILES]
          .sort((a, b) => a.key.localeCompare(b.key))
          .map((p) => ({
            id: p.id,
            key: p.key,
            name: p.name,
            role: p.role,
            modules: p.modules.filter((m) => WRITTEN_BY_0037.includes(m.module)),
            organization_id: null,
          })),
      );

      // One person per e-mail (Ana's two users are one person, named after
      // the earliest; Carla is one person for a user and two partner rows;
      // Fabio comes from a partner row) and one per user or partner row
      // without one.
      const { rows: people } = await movePool.query<{
        id: string;
        name: string;
        email: string | null;
        clerk_user_id: string | null;
      }>(`SELECT id, name, email, clerk_user_id FROM people ORDER BY name`);
      expect(
        people.map(({ name, email, clerk_user_id }) => ({ name, email, clerk_user_id })),
      ).toEqual([
        { name: "Ana Example", email: "ana@example.com", clerk_user_id: "user_test_ana_a" },
        { name: "Bruno Example", email: null, clerk_user_id: "user_test_bruno" },
        { name: "Carla Example", email: "carla@example.com", clerk_user_id: "user_test_carla" },
        { name: "Davi Example", email: null, clerk_user_id: "user_test_davi" },
        { name: "Eva Example", email: null, clerk_user_id: null },
        { name: "Fabio Example", email: "fabio@example.com", clerk_user_id: null },
      ]);
      const personNamed = (name: string) => people.find((p) => p.name === name)!.id;

      // Each user is a membership with the user's id.
      const { rows: memberships } = await movePool.query<{
        id: string;
        person_id: string;
        organization_id: string;
        profile_id: string;
        role: string;
        status: string;
        adjustments: unknown;
      }>(
        `SELECT id, person_id, organization_id, profile_id, role, status, adjustments
           FROM memberships`,
      );
      const membership = (id: string) => memberships.find((m) => m.id === id);
      for (const [id, org, name, , role, status] of users) {
        const person = name === "Ana B. Example" ? personNamed("Ana Example") : personNamed(name);
        expect(membership(id), name).toEqual({
          id,
          person_id: person,
          organization_id: org,
          profile_id: PROFILE_OF_ROLE[role],
          role,
          status,
          adjustments: {},
        });
      }

      // The partner's people.
      const { rows: links } = await movePool.query<{ id: string; membership_id: string | null }>(
        `SELECT id, membership_id FROM partner_people`,
      );
      const linkOf = (id: string) => links.find((l) => l.id === id)!.membership_id;
      // Same e-mail and organization as Carla's user: Carla's membership,
      // which keeps its role and status.
      expect(linkOf(ids.ppSame)).toBe(ids.carlaA);
      // Carla's e-mail in another organization: a new membership of Carla's
      // person there, with the row's role.
      const other = membership(linkOf(ids.ppOther)!);
      expect(other).toMatchObject({
        person_id: personNamed("Carla Example"),
        organization_id: ids.orgB,
        profile_id: PROFILE_OF_ROLE.operator,
        role: "operator",
        status: "active",
        adjustments: {},
      });
      expect(users.map((u) => u[0])).not.toContain(other!.id);
      // No e-mail: a person and a membership of its own.
      expect(membership(linkOf(ids.ppNone)!)).toMatchObject({
        person_id: personNamed("Eva Example"),
        organization_id: ids.orgA,
        profile_id: PROFILE_OF_ROLE.professional_viewer,
        role: "professional_viewer",
        status: "active",
      });
      expect(membership(linkOf(ids.ppNew)!)).toMatchObject({
        person_id: personNamed("Fabio Example"),
        organization_id: ids.orgB,
        profile_id: PROFILE_OF_ROLE.admin,
        role: "admin",
        status: "active",
      });
      // Five from users and three from partner rows.
      expect(memberships).toHaveLength(8);

      // The professional linked to Ana's user is linked to her membership.
      const { rows: pros } = await movePool.query(
        `SELECT id, user_id, membership_id FROM professionals ORDER BY name`,
      );
      expect(pros).toEqual([
        { id: ids.pro, user_id: ids.anaA, membership_id: ids.anaA },
        { id: ids.proAlone, user_id: null, membership_id: null },
      ]);

      // The authorship already stored points at a membership, unchanged.
      const { rows: authors } = await movePool.query(
        `SELECT (SELECT created_by_id FROM faq_items WHERE id = $1) AS item,
                (SELECT created_by_id FROM faq_item_versions WHERE id = $2) AS version,
                (SELECT actor_id FROM audit_events WHERE id = $3) AS audit`,
        [ids.item, ids.version, ids.audit],
      );
      expect(authors).toEqual([{ item: ids.brunoA, version: ids.brunoA, audit: ids.anaA }]);
      for (const author of [ids.brunoA, ids.anaA]) {
        expect(membership(author), author).toBeDefined();
      }

      // users is still there, as it was.
      const { rows: userCount } = await movePool.query(`SELECT count(*)::int AS n FROM users`);
      expect(userCount).toEqual([{ n: 5 }]);

      // Running the migration's statements a second time changes nothing.
      const snapshot = async () => ({
        people: (await movePool.query(`SELECT * FROM people ORDER BY id`)).rows,
        profiles: (await movePool.query(`SELECT * FROM access_profiles ORDER BY id`)).rows,
        memberships: (await movePool.query(`SELECT * FROM memberships ORDER BY id`)).rows,
        partnerPeople: (
          await movePool.query(`SELECT id, membership_id FROM partner_people ORDER BY id`)
        ).rows,
        professionals: (
          await movePool.query(
            `SELECT id, membership_id, updated_at FROM professionals ORDER BY id`,
          )
        ).rows,
      });
      const first = await snapshot();
      const statements = readFileSync(MOVE_SQL, "utf8")
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      expect(statements.length).toBeGreaterThan(1);
      for (const statement of statements) {
        await movePool.query(statement);
      }
      expect(await snapshot()).toEqual(first);
    } finally {
      rmSync(before, { recursive: true, force: true });
      rmSync(through, { recursive: true, force: true });
      await movePool.end();
    }
  });
});

describe("0038 and 0039 drop users and professionals.user_id, and require a partner's person's membership", () => {
  const DROP_DB = "bevox_team_drop_users_test";

  it("keeps the people, the memberships, the links and the authorship already stored", async () => {
    await pool.query(`CREATE DATABASE ${DROP_DB}`);
    const dropPool = new pg.Pool({ connectionString: databaseUrl(DROP_DB), max: 2 });
    const before = migrationsBefore("0038_team_drop_professional_user");
    try {
      await migrate(drizzle(dropPool), { migrationsFolder: before });
      const ids = (
        await dropPool.query<
          Record<"org" | "owner" | "partner" | "pp" | "pro" | "item" | "audit", string>
        >(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS owner,
                  uuid_generate_v7() AS partner, uuid_generate_v7() AS pp,
                  uuid_generate_v7() AS pro, uuid_generate_v7() AS item,
                  uuid_generate_v7() AS audit`,
        )
      ).rows[0]!;
      await dropPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Drop','Org Drop','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      // A user, a professional linked to it, a partner's person and what the
      // user authored, as 0037 found them; 0037's statements run again to
      // bring them into the team.
      await dropPool.query(
        `INSERT INTO users (id, organization_id, name, email, role, clerk_user_id)
         VALUES ($1, $2, 'Ana Example', 'ana@example.com', 'owner', 'user_test_owner')`,
        [ids.owner, ids.org],
      );
      await dropPool.query(
        `INSERT INTO professionals (id, organization_id, name, role_type, user_id)
         VALUES ($1, $2, 'Ana Example', 'provider_operator', $3)`,
        [ids.pro, ids.org, ids.owner],
      );
      await dropPool.query(
        `INSERT INTO partners (id, public_id, name)
         VALUES ($1, 'ptn_' || substr(md5(random()::text), 1, 20), 'Test Partner')`,
        [ids.partner],
      );
      await dropPool.query(
        `INSERT INTO partner_people (id, partner_id, organization_id, external_id, name, role)
         VALUES ($1, $2, $3, 'ext-1', 'Bruno Example', 'operator')`,
        [ids.pp, ids.partner, ids.org],
      );
      await dropPool.query(
        `INSERT INTO faq_items (id, organization_id, source, created_by_type, created_by_id)
         VALUES ($1, $2, 'form', 'user', $3)`,
        [ids.item, ids.org, ids.owner],
      );
      await dropPool.query(
        `INSERT INTO audit_events (id, organization_id, entity_type, entity_id, action,
                                   actor_type, actor_id)
         VALUES ($1, $2, 'faq_item', $3, 'faq.item_created', 'user', $4)`,
        [ids.audit, ids.org, ids.item, ids.owner],
      );
      const moveStatements = readFileSync("./db/migrations/0037_team_move_people.sql", "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0);
      for (const statement of moveStatements) await dropPool.query(statement);

      const teamBefore = {
        people: (await dropPool.query(`SELECT * FROM people ORDER BY id`)).rows,
        memberships: (await dropPool.query(`SELECT * FROM memberships ORDER BY id`)).rows,
        links: (await dropPool.query(`SELECT id, membership_id FROM partner_people ORDER BY id`))
          .rows,
      };

      await migrate(drizzle(dropPool), { migrationsFolder: "./db/migrations" });

      const { rows: tables } = await dropPool.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_name = 'users'`,
      );
      expect(tables).toEqual([]);
      const { rows: proColumns } = await dropPool.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'professionals' AND column_name IN ('user_id', 'membership_id')`,
      );
      expect(proColumns).toEqual([{ column_name: "membership_id" }]);
      const { rows: required } = await dropPool.query(
        `SELECT is_nullable FROM information_schema.columns
          WHERE table_name = 'partner_people' AND column_name = 'membership_id'`,
      );
      expect(required).toEqual([{ is_nullable: "NO" }]);

      // Nothing of the team changed; the professional keeps its membership.
      // 0041 only adds memberships.revision, at 1; 0043 only adds
      // people.language, null; 0044 only adds the three columns of a deleted
      // account, null.
      const membershipsAfter = (
        await dropPool.query<Record<string, unknown>>(`SELECT * FROM memberships ORDER BY id`)
      ).rows;
      expect(membershipsAfter.map((m) => m["revision"])).toEqual(
        teamBefore.memberships.map(() => 1),
      );
      const peopleAfter = (
        await dropPool.query<Record<string, unknown>>(`SELECT * FROM people ORDER BY id`)
      ).rows;
      expect(peopleAfter.map((p) => p["language"])).toEqual(teamBefore.people.map(() => null));
      for (const column of ["deleted_at", "deletion_origin", "provider_deleted_at"]) {
        expect(
          peopleAfter.map((p) => p[column]),
          column,
        ).toEqual(teamBefore.people.map(() => null));
      }
      expect({
        people: peopleAfter.map(
          ({
            language: _language,
            deleted_at: _deletedAt,
            deletion_origin: _deletionOrigin,
            provider_deleted_at: _providerDeletedAt,
            ...rest
          }) => rest,
        ),
        memberships: membershipsAfter.map(({ revision: _revision, ...rest }) => rest),
        links: (await dropPool.query(`SELECT id, membership_id FROM partner_people ORDER BY id`))
          .rows,
      }).toEqual(teamBefore);
      expect(teamBefore.links.every((l) => l.membership_id !== null)).toBe(true);
      const { rows: pros } = await dropPool.query(
        `SELECT membership_id FROM professionals WHERE id = $1`,
        [ids.pro],
      );
      expect(pros).toEqual([{ membership_id: ids.owner }]);

      // The authorship already stored points at the user's membership.
      const { rows: authors } = await dropPool.query(
        `SELECT (SELECT created_by_id FROM faq_items WHERE id = $1) AS item,
                (SELECT actor_id FROM audit_events WHERE id = $2) AS audit,
                (SELECT count(*)::int FROM memberships WHERE id = $3) AS memberships`,
        [ids.item, ids.audit, ids.owner],
      );
      expect(authors).toEqual([{ item: ids.owner, audit: ids.owner, memberships: 1 }]);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await dropPool.end();
    }
  });
});

describe("0040 team: membership invitations", () => {
  const CHECK_VIOLATION = "23514";
  const NOT_NULL_VIOLATION = "23502";
  const FOREIGN_KEY_VIOLATION = "23503";
  const TIMESTAMP = "timestamp with time zone";
  const UNKNOWN = "01890a5d-ac96-774b-bcce-b302099a0fff";

  async function newOrganizationFor0040(): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES (uuid_generate_v7(),'Org Invite','Org Invite','clinic','America/Sao_Paulo','BRL','pt-BR')
       RETURNING id`,
    );
    return rows[0]!.id;
  }

  interface InvitationFields {
    membershipId?: string | null;
    organizationId?: string | null;
    status?: string | null;
    errorCode?: string | null;
    invitedByType?: string | null;
  }

  async function newInvitation(fields: InvitationFields = {}): Promise<string> {
    const organizationId =
      fields.organizationId === undefined ? await newOrganizationFor0040() : fields.organizationId;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO membership_invitations
         (id, membership_id, organization_id, status, error_code, invited_by_type)
       VALUES (uuid_generate_v7(), $1, $2, $3, $4, $5)
       RETURNING id`,
      [
        fields.membershipId === undefined ? UNKNOWN : fields.membershipId,
        organizationId,
        fields.status === undefined ? "sent" : fields.status,
        fields.errorCode ?? null,
        fields.invitedByType === undefined ? "system" : fields.invitedByType,
      ],
    );
    return rows[0]!.id;
  }

  it("creates membership_invitations with its columns", async () => {
    const { rows } = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = 'membership_invitations'
        ORDER BY column_name`,
    );
    const columns = Object.fromEntries(
      rows.map((r) => [
        r.column_name,
        { type: r.data_type, nullable: r.is_nullable === "YES", fallback: r.column_default },
      ]),
    );
    expect(columns).toEqual({
      id: { type: "uuid", nullable: false, fallback: null },
      membership_id: { type: "uuid", nullable: false, fallback: null },
      organization_id: { type: "uuid", nullable: false, fallback: null },
      clerk_invitation_id: { type: "text", nullable: true, fallback: null },
      status: { type: "text", nullable: false, fallback: null },
      error_code: { type: "text", nullable: true, fallback: null },
      invited_by_type: { type: "text", nullable: false, fallback: null },
      invited_by_id: { type: "uuid", nullable: true, fallback: null },
      created_at: { type: TIMESTAMP, nullable: false, fallback: "now()" },
      updated_at: { type: TIMESTAMP, nullable: false, fallback: "now()" },
    });
  });

  it("takes the five statuses and the five author types, and nothing else", async () => {
    for (const status of ["sent", "not_sent", "revoked", "accepted", "failed"]) {
      await expect(newInvitation({ status })).resolves.toBeTruthy();
    }
    await expect(newInvitation({ status: "pending" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
    for (const invitedByType of ["user", "partner", "partner_person", "staff", "system"]) {
      await expect(newInvitation({ invitedByType })).resolves.toBeTruthy();
    }
    await expect(newInvitation({ invitedByType: "cli" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
    await expect(newInvitation({ status: null })).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
  });

  it("an error code is short: 1 to 40 characters", async () => {
    await expect(newInvitation({ status: "failed", errorCode: "http_5xx" })).resolves.toBeTruthy();
    await expect(newInvitation({ errorCode: "" })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
    await expect(newInvitation({ errorCode: "x".repeat(41) })).rejects.toMatchObject({
      code: CHECK_VIOLATION,
    });
  });

  it("the membership has no foreign key: the row outlives a cancelled membership", async () => {
    // UNKNOWN is no membership at all.
    await expect(newInvitation({ membershipId: UNKNOWN })).resolves.toBeTruthy();
    await expect(newInvitation({ membershipId: null })).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
    });
  });

  it("points at its organization, which takes its invitations with it", async () => {
    await expect(newInvitation({ organizationId: UNKNOWN })).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
    });
    const organizationId = await newOrganizationFor0040();
    const id = await newInvitation({ organizationId });
    await pool.query(`DELETE FROM organizations WHERE id = $1`, [organizationId]);
    const { rows } = await pool.query(`SELECT 1 FROM membership_invitations WHERE id = $1`, [id]);
    expect(rows).toEqual([]);
  });

  it("has the index of a membership's invitations and the index of the organization", async () => {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE tablename = 'membership_invitations' ORDER BY indexname`,
    );
    expect(rows.map((r) => r.indexname)).toEqual([
      "membership_invitations_membership_idx",
      "membership_invitations_org_idx",
      "membership_invitations_pkey",
    ]);
    expect(rows[0]!.indexdef).toMatch(/\(membership_id, created_at\)/);
    expect(rows[1]!.indexdef).toMatch(/\(organization_id\)/);
  });
});

describe("0042 gives the platform profiles owner and admin the module team", () => {
  const TEAM_MODULE_TAG = "0042_team_module_in_profiles";
  const TEAM_MODULE_DB = "bevox_team_module_in_profiles_test";
  const TEAM_MODULE_SQL = `./db/migrations/${TEAM_MODULE_TAG}.sql`;

  const idOf = (key: string) => PLATFORM_PROFILES.find((p) => p.key === key)!.id;

  it("adds team once to owner and admin, bumps their revision, leaves the rest, and runs twice without a change", async () => {
    await pool.query(`CREATE DATABASE ${TEAM_MODULE_DB}`);
    const modulePool = new pg.Pool({ connectionString: databaseUrl(TEAM_MODULE_DB), max: 2 });
    const before = migrationsBefore(TEAM_MODULE_TAG);
    // Through 0042 only: 0046 writes the same profiles again, and its own
    // block covers that.
    const through = migrationsBefore("0043_people_language");
    try {
      await migrate(drizzle(modulePool), { migrationsFolder: before });
      const profilesNow = async () =>
        (
          await modulePool.query<Record<string, unknown>>(
            `SELECT * FROM access_profiles ORDER BY id`,
          )
        ).rows;
      const membershipsNow = async () =>
        (await modulePool.query(`SELECT * FROM memberships ORDER BY id`)).rows;

      // A membership of each of the two profiles, as 0037 or an invitation
      // left them.
      const ids = (
        await modulePool.query<Record<"org" | "ana" | "bruno" | "anaM" | "brunoM", string>>(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS ana,
                  uuid_generate_v7() AS bruno, uuid_generate_v7() AS "anaM",
                  uuid_generate_v7() AS "brunoM"`,
        )
      ).rows[0]!;
      await modulePool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Team Module','Org Team Module','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await modulePool.query(
        `INSERT INTO people (id, name) VALUES ($1, 'Ana Example'), ($2, 'Bruno Example')`,
        [ids.ana, ids.bruno],
      );
      await modulePool.query(
        `INSERT INTO memberships (id, person_id, organization_id, profile_id, role, status)
         VALUES ($1, $2, $3, $4, 'owner', 'active'), ($5, $6, $3, $7, 'admin', 'active')`,
        [ids.anaM, ids.ana, ids.org, idOf("owner"), ids.brunoM, ids.bruno, idOf("admin")],
      );

      // Before 0042: the four profiles as 0037 wrote them, at revision 1.
      const profilesBefore = await profilesNow();
      expect(
        profilesBefore.map((p) => ({ key: p["key"], modules: p["modules"], rev: p["revision"] })),
      ).toEqual(
        [...PLATFORM_PROFILES]
          .sort((a, b) => (a.id < b.id ? -1 : 1))
          .map((p) => ({
            key: p.key,
            modules: p.modules.filter((m) => WRITTEN_BY_0037.includes(m.module)),
            rev: 1,
          })),
      );
      const membershipsBefore = await membershipsNow();

      // 0042 through the migrator.
      await migrate(drizzle(modulePool), { migrationsFolder: through });
      const profilesAfter = await profilesNow();
      const byKey = (rows: Array<Record<string, unknown>>, key: string) =>
        rows.find((r) => r["key"] === key)!;
      for (const key of ["owner", "admin"]) {
        const after = byKey(profilesAfter, key);
        const was = byKey(profilesBefore, key);
        expect(after["modules"], key).toEqual(
          PLATFORM_PROFILES.find((p) => p.key === key)!.modules.filter((m) =>
            WRITTEN_BY_0042.includes(m.module),
          ),
        );
        expect(after["modules"], key).toEqual([
          { module: "diagnostic", hidden: [] },
          { module: "faq", hidden: [] },
          { module: "team", hidden: [] },
        ]);
        expect(after["revision"], key).toBe(2);
        expect((after["updated_at"] as Date).getTime(), key).toBeGreaterThanOrEqual(
          (was["updated_at"] as Date).getTime(),
        );
        const { modules: _m, revision: _r, updated_at: _u, ...rest } = after;
        const { modules: _wm, revision: _wr, updated_at: _wu, ...wasRest } = was;
        expect(rest, key).toEqual(wasRest);
      }
      // reception and professional are as they were, row for row.
      for (const key of ["reception", "professional"]) {
        expect(byKey(profilesAfter, key), key).toEqual(byKey(profilesBefore, key));
      }
      // The memberships need nothing: same rows, same roles.
      expect(await membershipsNow()).toEqual(membershipsBefore);

      // Run the migration's SQL a second time: nothing changes.
      const statements = readFileSync(TEAM_MODULE_SQL, "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0);
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        const result = await modulePool.query(statement);
        expect(result.rowCount).toBe(0);
      }
      expect(await profilesNow()).toEqual(profilesAfter);
      expect(await membershipsNow()).toEqual(membershipsBefore);
    } finally {
      rmSync(before, { recursive: true, force: true });
      rmSync(through, { recursive: true, force: true });
      await modulePool.end();
    }
  });
});

describe("0043 gives a person the language they choose", () => {
  const LANGUAGE_TAG = "0043_people_language";
  const LANGUAGE_DB = "bevox_people_language_test";

  it("adds people.language, text and null, with no default, and keeps every person as it was", async () => {
    const { rows: column } = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'people' AND column_name = 'language'`,
    );
    expect(column).toEqual([{ data_type: "text", is_nullable: "YES", column_default: null }]);

    await pool.query(`CREATE DATABASE ${LANGUAGE_DB}`);
    const languagePool = new pg.Pool({ connectionString: databaseUrl(LANGUAGE_DB), max: 2 });
    const before = migrationsBefore(LANGUAGE_TAG);
    try {
      await migrate(drizzle(languagePool), { migrationsFolder: before });
      const ids = (
        await languagePool.query<Record<"ana" | "bruno", string>>(
          `SELECT uuid_generate_v7() AS ana, uuid_generate_v7() AS bruno`,
        )
      ).rows[0]!;
      await languagePool.query(
        `INSERT INTO people (id, name, email, clerk_user_id)
         VALUES ($1, 'Ana Example', 'ana.language@example.com', 'user_test_language'),
                ($2, 'Bruno Example', NULL, NULL)`,
        [ids.ana, ids.bruno],
      );
      const peopleBefore = (
        await languagePool.query<Record<string, unknown>>(`SELECT * FROM people ORDER BY id`)
      ).rows;
      expect(peopleBefore.every((p) => !("language" in p))).toBe(true);

      // 0043 through the migrator.
      await migrate(drizzle(languagePool), { migrationsFolder: "./db/migrations" });
      const peopleAfter = (
        await languagePool.query<Record<string, unknown>>(`SELECT * FROM people ORDER BY id`)
      ).rows;
      expect(peopleAfter.map((p) => p["language"])).toEqual([null, null]);
      // The migrator goes on to the latest migration: 0044's columns are
      // there too, and are its own test's.
      expect(
        peopleAfter.map(
          ({
            language: _language,
            deleted_at: _deletedAt,
            deletion_origin: _deletionOrigin,
            provider_deleted_at: _providerDeletedAt,
            ...rest
          }) => rest,
        ),
      ).toEqual(peopleBefore);

      // A language tag is stored as given, and null clears it.
      await languagePool.query(`UPDATE people SET language = 'pt-BR' WHERE id = $1`, [ids.ana]);
      const { rows: chosen } = await languagePool.query(
        `SELECT language FROM people WHERE id = $1`,
        [ids.ana],
      );
      expect(chosen).toEqual([{ language: "pt-BR" }]);
      await languagePool.query(`UPDATE people SET language = NULL WHERE id = $1`, [ids.ana]);
      const { rows: cleared } = await languagePool.query(
        `SELECT language FROM people WHERE id = $1`,
        [ids.ana],
      );
      expect(cleared).toEqual([{ language: null }]);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await languagePool.end();
    }
  });
});

describe("0044 a deleted account, and an organization disabled for its owner's", () => {
  const DELETION_TAG = "0044_account_deletion";
  const DELETION_DB = "bevox_account_deletion_test";
  const CHECK_VIOLATION = "23514";

  it("adds the three columns of a deleted account to people, null and with no default", async () => {
    const { rows } = await pool.query(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = 'people'
          AND column_name IN ('deleted_at', 'deletion_origin', 'provider_deleted_at')
        ORDER BY column_name`,
    );
    expect(rows).toEqual([
      {
        column_name: "deleted_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "deletion_origin",
        data_type: "text",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "provider_deleted_at",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
        column_default: null,
      },
    ]);
  });

  it("who asked for a deletion is self, provider, operator or null", async () => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO people (id, name) VALUES (uuid_generate_v7(), 'Origin Example') RETURNING id`,
    );
    const person = rows[0]!.id;
    for (const origin of ["self", "provider", "operator", null]) {
      await pool.query(`UPDATE people SET deletion_origin = $2 WHERE id = $1`, [person, origin]);
    }
    for (const origin of ["user", "system", "staff", ""]) {
      await expect(
        pool.query(`UPDATE people SET deletion_origin = $2 WHERE id = $1`, [person, origin]),
        origin,
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "people_deletion_origin_check",
      });
    }
    await pool.query(`DELETE FROM people WHERE id = $1`, [person]);
  });

  it("the index of the deleted accounts is partial: only rows with deleted_at", async () => {
    const { rows } = await pool.query<{ indexdef: string; indisunique: boolean }>(
      `SELECT i.indexdef, x.indisunique
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname = 'people_deleted_idx'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisunique).toBe(false);
    expect(rows[0]!.indexdef).toMatch(/\(deleted_at\) WHERE \(deleted_at IS NOT NULL\)/);
  });

  it("keeps every person and every organization as it was, and opens the two new authors", async () => {
    await pool.query(`CREATE DATABASE ${DELETION_DB}`);
    const deletionPool = new pg.Pool({ connectionString: databaseUrl(DELETION_DB), max: 2 });
    const before = migrationsBefore(DELETION_TAG);
    try {
      await migrate(drizzle(deletionPool), { migrationsFolder: before });
      const ids = (
        await deletionPool.query<Record<"ana" | "bruno" | "open" | "suspended", string>>(
          `SELECT uuid_generate_v7() AS ana, uuid_generate_v7() AS bruno,
                  uuid_generate_v7() AS open, uuid_generate_v7() AS suspended`,
        )
      ).rows[0]!;
      await deletionPool.query(
        `INSERT INTO people (id, name, email, clerk_user_id, language)
         VALUES ($1, 'Ana Example', 'ana.deletion@example.com', 'user_test_deletion', 'pt-BR'),
                ($2, 'Bruno Example', NULL, NULL, NULL)`,
        [ids.ana, ids.bruno],
      );
      await deletionPool.query(
        `INSERT INTO organizations
           (id, name, business_name, niche, timezone, currency, locale, status,
            status_changed_by, status_changed_at, status_reason)
         VALUES ($1, 'Open Example', 'Open Example', 'clinic', 'America/Sao_Paulo', 'BRL',
                 'pt-BR', 'active', NULL, NULL, NULL),
                ($2, 'Suspended Example', 'Suspended Example', 'clinic', 'America/Sao_Paulo',
                 'BRL', 'pt-BR', 'suspended', 'partner', now(), 'test')`,
        [ids.open, ids.suspended],
      );
      // Before 0044 the two new authors are refused.
      for (const author of ["user", "system"]) {
        await expect(
          deletionPool.query(`UPDATE organizations SET status_changed_by = $2 WHERE id = $1`, [
            ids.open,
            author,
          ]),
          author,
        ).rejects.toMatchObject({ code: CHECK_VIOLATION });
      }
      const peopleBefore = (
        await deletionPool.query<Record<string, unknown>>(`SELECT * FROM people ORDER BY id`)
      ).rows;
      expect(peopleBefore.every((p) => !("deleted_at" in p))).toBe(true);
      const organizationsBefore = (
        await deletionPool.query(`SELECT * FROM organizations ORDER BY id`)
      ).rows;

      // 0044 through the migrator.
      await migrate(drizzle(deletionPool), { migrationsFolder: "./db/migrations" });

      const peopleAfter = (
        await deletionPool.query<Record<string, unknown>>(`SELECT * FROM people ORDER BY id`)
      ).rows;
      for (const person of peopleAfter) {
        expect(person).toMatchObject({
          deleted_at: null,
          deletion_origin: null,
          provider_deleted_at: null,
        });
      }
      expect(
        peopleAfter.map(
          ({
            deleted_at: _deletedAt,
            deletion_origin: _deletionOrigin,
            provider_deleted_at: _providerDeletedAt,
            ...rest
          }) => rest,
        ),
      ).toEqual(peopleBefore);
      expect((await deletionPool.query(`SELECT * FROM organizations ORDER BY id`)).rows).toEqual(
        organizationsBefore,
      );

      // After it: the two new authors are stored, the old ones still are,
      // and anything else is still refused.
      for (const author of ["user", "system", "staff", "partner", null]) {
        await deletionPool.query(`UPDATE organizations SET status_changed_by = $2 WHERE id = $1`, [
          ids.open,
          author,
        ]);
      }
      await expect(
        deletionPool.query(`UPDATE organizations SET status_changed_by = 'robot' WHERE id = $1`, [
          ids.open,
        ]),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "organizations_status_changed_by_check",
      });
      // A deleted account, as the application stores it.
      await deletionPool.query(
        `UPDATE people
            SET name = 'account_deleted', email = NULL, language = NULL, deleted_at = now(),
                deletion_origin = 'self'
          WHERE id = $1`,
        [ids.ana],
      );
      const { rows: deleted } = await deletionPool.query(
        `SELECT name, email, clerk_user_id, deletion_origin, provider_deleted_at,
                deleted_at IS NOT NULL AS marked
           FROM people WHERE id = $1`,
        [ids.ana],
      );
      expect(deleted).toEqual([
        {
          name: "account_deleted",
          email: null,
          clerk_user_id: "user_test_deletion",
          deletion_origin: "self",
          provider_deleted_at: null,
          marked: true,
        },
      ]);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await deletionPool.end();
    }
  });
});

describe("0045 a revision for services, professionals, customers and the autonomy profile, and two indexes", () => {
  const AREAS_SCHEMA_TAG = "0045_areas_revision_and_indexes";
  const AREAS_SCHEMA_DB = "bevox_areas_schema_test";
  const REVISED_TABLES = ["autonomy_profiles", "customers", "professionals", "services"];

  it("each of the four tables has revision, an integer, not null, 1 by default", async () => {
    const { rows } = await pool.query(
      `SELECT table_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE column_name = 'revision' AND table_name = ANY($1)
        ORDER BY table_name`,
      [REVISED_TABLES],
    );
    expect(rows).toEqual(
      REVISED_TABLES.map((table_name) => ({
        table_name,
        data_type: "integer",
        is_nullable: "NO",
        column_default: "1",
      })),
    );
  });

  it("the customers of an organization are indexed by name, and the appointments of a customer by time", async () => {
    const { rows } = await pool.query<{
      indexname: string;
      indexdef: string;
      indisunique: boolean;
      partial: boolean;
    }>(
      `SELECT i.indexname, i.indexdef, x.indisunique, x.indpred IS NOT NULL AS partial
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.indexname IN ('customers_org_full_name_idx', 'appointments_customer_start_idx')
        ORDER BY i.indexname`,
    );
    expect(rows.map((r) => r.indexname)).toEqual([
      "appointments_customer_start_idx",
      "customers_org_full_name_idx",
    ]);
    expect(rows[0]!.indexdef).toMatch(
      /ON public\.appointments USING btree \(customer_id, start_at\)$/,
    );
    expect(rows[1]!.indexdef).toMatch(
      /ON public\.customers USING btree \(organization_id, full_name\)$/,
    );
    for (const row of rows) {
      expect(row.indisunique, row.indexname).toBe(false);
      expect(row.partial, row.indexname).toBe(false);
    }
  });

  it("the migration only adds: four columns and two indexes, nothing dropped or changed", () => {
    const statements = readFileSync(`./db/migrations/${AREAS_SCHEMA_TAG}.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    expect(statements).toHaveLength(6);
    expect(
      statements.filter((s) => /^ALTER TABLE "\w+" ADD COLUMN "revision" /.test(s)),
    ).toHaveLength(4);
    expect(statements.filter((s) => /^CREATE INDEX "\w+" ON /.test(s))).toHaveLength(2);
    for (const statement of statements) {
      expect(statement).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME|INSERT)\b/);
    }
  });

  it("applies on a database that already holds rows, keeps each as it was and gives it the revision 1", async () => {
    await pool.query(`CREATE DATABASE ${AREAS_SCHEMA_DB}`);
    const areasPool = new pg.Pool({ connectionString: databaseUrl(AREAS_SCHEMA_DB), max: 2 });
    const before = migrationsBefore(AREAS_SCHEMA_TAG);
    try {
      await migrate(drizzle(areasPool), { migrationsFolder: before });
      const ids = (
        await areasPool.query<
          Record<
            | "org"
            | "service"
            | "pro"
            | "customer"
            | "other"
            | "autonomy"
            | "calendar"
            | "first"
            | "second"
            | "walkIn",
            string
          >
        >(
          `SELECT uuid_generate_v7() AS org, uuid_generate_v7() AS service,
                  uuid_generate_v7() AS pro, uuid_generate_v7() AS customer,
                  uuid_generate_v7() AS other, uuid_generate_v7() AS autonomy,
                  uuid_generate_v7() AS calendar, uuid_generate_v7() AS first,
                  uuid_generate_v7() AS second, uuid_generate_v7() AS "walkIn"`,
        )
      ).rows[0]!;
      await areasPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Areas','Org Areas','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.org],
      );
      await areasPool.query(
        `INSERT INTO services (id, organization_id, name, duration_minutes, price_amount, currency)
         VALUES ($1, $2, 'Example Service', 45, 90.50, 'BRL')`,
        [ids.service, ids.org],
      );
      await areasPool.query(
        `INSERT INTO professionals (id, organization_id, name, role_type)
         VALUES ($1, $2, 'Example Professional', 'provider')`,
        [ids.pro, ids.org],
      );
      await areasPool.query(
        `INSERT INTO customers (id, organization_id, full_name, primary_phone, notes_internal)
         VALUES ($1, $3, 'Bruno Example', '+00 0000 0002', 'a note'),
                ($2, $3, 'Ana Example', NULL, NULL)`,
        [ids.customer, ids.other, ids.org],
      );
      await areasPool.query(
        `INSERT INTO autonomy_profiles (id, organization_id, current_mode)
         VALUES ($1, $2, 'copilot')`,
        [ids.autonomy, ids.org],
      );
      await areasPool.query(
        `INSERT INTO calendars (id, organization_id, name) VALUES ($1, $2, 'Example Calendar')`,
        [ids.calendar, ids.org],
      );
      await areasPool.query(
        `INSERT INTO appointments
           (id, organization_id, calendar_id, service_id, professional_id, customer_id,
            customer_name, start_at, end_at, status)
         VALUES ($1, $4, $5, $6, $7, $8, NULL, '2026-03-02T12:00:00Z', '2026-03-02T12:45:00Z', 'scheduled'),
                ($2, $4, $5, $6, $7, $8, NULL, '2026-03-09T12:00:00Z', '2026-03-09T12:45:00Z', 'cancelled'),
                ($3, $4, $5, $6, $7, NULL, 'Walk In Example', '2026-03-03T12:00:00Z',
                 '2026-03-03T12:45:00Z', 'scheduled')`,
        [
          ids.first,
          ids.second,
          ids.walkIn,
          ids.org,
          ids.calendar,
          ids.service,
          ids.pro,
          ids.customer,
        ],
      );

      const tables = [...REVISED_TABLES, "appointments"];
      const rowsOf = async (table: string) =>
        (await areasPool.query<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY id`)).rows;
      const was: Record<string, Array<Record<string, unknown>>> = {};
      for (const table of tables) {
        was[table] = await rowsOf(table);
        expect(was[table]!.length, table).toBeGreaterThan(0);
        expect(
          was[table]!.every((row) => !("revision" in row)),
          table,
        ).toBe(true);
      }

      // 0045 (and what follows it) through the migrator.
      await migrate(drizzle(areasPool), { migrationsFolder: "./db/migrations" });

      for (const table of REVISED_TABLES) {
        const now = await rowsOf(table);
        expect(
          now.map((row) => row["revision"]),
          table,
        ).toEqual(was[table]!.map(() => 1));
        expect(
          now.map(({ revision: _revision, ...rest }) => rest),
          table,
        ).toEqual(was[table]);
      }
      // The appointments gained an index and nothing else.
      expect(await rowsOf("appointments")).toEqual(was["appointments"]);

      // A new row starts at 1 too, and the revision goes up as a write asks.
      const { rows: created } = await areasPool.query<{ revision: number }>(
        `INSERT INTO customers (id, organization_id, full_name)
         VALUES (uuid_generate_v7(), $1, 'Carla Example') RETURNING revision`,
        [ids.org],
      );
      expect(created[0]!.revision).toBe(1);
      for (const table of REVISED_TABLES) {
        const { rows: bumped } = await areasPool.query<{ revision: number }>(
          `UPDATE ${table} SET revision = revision + 1 WHERE organization_id = $1 RETURNING revision`,
          [ids.org],
        );
        expect(bumped.length, table).toBeGreaterThan(0);
        expect(
          bumped.every((row) => row.revision === 2),
          table,
        ).toBe(true);
        await expect(
          areasPool.query(`UPDATE ${table} SET revision = NULL WHERE organization_id = $1`, [
            ids.org,
          ]),
          table,
        ).rejects.toMatchObject({ code: "23502" });
      }

      // The two reads the indexes are for give the rows in their order.
      const { rows: byName } = await areasPool.query<{ full_name: string }>(
        `SELECT full_name FROM customers WHERE organization_id = $1 ORDER BY full_name`,
        [ids.org],
      );
      expect(byName.map((r) => r.full_name)).toEqual([
        "Ana Example",
        "Bruno Example",
        "Carla Example",
      ]);
      const { rows: history } = await areasPool.query<{ id: string }>(
        `SELECT id FROM appointments WHERE customer_id = $1 ORDER BY start_at DESC`,
        [ids.customer],
      );
      expect(history.map((r) => r.id)).toEqual([ids.second, ids.first]);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await areasPool.end();
    }
  });
});

describe("0046 gives each platform profile the areas of a business its role reaches", () => {
  const AREAS_TAG = "0046_areas_in_profiles";
  const AREAS_DB = "bevox_areas_in_profiles_test";
  const AREAS_SQL = `./db/migrations/${AREAS_TAG}.sql`;
  const AREAS = ["services", "professionals", "customers", "agenda", "autonomy"];
  /** The areas each platform profile gets, in the order they are appended. */
  const AREAS_OF: Record<string, string[]> = {
    owner: AREAS,
    admin: AREAS,
    reception: ["services", "professionals", "customers", "agenda"],
    professional: ["agenda"],
  };
  const MINIMUM_ROLE: Record<string, string> = {
    services: "operator",
    professionals: "operator",
    customers: "operator",
    agenda: "professional_viewer",
    autonomy: "admin",
  };
  const ROLE_ORDER = ["professional_viewer", "operator", "admin", "owner"];

  const idOf = (key: string) => PLATFORM_PROFILES.find((p) => p.key === key)!.id;
  const statementsOf = () =>
    readFileSync(AREAS_SQL, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);

  /** The four platform profiles as every migration from zero leaves them: the code's. */
  const fromZero = () =>
    [...PLATFORM_PROFILES]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((p) => ({
        id: p.id,
        key: p.key,
        name: p.name,
        role: p.role,
        modules: p.modules,
        organization_id: null,
        // 0037 wrote 1; 0042 bumped owner and admin; 0046 bumped the four;
        // 0047 bumped owner, admin and reception.
        revision: { owner: 4, admin: 4, reception: 3, professional: 2 }[p.key],
      }));
  // The database of this file holds other profiles, made by the blocks above:
  // the four are read by their fixed ids.
  const FOUR_IDS = PLATFORM_PROFILES.map((p) => p.id);

  it("from zero: the four platform profiles are the code's", async () => {
    const { rows } = await pool.query(
      `SELECT id, key, name, role, modules, organization_id, revision
         FROM access_profiles
        WHERE id = ANY($1)
        ORDER BY key`,
      [FOUR_IDS],
    );
    expect(rows).toEqual(fromZero());
  });

  it("no stored platform profile holds an area its role does not reach", async () => {
    const { rows } = await pool.query<{ key: string; role: string; modules: unknown }>(
      `SELECT key, role, modules FROM access_profiles WHERE id = ANY($1) ORDER BY key`,
      [FOUR_IDS],
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      const modules = row.modules as Array<{ module: string; hidden: string[] }>;
      const names = modules.map((m) => m.module);
      expect(new Set(names).size, row.key).toBe(names.length);
      const areas = names.filter((name) => AREAS.includes(name));
      expect(areas, row.key).toEqual(AREAS_OF[row.key]);
      for (const area of areas) {
        expect(
          ROLE_ORDER.indexOf(row.role) >= ROLE_ORDER.indexOf(MINIMUM_ROLE[area]!),
          `${row.key}: ${area}`,
        ).toBe(true);
        expect(modules.find((m) => m.module === area)!.hidden, `${row.key}: ${area}`).toEqual([]);
      }
    }
    const holders = (area: string) =>
      rows
        .filter((r) => (r.modules as Array<{ module: string }>).some((m) => m.module === area))
        .map((r) => r.key);
    expect(holders("autonomy")).toEqual(["admin", "owner"]);
    expect(holders("customers")).toEqual(["admin", "owner", "reception"]);
    expect(holders("agenda")).toEqual(["admin", "owner", "professional", "reception"]);
  });

  it("adds the areas once, bumps each profile it changes by one, touches no profile of an organization, and runs twice without a change", async () => {
    await pool.query(`CREATE DATABASE ${AREAS_DB}`);
    const areasPool = new pg.Pool({ connectionString: databaseUrl(AREAS_DB), max: 2 });
    const before = migrationsBefore("0045_areas_revision_and_indexes");
    // Through 0046 only: 0047 writes three of the same profiles again, and
    // its own block covers that.
    const through = migrationsBefore("0047_approvals_conversations_in_profiles");
    try {
      await migrate(drizzle(areasPool), { migrationsFolder: before });
      const profilesNow = async () =>
        (
          await areasPool.query<Record<string, unknown>>(
            `SELECT * FROM access_profiles ORDER BY id`,
          )
        ).rows;
      const membershipsNow = async () =>
        (await areasPool.query(`SELECT * FROM memberships ORDER BY id`)).rows;
      const byKey = (rows: Array<Record<string, unknown>>, key: string) =>
        rows.find((r) => r["key"] === key)!;
      const ofOrganizations = (rows: Array<Record<string, unknown>>) =>
        rows.filter((r) => r["organization_id"] !== null);

      const ids = (
        await areasPool.query<
          Record<
            | "orgA"
            | "orgB"
            | "ana"
            | "bruno"
            | "carla"
            | "anaM"
            | "brunoM"
            | "carlaM"
            | "desk"
            | "namesake"
            | "empty"
            | "manager",
            string
          >
        >(
          `SELECT uuid_generate_v7() AS "orgA", uuid_generate_v7() AS "orgB",
                  uuid_generate_v7() AS ana, uuid_generate_v7() AS bruno,
                  uuid_generate_v7() AS carla, uuid_generate_v7() AS "anaM",
                  uuid_generate_v7() AS "brunoM", uuid_generate_v7() AS "carlaM",
                  uuid_generate_v7() AS desk, uuid_generate_v7() AS namesake,
                  uuid_generate_v7() AS empty, uuid_generate_v7() AS manager`,
        )
      ).rows[0]!;
      await areasPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Areas A','Org Areas A','clinic','America/Sao_Paulo','BRL','pt-BR'),
                ($2,'Org Areas B','Org Areas B','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.orgA, ids.orgB],
      );
      // Profiles two organizations made for themselves: one with the name and
      // the modules of a platform profile, one with no module, one that
      // already lists a module, and one of a manager.
      await areasPool.query(
        `INSERT INTO access_profiles (id, organization_id, name, role, modules, revision)
         VALUES ($1, $5, 'Front desk', 'operator',
                 '[{"module": "faq", "hidden": ["faq.import"]}]'::jsonb, 4),
                ($2, $5, 'Recepção', 'operator',
                 '[{"module": "diagnostic", "hidden": []}, {"module": "faq", "hidden": ["faq.import", "faq.evaluation", "faq.audit", "faq.audit.chat", "faq.starter"]}]'::jsonb, 1),
                ($3, $6, 'Empty', 'professional_viewer', '[]'::jsonb, 1),
                ($4, $6, 'Manager', 'owner',
                 '[{"module": "diagnostic", "hidden": []}, {"module": "faq", "hidden": []}, {"module": "team", "hidden": []}]'::jsonb, 2)`,
        [ids.desk, ids.namesake, ids.empty, ids.manager, ids.orgA, ids.orgB],
      );
      await areasPool.query(
        `INSERT INTO people (id, name) VALUES ($1, 'Ana Example'), ($2, 'Bruno Example'),
                                              ($3, 'Carla Example')`,
        [ids.ana, ids.bruno, ids.carla],
      );
      // A membership of a platform profile with its own adjustments, one of an
      // organization's profile, and one of the platform's reception.
      await areasPool.query(
        `INSERT INTO memberships
           (id, person_id, organization_id, profile_id, adjustments, role, status)
         VALUES ($1, $2, $7, $8, '{"remove_modules": ["faq"]}'::jsonb, 'owner', 'active'),
                ($3, $4, $7, $9, '{}'::jsonb, 'operator', 'active'),
                ($5, $6, $10, $11, '{}'::jsonb, 'operator', 'invited')`,
        [
          ids.anaM,
          ids.ana,
          ids.brunoM,
          ids.bruno,
          ids.carlaM,
          ids.carla,
          ids.orgA,
          idOf("owner"),
          ids.desk,
          ids.orgB,
          idOf("reception"),
        ],
      );
      // The revision goes up by one from whatever it is, not to a fixed number.
      await areasPool.query(`UPDATE access_profiles SET revision = 7 WHERE id = $1`, [
        idOf("reception"),
      ]);

      // Before 0046: the platform profiles as 0037 and 0042 left them.
      const profilesBefore = await profilesNow();
      expect(profilesBefore).toHaveLength(8);
      for (const p of PLATFORM_PROFILES) {
        expect(byKey(profilesBefore, p.key)["modules"], p.key).toEqual(
          p.modules.filter((m) => WRITTEN_BY_0042.includes(m.module)),
        );
      }
      const membershipsBefore = await membershipsNow();
      expect(membershipsBefore).toHaveLength(3);

      // 0045 and 0046 through the migrator.
      await migrate(drizzle(areasPool), { migrationsFolder: through });
      const profilesAfter = await profilesNow();
      expect(profilesAfter).toHaveLength(8);

      for (const p of PLATFORM_PROFILES) {
        const after = byKey(profilesAfter, p.key);
        const was = byKey(profilesBefore, p.key);
        // The stored list is the code's up to here: what was there, then the areas.
        expect(after["modules"], p.key).toEqual(
          p.modules.filter((m) => WRITTEN_BY_0046.includes(m.module)),
        );
        expect(after["modules"], p.key).toEqual([
          ...(was["modules"] as unknown[]),
          ...AREAS_OF[p.key]!.map((module) => ({ module, hidden: [] })),
        ]);
        expect(after["revision"], p.key).toBe((was["revision"] as number) + 1);
        expect((after["updated_at"] as Date).getTime(), p.key).toBeGreaterThanOrEqual(
          (was["updated_at"] as Date).getTime(),
        );
        const { modules: _m, revision: _r, updated_at: _u, ...rest } = after;
        const { modules: _wm, revision: _wr, updated_at: _wu, ...wasRest } = was;
        expect(rest, p.key).toEqual(wasRest);
      }
      expect(byKey(profilesAfter, "reception")["revision"]).toBe(8);
      expect(byKey(profilesAfter, "owner")["revision"]).toBe(3);
      expect(byKey(profilesAfter, "professional")["revision"]).toBe(2);

      // The profiles of the two organizations are as they were, row for row:
      // none gained an area, not even the one named and filled as reception.
      expect(ofOrganizations(profilesAfter)).toHaveLength(4);
      expect(ofOrganizations(profilesAfter)).toEqual(ofOrganizations(profilesBefore));
      // The memberships need nothing: same rows, same roles, same adjustments.
      expect(await membershipsNow()).toEqual(membershipsBefore);

      // Run the migration's SQL a second time: nothing changes.
      const statements = statementsOf();
      expect(statements).toHaveLength(1);
      for (const statement of statements) {
        const result = await areasPool.query(statement);
        expect(result.rowCount).toBe(0);
      }
      expect(await profilesNow()).toEqual(profilesAfter);
      expect(await membershipsNow()).toEqual(membershipsBefore);
    } finally {
      rmSync(before, { recursive: true, force: true });
      rmSync(through, { recursive: true, force: true });
      await areasPool.end();
    }
  });

  it("gives a profile only the areas it lacks, whatever it already holds, and writes only a profile of the platform", async () => {
    const PARTIAL_DB = "bevox_areas_in_profiles_partial_test";
    await pool.query(`CREATE DATABASE ${PARTIAL_DB}`);
    const partialPool = new pg.Pool({ connectionString: databaseUrl(PARTIAL_DB), max: 2 });
    try {
      await migrate(drizzle(partialPool), { migrationsFolder: "./db/migrations" });
      const profilesNow = async () =>
        (
          await partialPool.query<Record<string, unknown>>(
            `SELECT * FROM access_profiles ORDER BY id`,
          )
        ).rows;
      const byId = (rows: Array<Record<string, unknown>>, id: string) =>
        rows.find((r) => r["id"] === id)!;
      const namesOf = (row: Record<string, unknown>) =>
        (row["modules"] as Array<{ module: string }>).map((m) => m.module);
      const [statement] = statementsOf();

      // A database migrated from zero, with nothing else in it: the four
      // platform profiles are the code's, and there is no other profile.
      const { rows: fresh } = await partialPool.query(
        `SELECT id, key, name, role, modules, organization_id, revision
           FROM access_profiles
          ORDER BY key`,
      );
      expect(fresh).toEqual(fromZero());

      // Reception lost two of its areas (and its FAQ): only the two it lacks
      // come back, once, after what it holds.
      await partialPool.query(
        `UPDATE access_profiles
            SET modules = '[{"module": "diagnostic", "hidden": []}, {"module": "services", "hidden": []}, {"module": "agenda", "hidden": []}]'::jsonb
          WHERE id = $1`,
        [idOf("reception")],
      );
      const wasPartial = await profilesNow();
      const first = await partialPool.query(statement!);
      expect(first.rowCount).toBe(1);
      const afterPartial = await profilesNow();
      const reception = byId(afterPartial, idOf("reception"));
      expect(namesOf(reception)).toEqual([
        "diagnostic",
        "services",
        "agenda",
        "professionals",
        "customers",
      ]);
      expect(reception["revision"]).toBe(
        (byId(wasPartial, idOf("reception"))["revision"] as number) + 1,
      );
      for (const key of ["owner", "admin", "professional"]) {
        expect(byId(afterPartial, idOf(key)), key).toEqual(byId(wasPartial, idOf(key)));
      }
      expect((await partialPool.query(statement!)).rowCount).toBe(0);
      expect(await profilesNow()).toEqual(afterPartial);

      // A row with the id of a platform profile that belongs to an
      // organization is not a platform profile: it is left alone, lacking
      // every area. (No such row exists outside this test.)
      const org = (
        await partialPool.query<{ id: string }>(
          `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
           VALUES (uuid_generate_v7(),'Org Areas C','Org Areas C','clinic','America/Sao_Paulo',
                   'BRL','pt-BR')
           RETURNING id`,
        )
      ).rows[0]!.id;
      await partialPool.query(
        `UPDATE access_profiles
            SET organization_id = $2, key = NULL,
                modules = '[{"module": "diagnostic", "hidden": []}]'::jsonb
          WHERE id = $1`,
        [idOf("professional"), org],
      );
      const wasOwned = await profilesNow();
      expect((await partialPool.query(statement!)).rowCount).toBe(0);
      expect(await profilesNow()).toEqual(wasOwned);
      expect(namesOf(byId(wasOwned, idOf("professional")))).toEqual(["diagnostic"]);
    } finally {
      await partialPool.end();
    }
  });
});

describe("0047 gives the platform profiles owner, admin and reception the approvals and the conversations", () => {
  const WAITING_TAG = "0047_approvals_conversations_in_profiles";
  const WAITING_SQL = `./db/migrations/${WAITING_TAG}.sql`;
  /** The two areas, in the order they are appended. */
  const WAITING = ["approvals", "conversations"];
  const BOTH = WAITING.map((module) => ({ module, hidden: [] }));
  /** The platform profiles that get them. The professional is not one. */
  const HOLDERS = ["owner", "admin", "reception"];

  const idOf = (key: string) => PLATFORM_PROFILES.find((p) => p.key === key)!.id;
  const FOUR_IDS = PLATFORM_PROFILES.map((p) => p.id);
  const statementsOf = () =>
    readFileSync(WAITING_SQL, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
  const namesOf = (row: Record<string, unknown>) =>
    (row["modules"] as Array<{ module: string }>).map((m) => m.module);
  const waitingOf = (row: Record<string, unknown>) =>
    namesOf(row).filter((name) => WAITING.includes(name));

  /**
   * Two organizations with what a business makes for itself: profiles of its
   * own (one with the name and the modules of the platform's reception, one
   * for its professionals, one of a manager, one with no module) and
   * memberships of every kind (of a platform profile with adjustments of its
   * own, of a profile of the organization, of the platform's professional,
   * and an invited one).
   */
  async function seedBusinesses(target: pg.Pool): Promise<void> {
    const ids = (
      await target.query<
        Record<
          | "orgA"
          | "orgB"
          | "ana"
          | "bruno"
          | "carla"
          | "davi"
          | "elisa"
          | "anaM"
          | "brunoM"
          | "carlaM"
          | "daviM"
          | "elisaM"
          | "desk"
          | "namesake"
          | "chairs"
          | "empty"
          | "manager",
          string
        >
      >(
        `SELECT uuid_generate_v7() AS "orgA", uuid_generate_v7() AS "orgB",
                uuid_generate_v7() AS ana, uuid_generate_v7() AS bruno,
                uuid_generate_v7() AS carla, uuid_generate_v7() AS davi,
                uuid_generate_v7() AS elisa, uuid_generate_v7() AS "anaM",
                uuid_generate_v7() AS "brunoM", uuid_generate_v7() AS "carlaM",
                uuid_generate_v7() AS "daviM", uuid_generate_v7() AS "elisaM",
                uuid_generate_v7() AS desk, uuid_generate_v7() AS namesake,
                uuid_generate_v7() AS chairs, uuid_generate_v7() AS empty,
                uuid_generate_v7() AS manager`,
      )
    ).rows[0]!;
    await target.query(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
       VALUES ($1,'Org Waiting A','Org Waiting A','clinic','America/Sao_Paulo','BRL','pt-BR'),
              ($2,'Org Waiting B','Org Waiting B','clinic','America/Sao_Paulo','BRL','pt-BR')`,
      [ids.orgA, ids.orgB],
    );
    await target.query(
      `INSERT INTO access_profiles (id, organization_id, name, role, modules, revision)
       VALUES ($1, $6, 'Front desk', 'operator',
               '[{"module": "faq", "hidden": ["faq.import"]}]'::jsonb, 4),
              ($2, $6, 'Recepção', 'operator',
               '[{"module": "diagnostic", "hidden": []}, {"module": "faq", "hidden": ["faq.import", "faq.evaluation", "faq.audit", "faq.audit.chat", "faq.starter"]}]'::jsonb, 1),
              ($3, $6, 'Chairs', 'professional_viewer',
               '[{"module": "diagnostic", "hidden": []}]'::jsonb, 3),
              ($4, $7, 'Empty', 'professional_viewer', '[]'::jsonb, 1),
              ($5, $7, 'Manager', 'owner',
               '[{"module": "diagnostic", "hidden": []}, {"module": "faq", "hidden": []}, {"module": "team", "hidden": []}]'::jsonb, 2)`,
      [ids.desk, ids.namesake, ids.chairs, ids.empty, ids.manager, ids.orgA, ids.orgB],
    );
    await target.query(
      `INSERT INTO people (id, name)
       VALUES ($1, 'Ana Example'), ($2, 'Bruno Example'), ($3, 'Carla Example'),
              ($4, 'Davi Example'), ($5, 'Elisa Example')`,
      [ids.ana, ids.bruno, ids.carla, ids.davi, ids.elisa],
    );
    await target.query(
      `INSERT INTO memberships
         (id, person_id, organization_id, profile_id, adjustments, role, status)
       VALUES ($1, $2, $11, $13, '{"remove_modules": ["faq"]}'::jsonb, 'operator', 'active'),
              ($3, $4, $11, $14, '{}'::jsonb, 'operator', 'active'),
              ($5, $6, $11, $15, '{}'::jsonb, 'professional_viewer', 'active'),
              ($7, $8, $12, $16, '{"hide": ["team.profiles"]}'::jsonb, 'owner', 'active'),
              ($9, $10, $12, $13, '{}'::jsonb, 'operator', 'invited')`,
      [
        ids.anaM,
        ids.ana,
        ids.brunoM,
        ids.bruno,
        ids.carlaM,
        ids.carla,
        ids.daviM,
        ids.davi,
        ids.elisaM,
        ids.elisa,
        ids.orgA,
        ids.orgB,
        idOf("reception"),
        ids.desk,
        idOf("professional"),
        idOf("owner"),
      ],
    );
    // The revision goes up by one from whatever it is, not to a fixed number.
    await target.query(`UPDATE access_profiles SET revision = 7 WHERE id = $1`, [
      idOf("reception"),
    ]);
  }

  const profilesOf = async (target: pg.Pool) =>
    (await target.query<Record<string, unknown>>(`SELECT * FROM access_profiles ORDER BY id`)).rows;
  const membershipsOf = async (target: pg.Pool) =>
    (await target.query(`SELECT * FROM memberships ORDER BY id`)).rows;
  const byKey = (rows: Array<Record<string, unknown>>, key: string) =>
    rows.find((r) => r["key"] === key)!;
  const ofOrganizations = (rows: Array<Record<string, unknown>>) =>
    rows.filter((r) => r["organization_id"] !== null);

  it("from zero: owner, admin and reception hold both, last in their list, and the professional holds neither", async () => {
    const { rows } = await pool.query<Record<string, unknown>>(
      `SELECT id, key, role, modules FROM access_profiles WHERE id = ANY($1) ORDER BY key`,
      [FOUR_IDS],
    );
    expect(rows.map((r) => r["key"])).toEqual(["admin", "owner", "professional", "reception"]);
    for (const key of HOLDERS) {
      const row = byKey(rows, key);
      expect(row["modules"], key).toEqual(PLATFORM_PROFILES.find((p) => p.key === key)!.modules);
      expect((row["modules"] as unknown[]).slice(-2), key).toEqual(BOTH);
      expect(waitingOf(row), key).toEqual(WAITING);
      expect(["owner", "admin", "operator"], key).toContain(row["role"]);
    }
    const professional = byKey(rows, "professional");
    expect(professional["role"]).toBe("professional_viewer");
    expect(professional["modules"]).toEqual([
      { module: "diagnostic", hidden: [] },
      { module: "agenda", hidden: [] },
    ]);
    // No platform profile below the reception's role holds either.
    const { rows: below } = await pool.query(
      `SELECT key FROM access_profiles
        WHERE organization_id IS NULL
          AND role = 'professional_viewer'
          AND (modules @> '[{"module": "approvals"}]'::jsonb
               OR modules @> '[{"module": "conversations"}]'::jsonb)`,
    );
    expect(below).toEqual([]);
  });

  it("on a database with businesses in it: gives both once to the three, leaves the professional, every profile of a business and every membership as they were, and runs twice without a change", async () => {
    const WAITING_DB = "bevox_waiting_in_profiles_test";
    await pool.query(`CREATE DATABASE ${WAITING_DB}`);
    const waitingPool = new pg.Pool({ connectionString: databaseUrl(WAITING_DB), max: 2 });
    const before = migrationsBefore(WAITING_TAG);
    try {
      await migrate(drizzle(waitingPool), { migrationsFolder: before });
      await seedBusinesses(waitingPool);

      // Before 0047: the platform profiles as 0046 left them.
      const profilesBefore = await profilesOf(waitingPool);
      expect(profilesBefore).toHaveLength(9);
      for (const p of PLATFORM_PROFILES) {
        expect(byKey(profilesBefore, p.key)["modules"], p.key).toEqual(
          p.modules.filter((m) => WRITTEN_BY_0046.includes(m.module)),
        );
        expect(waitingOf(byKey(profilesBefore, p.key)), p.key).toEqual([]);
      }
      const membershipsBefore = await membershipsOf(waitingPool);
      expect(membershipsBefore).toHaveLength(5);

      // 0047 (and the index of 0048) through the migrator.
      await migrate(drizzle(waitingPool), { migrationsFolder: "./db/migrations" });
      const profilesAfter = await profilesOf(waitingPool);
      expect(profilesAfter).toHaveLength(9);

      for (const key of HOLDERS) {
        const after = byKey(profilesAfter, key);
        const was = byKey(profilesBefore, key);
        // What was there, in its order, then the two: the code's list.
        expect(after["modules"], key).toEqual([...(was["modules"] as unknown[]), ...BOTH]);
        expect(after["modules"], key).toEqual(
          PLATFORM_PROFILES.find((p) => p.key === key)!.modules,
        );
        expect(after["revision"], key).toBe((was["revision"] as number) + 1);
        expect((after["updated_at"] as Date).getTime(), key).toBeGreaterThanOrEqual(
          (was["updated_at"] as Date).getTime(),
        );
        const { modules: _m, revision: _r, updated_at: _u, ...rest } = after;
        const { modules: _wm, revision: _wr, updated_at: _wu, ...wasRest } = was;
        expect(rest, key).toEqual(wasRest);
      }
      expect(byKey(profilesAfter, "reception")["revision"]).toBe(8);
      expect(byKey(profilesAfter, "owner")["revision"]).toBe(4);

      // The professional's profile is as it was, row for row: not even its
      // revision or its time of change moved.
      expect(byKey(profilesAfter, "professional")).toEqual(byKey(profilesBefore, "professional"));
      expect(waitingOf(byKey(profilesAfter, "professional"))).toEqual([]);

      // The profiles the two organizations made are as they were, row for
      // row: none gained either area, not the one named and filled as the
      // platform's reception, not the manager's.
      expect(ofOrganizations(profilesAfter)).toHaveLength(5);
      expect(ofOrganizations(profilesAfter)).toEqual(ofOrganizations(profilesBefore));
      for (const row of ofOrganizations(profilesAfter)) {
        expect(waitingOf(row), String(row["name"])).toEqual([]);
      }
      // The memberships need nothing: same rows, same roles, same adjustments.
      expect(await membershipsOf(waitingPool)).toEqual(membershipsBefore);

      // Run the migration's SQL a second time: nothing changes.
      const statements = statementsOf();
      expect(statements).toHaveLength(1);
      for (const statement of statements) {
        const result = await waitingPool.query(statement);
        expect(result.rowCount).toBe(0);
      }
      expect(await profilesOf(waitingPool)).toEqual(profilesAfter);
      expect(await membershipsOf(waitingPool)).toEqual(membershipsBefore);

      // Run the migrator a second time: it has nothing left to apply.
      await migrate(drizzle(waitingPool), { migrationsFolder: "./db/migrations" });
      expect(await profilesOf(waitingPool)).toEqual(profilesAfter);
      expect(await membershipsOf(waitingPool)).toEqual(membershipsBefore);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await waitingPool.end();
    }
  });

  it("on a database two releases behind, with rows: 0045 to 0048 in one run end in the code's profiles and touch nothing a business made", async () => {
    const BEHIND_DB = "bevox_waiting_behind_test";
    await pool.query(`CREATE DATABASE ${BEHIND_DB}`);
    const behindPool = new pg.Pool({ connectionString: databaseUrl(BEHIND_DB), max: 2 });
    const before = migrationsBefore("0045_areas_revision_and_indexes");
    try {
      await migrate(drizzle(behindPool), { migrationsFolder: before });
      await seedBusinesses(behindPool);
      const profilesBefore = await profilesOf(behindPool);
      for (const p of PLATFORM_PROFILES) {
        expect(byKey(profilesBefore, p.key)["modules"], p.key).toEqual(
          p.modules.filter((m) => WRITTEN_BY_0042.includes(m.module)),
        );
      }
      const membershipsBefore = await membershipsOf(behindPool);

      await migrate(drizzle(behindPool), { migrationsFolder: "./db/migrations" });
      const profilesAfter = await profilesOf(behindPool);
      for (const p of PLATFORM_PROFILES) {
        const after = byKey(profilesAfter, p.key);
        const was = byKey(profilesBefore, p.key);
        expect(after["modules"], p.key).toEqual(p.modules);
        // 0046 wrote the four; 0047 wrote three of them.
        expect(after["revision"], p.key).toBe(
          (was["revision"] as number) + (HOLDERS.includes(p.key) ? 2 : 1),
        );
      }
      expect(waitingOf(byKey(profilesAfter, "professional"))).toEqual([]);
      expect(ofOrganizations(profilesAfter)).toEqual(ofOrganizations(profilesBefore));
      expect(await membershipsOf(behindPool)).toEqual(membershipsBefore);

      // The migrator again, and the SQL of 0047 again: nothing changes.
      await migrate(drizzle(behindPool), { migrationsFolder: "./db/migrations" });
      for (const statement of statementsOf()) {
        expect((await behindPool.query(statement)).rowCount).toBe(0);
      }
      expect(await profilesOf(behindPool)).toEqual(profilesAfter);
      expect(await membershipsOf(behindPool)).toEqual(membershipsBefore);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await behindPool.end();
    }
  });

  it("gives a profile only the one it lacks, never writes the professional's, and writes only a profile of the platform", async () => {
    const PARTIAL_DB = "bevox_waiting_partial_test";
    await pool.query(`CREATE DATABASE ${PARTIAL_DB}`);
    const partialPool = new pg.Pool({ connectionString: databaseUrl(PARTIAL_DB), max: 2 });
    try {
      await migrate(drizzle(partialPool), { migrationsFolder: "./db/migrations" });
      const byId = (rows: Array<Record<string, unknown>>, id: string) =>
        rows.find((r) => r["id"] === id)!;
      const [statement] = statementsOf();

      // From zero the SQL has nothing to do.
      const fresh = await profilesOf(partialPool);
      expect(fresh).toHaveLength(4);
      expect((await partialPool.query(statement!)).rowCount).toBe(0);
      expect(await profilesOf(partialPool)).toEqual(fresh);

      // Reception holds the conversations already and lacks the approvals:
      // only the one it lacks comes, once, after what it holds.
      await partialPool.query(
        `UPDATE access_profiles
            SET modules = '[{"module": "conversations", "hidden": []}, {"module": "diagnostic", "hidden": []}]'::jsonb
          WHERE id = $1`,
        [idOf("reception")],
      );
      // The owner lacks both: both come, the approvals first.
      await partialPool.query(
        `UPDATE access_profiles
            SET modules = '[{"module": "team", "hidden": ["team.agenda"]}]'::jsonb
          WHERE id = $1`,
        [idOf("owner")],
      );
      // The professional's profile lost everything: it is never written.
      await partialPool.query(`UPDATE access_profiles SET modules = '[]'::jsonb WHERE id = $1`, [
        idOf("professional"),
      ]);
      const wasPartial = await profilesOf(partialPool);
      const first = await partialPool.query(statement!);
      expect(first.rowCount).toBe(2);
      const afterPartial = await profilesOf(partialPool);
      const reception = byId(afterPartial, idOf("reception"));
      expect(namesOf(reception)).toEqual(["conversations", "diagnostic", "approvals"]);
      expect(reception["revision"]).toBe(
        (byId(wasPartial, idOf("reception"))["revision"] as number) + 1,
      );
      const owner = byId(afterPartial, idOf("owner"));
      expect(owner["modules"]).toEqual([{ module: "team", hidden: ["team.agenda"] }, ...BOTH]);
      expect(owner["revision"]).toBe((byId(wasPartial, idOf("owner"))["revision"] as number) + 1);
      for (const key of ["admin", "professional"]) {
        expect(byId(afterPartial, idOf(key)), key).toEqual(byId(wasPartial, idOf(key)));
      }
      expect(byId(afterPartial, idOf("professional"))["modules"]).toEqual([]);
      expect((await partialPool.query(statement!)).rowCount).toBe(0);
      expect(await profilesOf(partialPool)).toEqual(afterPartial);

      // A row with the id of a platform profile that belongs to an
      // organization is not a platform profile: it is left alone, lacking
      // both. (No such row exists outside this test.)
      const org = (
        await partialPool.query<{ id: string }>(
          `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
           VALUES (uuid_generate_v7(),'Org Waiting C','Org Waiting C','clinic','America/Sao_Paulo',
                   'BRL','pt-BR')
           RETURNING id`,
        )
      ).rows[0]!.id;
      await partialPool.query(
        `UPDATE access_profiles
            SET organization_id = $2, key = NULL,
                modules = '[{"module": "diagnostic", "hidden": []}]'::jsonb
          WHERE id = $1`,
        [idOf("admin"), org],
      );
      const wasOwned = await profilesOf(partialPool);
      expect((await partialPool.query(statement!)).rowCount).toBe(0);
      expect(await profilesOf(partialPool)).toEqual(wasOwned);
      expect(namesOf(byId(wasOwned, idOf("admin")))).toEqual(["diagnostic"]);
    } finally {
      await partialPool.end();
    }
  });
});

describe("0048 an index for the answers that wait for a person's approval", () => {
  const INDEX_TAG = "0048_executions_waiting_approval_index";
  const INDEX_NAME = "executions_org_waiting_approval_idx";
  const statementsOf = () =>
    readFileSync(`./db/migrations/${INDEX_TAG}.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);

  it("executions has the partial index of organization and completion time, only of what waits for approval", async () => {
    const { rows } = await pool.query<{
      indexdef: string;
      indisunique: boolean;
      predicate: string | null;
    }>(
      `SELECT i.indexdef, x.indisunique, pg_get_expr(x.indpred, x.indrelid) AS predicate
         FROM pg_indexes i
         JOIN pg_class c ON c.relname = i.indexname
         JOIN pg_index x ON x.indexrelid = c.oid
        WHERE i.tablename = 'executions' AND i.indexname = $1`,
      [INDEX_NAME],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(
      /ON public\.executions USING btree \(organization_id, completed_at\) WHERE \(status = 'waiting_approval'::text\)$/,
    );
    expect(rows[0]!.indisunique).toBe(false);
    expect(rows[0]!.predicate).toBe("(status = 'waiting_approval'::text)");
    // The status it names is one the table accepts.
    const { rows: check } = await pool.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(oid) AS definition
         FROM pg_constraint WHERE conname = 'executions_status_check'`,
    );
    expect(check[0]!.definition).toContain("'waiting_approval'");
  });

  it("the conversations that wait for a person keep the index they had", async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'conversations' AND indexname = 'conversations_org_status_idx'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(
      /ON public\.conversations USING btree \(organization_id, status\)$/,
    );
  });

  it("the migration only adds: one index, nothing dropped or changed, no column", () => {
    const statements = statementsOf();
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(
      new RegExp(`^CREATE INDEX "${INDEX_NAME}" ON "executions" USING btree `),
    );
    expect(statements[0]).not.toMatch(
      /\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME|INSERT|ALTER|UNIQUE)\b/,
    );
  });

  it("applies on a database that already holds executions, keeps each as it was, serves the queue's read, and the migrator runs twice without a change", async () => {
    const INDEX_DB = "bevox_waiting_approval_index_test";
    await pool.query(`CREATE DATABASE ${INDEX_DB}`);
    const indexPool = new pg.Pool({ connectionString: databaseUrl(INDEX_DB), max: 2 });
    const before = migrationsBefore(INDEX_TAG);
    try {
      await migrate(drizzle(indexPool), { migrationsFolder: before });
      const ids = (
        await indexPool.query<
          Record<"orgA" | "orgB" | "customerA" | "customerB" | "talkA" | "talkB", string>
        >(
          `SELECT uuid_generate_v7() AS "orgA", uuid_generate_v7() AS "orgB",
                  uuid_generate_v7() AS "customerA", uuid_generate_v7() AS "customerB",
                  uuid_generate_v7() AS "talkA", uuid_generate_v7() AS "talkB"`,
        )
      ).rows[0]!;
      await indexPool.query(
        `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale)
         VALUES ($1,'Org Queue A','Org Queue A','clinic','America/Sao_Paulo','BRL','pt-BR'),
                ($2,'Org Queue B','Org Queue B','clinic','America/Sao_Paulo','BRL','pt-BR')`,
        [ids.orgA, ids.orgB],
      );
      await indexPool.query(
        `INSERT INTO customers (id, organization_id, full_name)
         VALUES ($1, $3, 'Ana Example'), ($2, $4, 'Bruno Example')`,
        [ids.customerA, ids.customerB, ids.orgA, ids.orgB],
      );
      await indexPool.query(
        `INSERT INTO conversations (id, organization_id, customer_id, status, current_owner_type)
         VALUES ($1, $3, $5, 'open', 'ai'), ($2, $4, $6, 'waiting_human', 'queue')`,
        [ids.talkA, ids.talkB, ids.orgA, ids.orgB, ids.customerA, ids.customerB],
      );
      // Answers in every state a queue meets: three that wait in A (written
      // out of order), one that waits in B, and others that are over or not
      // yet answered.
      const seed = async (
        org: string,
        talk: string,
        status: string,
        completedAt: string | null,
      ): Promise<string> =>
        (
          await indexPool.query<{ id: string }>(
            `INSERT INTO executions
               (id, organization_id, conversation_id, execution_mode, status,
                execution_token_hash, processing_endpoint_url, processing_timeout_ms,
                completed_at, result_payload)
             VALUES (uuid_generate_v7(), $1, $2, 'copilot', $3,
                     md5(random()::text) || md5(random()::text), 'http://h.local', 120000,
                     $4, '{"suggestion_type": "reply"}'::jsonb)
             RETURNING id`,
            [org, talk, status, completedAt],
          )
        ).rows[0]!.id;
      const second = await seed(ids.orgA, ids.talkA, "waiting_approval", "2026-03-02T12:10:00Z");
      const third = await seed(ids.orgA, ids.talkA, "waiting_approval", "2026-03-02T12:20:00Z");
      const first = await seed(ids.orgA, ids.talkA, "waiting_approval", "2026-03-02T12:00:00Z");
      const other = await seed(ids.orgB, ids.talkB, "waiting_approval", "2026-03-02T11:00:00Z");
      await seed(ids.orgA, ids.talkA, "done", "2026-03-02T10:00:00Z");
      await seed(ids.orgA, ids.talkA, "rejected", "2026-03-02T10:30:00Z");
      await seed(ids.orgA, ids.talkA, "expired", "2026-03-01T10:00:00Z");
      await seed(ids.orgA, ids.talkA, "processing", null);

      const rowsNow = async () =>
        (await indexPool.query(`SELECT * FROM executions ORDER BY id`)).rows;
      const indexThere = async () =>
        (await indexPool.query(`SELECT 1 FROM pg_indexes WHERE indexname = $1`, [INDEX_NAME]))
          .rowCount;
      const was = await rowsNow();
      expect(was).toHaveLength(8);
      expect(await indexThere()).toBe(0);

      // 0048 through the migrator.
      await migrate(drizzle(indexPool), { migrationsFolder: "./db/migrations" });
      expect(await indexThere()).toBe(1);
      expect(await rowsNow()).toEqual(was);

      // The read the index is for: what waits in one organization, the
      // oldest first. Never a row of another organization.
      const queueOf = async (org: string) =>
        (
          await indexPool.query<{ id: string }>(
            `SELECT id FROM executions
              WHERE organization_id = $1 AND status = 'waiting_approval'
              ORDER BY completed_at`,
            [org],
          )
        ).rows.map((r) => r.id);
      expect(await queueOf(ids.orgA)).toEqual([first, second, third]);
      expect(await queueOf(ids.orgB)).toEqual([other]);

      // The planner can answer that read from the index alone, in its order.
      const client = await indexPool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL enable_seqscan = off");
        await client.query("SET LOCAL enable_bitmapscan = off");
        await client.query("SET LOCAL enable_sort = off");
        const plan = await client.query<{ "QUERY PLAN": string }>(
          `EXPLAIN SELECT id FROM executions
            WHERE organization_id = '${ids.orgA}' AND status = 'waiting_approval'
            ORDER BY completed_at LIMIT 25`,
        );
        const text = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
        expect(text).toContain(`Index Scan using ${INDEX_NAME}`);
        expect(text).not.toContain("Sort");
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }

      // An answer that stops waiting leaves the queue, and one that starts
      // waiting enters it: the index follows the status.
      await indexPool.query(`UPDATE executions SET status = 'done' WHERE id = $1`, [first]);
      expect(await queueOf(ids.orgA)).toEqual([second, third]);

      // The migrator a second time has nothing left to apply.
      const settled = await rowsNow();
      await migrate(drizzle(indexPool), { migrationsFolder: "./db/migrations" });
      expect(await rowsNow()).toEqual(settled);
      expect(await indexThere()).toBe(1);

      // The statement itself, run again by hand, is refused by the database
      // (the index is there) and changes nothing.
      const [statement] = statementsOf();
      await expect(indexPool.query(statement!)).rejects.toMatchObject({ code: "42P07" });
      expect(await rowsNow()).toEqual(settled);
      expect(await indexThere()).toBe(1);
    } finally {
      rmSync(before, { recursive: true, force: true });
      await indexPool.end();
    }
  });
});
