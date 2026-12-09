/**
 * Embed grants: one-time codes a partner asks for, so that a person of one of
 * its organizations can open that organization's screens inside the partner's
 * product.
 *
 * A code is 32 random bytes in base64url. It is returned once, by
 * `createGrant`; the table keeps its SHA-256 (hex) only. Every time compared
 * or written comes from the `now` argument, never from the database clock.
 */

import { createHash, randomBytes } from "node:crypto";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  findActivePartnerOrganization,
  insertEmbedGrant,
  upsertPartnerPerson,
} from "./repository.js";
import { type EmbedGrantRequest, type PartnerEmbedGrant, toPartnerEmbedGrant } from "./schemas.js";

const CODE_BYTES = 32;

/** A new grant code: 32 random bytes, base64url without padding. */
export function newGrantCode(): string {
  return randomBytes(CODE_BYTES).toString("base64url");
}

/** SHA-256 of a grant code, in hex: what the table keeps. */
export function hashGrantCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

/**
 * Creates a grant for the person of the request, in the partner's
 * organization:
 *  1. the organization must be linked to the partner and active; otherwise
 *     the same 404 whether it does not exist, is another partner's or is not
 *     active;
 *  2. the person is created, or updated (name, email, role, last seen);
 *  3. the grant is stored with the code's hash, the delivery, the modules and
 *     an expiry `EMBED_CODE_TTL_SECONDS` after `now`.
 * Steps 1 to 3 run in one transaction. Returns the code (the only time it is
 * seen) and its expiry.
 */
export async function createGrant(
  partner: { id: string },
  body: EmbedGrantRequest,
  now: Date,
): Promise<PartnerEmbedGrant> {
  const ttlSeconds = env().EMBED_CODE_TTL_SECONDS;
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const code = newGrantCode();

  await getDb().transaction(async (tx) => {
    const organization = await findActivePartnerOrganization(tx, partner.id, body.organization_id);
    if (!organization) throw errors.notFound("Organization", body.organization_id);

    const person = await upsertPartnerPerson(tx, {
      id: uuidv7(),
      partnerId: partner.id,
      organizationId: organization.id,
      externalId: body.person.external_id,
      name: body.person.name,
      email: body.person.email ?? null,
      role: body.person.role,
      seenAt: now,
    });

    await insertEmbedGrant(tx, {
      id: uuidv7(),
      partnerId: partner.id,
      organizationId: organization.id,
      personId: person.id,
      modules: body.modules,
      delivery: body.delivery,
      codeHash: hashGrantCode(code),
      expiresAt,
      createdAt: now,
    });
  });

  return toPartnerEmbedGrant({ code, expiresAt });
}
