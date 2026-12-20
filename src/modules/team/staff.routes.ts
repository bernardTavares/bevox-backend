/**
 * The team routes of an organization, for the staff: every route of the
 * table (`route-table.ts`) but `me`, under
 * `/api/v1/staff/organizations/:organization_id/team`, as the FAQ's staff
 * mount. Staff never comes through the organization's routes.
 *
 *  - Roles: the four reads (the list, a member's card, the profiles and the
 *    professionals), the three staff roles: they are the organization's
 *    team, not its content, and the observer reads them
 *    (`staffObserverReads`). Writes, `bevox_admin` and `bevox_support`
 *    (`bevox_observer` gets 403).
 *  - The rules of the team judge the staff role too (`team-policy.ts`): only
 *    `bevox_admin` touches an owner; `bevox_support` gets 409
 *    `TEAM_INVALID_STATE` `owner_only` there.
 *  - The organization of the path must exist and not be `deleted`: 404
 *    otherwise, the same for a value that is not a UUID. A write to a
 *    `disabled` organization is 403 `ORGANIZATION_DISABLED`; reads work on
 *    it. These routes do not go through `requireOrganizationScope()`.
 *  - A write's body, a `DELETE`'s too, is a JSON object with `reason`
 *    (missing or invalid: 400). The reason is taken out, and the rest is the route's body, so the
 *    route's strict schema never sees it. It is recorded with the audit
 *    event, whose action is prefixed `staff.`, with the staff account.
 *  - No `Idempotency-Key`: staff routes have no idempotency guard.
 */
import type { FastifyInstance, FastifyPluginAsync, preHandlerHookHandler } from "fastify";
import { z } from "zod";

import { getOrganizationStatus } from "@/modules/organizations/repository.js";
import { staffAuthor } from "@/modules/organizations/staff.js";
import { staffReasonField } from "@/modules/organizations/staff.schemas.js";
import { STAFF_ROLES, type StaffRole } from "@/plugins/staff-auth.js";
import { errors } from "@/shared/errors.js";

import { TEAM_ROUTES, type TeamRoute } from "./route-table.js";
import type { TeamCaller } from "./service.js";

export const TEAM_STAFF_PREFIX = "/api/v1/staff/organizations/:organization_id/team";

const READ_ROLES: StaffRole[] = [...STAFF_ROLES];
const WRITE_ROLES: StaffRole[] = ["bevox_admin", "bevox_support"];

/** The routes the staff mounts: all but the organization's own (`me`). */
export const TEAM_STAFF_MOUNTED: readonly TeamRoute[] = TEAM_ROUTES.filter(
  (route) => route.organizationOnly !== true,
);

/**
 * The staff roles a route is open to: the two that write, for a write and
 * for a read that asks an organization for its `admin` without
 * `staffObserverReads`; every role for any other read.
 */
export function teamStaffRolesOf(
  route: Pick<TeamRoute, "write" | "minimum" | "staffObserverReads">,
): StaffRole[] {
  if (route.write) return WRITE_ROLES;
  if (route.minimum === "admin" && route.staffObserverReads !== true) return WRITE_ROLES;
  return READ_ROLES;
}

/** A staff write's body: an object with the reason, and the route's own fields. */
const staffWriteSchema = z.looseObject({ reason: staffReasonField });

/** The reason, trimmed, and the rest of the body. Throws the Zod error (400) without a valid reason. */
export function splitTeamStaffReason(body: unknown): {
  reason: string;
  body: Record<string, unknown>;
} {
  const { reason, ...rest } = staffWriteSchema.parse(body);
  return { reason, body: rest };
}

/** The caller of a staff route: the staff member from the token, judged by its role. */
export function staffTeamCaller(
  staff: { staff_id: string; role: StaffRole } | undefined,
  reason: string | null,
): TeamCaller {
  const author = staffAuthor(staff);
  return { actor: { kind: "staff", staffRole: author.role }, author, reason };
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
  for (const route of TEAM_STAFF_MOUNTED) {
    app.route({
      method: route.method,
      url: `${TEAM_STAFF_PREFIX}${route.path}`,
      preHandler: [
        app.requireStaff({ roles: teamStaffRolesOf(route) }),
        organizationGuard(route.write),
      ],
      handler: async (req, reply) => {
        const write = route.write ? splitTeamStaffReason(req.body) : null;
        const { status, body } = await route.handle({
          organizationId: organizationIdOf(req.params),
          params: req.params as Record<string, string>,
          query: req.query,
          body: write ? write.body : req.body,
          caller: staffTeamCaller(req.staff, write ? write.reason : null),
          self: null,
        });
        return reply.status(status).send(body);
      },
    });
  }
};

export const staffTeamRoutes = plugin;
