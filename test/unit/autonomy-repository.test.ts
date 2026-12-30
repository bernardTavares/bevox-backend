/**
 * Unit — the statements of the autonomy repository
 * (src/modules/autonomy/repository.ts): what each one sends to the database,
 * as text and parameters. The database handle is a recorder; the statements
 * run against a real Postgres in test/integration/autonomy-routes.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization, as a parameter;
 *  - the profile is made once, as `manual_assisted` at revision 1, and one
 *    that exists is left as it is;
 *  - a write sets the fields given and nothing else, raises the revision by
 *    one, and writes only a profile that is still at the revision read;
 *  - the lock is a `FOR UPDATE` on the organization's own profile;
 *  - a stored object that is not an object is read as none;
 *  - the channels with a mode of their own are the organization's, told by
 *    the resolver's own reading of a channel's configuration.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  type AutonomyDbOrTx,
  ensureProfile,
  findProfile,
  listChannelOverrides,
  lockProfile,
  writeProfile,
} from "@/modules/autonomy/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f7000";
const PROFILE = "01890a5d-ac96-774b-bcce-b302099f7001";
const CHANNEL_A = "01890a5d-ac96-774b-bcce-b302099f70a1";
const CHANNEL_B = "01890a5d-ac96-774b-bcce-b302099f70b2";
const CHANNEL_C = "01890a5d-ac96-774b-bcce-b302099f70c3";

const COLUMNS =
  "id, organization_id, current_mode::text AS current_mode, allowed_actions_json, required_approvals_json, confidence_thresholds_json, readiness_score::text AS readiness_score, revision";

const execute = vi.fn();
const db = { execute } as unknown as AutonomyDbOrTx;

function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

const STORED = {
  id: PROFILE,
  organization_id: ORG,
  current_mode: "copilot",
  allowed_actions_json: { "send-message": true },
  required_approvals_json: null,
  confidence_thresholds_json: null,
  readiness_score: null,
  revision: 4,
};

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("the profile", () => {
  it("is read by the organization, with its declared columns and nothing else", async () => {
    execute.mockResolvedValueOnce({
      // Whatever the database handed back, a row never carries more.
      rows: [{ ...STORED, created_at: "2026-01-02", updated_at: "2026-01-03", extra: "x" }],
    });
    expect(await findProfile(db, ORG)).toEqual(STORED);
    expect(sent()).toEqual({
      sql: `SELECT ${COLUMNS} FROM autonomy_profiles WHERE organization_id = $1`,
      params: [ORG],
    });
  });

  it("is null when the organization has none", async () => {
    expect(await findProfile(db, ORG)).toBeNull();
    expect(await lockProfile(db, ORG)).toBeNull();
  });

  it("is locked by a FOR UPDATE on the organization's own row", async () => {
    execute.mockResolvedValueOnce({ rows: [STORED] });
    expect(await lockProfile(db, ORG)).toEqual(STORED);
    expect(sent()).toEqual({
      sql: `SELECT ${COLUMNS} FROM autonomy_profiles WHERE organization_id = $1 FOR UPDATE`,
      params: [ORG],
    });
  });

  it("reads a stored object that is not an object as none, and a score as its text", async () => {
    execute.mockResolvedValueOnce({
      rows: [
        {
          ...STORED,
          allowed_actions_json: ["create-appointment"],
          required_approvals_json: "text",
          confidence_thresholds_json: 3,
          readiness_score: 0.75,
          revision: "9",
        },
      ],
    });
    expect(await findProfile(db, ORG)).toEqual({
      ...STORED,
      allowed_actions_json: null,
      required_approvals_json: null,
      confidence_thresholds_json: null,
      readiness_score: "0.75",
      revision: 9,
    });
  });

  it("is made as manual_assisted at revision 1, and one that exists is left as it is", async () => {
    await ensureProfile(db, ORG);
    const { sql, params } = sent();
    expect(sql).toBe(
      "INSERT INTO autonomy_profiles (id, organization_id, current_mode, revision) VALUES ($1, $2, 'manual_assisted', 1) ON CONFLICT (organization_id) DO NOTHING",
    );
    expect(params).toHaveLength(2);
    // A new id of the server's own kind, never the database's.
    expect(params[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(params[1]).toBe(ORG);
  });
});

describe("a write", () => {
  it("sets the mode and nothing else, raises the revision, and only at the revision read", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ...STORED, current_mode: "copilot", revision: 5 }] });
    const written = await writeProfile(db, ORG, 4, { current_mode: "copilot" });
    expect(written).toEqual({ ...STORED, current_mode: "copilot", revision: 5 });
    expect(sent()).toEqual({
      sql: `UPDATE autonomy_profiles SET current_mode = $1, revision = revision + 1, updated_at = now() WHERE organization_id = $2 AND revision = $3 RETURNING ${COLUMNS}`,
      params: ["copilot", ORG, 4],
    });
  });

  it("sets each stored object given as a parameter, never as part of the statement", async () => {
    await writeProfile(db, ORG, 2, {
      allowed_actions_json: { "create-refund": false },
      required_approvals_json: { "create-refund": "staff" },
      confidence_thresholds_json: { "create-refund": 1 },
    });
    const { sql, params } = sent();
    expect(sql).toBe(
      `UPDATE autonomy_profiles SET allowed_actions_json = $1::jsonb, required_approvals_json = $2::jsonb, confidence_thresholds_json = $3::jsonb, revision = revision + 1, updated_at = now() WHERE organization_id = $4 AND revision = $5 RETURNING ${COLUMNS}`,
    );
    expect(params).toEqual([
      '{"create-refund":false}',
      '{"create-refund":"staff"}',
      '{"create-refund":1}',
      ORG,
      2,
    ]);
    expect(sql).not.toContain("create-refund");
  });

  it("leaves what was not given untouched", async () => {
    await writeProfile(db, ORG, 7, { required_approvals_json: {} });
    const { sql } = sent();
    expect(sql).toContain("SET required_approvals_json = $1::jsonb, revision = revision + 1,");
    for (const column of [
      "current_mode =",
      "allowed_actions_json =",
      "confidence_thresholds_json =",
    ]) {
      expect(sql, column).not.toContain(column);
    }
  });

  it("answers null when no profile of the organization is at that revision", async () => {
    expect(await writeProfile(db, ORG, 4, { current_mode: "copilot" })).toBeNull();
  });
});

describe("the channels with a mode of their own", () => {
  it("are read from the organization's channels only, the oldest first", async () => {
    await listChannelOverrides(db, ORG);
    expect(sent()).toEqual({
      sql: "SELECT id, routing_config_json FROM channel_connections WHERE organization_id = $1 ORDER BY created_at, id",
      params: [ORG],
    });
  });

  it("are those whose configuration the resolver reads a mode from, and no other", async () => {
    execute.mockResolvedValueOnce({
      rows: [
        { id: CHANNEL_A, routing_config_json: { ai_mode_override: "autonomous_supervised" } },
        // No mode of its own.
        { id: CHANNEL_B, routing_config_json: { buffer_enabled: true } },
        // A mode the resolver does not know, and a configuration it cannot
        // read at all: on such a channel the profile's mode is the one used.
        { id: CHANNEL_C, routing_config_json: { ai_mode_override: "fully_autonomous" } },
        {
          id: "01890a5d-ac96-774b-bcce-b302099f70d4",
          routing_config_json: { ai_mode_override: "copilot", buffer_cutoff_seconds: -1 },
        },
        { id: "01890a5d-ac96-774b-bcce-b302099f70e5", routing_config_json: null },
        {
          id: "01890a5d-ac96-774b-bcce-b302099f70f6",
          routing_config_json: { ai_mode_override: "manual_assisted", other: "kept" },
        },
      ],
    });
    expect(await listChannelOverrides(db, ORG)).toEqual([
      { channel_connection_id: CHANNEL_A, mode: "autonomous_supervised" },
      { channel_connection_id: "01890a5d-ac96-774b-bcce-b302099f70f6", mode: "manual_assisted" },
    ]);
  });

  it("is empty for an organization without channels", async () => {
    expect(await listChannelOverrides(db, ORG)).toEqual([]);
  });
});
