/**
 * The rules of an organization's customers, without a database: who may do
 * what, how what a person typed is read as a search, and what a change
 * changes.
 *
 * Who may do what (`CUSTOMERS_MINIMUM`): everything here asks the
 * organization role `operator`, but the export of everything kept about a
 * customer, which asks `admin`. Whoever works at the front desk registers,
 * finds and corrects customers; a professional reaches none of it. The route
 * tables take each route's minimum from here, the role guard refuses below it
 * before the route runs, and the service asks again
 * (`requireCustomersMinimum`).
 *
 * A search (`planCustomerSearch`) looks for the term anywhere in the name,
 * ignoring case, with every character of the term taken as a letter: `%`,
 * `_` and `\` are escaped, so a person who types them finds the names that
 * have them. A term with three digits or more is also read as a phone: its
 * digits are looked for among the digits of the card's phone and of the
 * channel's, whatever else either was written with. A term is never kept, logged or put in an error
 * here: it leaves as two patterns that travel as parameters of one
 * statement.
 *
 * A change changes the fields whose value differs from the stored one
 * (`planCustomerChange`); with none, nothing is written.
 *
 * A customer's revision is of the customer's own row, the one the card
 * shows. What hangs on a customer and no card shows (its facts, the channels
 * it writes from, its appointments) does not move it: a person correcting a
 * phone would otherwise be refused for something the card never showed.
 */
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { AppError, errors } from "@/shared/errors.js";
import { containsPattern } from "@/shared/like.js";

/** The module a login and a partner's person must have been given to reach these routes. */
export const CUSTOMERS_MODULE = "customers";

/**
 * The lowest organization role for each thing the module does. A route that
 * enters the table names its line here.
 */
export const CUSTOMERS_MINIMUM = Object.freeze({
  read: "operator",
  search: "operator",
  create: "operator",
  update: "operator",
  appointments: "operator",
  add_fact: "operator",
  export: "admin",
} as const satisfies Record<string, "operator" | "admin">);

export type CustomersAction = keyof typeof CUSTOMERS_MINIMUM;

/** Who calls a route of the customers, as the mount builds it from the guards. */
export interface CustomersCaller {
  /** The author the audit trail records. */
  author: AuditAuthor;
  /** Whether the caller reaches a minimum role; a partner key reaches every one. */
  atLeast(minimum: "operator" | "admin"): boolean;
}

/**
 * Throws `FORBIDDEN` (`details: { required_role }`) when the caller does not
 * reach the minimum for `what`. The role guard already refused such a caller;
 * the service asks again, so that a rule never depends on how it is mounted.
 */
export function requireCustomersMinimum(caller: CustomersCaller, what: CustomersAction): void {
  const minimum = CUSTOMERS_MINIMUM[what];
  if (!caller.atLeast(minimum)) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}

// ---------------------------------------------------------------------------
// A search
// ---------------------------------------------------------------------------

/** How many digits a term needs before it is also read as a phone. */
export const SEARCH_PHONE_MIN_DIGITS = 3;

/** The ten digits of a text, in their order: what two phones are compared by. */
export function digitsOf(text: string): string {
  return text.replace(/[^0-9]/g, "");
}

/** What a search looks for: two patterns, each a parameter of the statement. */
export interface CustomerSearch {
  /** For `ILIKE … ESCAPE '\'` over the name: the term anywhere, its `%`, `_` and `\` as letters. */
  namePattern: string;
  /**
   * For `LIKE` over the digits of a phone: the term's digits anywhere. Null
   * when the term has fewer than three digits: it is looked for in the name
   * only.
   */
  phonePattern: string | null;
}

/**
 * What a term looks for. The name is always searched, with the whole term,
 * digits included: a name with digits is found by them. The phone is
 * searched as well once the term has three digits.
 */
export function planCustomerSearch(term: string): CustomerSearch {
  const digits = digitsOf(term);
  return {
    namePattern: containsPattern(term),
    // Digits only: nothing in them is a wildcard.
    phonePattern: digits.length >= SEARCH_PHONE_MIN_DIGITS ? `%${digits}%` : null,
  };
}

// ---------------------------------------------------------------------------
// A change
// ---------------------------------------------------------------------------

/** The fields of a customer a change may write, in the order an audit event lists them. */
export const CUSTOMER_FIELDS = [
  "full_name",
  "preferred_name",
  "primary_phone",
  "primary_email",
  "notes_internal",
  "ai_opt_out",
] as const;

export type CustomerField = (typeof CUSTOMER_FIELDS)[number];

/** What the rules need to know about a customer: the fields a change may write. */
export interface CustomerState {
  full_name: string;
  preferred_name: string | null;
  primary_phone: string | null;
  primary_email: string | null;
  notes_internal: string | null;
  ai_opt_out: boolean;
}

/** What a change asks: only the fields sent. */
export type CustomerChange = Partial<CustomerState>;

/**
 * The customer after the change, and the names of the fields whose value
 * differs from the stored one, in the order of `CUSTOMER_FIELDS`. An empty
 * list says the change changes nothing.
 */
export function planCustomerChange(
  current: CustomerState,
  change: CustomerChange,
): { next: CustomerState; fields: CustomerField[] } {
  const next: CustomerState = { ...current };
  if (change.full_name !== undefined) next.full_name = change.full_name;
  if (change.preferred_name !== undefined) next.preferred_name = change.preferred_name;
  if (change.primary_phone !== undefined) next.primary_phone = change.primary_phone;
  if (change.primary_email !== undefined) next.primary_email = change.primary_email;
  if (change.notes_internal !== undefined) next.notes_internal = change.notes_internal;
  if (change.ai_opt_out !== undefined) next.ai_opt_out = change.ai_opt_out;
  const fields = CUSTOMER_FIELDS.filter((field) => next[field] !== current[field]);
  return { next, fields };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The customer changed since the caller read it: read it again. The shape of
 * the other version conflicts (`details.current_revision`), under a code of
 * the customers, with the id and never a name.
 */
export function customerVersionConflict(customerId: string, currentRevision: number): AppError {
  return new AppError({
    code: "CUSTOMER_VERSION_CONFLICT",
    message: "The customer changed since it was read",
    details: { customer_id: customerId, current_revision: currentRevision },
  });
}
