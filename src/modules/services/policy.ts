/**
 * The rules of an organization's services, without a database: who may do
 * what, how money travels, and what a change changes.
 *
 * Who may do what (`SERVICES_MINIMUM`): reading asks the organization role
 * `operator`; creating, changing and deactivating ask `admin`. The route
 * table takes each route's minimum from here, the role guard refuses below it
 * before the route runs, and the service asks again
 * (`requireServicesMinimum`).
 *
 * Money is an integer of cents (`price_cents`) on the wire and a decimal text
 * with two places in the database's `numeric(10,2)` column. The two are
 * converted here by integer arithmetic on the digits, in both directions:
 * never by a floating-point product or quotient, which loses a cent on
 * amounts such as 1234.56 (times 100 it is 123455.99999999999). An older
 * caller's decimal number (`price_amount`) is read by its shortest text, the
 * digits the caller wrote, and refused when it has more than two places.
 *
 * The currency of a price is the organization's. A change that writes the
 * price, or names the currency, stores the organization's currency with it;
 * a change that does not touch the price leaves the stored currency as it is,
 * so that a price nobody edited never changes its meaning.
 *
 * A change changes the fields whose value differs from the stored one
 * (`planServiceChange`); with none, nothing is written.
 */
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { AppError, errors } from "@/shared/errors.js";

/** The lowest organization role for each thing the module does. */
export const SERVICES_MINIMUM: Readonly<
  Record<"read" | "create" | "update" | "deactivate", "operator" | "admin">
> = Object.freeze({
  read: "operator",
  create: "admin",
  update: "admin",
  deactivate: "admin",
});

export type ServicesAction = keyof typeof SERVICES_MINIMUM;

/** Who calls a route of the services, as the mount builds it from the guards. */
export interface ServicesCaller {
  /** The author the audit trail records. */
  author: AuditAuthor;
  /** Whether the caller reaches a minimum role; a partner key reaches every one. */
  atLeast(minimum: "operator" | "admin"): boolean;
}

/**
 * Throws `FORBIDDEN` (`details: { required_role }`) when the caller does not
 * reach the minimum for `what`.
 */
export function requireServicesMinimum(caller: ServicesCaller, what: ServicesAction): void {
  const minimum = SERVICES_MINIMUM[what];
  if (!caller.atLeast(minimum)) {
    throw errors.forbidden(`This needs the organization role ${minimum} or above`, {
      required_role: minimum,
    });
  }
}

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

/** The highest price a service takes: 999999.99 in currency units. */
export const PRICE_CENTS_MAX = 99_999_999;

/** A plain decimal: digits, and at most two more after a point. */
const DECIMAL_TEXT = /^(\d{1,13})(?:\.(\d{1,2}))?$/;

/**
 * Cents as the decimal text the numeric column takes: 123456 is `1234.56`.
 * Anything but a whole, non-negative number of cents is a server fault: it
 * never comes from a checked body.
 */
export function centsToDecimalText(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw errors.internal("services: a price that is not a whole number of cents");
  }
  const whole = BigInt(cents) / 100n;
  const rest = BigInt(cents) % 100n;
  return `${whole}.${rest.toString().padStart(2, "0")}`;
}

/**
 * The cents of a decimal text, as the numeric column hands it (`1234.56`) or
 * with fewer places (`90.5`, `90`). Null for anything else: a sign, an
 * exponent, a third decimal place, spaces.
 */
export function decimalTextToCents(text: string): number | null {
  const match = DECIMAL_TEXT.exec(text);
  if (!match) return null;
  const cents = BigInt(match[1]!) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

/**
 * The cents of an older caller's decimal number. A JSON number arrives as a
 * double; its shortest text (`String`) is the decimal the caller wrote, for
 * any amount a price may be, and that text is read digit by digit. Null when
 * it is no amount of at most two decimal places: 0.1 + 0.2, 1.005, a negative
 * one, one written with an exponent.
 */
export function amountToCents(amount: number): number | null {
  if (!Number.isFinite(amount) || amount < 0) return null;
  return decimalTextToCents(String(amount));
}

/**
 * The cents of a stored price: null for a service with none. A stored text
 * that is no amount is a server fault, never a guess.
 */
export function storedPriceCents(stored: string | null): number | null {
  if (stored === null) return null;
  const cents = decimalTextToCents(stored);
  if (cents === null) throw errors.internal("services: a stored price cannot be read");
  return cents;
}

// ---------------------------------------------------------------------------
// A change
// ---------------------------------------------------------------------------

/** The fields of a service a change may write, in the order an audit event lists them. */
export const SERVICE_FIELDS = [
  "name",
  "duration_minutes",
  "price_cents",
  "currency",
  "is_active",
  "category",
  "description",
  "max_concurrent",
  "requires_prepayment",
  "requires_human_approval",
] as const;

export type ServiceField = (typeof SERVICE_FIELDS)[number];

/** What the rules need to know about a service: its fields, the price in cents. */
export interface ServiceState {
  name: string;
  category: string | null;
  description: string | null;
  duration_minutes: number;
  price_cents: number | null;
  currency: string;
  max_concurrent: number;
  requires_prepayment: boolean;
  requires_human_approval: boolean;
  is_active: boolean;
}

/** What a change asks: only the fields sent; the price already in cents. */
export type ServiceChange = Partial<ServiceState>;

/**
 * The service after the change, and the names of the fields whose value
 * differs from the stored one, in the order of `SERVICE_FIELDS`. An empty
 * list says the change changes nothing.
 *
 * The currency is never the caller's to choose: when the change writes the
 * price (a number or null) or names the currency, the service takes the
 * organization's. The service has already refused a `currency` that is not
 * the organization's.
 */
export function planServiceChange(
  current: ServiceState,
  change: ServiceChange,
  organizationCurrency: string,
): { next: ServiceState; fields: ServiceField[] } {
  const next: ServiceState = { ...current };
  if (change.name !== undefined) next.name = change.name;
  if (change.category !== undefined) next.category = change.category;
  if (change.description !== undefined) next.description = change.description;
  if (change.duration_minutes !== undefined) next.duration_minutes = change.duration_minutes;
  if (change.price_cents !== undefined) next.price_cents = change.price_cents;
  if (change.max_concurrent !== undefined) next.max_concurrent = change.max_concurrent;
  if (change.requires_prepayment !== undefined) {
    next.requires_prepayment = change.requires_prepayment;
  }
  if (change.requires_human_approval !== undefined) {
    next.requires_human_approval = change.requires_human_approval;
  }
  if (change.is_active !== undefined) next.is_active = change.is_active;
  if (change.price_cents !== undefined || change.currency !== undefined) {
    next.currency = organizationCurrency;
  }
  const fields = SERVICE_FIELDS.filter((field) => next[field] !== current[field]);
  return { next, fields };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The service changed since the caller read it: read it again. The shape of
 * the team's and the FAQ's version conflict, under a code of the services.
 */
export function serviceVersionConflict(serviceId: string, currentRevision: number): AppError {
  return new AppError({
    code: "SERVICE_VERSION_CONFLICT",
    message: "The service changed since it was read",
    details: { service_id: serviceId, current_revision: currentRevision },
  });
}

/**
 * A `currency` that is not the organization's: the currency is not asked any
 * more. In the shape of a body that fails its format, and without either
 * currency: the caller knows what it sent.
 */
export function currencyNotTheOrganizations(): AppError {
  return errors.invalidInput("Request validation failed", {
    issues: [{ path: "currency", message: "must be the organization's currency", code: "custom" }],
  });
}
