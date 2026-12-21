/**
 * Embed grants: one-time codes a partner asks for, so that a person of one of
 * its organizations can open that organization's screens inside the partner's
 * product.
 *
 * A code is 32 random bytes in base64url. It is returned once, by
 * `createGrant`; the table keeps its SHA-256 (hex) only. Bevox's embed server
 * redeems it once, by `redeemGrant`, for a short access token. Every time
 * compared or written comes from the `now` argument, never from the database
 * clock.
 */

import { createHash, randomBytes } from "node:crypto";

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import { errors } from "@/shared/errors.js";
import { normalizeOrigin, PARTNER_PUBLIC_ID_FORMAT } from "@/modules/partners/keys.js";
import { getPartnerByPublicId, listOrigins } from "@/modules/partners/repository.js";
import { effectiveAccess } from "@/modules/team/access.js";
import {
  acceptInvitedMembershipByPartner,
  lockMembership,
} from "@/modules/team/invitations.repository.js";
import {
  PLATFORM_PROFILE_IDS,
  PLATFORM_PROFILE_KEY_BY_ROLE,
} from "@/modules/team/platform-profiles.js";
import {
  findOrCreateMembership,
  findOrCreatePersonByEmail,
  findPartnerPersonAccess,
} from "@/modules/team/repository.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { isModuleName } from "@/shared/module-catalog.js";
import { uuidv7 } from "@/shared/uuid.js";

import { signEmbedAccessToken } from "./access-token.js";
import {
  claimEmbedGrant,
  type ClaimedEmbedGrant,
  type EmbedDbOrTx,
  findActivePartnerOrganization,
  findEmbedRedeemContext,
  findPartnerPersonMembership,
  insertEmbedGrant,
  upsertPartnerPerson,
} from "./repository.js";
import {
  type EmbedAccess,
  type EmbedGrantRequest,
  type EmbedRedeemRequest,
  type PartnerEmbedGrant,
  toEmbedAccess,
  toPartnerEmbedGrant,
} from "./schemas.js";

const CODE_BYTES = 32;

/**
 * Whether embedded access is open for an organization with this status. A
 * suspended organization stays open: only its AI goes quiet, people keep
 * working. A disabled or deleted one is closed. The same rule is written in
 * the SQL of `findActivePartnerOrganization`.
 */
export function organizationOpenToEmbed(status: string): boolean {
  return status === "active" || status === "suspended";
}

/** A new grant code: 32 random bytes, base64url without padding. */
export function newGrantCode(): string {
  return randomBytes(CODE_BYTES).toString("base64url");
}

/** SHA-256 of a grant code, in hex: what the table keeps. */
export function hashGrantCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

/** The partner as it reaches `createGrant`: `req.partner`. */
export interface GrantPartner {
  id: string;
  /** The key's public prefix: what the audit trail records of the key. */
  credential_prefix: string;
}

/**
 * The one refusal of a grant's organization and person: the same 404 for an
 * organization that does not exist, is another partner's or is closed, and
 * for a person whose membership there is disabled. It never says which.
 */
function refuseGrant(body: EmbedGrantRequest) {
  return errors.notFound("Organization", body.organization_id);
}

/**
 * The membership a grant's person is linked to (step 2 of `createGrant`),
 * checked and, when it waits for an invitation, activated. A membership
 * created here is audited as `team.member_registered_by_partner`.
 */
async function ensurePartnerPersonMembership(
  tx: EmbedDbOrTx,
  partner: GrantPartner,
  organizationId: string,
  body: EmbedGrantRequest,
  now: Date,
): Promise<string> {
  let membershipId = await findPartnerPersonMembership(tx, {
    partnerId: partner.id,
    organizationId,
    externalId: body.person.external_id,
  });
  if (membershipId === null) {
    const personId = await findOrCreatePersonByEmail(tx, {
      id: uuidv7(),
      name: body.person.name,
      email: body.person.email ?? null,
      createdAt: now,
    });
    const membership = await findOrCreateMembership(tx, {
      id: uuidv7(),
      personId,
      organizationId,
      role: body.person.role,
      author: { type: "partner", id: partner.id },
      createdAt: now,
    });
    if (membership.created) {
      // Created just now: active, nothing to check. A person's first entry
      // through the partner is an event of the partner: ids and codes only,
      // never a name, an e-mail or a phone.
      await writeAuditEvent(
        tx,
        {
          organizationId,
          entityType: "membership",
          entityId: membership.id,
          action: "team.member_registered_by_partner",
          before: null,
          after: {
            person_id: personId,
            membership_id: membership.id,
            profile_id: PLATFORM_PROFILE_IDS[PLATFORM_PROFILE_KEY_BY_ROLE[body.person.role]],
            role: body.person.role,
            status: "active",
          },
        },
        { kind: "partner", partnerId: partner.id, credentialPrefix: partner.credential_prefix },
      );
      return membership.id;
    }
    membershipId = membership.id;
  }

  const membership = await lockMembership(tx, organizationId, membershipId);
  if (membership === null || membership.status === "disabled") throw refuseGrant(body);
  if (membership.status === "invited") {
    const activated = await acceptInvitedMembershipByPartner(tx, {
      organizationId,
      membershipId,
      partnerId: partner.id,
      at: now,
    });
    if (activated) {
      await writeAuditEvent(
        tx,
        {
          organizationId,
          entityType: "membership",
          entityId: membershipId,
          action: "team.invitation_accepted",
          before: { status: "invited" },
          after: {
            status: "active",
            person_id: membership.person_id,
            invitation_id: activated.invitation_id,
          },
        },
        { kind: "partner", partnerId: partner.id, credentialPrefix: partner.credential_prefix },
      );
    }
  }
  return membershipId;
}

/**
 * Creates a grant for the person of the request, in the partner's
 * organization:
 *  1. the organization must be linked to the partner and open to embedded
 *     access (active or suspended); otherwise the same 404 whether it does
 *     not exist, is another partner's or is disabled or deleted;
 *  2. the person has a membership in the organization: a person the
 *     partner sent before keeps the membership it is linked to; a new one is
 *     linked to the membership of the person with its e-mail (ignoring case;
 *     the person is created when there is none, and without an e-mail it is
 *     always a person of its own), created when that person has none there:
 *     the platform profile of the requested role, that role, `active`,
 *     changed by the partner, with the audit event
 *     `team.member_registered_by_partner` by the partner (ids, the profile,
 *     the role and the status; never a name, an e-mail or a phone). A
 *     membership already there, whichever way it was found, is locked and
 *     checked, with no such event: `disabled` is the same 404 as an
 *     unknown organization; `invited` becomes `active` (changed by the
 *     partner: presenting the person counts as accepting the invitation),
 *     its open invitations `accepted`, with the audit event
 *     `team.invitation_accepted` by the partner; `active` is left as it is.
 *     Profile, adjustments and role are never touched: the redeem crosses
 *     them with what the partner asks, so the partner can only ask for less;
 *  3. the partner's person is created, or updated (name, email, role, last
 *     seen); the role written there is the one asked: the redeem uses it as
 *     the partner's request;
 *  4. the grant is stored with the code's hash, the delivery, the modules
 *     the catalog knows (`MODULE_CATALOG`; the others are dropped, not
 *     refused) and an expiry `EMBED_CODE_TTL_SECONDS` after `now`.
 * Steps 1 to 4 run in one transaction. Returns the code (the only time it is
 * seen) and its expiry.
 */
export async function createGrant(
  partner: GrantPartner,
  body: EmbedGrantRequest,
  now: Date,
): Promise<PartnerEmbedGrant> {
  const ttlSeconds = env().EMBED_CODE_TTL_SECONDS;
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const code = newGrantCode();
  // A module this backend does not know is dropped, not refused: the
  // partner's host may already know modules that are not in this backend's
  // catalog yet. The token never carries it.
  const modules = body.modules.filter((name) => isModuleName(name));

  await getDb().transaction(async (tx) => {
    const organization = await findActivePartnerOrganization(tx, partner.id, body.organization_id);
    if (!organization) throw refuseGrant(body);

    const membershipId = await ensurePartnerPersonMembership(
      tx,
      partner,
      organization.id,
      body,
      now,
    );

    const person = await upsertPartnerPerson(tx, {
      id: uuidv7(),
      membershipId,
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
      modules,
      delivery: body.delivery,
      codeHash: hashGrantCode(code),
      expiresAt,
      createdAt: now,
    });
  });

  return toPartnerEmbedGrant({ code, expiresAt });
}

/**
 * Whether the origin the code is redeemed with fits the grant's delivery:
 * `frame` needs an origin that normalizes to one of the partner's; `direct`
 * needs no origin at all (absent or null).
 */
async function originFits(
  grant: ClaimedEmbedGrant,
  origin: string | null,
  normalized: string | null,
): Promise<boolean> {
  if (grant.delivery === "direct") return origin === null;
  if (normalized === null) return false;
  const registered = await listOrigins(getDb(), grant.partner_id);
  return registered.some((row) => row.origin === normalized);
}

/**
 * Redeems a grant code once, for an access token:
 *  1. one statement claims the grant: it is marked redeemed at `now` only
 *     when it exists, is not redeemed yet and has not expired at `now`;
 *  2. with the claimed grant, in this order: the origin fits the delivery
 *     (`frame`: one of the partner's origins after normalization; `direct`:
 *     no origin); the partner is active; the organization is still the
 *     partner's and open to embedded access (active or suspended);
 *  3. the person's membership is read, with its profile and adjustments: it
 *     must be there and `active`;
 *  4. an access token is signed for the person, the partner and the
 *     organization, with the effective access: the stored access crossed
 *     with the partner's request (`effectiveAccess` with `partnerRequest`:
 *     the role last asked, kept on the partner's person, and the grant's
 *     modules). The role is the lower of the two, the modules are the ones
 *     both have, and `hidden` lists the parts of those modules the stored
 *     access hides. The answer carries the same access.
 * Every refusal of 1 to 3 is the same `EMBED_GRANT_INVALID`. A refusal after
 * 1 leaves the grant spent: the claim is not undone. The role guard still
 * reads the membership on every request with the token, so a change of the
 * stored access applies at once.
 *
 * The grant records the origin it was redeemed with, normalized when it
 * normalizes, as sent otherwise.
 */
export async function redeemGrant(
  input: Pick<EmbedRedeemRequest, "code" | "origin">,
  now: Date,
): Promise<EmbedAccess> {
  const origin = input.origin ?? null;
  const normalized = origin === null ? null : normalizeOrigin(origin);

  const db = getDb();
  const grant = await claimEmbedGrant(db, {
    codeHash: hashGrantCode(input.code),
    origin: normalized ?? origin,
    now,
  });
  if (!grant) throw errors.embedGrantInvalid();

  if (!(await originFits(grant, origin, normalized))) throw errors.embedGrantInvalid();

  const context = await findEmbedRedeemContext(db, grant);
  if (!context || context.partner.status !== "active") throw errors.embedGrantInvalid();
  const { organization, person, partner } = context;
  if (
    !organization ||
    organization.partner_id !== partner.id ||
    !organizationOpenToEmbed(organization.status) ||
    !person
  ) {
    throw errors.embedGrantInvalid();
  }

  const stored = await findPartnerPersonAccess(organization.id, person.id, partner.id, db);
  if (!stored || stored.status !== "active") throw errors.embedGrantInvalid();
  const access = effectiveAccess({
    profile: stored.profile,
    adjustments: stored.adjustments,
    partnerRequest: { role: person.role, modules: grant.modules },
  });
  const modules = access.modules.map((entry) => entry.module);
  const hidden = access.modules.flatMap((entry) => entry.hidden);

  const { token, expiresAt } = await signEmbedAccessToken(
    {
      person_id: person.id,
      partner_id: partner.id,
      organization_id: organization.id,
      role: access.role,
      modules,
      hidden,
    },
    now,
  );

  return toEmbedAccess({
    token,
    expiresAt,
    organization: { id: organization.id, name: organization.name },
    person: { ...person, role: access.role },
    partner: { id: partner.id, public_id: partner.public_id },
    modules,
    hidden,
  });
}

/**
 * The origins of an active partner, in the order they were added. An unknown
 * public id, one that does not have the public id format, and a disabled
 * partner all give an empty list: the answer never says whether a partner
 * exists.
 */
export async function listPartnerOrigins(publicId: string): Promise<string[]> {
  if (typeof publicId !== "string" || !PARTNER_PUBLIC_ID_FORMAT.test(publicId)) return [];
  const db = getDb();
  const partner = await getPartnerByPublicId(db, publicId);
  if (!partner || partner.status !== "active") return [];
  const rows = await listOrigins(db, partner.id);
  return rows.map((row) => row.origin);
}
