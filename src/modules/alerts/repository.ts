/**
 * Repository — alerts module (tables `alert_rules`, `alert_events`,
 * `alert_deliveries`, `alert_rule_changes`). Platform data, not scoped by
 * organization: only staff reads it. Parameterized SQL via getDb() (no
 * static @db import — flat-dist alias gate, R3).
 *
 * The rules are created by code, not by a data migration: one row per kind
 * of the catalog, with the catalog's defaults, inserted when missing.
 */

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { uuidv7 } from "@/shared/uuid.js";

import { ALERT_RULE_CATALOG, ALERT_RULE_KINDS, type AlertRuleKind } from "./rules.js";

export interface AlertRuleRow {
  id: string;
  kind: AlertRuleKind;
  enabled: boolean;
  threshold: number;
  window_minutes: number | null;
  min_sample: number | null;
  channels: string[];
  min_interval_minutes: number;
  created_at: Date;
  updated_at: Date;
}

const RULE_COLUMNS = sql`
  id, kind, enabled, threshold, window_minutes, min_sample, channels,
  min_interval_minutes, created_at, updated_at`;

/**
 * Inserts the rule of every kind that has none, with the catalog's defaults.
 * A rule that exists is left as it is (staff may have changed it). Safe to
 * run concurrently: the unique index on `kind` lets one insert win.
 */
export async function ensureDefaultAlertRules(): Promise<void> {
  const db = getDb();
  for (const kind of ALERT_RULE_KINDS) {
    const d = ALERT_RULE_CATALOG[kind].defaults;
    const channels = sql.join(
      d.channels.map((channel) => sql`${channel}`),
      sql`, `,
    );
    await db.execute(
      sql`INSERT INTO alert_rules
            (id, kind, enabled, threshold, window_minutes, min_sample, channels,
             min_interval_minutes)
          VALUES (${uuidv7()}, ${kind}, true, ${d.threshold}, ${d.windowMinutes}::int,
                  ${d.minSample}::int, ARRAY[${channels}]::text[], ${d.minIntervalMinutes})
          ON CONFLICT (kind) DO NOTHING`,
    );
  }
}

/** Every rule, in the catalog's order of kinds. */
export async function listAlertRules(): Promise<AlertRuleRow[]> {
  const kinds = sql.join(
    ALERT_RULE_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  );
  const res = await getDb().execute(
    sql`SELECT ${RULE_COLUMNS}
          FROM alert_rules
         ORDER BY array_position(ARRAY[${kinds}]::text[], kind)`,
  );
  return res.rows as unknown as AlertRuleRow[];
}
