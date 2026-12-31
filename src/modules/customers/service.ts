/**
 * An organization's customers, behind the route table (`route-table.ts`):
 * a page of them, a search, one customer's card, creating and changing one.
 *
 * Every function asks the rules again what the role guard already checked
 * (`requireCustomersMinimum`), before it reads anything.
 *
 * A list and a search answer lines (the id, the name, the end of the phone);
 * only the card of one customer has the contact and the notes. What a person
 * typed to search is handed to the rules, which make two patterns of it, and
 * goes nowhere else: it is in no error this file throws, and nothing here
 * logs.
 *
 * A change runs in one transaction, in this order:
 *
 *  1. the customer is locked. One of another organization, and a deleted
 *     one, are the same 404 as one that does not exist;
 *  2. `base_revision` must be the customer's revision, otherwise 409
 *     `CUSTOMER_VERSION_CONFLICT` with `details.current_revision`. With the
 *     row locked, of two changes sent at once with the same revision one is
 *     written and the other gets the conflict;
 *  3. a change that changes nothing (`planCustomerChange` names no field)
 *     writes nothing: no revision, no audit event;
 *  4. the write, of the columns of the fields that changed and of no other,
 *     which raises the revision by one, and its audit event.
 *
 * Audit events, entity `customer`, in the transaction of the write:
 * `customer.created`, with the id only, and `customer.updated`, whose
 * `after_json` holds `fields`, the names of the fields written. Never a
 * value: not a name, a phone, an e-mail or a note.
 *
 * The three older reads and the one older write at the end of the file serve
 * the routes without an organization in the path. All four ask the rules as
 * the others do.
 *
 * A customer's appointments are read in `appointments.ts`.
 */

import { getDb } from "@/db/client.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";

import {
  type CustomerChange,
  type CustomerField,
  type CustomersCaller,
  type CustomerState,
  customerVersionConflict,
  planCustomerChange,
  planCustomerSearch,
  requireCustomersMinimum,
} from "./policy.js";
import {
  createFact,
  type CustomerRow,
  type CustomerSummaryRow,
  type CustomerValues,
  type FactRow,
  findCustomer,
  insertCustomer,
  listCustomerPage,
  listFacts,
  lockCustomer,
  writeCustomer,
} from "./repository.js";
import type { CustomerCreateBody, CustomerPatchBody, FactCreate } from "./schemas.js";

const ENTITY = "customer";

/** A page of lines and how many customers there are in all. */
export interface CustomerPageRows {
  rows: CustomerSummaryRow[];
  total: number;
}

/** A stored customer as the rules see it. */
function stateOf(row: CustomerRow): CustomerState {
  return {
    full_name: row.full_name,
    preferred_name: row.preferred_name,
    primary_phone: row.primary_phone,
    primary_email: row.primary_email,
    notes_internal: row.notes_internal,
    ai_opt_out: row.ai_opt_out,
  };
}

/** The columns a change writes: those of the fields that changed, and no other. */
function changedValues(
  next: CustomerState,
  fields: readonly CustomerField[],
): Partial<CustomerValues> {
  const has = (field: CustomerField) => fields.includes(field);
  return {
    ...(has("full_name") ? { full_name: next.full_name } : {}),
    ...(has("preferred_name") ? { preferred_name: next.preferred_name } : {}),
    ...(has("primary_phone") ? { primary_phone: next.primary_phone } : {}),
    ...(has("primary_email") ? { primary_email: next.primary_email } : {}),
    ...(has("notes_internal") ? { notes_internal: next.notes_internal } : {}),
    ...(has("ai_opt_out") ? { ai_opt_out: next.ai_opt_out } : {}),
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** A page of the organization's customers, by name. */
export async function listCustomers(
  organizationId: string,
  page: number,
  perPage: number,
  caller: CustomersCaller,
): Promise<CustomerPageRows> {
  requireCustomersMinimum(caller, "read");
  return listCustomerPage(getDb(), organizationId, null, page, perPage);
}

/**
 * A page of the organization's customers a term finds, by name. The term is
 * read by the rules and handed on as patterns: it is not kept here.
 */
export async function searchCustomers(
  organizationId: string,
  term: string,
  page: number,
  perPage: number,
  caller: CustomersCaller,
): Promise<CustomerPageRows> {
  requireCustomersMinimum(caller, "search");
  return listCustomerPage(getDb(), organizationId, planCustomerSearch(term), page, perPage);
}

/** One customer of the organization; 404 for another organization's as for an unknown one. */
export async function getCustomer(
  organizationId: string,
  customerId: string,
  caller: CustomersCaller,
): Promise<CustomerRow> {
  requireCustomersMinimum(caller, "read");
  const row = await findCustomer(getDb(), organizationId, customerId);
  if (!row) throw errors.notFound("Customer", customerId);
  return row;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Creates a customer, at revision 1. Two customers may have the same phone. */
export async function createCustomer(
  organizationId: string,
  body: CustomerCreateBody,
  caller: CustomersCaller,
): Promise<CustomerRow> {
  requireCustomersMinimum(caller, "create");
  return getDb().transaction(async (tx) => {
    const created = await insertCustomer(tx, organizationId, {
      full_name: body.full_name,
      preferred_name: body.preferred_name ?? null,
      primary_phone: body.primary_phone ?? null,
      primary_email: body.primary_email ?? null,
      notes_internal: body.notes_internal ?? null,
      ai_opt_out: false,
    });
    // The id only: a new customer's fields are its name and its contact.
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: ENTITY,
        entityId: created.id,
        action: "customer.created",
      },
      caller.author,
    );
    return created;
  });
}

/**
 * Writes the fields a change sends, with the revision the caller read.
 * Answers the customer as it is afterwards; a change that changes nothing
 * answers it as it was, and writes nothing.
 */
export async function updateCustomer(
  organizationId: string,
  customerId: string,
  body: CustomerPatchBody,
  caller: CustomersCaller,
): Promise<CustomerRow> {
  requireCustomersMinimum(caller, "update");
  const change: CustomerChange = {
    full_name: body.full_name,
    preferred_name: body.preferred_name,
    primary_phone: body.primary_phone,
    primary_email: body.primary_email,
    notes_internal: body.notes_internal,
    ai_opt_out: body.ai_opt_out,
  };
  return getDb().transaction(async (tx) => {
    const current = await lockCustomer(tx, organizationId, customerId);
    if (!current) throw errors.notFound("Customer", customerId);
    if (body.base_revision !== current.revision) {
      throw customerVersionConflict(customerId, current.revision);
    }
    const { next, fields } = planCustomerChange(stateOf(current), change);
    if (fields.length === 0) return current;

    const updated = await writeCustomer(
      tx,
      organizationId,
      customerId,
      changedValues(next, fields),
    );
    // Locked above: the row is still there.
    if (!updated) throw errors.internal("customers: a locked customer was not written");
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: ENTITY,
        entityId: customerId,
        action: "customer.updated",
        // The names of the fields written, never their values.
        after: { fields: [...fields] },
      },
      caller.author,
    );
    return updated;
  });
}

// ---------------------------------------------------------------------------
// The routes without an organization in the path
// ---------------------------------------------------------------------------

/** GET /api/v1/customers/:id/profile — customer + active facts. */
export async function profile(
  orgId: string,
  id: string,
  caller: CustomersCaller,
): Promise<{ customer: CustomerRow; facts: FactRow[] }> {
  requireCustomersMinimum(caller, "read");
  const customer = await findCustomer(getDb(), orgId, id);
  if (!customer) throw errors.notFound("Customer", id);
  const facts = await listFacts(orgId, id);
  return { customer, facts };
}

/** GET /api/v1/customers/:id/facts — the active facts, the private ones included. */
export async function facts(
  orgId: string,
  id: string,
  caller: CustomersCaller,
): Promise<FactRow[]> {
  requireCustomersMinimum(caller, "read");
  const customer = await findCustomer(getDb(), orgId, id);
  if (!customer) throw errors.notFound("Customer", id);
  return listFacts(orgId, id);
}

/**
 * POST /api/v1/customers/:id/facts — a fact about a customer of the
 * organization. One of another organization, and a deleted one, are the same
 * 404 as one that does not exist, and nothing is written.
 */
export async function addFact(
  orgId: string,
  id: string,
  input: FactCreate,
  caller: CustomersCaller,
): Promise<FactRow> {
  requireCustomersMinimum(caller, "add_fact");
  const customer = await findCustomer(getDb(), orgId, id);
  if (!customer) throw errors.notFound("Customer", id);
  return createFact(orgId, id, input);
}

/**
 * DSR export payload (PRD §12.9 — LGPD direito de portabilidade).
 *
 * Shape canônico do export por titular: dereferencia o `customer` + facts
 * ativos + conversas/mensagens + audit trail. Inclui metadados de geração
 * (timestamp + organização + esquema da versão) para que o titular consiga
 * validar integridade futuramente.
 *
 * POC (Marco-1, gap `no-dsr-export-endpoint`): `customer` + `facts` reais
 * (já queryáveis), `messages` e `audit_events` retornados como arrays
 * vazios com TODO. O fluxo de assinatura + content-disposition + formato
 * CSV é follow-up de Marco-3.
 */
export interface CustomerExportData {
  schema_version: "1.0.0-poc";
  generated_at: string;
  organization_id: string;
  customer: CustomerRow;
  facts: FactRow[];
  /** TODO Marco-3: hidratar messages do schema do harness (conversation_messages). */
  messages: never[];
  /** TODO Marco-3: hidratar audit trail (audit_events) escoped por customer_id. */
  audit_events: never[];
}

/**
 * GET /api/v1/customers/:id/export — DSR export (LGPD §12.9).
 *
 * POC stub: retorna o customer real + facts reais + arrays vazios para
 * messages/audit_events (a serem hidratados em Marco-3 quando o schema de
 * mensagens estiver materializado no backend). NÃO assina o payload e NÃO
 * emite Content-Disposition — esses são follow-ups.
 */
export async function exportData(
  orgId: string,
  id: string,
  caller: CustomersCaller,
): Promise<CustomerExportData> {
  requireCustomersMinimum(caller, "export");
  const customer = await findCustomer(getDb(), orgId, id);
  if (!customer) throw errors.notFound("Customer", id);
  const factRows = await listFacts(orgId, id);
  return {
    schema_version: "1.0.0-poc",
    generated_at: new Date().toISOString(),
    organization_id: orgId,
    customer,
    facts: factRows,
    messages: [],
    audit_events: [],
  };
}
