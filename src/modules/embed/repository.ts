/**
 * Repository — embedded access (tables `partner_people` and `embed_grants`,
 * and the organization check of a partner). The person and the membership a
 * `partner_people` row is linked to are written by the team repository
 * (`src/modules/team/repository.ts`). Parameterized SQL with explicit
 * columns; every function takes the database or a transaction handle first.
 * No static `@db` import (flat-dist alias gate, R3).
 *
 * Every time written here is passed in by the caller (its injected clock),
 * never taken from the database clock. A grant code never reaches this
 * file: only its SHA-256.
 */

import { sql } from "drizzle-orm";

import type { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";

import { EMBED_DELIVERIES, EMBED_ROLES, type EmbedDelivery, type EmbedRole } from "./schemas.js";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type EmbedDbOrTx = Db | Tx;

/**
 * The organization's id when it is linked to this partner and open to
 * embedded access (active or suspended, as `organizationOpenToEmbed` in
 * `grants.ts`); null otherwise (no such organization, another partner's, or
 * disabled or deleted), so the caller gives the same answer in every case.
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
           AND status IN ('active', 'suspended')`,
  );
  const row = res.rows[0] as { id: unknown } | undefined;
  return row ? { id: String(row.id) } : null;
}

/**
 * The membership already linked to the person of (partner, organization,
 * external id), or null when the partner has not sent that person yet.
 */
export async function findPartnerPersonMembership(
  db: EmbedDbOrTx,
  input: { partnerId: string; organizationId: string; externalId: string },
): Promise<string | null> {
  const res = await db.execute(
    sql`SELECT membership_id
          FROM partner_people
         WHERE partner_id = ${input.partnerId}
           AND organization_id = ${input.organizationId}
           AND external_id = ${input.externalId}`,
  );
  const row = res.rows[0] as { membership_id: unknown } | undefined;
  return row && row.membership_id !== null ? String(row.membership_id) : null;
}

export interface PartnerPersonInput {
  /** Used only when the person is new. */
  id: string;
  /** The person's membership in the organization; used only when the row is new. */
  membershipId: string;
  partnerId: string;
  organizationId: string;
  externalId: string;
  name: string;
  email: string | null;
  role: EmbedRole;
  seenAt: Date;
}

/**
 * Creates the person of (partner, organization, external id), linked to
 * `membershipId`, or updates its name, email, role and `last_seen_at`;
 * `first_seen_at` and the membership it is linked to are kept on update. The
 * role written here is what the partner asked last, for information: the
 * access is the membership's (the role guard crosses it with the token).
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
             first_seen_at, last_seen_at, membership_id)
        VALUES (${input.id}, ${input.partnerId}, ${input.organizationId}, ${input.externalId},
                ${input.name}, ${input.email}, ${input.role}::user_role,
                ${seenAt}::timestamptz, ${seenAt}::timestamptz, ${input.membershipId})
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

// ---------------------------------------------------------------------------
// Redeem
// ---------------------------------------------------------------------------

/** A grant just claimed by `claimEmbedGrant`. */
export interface ClaimedEmbedGrant {
  id: string;
  partner_id: string;
  organization_id: string;
  person_id: string;
  modules: string[];
  delivery: EmbedDelivery;
}

/**
 * Marks the grant of this code hash as redeemed at `now`, from `origin`, in
 * one statement, only when it is not redeemed yet and has not expired at
 * `now`. Of concurrent calls for one code, exactly one gets the row; the
 * others (and every later call) get null, as does an unknown or expired
 * code. Runs on its own (not in a caller's transaction) so that the claim
 * stays even when a later check refuses the redeem.
 */
export async function claimEmbedGrant(
  db: EmbedDbOrTx,
  input: { codeHash: string; origin: string | null; now: Date },
): Promise<ClaimedEmbedGrant | null> {
  const now = input.now.toISOString();
  const res = await db.execute(
    sql`UPDATE embed_grants
           SET redeemed_at = ${now}::timestamptz,
               redeemed_origin = ${input.origin}
         WHERE code_hash = ${input.codeHash}
           AND redeemed_at IS NULL
           AND expires_at > ${now}::timestamptz
     RETURNING id, partner_id, organization_id, person_id, modules, delivery`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const modules = row["modules"];
  const delivery = row["delivery"];
  if (!Array.isArray(modules) || !(EMBED_DELIVERIES as readonly unknown[]).includes(delivery)) {
    throw errors.internal("embed: unexpected grant row");
  }
  return {
    id: String(row["id"]),
    partner_id: String(row["partner_id"]),
    organization_id: String(row["organization_id"]),
    person_id: String(row["person_id"]),
    modules: modules.map(String),
    delivery: delivery as EmbedDelivery,
  };
}

/** What a redeem checks and shows, read after the claim. */
export interface EmbedRedeemContext {
  partner: { id: string; public_id: string; status: string };
  /** Null when the organization does not exist. */
  organization: { id: string; name: string; status: string; partner_id: string | null } | null;
  /** Null when the person does not exist. */
  person: { id: string; external_id: string; name: string; role: EmbedRole } | null;
}

/**
 * The partner, the organization and the person of a claimed grant, with what
 * the redeem checks (statuses, the organization's partner) and what it shows
 * (names). Null when the partner does not exist.
 */
export async function findEmbedRedeemContext(
  db: EmbedDbOrTx,
  grant: Pick<ClaimedEmbedGrant, "partner_id" | "organization_id" | "person_id">,
): Promise<EmbedRedeemContext | null> {
  const res = await db.execute(
    sql`SELECT p.id AS partner_id, p.public_id AS partner_public_id, p.status AS partner_status,
               o.id AS organization_id, o.name AS organization_name,
               o.status AS organization_status, o.partner_id AS organization_partner_id,
               pp.id AS person_id, pp.external_id AS person_external_id,
               pp.name AS person_name, pp.role AS person_role
          FROM partners p
          LEFT JOIN organizations o ON o.id = ${grant.organization_id}
          LEFT JOIN partner_people pp ON pp.id = ${grant.person_id}
         WHERE p.id = ${grant.partner_id}`,
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  const text = (key: string) => String(row[key]);
  const role = row["person_role"];
  return {
    partner: {
      id: text("partner_id"),
      public_id: text("partner_public_id"),
      status: text("partner_status"),
    },
    organization:
      row["organization_id"] === null || row["organization_id"] === undefined
        ? null
        : {
            id: text("organization_id"),
            name: text("organization_name"),
            status: text("organization_status"),
            partner_id:
              row["organization_partner_id"] === null ||
              row["organization_partner_id"] === undefined
                ? null
                : text("organization_partner_id"),
          },
    person:
      row["person_id"] === null ||
      row["person_id"] === undefined ||
      !(EMBED_ROLES as readonly unknown[]).includes(role)
        ? null
        : {
            id: text("person_id"),
            external_id: text("person_external_id"),
            name: text("person_name"),
            role: role as EmbedRole,
          },
  };
}
