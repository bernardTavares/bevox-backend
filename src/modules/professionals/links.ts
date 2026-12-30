/**
 * The services a professional is linked to (`PUT …/professionals/:id/services`):
 * the whole set replaced.
 *
 * How the calculation of free slots reads the links
 * (`calendar/availability.ts`), service by service: a service that no
 * professional who receives appointments is linked to is offered with every
 * one of them; once somebody is linked to it, only with those linked. So a
 * link is never only about the professional it names: the first link of a
 * service closes it to everybody else, and removing its last link opens it
 * to everybody again. Nothing of that is refused or mended here: the set
 * sent is the set stored.
 *
 * A write, in one transaction and in this order: the professional's lock
 * (404 for one that is not the organization's); the revision the caller read
 * (409 `PROFESSIONAL_VERSION_CONFLICT` with the current one); the services
 * sent, each of which must be a service of the organization, active or not;
 * the stored links; then, only when the set sent differs from them, the rows,
 * the professional's revision (one for it, its hours and its services) and
 * the audit event. A set equal to the stored one writes nothing.
 *
 * **A service of another organization and an id nobody has are the same
 * refusal** (400 `INVALID_INPUT`), which names the place of the id in the
 * list sent and nothing else: the one statement that looks at the services
 * reads only the organization's own, so nothing here can tell the two apart,
 * and no row, name or id of another organization's service is ever read.
 *
 * **A link that stays is not written to.** It carries what the set does not
 * say (whether it is the professional's primary service, a price and a
 * duration of its own): only the links that leave are removed and only the
 * new ones are added.
 *
 * The links are read and removed by the professional alone, once the
 * professional is known to be the organization's, as the calculation reads
 * them. A link that is not the organization's on both ends (a row that names
 * another organization, or points at another organization's service; none is
 * ever written here) is counted without being read, is not kept, and is
 * named nowhere.
 *
 * Two professionals saved at once never wait for each other, whatever the
 * services and their order: the only row a save locks for itself is its own
 * professional's, and the only rows it writes are that professional's links.
 * Making a link holds each service's row only against its deletion, which
 * any number of saves hold together. The new links enter in the order of
 * their ids all the same, so that a save never holds services in an order
 * another save holds them in the other way round.
 *
 * Audit event, entity `professional`: `professional.services_changed`, with
 * `added` and `removed`, the ids of the organization's services that entered
 * and left.
 *
 * Nothing here logs.
 */
import { sql, type SQL } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  PROFESSIONAL_AUDIT_ENTITY,
  PROFESSIONAL_SERVICES_CHANGED,
  type ProfessionalsCaller,
  professionalVersionConflict,
  requireProfessionalsMinimum,
} from "./policy.js";
import { lockProfessional, type ProfessionalsDbOrTx, writeProfessional } from "./repository.js";
import type { ProfessionalCardView, ProfessionalServicesPutBody } from "./schemas.js";
import { getProfessional } from "./service.js";

/** What a new set changes: the services that enter and leave, and the links that are nobody's. */
export interface LinkPlan {
  /** The services to link, by id. */
  added: string[];
  /** The organization's services to unlink, by id. */
  removed: string[];
  /** How many links of the professional are not the organization's on both ends. */
  strays: number;
}

/**
 * What the set sent changes. `stored` has one entry for each link of the
 * professional: the service's id, or null for a link that is not the
 * organization's on both ends. Nothing added, nothing removed and no stray
 * is a set equal to the stored one.
 */
export function planLinks(
  stored: ReadonlyArray<string | null>,
  wanted: readonly string[],
): LinkPlan {
  const own = new Set(stored.filter((id): id is string => id !== null));
  const sent = new Set(wanted);
  return {
    added: [...sent].filter((id) => !own.has(id)).sort(),
    removed: [...own].filter((id) => !sent.has(id)).sort(),
    strays: stored.length - own.size,
  };
}

function uuidArray(values: readonly string[]): SQL {
  if (values.length === 0) return sql`'{}'::uuid[]`;
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::uuid[]`;
}

/**
 * Which of the ids are services of the organization, active or not. Only
 * the organization's own services are read: an id of another organization's
 * service comes back as an id nobody has.
 */
async function organizationServices(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const res = await tx.execute(
    sql`SELECT id
          FROM services
         WHERE organization_id = ${organizationId} AND id = ANY(${uuidArray(ids)})`,
  );
  return new Set((res.rows as Array<{ id: unknown }>).map((row) => String(row.id)));
}

/**
 * One entry for each link of a professional of the organization: the
 * service's id when the link and the service are the organization's, null
 * otherwise. Read by the professional alone, through the professional's own
 * organization. The caller holds the professional's lock.
 */
async function readStoredLinks(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
): Promise<Array<string | null>> {
  const res = await tx.execute(
    sql`SELECT CASE WHEN ps.organization_id = p.organization_id
                     AND s.organization_id = p.organization_id
                    THEN ps.service_id END AS service_id
          FROM professional_services ps
          JOIN professionals p ON p.id = ps.professional_id
          JOIN services s ON s.id = ps.service_id
         WHERE p.organization_id = ${organizationId} AND ps.professional_id = ${professionalId}`,
  );
  return (res.rows as Array<{ service_id: unknown }>).map((row) =>
    row.service_id === null || row.service_id === undefined ? null : String(row.service_id),
  );
}

/**
 * Removes every link of the professional that is not the organization's own
 * link to one of the services wanted. A link that stays is not touched. The
 * caller holds the professional's lock.
 */
async function removeOtherLinks(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
  wanted: readonly string[],
): Promise<void> {
  await tx.execute(
    sql`DELETE FROM professional_services ps
         USING professionals p
         WHERE p.id = ps.professional_id
           AND p.organization_id = ${organizationId}
           AND ps.professional_id = ${professionalId}
           AND (ps.organization_id <> p.organization_id
                OR ps.service_id <> ALL(${uuidArray(wanted)}))`,
  );
}

/**
 * Links the professional to each service, under the organization, in the
 * order given. A new link is nobody's primary service and has no price or
 * duration of its own. The caller holds the professional's lock and gives
 * only services of the organization that the professional is not linked to.
 */
async function addLinks(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
  serviceIds: readonly string[],
): Promise<void> {
  const rows = serviceIds.map(
    (serviceId) => sql`(${uuidv7()}, ${organizationId}, ${professionalId}, ${serviceId})`,
  );
  await tx.execute(
    sql`INSERT INTO professional_services (id, organization_id, professional_id, service_id)
        VALUES ${sql.join(rows, sql`, `)}`,
  );
}

/**
 * Saves the set of services a professional is linked to, with the revision
 * the caller read. Answers the card as it is after the write.
 */
export async function setProfessionalServices(
  organizationId: string,
  professionalId: string,
  body: ProfessionalServicesPutBody,
  caller: ProfessionalsCaller,
): Promise<ProfessionalCardView> {
  requireProfessionalsMinimum(caller, "set_services");
  // A set: each service once, by id, which is also the order the links are made in.
  const wanted = [...new Set(body.service_ids)].sort();

  await getDb().transaction(async (tx) => {
    const current = await lockProfessional(tx, organizationId, professionalId);
    if (!current) throw errors.notFound("Professional", professionalId);
    if (body.base_revision !== current.revision) {
      throw professionalVersionConflict(professionalId, current.revision);
    }

    if (wanted.length > 0) {
      const known = await organizationServices(tx, organizationId, wanted);
      const strangers = body.service_ids.flatMap((id, index) => (known.has(id) ? [] : [index]));
      if (strangers.length > 0) {
        throw errors.invalidInput("Every id must be a service of the organization", {
          issues: strangers.map((index) => ({
            path: `service_ids.${index}`,
            message: "Not a service of the organization",
            code: "custom",
          })),
        });
      }
    }

    const plan = planLinks(await readStoredLinks(tx, organizationId, professionalId), wanted);
    if (plan.added.length === 0 && plan.removed.length === 0 && plan.strays === 0) return;

    if (plan.removed.length > 0 || plan.strays > 0) {
      await removeOtherLinks(tx, organizationId, professionalId, wanted);
    }
    if (plan.added.length > 0) {
      await addLinks(tx, organizationId, professionalId, plan.added);
    }
    // The revision alone: no field of the professional changes with its services.
    await writeProfessional(tx, organizationId, professionalId, {});
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: PROFESSIONAL_AUDIT_ENTITY,
        entityId: professionalId,
        action: PROFESSIONAL_SERVICES_CHANGED,
        after: { added: plan.added, removed: plan.removed },
      },
      caller.author,
    );
  });
  return getProfessional(organizationId, professionalId, caller);
}
