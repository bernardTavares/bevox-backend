/**
 * An organization's services, behind the route table (`route-table.ts`):
 * listing them, reading one, creating, changing and deactivating one, and
 * listing the professionals linked to one.
 *
 * Every function asks the rules again what the role guard already checked
 * (`requireServicesMinimum`), before it reads anything.
 *
 * A write runs in one transaction, in this order:
 *
 *  1. the organization's currency is read, and a `currency` in the body that
 *     is not that one is a 400: the currency is not the caller's to choose;
 *  2. (a change, a deactivation) the service is locked. One of another
 *     organization is the same 404 as one that does not exist;
 *  3. (a change) `base_revision` must be the service's revision, otherwise 409
 *     `SERVICE_VERSION_CONFLICT` with `details.current_revision`. With the
 *     row locked, of two changes sent at once with the same revision one is
 *     written and the other gets the conflict;
 *  4. a change that changes nothing (`planServiceChange` names no field), and
 *     a deactivation of a service already inactive, write nothing: no
 *     revision, no audit event;
 *  5. the write, of the columns of the fields that changed and of no other,
 *     which raises the revision by one, and its audit event.
 *
 * Audit events, entity `service`: `service.created` and `service.updated`
 * (a deactivation is an update of `is_active`). `after_json` holds `fields`,
 * the names of the fields written, and what the audit trail adds about the
 * author. Never a value: not a name, not a price.
 *
 * Nothing here logs.
 */
import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

import {
  centsToDecimalText,
  currencyNotTheOrganizations,
  planServiceChange,
  requireServicesMinimum,
  SERVICE_FIELDS,
  type ServiceChange,
  type ServiceField,
  type ServicesCaller,
  type ServiceState,
  serviceVersionConflict,
  storedPriceCents,
} from "./policy.js";
import {
  findService,
  insertService,
  listServiceProfessionals as listProfessionalRows,
  listServices as listServiceRows,
  lockService,
  readOrganizationCurrency,
  type ServiceProfessionalRow,
  type ServiceRow,
  type ServicesDbOrTx,
  type ServiceValues,
  updateService as writeService,
} from "./repository.js";
import {
  priceCentsOf,
  type ServiceCreateBody,
  type ServiceListFilters,
  type ServiceListView,
  type ServicePatchBody,
} from "./schemas.js";

const ENTITY = "service";

/** A stored service as the rules see it: the price in cents. */
function stateOf(row: ServiceRow): ServiceState {
  return {
    name: row.name,
    category: row.category,
    description: row.description,
    duration_minutes: row.duration_minutes,
    price_cents: storedPriceCents(row.price_amount),
    currency: row.currency,
    max_concurrent: row.max_concurrent,
    requires_prepayment: row.requires_prepayment,
    requires_human_approval: row.requires_human_approval,
    is_active: row.is_active,
  };
}

/** The price as the column's decimal text. */
const priceText = (cents: number | null): string | null =>
  cents === null ? null : centsToDecimalText(cents);

/** What the repository stores of a new service. */
function valuesOf(state: ServiceState): ServiceValues {
  return {
    name: state.name,
    category: state.category,
    description: state.description,
    duration_minutes: state.duration_minutes,
    price_amount: priceText(state.price_cents),
    currency: state.currency,
    max_concurrent: state.max_concurrent,
    requires_prepayment: state.requires_prepayment,
    requires_human_approval: state.requires_human_approval,
    is_active: state.is_active,
  };
}

/** The columns a change writes: those of the fields that changed, and no other. */
function changedValues(
  next: ServiceState,
  fields: readonly ServiceField[],
): Partial<ServiceValues> {
  const has = (field: ServiceField) => fields.includes(field);
  return {
    ...(has("name") ? { name: next.name } : {}),
    ...(has("category") ? { category: next.category } : {}),
    ...(has("description") ? { description: next.description } : {}),
    ...(has("duration_minutes") ? { duration_minutes: next.duration_minutes } : {}),
    ...(has("price_cents") ? { price_amount: priceText(next.price_cents) } : {}),
    ...(has("currency") ? { currency: next.currency } : {}),
    ...(has("max_concurrent") ? { max_concurrent: next.max_concurrent } : {}),
    ...(has("requires_prepayment") ? { requires_prepayment: next.requires_prepayment } : {}),
    ...(has("requires_human_approval")
      ? { requires_human_approval: next.requires_human_approval }
      : {}),
    ...(has("is_active") ? { is_active: next.is_active } : {}),
  };
}

/**
 * The organization's currency, after refusing a `currency` in the body that
 * is not that one.
 */
async function organizationCurrency(
  db: ServicesDbOrTx,
  organizationId: string,
  sent: string | undefined,
): Promise<string> {
  const currency = await readOrganizationCurrency(db, organizationId);
  // The scope guard let the request in: the organization exists.
  if (currency === null) throw errors.internal("services: the organization has no row");
  if (sent !== undefined && sent !== currency) throw currencyNotTheOrganizations();
  return currency;
}

async function record(
  db: ServicesDbOrTx,
  organizationId: string,
  serviceId: string,
  action: "service.created" | "service.updated",
  fields: readonly ServiceField[],
  caller: ServicesCaller,
): Promise<void> {
  await writeAuditEvent(
    db,
    {
      organizationId,
      entityType: ENTITY,
      entityId: serviceId,
      action,
      // The names of the fields written, never their values.
      after: { fields: [...fields] },
    },
    caller.author,
  );
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * The organization's services, by name, with the organization's currency:
 * a business with no service yet has no other place to read it from.
 * `active` keeps the active or the inactive ones.
 */
export async function listServices(
  organizationId: string,
  filters: ServiceListFilters,
  caller: ServicesCaller,
): Promise<ServiceListView> {
  requireServicesMinimum(caller, "read");
  const db = getDb();
  const [currency, services] = await Promise.all([
    organizationCurrency(db, organizationId, undefined),
    listServiceRows(db, organizationId, filters.active),
  ]);
  return { currency, services };
}

/** One service of the organization; 404 for another organization's as for an unknown one. */
export async function getService(
  organizationId: string,
  serviceId: string,
  caller: ServicesCaller,
): Promise<ServiceRow> {
  requireServicesMinimum(caller, "read");
  const row = await findService(getDb(), organizationId, serviceId);
  if (!row) throw errors.notFound("Service", serviceId);
  return row;
}

/** The professionals linked to a service of the organization. */
export async function listServiceProfessionals(
  organizationId: string,
  serviceId: string,
  caller: ServicesCaller,
): Promise<ServiceProfessionalRow[]> {
  requireServicesMinimum(caller, "read");
  const db = getDb();
  const row = await findService(db, organizationId, serviceId);
  if (!row) throw errors.notFound("Service", serviceId);
  return listProfessionalRows(db, organizationId, serviceId);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Creates a service, active, at revision 1, in the organization's currency. */
export async function createService(
  organizationId: string,
  body: ServiceCreateBody,
  caller: ServicesCaller,
): Promise<ServiceRow> {
  requireServicesMinimum(caller, "create");
  const priceCents = priceCentsOf(body) ?? null;
  return getDb().transaction(async (tx) => {
    const currency = await organizationCurrency(tx, organizationId, body.currency);
    const state: ServiceState = {
      name: body.name,
      category: body.category ?? null,
      description: body.description ?? null,
      duration_minutes: body.duration_minutes,
      price_cents: priceCents,
      currency,
      max_concurrent: body.max_concurrent ?? 1,
      requires_prepayment: body.requires_prepayment ?? false,
      requires_human_approval: body.requires_human_approval ?? false,
      is_active: true,
    };
    const created = await insertService(tx, organizationId, valuesOf(state));
    // What the caller set: the name and the duration always, the rest when sent.
    const sent: Record<ServiceField, boolean> = {
      name: true,
      duration_minutes: true,
      price_cents: priceCents !== null,
      currency: false,
      is_active: false,
      category: body.category !== undefined,
      description: body.description !== undefined,
      max_concurrent: body.max_concurrent !== undefined,
      requires_prepayment: body.requires_prepayment !== undefined,
      requires_human_approval: body.requires_human_approval !== undefined,
    };
    await record(
      tx,
      organizationId,
      created.id,
      "service.created",
      SERVICE_FIELDS.filter((field) => sent[field]),
      caller,
    );
    return created;
  });
}

/**
 * Writes the fields a change sends, with the revision the caller read.
 * Answers the service as it is afterwards; a change that changes nothing
 * answers it as it was, and writes nothing.
 */
export async function updateService(
  organizationId: string,
  serviceId: string,
  body: ServicePatchBody,
  caller: ServicesCaller,
): Promise<ServiceRow> {
  requireServicesMinimum(caller, "update");
  const change: ServiceChange = {
    name: body.name,
    category: body.category,
    description: body.description,
    duration_minutes: body.duration_minutes,
    price_cents: priceCentsOf(body),
    currency: body.currency,
    max_concurrent: body.max_concurrent,
    requires_prepayment: body.requires_prepayment,
    requires_human_approval: body.requires_human_approval,
    is_active: body.is_active,
  };
  return getDb().transaction(async (tx) => {
    const currency = await organizationCurrency(tx, organizationId, body.currency);
    const current = await lockService(tx, organizationId, serviceId);
    if (!current) throw errors.notFound("Service", serviceId);
    if (body.base_revision !== current.revision) {
      throw serviceVersionConflict(serviceId, current.revision);
    }
    const { next, fields } = planServiceChange(stateOf(current), change, currency);
    if (fields.length === 0) return current;

    const updated = await writeService(tx, organizationId, serviceId, changedValues(next, fields));
    // Locked above: the row is still there.
    if (!updated) throw errors.internal("services: a locked service was not written");
    await record(tx, organizationId, serviceId, "service.updated", fields, caller);
    return updated;
  });
}

/**
 * Deactivates a service: nothing is deleted. It takes no revision; on a
 * service already inactive nothing is written.
 */
export async function deactivateService(
  organizationId: string,
  serviceId: string,
  caller: ServicesCaller,
): Promise<void> {
  requireServicesMinimum(caller, "deactivate");
  await getDb().transaction(async (tx) => {
    const current = await lockService(tx, organizationId, serviceId);
    if (!current) throw errors.notFound("Service", serviceId);
    if (!current.is_active) return;

    const updated = await writeService(tx, organizationId, serviceId, { is_active: false });
    if (!updated) throw errors.internal("services: a locked service was not written");
    await record(tx, organizationId, serviceId, "service.updated", ["is_active"], caller);
  });
}
