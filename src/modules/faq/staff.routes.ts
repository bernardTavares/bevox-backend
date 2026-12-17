/**
 * The FAQ routes of an organization, for the staff: every route of the table
 * (`route-table.ts`) under `/api/v1/staff/organizations/:organization_id/faq`,
 * and the routes only the staff has (`FAQ_STAFF_ROUTES`: the resync of the
 * whole organization), with the same guards.
 * Staff never comes through the organization's routes.
 *
 *  - Roles: reads, the three staff roles; writes, `bevox_admin` and
 *    `bevox_support` (`bevox_observer` gets 403). A read the table asks the
 *    organization's `admin` for (the conversation with the auditor) is open
 *    to the two roles that write, and to them only: what an organization
 *    keeps from whoever only reads its FAQ, the staff role that only reads
 *    does not read either. But the list of starter sets, which asks for
 *    `admin` and holds nothing of the organization: every staff role reads
 *    it (`staffObserverReads`).
 *  - The organization of the path must exist and not be `deleted`: 404
 *    otherwise, the same for a value that is not a UUID. A write to a
 *    `disabled` organization is 403 `ORGANIZATION_DISABLED`; reads work on
 *    it. These routes do not go through `requireOrganizationScope()`.
 *  - A write's body is a JSON object with `reason` (`staffReasonField`;
 *    missing or invalid: 400). The reason is taken out, and the rest is the
 *    route's body, so the route's strict schema never sees it.
 *  - But the writes the table marks `staffReason: false` (asking the AI for
 *    a suggested answer, for a validation, for an evaluation round and for
 *    a report of the auditor, and writing a message to the auditor): they
 *    change nothing of the organization's items, so they ask for no
 *    reason. Their body is the route's own, and a `reason` in it is refused
 *    as any unknown field. The request row records the staff account that
 *    asked. Asking the AI for test questions adds content to the
 *    organization: it takes its reason as any other write.
 *  - The caller: the staff member from the token (never from the body),
 *    reaching every minimum, with the reason. The audit trail records the
 *    action prefixed `staff.`, the staff member's id and the reason.
 *  - No `Idempotency-Key`: staff routes have no idempotency guard.
 */
import type { FastifyInstance, FastifyPluginAsync, preHandlerHookHandler } from "fastify";
import { z } from "zod";

import { getOrganizationStatus } from "@/modules/organizations/repository.js";
import { staffAuthor } from "@/modules/organizations/staff.js";
import { staffReasonField } from "@/modules/organizations/staff.schemas.js";
import { STAFF_ROLES, type StaffRole } from "@/plugins/staff-auth.js";
import { errors } from "@/shared/errors.js";

import type { FaqCaller } from "./policy.js";
import { FAQ_ROUTES, FAQ_STAFF_ROUTES, type FaqRoute } from "./route-table.js";

export const FAQ_STAFF_PREFIX = "/api/v1/staff/organizations/:organization_id/faq";

const READ_ROLES: StaffRole[] = [...STAFF_ROLES];
const WRITE_ROLES: StaffRole[] = ["bevox_admin", "bevox_support"];

/**
 * The staff roles a route is open to: the two that write, for a write and
 * for a read that asks an organization for its `admin`; every role, for any
 * other read, and for a read the table marks `staffObserverReads` (it holds
 * nothing of the organization: the list of starter sets).
 */
export function staffRolesOf(
  route: Pick<FaqRoute, "write" | "minimum" | "staffObserverReads">,
): StaffRole[] {
  if (route.write) return WRITE_ROLES;
  if (route.minimum === "admin" && route.staffObserverReads !== true) return WRITE_ROLES;
  return READ_ROLES;
}

/** A staff write's body: an object with the reason, and the route's own fields. */
const staffWriteSchema = z.looseObject({ reason: staffReasonField });

/** The reason, trimmed, and the rest of the body. Throws the Zod error (400) without a valid reason. */
export function splitStaffReason(body: unknown): { reason: string; body: Record<string, unknown> } {
  const { reason, ...rest } = staffWriteSchema.parse(body);
  return { reason, body: rest };
}

/** The caller of a staff route: the staff member from the token. */
export function staffFaqCaller(
  staff: { staff_id: string; role: StaffRole } | undefined,
  reason: string | null,
): FaqCaller {
  return { author: staffAuthor(staff), atLeast: () => true, reason };
}

function organizationIdOf(params: unknown): string {
  const value = (params as Record<string, unknown> | undefined)?.["organization_id"];
  return typeof value === "string" ? value : "";
}

/** The organization of the path must exist and not be deleted; a write needs it not disabled. */
function organizationGuard(write: boolean): preHandlerHookHandler {
  return async (req) => {
    const organizationId = organizationIdOf(req.params);
    // Null for an unknown organization and for a value that is not a UUID.
    const status = await getOrganizationStatus(organizationId);
    if (status === null || status === "deleted") {
      throw errors.notFound("Organization", organizationId);
    }
    if (write && status === "disabled") throw errors.organizationDisabled(organizationId);
  };
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  for (const route of [...FAQ_ROUTES, ...FAQ_STAFF_ROUTES]) {
    app.route({
      method: route.method,
      url: `${FAQ_STAFF_PREFIX}${route.path}`,
      ...(route.bodyLimit !== undefined ? { bodyLimit: route.bodyLimit } : {}),
      preHandler: [
        app.requireStaff({ roles: staffRolesOf(route) }),
        organizationGuard(route.write),
      ],
      handler: async (req, reply) => {
        const asksReason = route.write && route.staffReason !== false;
        const write = asksReason ? splitStaffReason(req.body) : null;
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req.params),
          params: req.params as Record<string, string>,
          query: req.query,
          body: write ? write.body : req.body,
          caller: staffFaqCaller(req.staff, write ? write.reason : null),
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const staffFaqRoutes = plugin;
