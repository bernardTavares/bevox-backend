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

// PG16 + pg_uuidv7 empacotado (gen_uuid_v7()). uuid-ossp e pg_trgm vêm do
// contrib padrão do Postgres, presentes nesta imagem.
const PG_IMAGE = "ghcr.io/fboulnois/pg_uuidv7:1.6.0";
const PG_DB = "bevox_backend_test";
const PG_USER = "bevox";
const PG_PASSWORD = "bevox_test_password";

const EXPECTED_TABLES = [
  "organizations",
  "organization_settings",
  "users",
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

  it("status_changed_by is staff, partner or null", async () => {
    const org = await newOrganization();
    for (const author of ["staff", "partner", null]) {
      await pool.query(
        `UPDATE organizations
            SET status_changed_by = $2, status_changed_at = now(), status_reason = 'test'
          WHERE id = $1`,
        [org, author],
      );
    }
    await expect(
      pool.query(`UPDATE organizations SET status_changed_by = 'system' WHERE id = $1`, [org]),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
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
      { column_name: "category", data_type: "text", is_nullable: "YES" },
      { column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO" },
      { column_name: "created_by_id", data_type: "uuid", is_nullable: "YES" },
      { column_name: "created_by_type", data_type: "text", is_nullable: "NO" },
      { column_name: "id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "item_id", data_type: "uuid", is_nullable: "NO" },
      { column_name: "keywords", data_type: "ARRAY", is_nullable: "NO" },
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
      { column_name: "execution_id", data_type: "uuid", is_nullable: "NO", column_default: null },
      { column_name: "id", data_type: "uuid", is_nullable: "NO", column_default: null },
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

  it("faq_unanswered has its three indexes", async () => {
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
    await newUnanswered(org, exec, { status: "expired" });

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
