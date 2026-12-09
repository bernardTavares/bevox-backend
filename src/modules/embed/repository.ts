/**
 * Repository — embedded access (tables `partner_people` and `embed_grants`,
 * and the organization check of a partner). Parameterized SQL with explicit
 * columns; every function takes the database or a transaction handle first.
 * No static `@db` import (flat-dist alias gate, R3).
 *
 * Every time written here is passed in by the caller (its injected clock),
 * never taken from the database clock. A grant code never reaches this
 * file: only its SHA-256.
 */

import { sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";

import type { EmbedDelivery, EmbedRole } from "./schemas.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type EmbedDbOrTx = Db | Tx;

/**
 * The organization's id when it is linked to this partner and active; null
 * otherwise (no such organization, another partner's, or not active), so the
 * caller gives the same answer in every case.
 */
export async function findActivePartnerOrganization(
  db: EmbedDbOrTx,
  partnerId: string,
  organizationId: string,
): Promise<{ id: string } | null> {
  const res = await db.execute(
    sql`SELECT id
          FROM organizations
         WHERE id = ${organizationId}
           AND partner_id = ${partnerId}
           AND status = 'active'`,
  );
  const row = res.rows[0] as { id: unknown } | undefined;
  return row ? { id: String(row.id) } : null;
}

export interface PartnerPersonInput {
  /** Used only when the person is new. */
  id: string;
  partnerId: string;
  organizationId: string;
  externalId: string;
  name: string;
  email: string | null;
  role: EmbedRole;
  seenAt: Date;
}

/**
 * Creates the person of (partner, organization, external id), or updates its
 * name, email, role and `last_seen_at`; `first_seen_at` is kept on update.
 * Returns the person's id.
 */
export async function upsertPartnerPerson(
  db: EmbedDbOrTx,
  input: PartnerPersonInput,
): Promise<{ id: string }> {
  const seenAt = input.seenAt.toISOString();
  const res = await db.execute(
    sql`INSERT INTO partner_people
            (id, partner_id, organization_id, external_id, name, email, role,
             first_seen_at, last_seen_at)
        VALUES (${input.id}, ${input.partnerId}, ${input.organizationId}, ${input.externalId},
                ${input.name}, ${input.email}, ${input.role}::user_role,
                ${seenAt}::timestamptz, ${seenAt}::timestamptz)
        ON CONFLICT (partner_id, organization_id, external_id) DO UPDATE
           SET name = EXCLUDED.name,
               email = EXCLUDED.email,
               role = EXCLUDED.role,
               last_seen_at = EXCLUDED.last_seen_at
     RETURNING id`,
  );
  return { id: String((res.rows[0] as { id: unknown }).id) };
}

export interface EmbedGrantInput {
  id: string;
  partnerId: string;
  organizationId: string;
  personId: string;
  /** At least one name (the request schema guarantees it). */
  modules: readonly string[];
  delivery: EmbedDelivery;
  /** SHA-256 of the code, in hex. Never the code. */
  codeHash: string;
  expiresAt: Date;
  createdAt: Date;
}

/** Stores a grant, not yet redeemed. */
export async function insertEmbedGrant(db: EmbedDbOrTx, input: EmbedGrantInput): Promise<void> {
  const modules = sql.join(
    input.modules.map((name) => sql`${name}`),
    sql`, `,
  );
  await db.execute(
    sql`INSERT INTO embed_grants
            (id, partner_id, organization_id, person_id, modules, delivery, code_hash,
             expires_at, created_at)
        VALUES (${input.id}, ${input.partnerId}, ${input.organizationId}, ${input.personId},
                ARRAY[${modules}]::text[], ${input.delivery}, ${input.codeHash},
                ${input.expiresAt.toISOString()}::timestamptz,
                ${input.createdAt.toISOString()}::timestamptz)`,
  );
}
