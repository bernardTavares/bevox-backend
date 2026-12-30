/**
 * The professionals' routes, behind the route table (`route-table.ts`):
 * listing an organization's professionals, reading one's card, creating one,
 * changing one and deactivating one.
 *
 * Every function asks the minimum of what it does again
 * (`requireProfessionalsMinimum`), before anything is read. Every read and
 * write is scoped by the organization: a professional of another one answers
 * exactly as one that does not exist (404 `NOT_FOUND`, with the id only).
 *
 * A write runs in one transaction, with the professional locked, in this
 * order: the professional (404); the revision the caller read
 * (`base_revision`; 409 `PROFESSIONAL_VERSION_CONFLICT` with
 * `details.current_revision` otherwise); then the change itself. A change
 * that changes nothing writes nothing, no revision and no audit event, and
 * answers the card as it is. Two changes sent at the same time with one
 * revision run one after the other on the row's lock: the first is written,
 * the second meets the revision it left and is refused.
 *
 * A deactivation takes no revision: it writes once, and nothing on a
 * professional already inactive. Nothing is ever deleted.
 *
 * Audit events, entity `professional`, written in the transaction of the
 * write, by the author the mount built: `professional.created` (the id
 * only) and `professional.updated` (`fields`, the names of the fields that
 * changed; a deactivation names `is_active`). Never a value: not a name, an
 * e-mail, a phone or a bio.
 *
 * The card and the list are read row first, then what hangs on it (the
 * hours, the services). Hours and services are written with the row's
 * revision raised in the same transaction, so an answer never pairs a
 * revision with content older than it: a later change sent with that
 * revision cannot silently undo what it did not show.
 *
 * Nothing here logs.
 */
import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

import {
  changedFields,
  DEFAULT_PROFESSIONAL_ROLE_TYPE,
  PROFESSIONAL_AUDIT_ENTITY,
  PROFESSIONAL_CREATED,
  PROFESSIONAL_UPDATED,
  type ProfessionalChange,
  type ProfessionalField,
  type ProfessionalsCaller,
  professionalVersionConflict,
  requireProfessionalsMinimum,
} from "./policy.js";
import {
  findProfessional,
  insertProfessional,
  listOrganizationHours,
  listProfessionalHours,
  listProfessionalRows,
  listProfessionalServices,
  lockProfessional,
  type ProfessionalHoursRow,
  type ProfessionalsDbOrTx,
  readBusinessTimezone,
  writeProfessional,
} from "./repository.js";
import type {
  ProfessionalCardView,
  ProfessionalCreateBody,
  ProfessionalListFilters,
  ProfessionalPatchBody,
  ProfessionalSummaryView,
} from "./schemas.js";

/** A professional's card; 404 for one that is not the organization's. */
async function readCard(
  organizationId: string,
  professionalId: string,
): Promise<ProfessionalCardView> {
  // The row first: see the note on reads at the top of the file.
  const professional = await findProfessional(organizationId, professionalId);
  if (!professional) throw errors.notFound("Professional", professionalId);
  const [timezone, hours, services] = await Promise.all([
    readBusinessTimezone(organizationId),
    listProfessionalHours(organizationId, professionalId),
    listProfessionalServices(organizationId, professionalId),
  ]);
  return { professional, timezone, hours, services };
}

/** Records which fields of a professional changed: their names, never their values. */
async function recordUpdate(
  tx: ProfessionalsDbOrTx,
  organizationId: string,
  professionalId: string,
  fields: readonly ProfessionalField[],
  caller: ProfessionalsCaller,
): Promise<void> {
  await writeAuditEvent(
    tx,
    {
      organizationId,
      entityType: PROFESSIONAL_AUDIT_ENTITY,
      entityId: professionalId,
      action: PROFESSIONAL_UPDATED,
      after: { fields: [...fields] },
    },
    caller.author,
  );
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The organization's professionals, by name, each with its working hours:
 * two statements whatever the number of professionals, one for them and one
 * for the hours of all.
 */
export async function listProfessionals(
  organizationId: string,
  filters: ProfessionalListFilters,
  caller: ProfessionalsCaller,
): Promise<ProfessionalSummaryView[]> {
  requireProfessionalsMinimum(caller, "read");
  const professionals = await listProfessionalRows(organizationId, filters);
  if (professionals.length === 0) return [];

  const hoursOf = new Map<string, ProfessionalHoursRow[]>(
    professionals.map((professional) => [professional.id, []]),
  );
  for (const day of await listOrganizationHours(organizationId)) {
    // Hours of a professional the filter left out belong to no line.
    hoursOf.get(day.professional_id)?.push(day);
  }
  return professionals.map((professional) => ({
    professional,
    hours: hoursOf.get(professional.id) ?? [],
  }));
}

/** A professional's card. */
export async function getProfessional(
  organizationId: string,
  professionalId: string,
  caller: ProfessionalsCaller,
): Promise<ProfessionalCardView> {
  requireProfessionalsMinimum(caller, "read");
  return readCard(organizationId, professionalId);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Creates a professional: active, at revision 1, with no hours and linked to
 * no service. Only the name is asked; it is somebody who attends
 * (`provider`) and receives appointments unless the caller says otherwise.
 * Answers the card.
 */
export async function createProfessional(
  organizationId: string,
  body: ProfessionalCreateBody,
  caller: ProfessionalsCaller,
): Promise<ProfessionalCardView> {
  requireProfessionalsMinimum(caller, "create");
  const professionalId = await getDb().transaction(async (tx) => {
    const id = await insertProfessional(tx, organizationId, {
      name: body.name,
      role_type: body.role_type ?? DEFAULT_PROFESSIONAL_ROLE_TYPE,
      is_bookable: body.is_bookable ?? true,
      can_take_handoffs: body.can_take_handoffs ?? false,
      email: body.email ?? null,
      phone: body.phone ?? null,
      bio: body.bio ?? null,
    });
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: PROFESSIONAL_AUDIT_ENTITY,
        entityId: id,
        action: PROFESSIONAL_CREATED,
      },
      caller.author,
    );
    return id;
  });
  return readCard(organizationId, professionalId);
}

/**
 * Writes the fields sent that differ from the stored ones, with the revision
 * the caller read. Answers the card as it is after the change.
 */
export async function updateProfessional(
  organizationId: string,
  professionalId: string,
  body: ProfessionalPatchBody,
  caller: ProfessionalsCaller,
): Promise<ProfessionalCardView> {
  requireProfessionalsMinimum(caller, "update");
  await getDb().transaction(async (tx) => {
    const current = await lockProfessional(tx, organizationId, professionalId);
    if (!current) throw errors.notFound("Professional", professionalId);
    if (body.base_revision !== current.revision) {
      throw professionalVersionConflict(professionalId, current.revision);
    }
    const sent: ProfessionalChange = {
      name: body.name,
      is_bookable: body.is_bookable,
      is_active: body.is_active,
      role_type: body.role_type,
      email: body.email,
      phone: body.phone,
      bio: body.bio,
      can_take_handoffs: body.can_take_handoffs,
    };
    const fields = changedFields(current, sent);
    if (fields.length === 0) return;

    const change: ProfessionalChange = Object.fromEntries(
      fields.map((field) => [field, sent[field]]),
    );
    await writeProfessional(tx, organizationId, professionalId, change);
    await recordUpdate(tx, organizationId, professionalId, fields, caller);
  });
  return readCard(organizationId, professionalId);
}

/**
 * Deactivates a professional. It takes no revision: nothing of what the
 * caller read is written, and deactivating twice writes once.
 */
export async function deactivateProfessional(
  organizationId: string,
  professionalId: string,
  caller: ProfessionalsCaller,
): Promise<void> {
  requireProfessionalsMinimum(caller, "deactivate");
  await getDb().transaction(async (tx) => {
    const current = await lockProfessional(tx, organizationId, professionalId);
    if (!current) throw errors.notFound("Professional", professionalId);
    if (!current.is_active) return;
    await writeProfessional(tx, organizationId, professionalId, { is_active: false });
    await recordUpdate(tx, organizationId, professionalId, ["is_active"], caller);
  });
}
