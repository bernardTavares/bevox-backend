/**
 * Every route of an organization's team, once. The table is mounted twice:
 * for the organization (`routes.ts`, `/api/v1/organizations/:organization_id/team`)
 * and for the staff (`staff.routes.ts`,
 * `/api/v1/staff/organizations/:organization_id/team`), as the FAQ's is. Each
 * mount adds its own guards and builds the caller; the routes here are the
 * same on both sides, but `me`, which only the organization mounts.
 *
 * | Method and path                             | Minimum             | Part          | Answer                  |
 * |---------------------------------------------|---------------------|---------------|-------------------------|
 * | GET    /members                             | admin               |               | 200 page of members     |
 * | GET    /members/:membership_id              | admin               |               | 200 the card            |
 * | POST   /members                             | admin               |               | 201 the card            |
 * | POST   /members/:membership_id/resend       | admin               |               | 200 the card            |
 * | POST   /members/:membership_id/cancel       | admin               |               | 200 `{ cancelled }`     |
 * | PATCH  /members/:membership_id              | admin               |               | 200 the card            |
 * | POST   /members/:membership_id/disable      | admin               |               | 200 the card            |
 * | POST   /members/:membership_id/enable       | admin               |               | 200 the card            |
 * | GET    /me                                  | professional_viewer |               | 200 the caller's own    |
 * | GET    /profiles                            | admin               | team.profiles | 200 `{ profiles }`      |
 * | POST   /profiles                            | admin               | team.profiles | 201 the profile         |
 * | PATCH  /profiles/:profile_id                | admin               | team.profiles | 200 the profile         |
 * | DELETE /profiles/:profile_id                | admin               | team.profiles | 200 `{ deleted }`       |
 * | GET    /professionals                       | admin               | team.agenda   | 200 `{ professionals }` |
 * | PUT    /members/:membership_id/professional | admin               | team.agenda   | 200 the card            |
 * | DELETE /members/:membership_id/professional | admin               | team.agenda   | 200 the card            |
 *
 * Every route but `me` belongs to the module `team`: a Bevox login and a
 * partner's person reach it only with that module in their effective access
 * (the role guard). The part (`part`) says which hideable part of the module
 * a route serves; it is the console's to hide, and no guard checks it: the
 * role guard checks the module and the role only, as for the other routes of
 * the team. `me` is of no module (`skipModule`): every member reads its own
 * membership, whatever it was given, so the organization mount declares it to
 * the role guard with `module: null`. It is not mounted for the staff
 * (`organizationOnly`): the staff has no membership.
 *
 * On the staff side the four reads (the list, a member's card, the profiles
 * and the professionals) are open to the three staff roles
 * (`staffObserverReads`): they are not the organization's content but its
 * team. Every write asks a staff member for a reason.
 *
 * `GET /professionals` lists the calendar's professionals a membership can
 * be linked to, so that a screen of the team picks one instead of taking an
 * id: each with the membership it is linked to, never its e-mail or phone.
 * It has no page: an organization has few professionals.
 *
 * The rules (who may change whom, the last owner) are the services'
 * (`service.ts`, `profiles.ts`); each `handle` parses the params, the query and the body
 * with the schemas of `schemas.ts` (a bad one throws the Zod error, which
 * the error handler answers with 400 `INVALID_INPUT` before the service
 * runs), calls the service and builds the answer with the `to*` builder.
 */
import { z } from "zod";

import { paginationSchema } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";

import { createProfile, deleteProfile, listProfiles, updateProfile } from "./profiles.js";
import {
  teamBaseRevisionSchema,
  teamMemberInviteSchema,
  teamMemberListQuerySchema,
  teamMemberPatchSchema,
  teamNoFieldSchema,
  teamProfessionalLinkSchema,
  teamProfessionalListQuerySchema,
  teamProfileCreateSchema,
  teamProfilePatchSchema,
  toTeamCancelResult,
  toTeamMe,
  toTeamMemberCard,
  toTeamMemberPage,
  toTeamProfessionalList,
  toTeamProfile,
  toTeamProfileDeleteResult,
  toTeamProfileList,
} from "./schemas.js";
import {
  cancelInvitation,
  changeMemberStatus,
  getMe,
  getMember,
  inviteMember,
  linkProfessional,
  listMembers,
  listProfessionals,
  resendInvitation,
  type TeamCaller,
  type TeamSelf,
  unlinkProfessional,
  updateMember,
} from "./service.js";

export interface TeamRouteContext {
  organizationId: string;
  params: Record<string, string>;
  query: unknown;
  body: unknown;
  caller: TeamCaller;
  /** The caller's own membership; null for a partner key and for the staff. */
  self: TeamSelf | null;
}

export interface TeamRoute {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** After `/team`, with Fastify params: `/members/:membership_id/disable`. */
  path: string;
  minimum: "professional_viewer" | "admin";
  write: boolean;
  /**
   * For the staff mount, on a read whose minimum is `admin`: the staff role
   * that only reads may read it too. Every such read of the team has it.
   */
  staffObserverReads?: true;
  /** The route belongs to no module: the role guard checks the role only (`me`). */
  skipModule?: true;
  /** Only the organization mounts it (`me`). */
  organizationOnly?: true;
  /**
   * The hideable part of the module `team` the route serves. Only a mark:
   * the console hides the part, and the role guard checks the module and the
   * role only.
   */
  part?: TeamPart;
  handle(ctx: TeamRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

/** The module a login and a partner's person must have been given to reach these routes, but `me`. */
export const TEAM_MODULE = "team";

/** The hideable parts of the module `team` (`MODULE_CATALOG`). */
export type TeamPart = "team.profiles" | "team.agenda";

const memberParamsSchema = z.object({ membership_id: z.string().uuid() });
const profileParamsSchema = z.object({ profile_id: z.string().uuid() });

function membershipIdOf(params: Record<string, string>): string {
  return memberParamsSchema.parse(params).membership_id;
}

function profileIdOf(params: Record<string, string>): string {
  return profileParamsSchema.parse(params).profile_id;
}

function ok(body: unknown): { status: 200; body: unknown } {
  return { status: 200, body };
}

function statusRoute(action: "disable" | "enable"): TeamRoute {
  return {
    method: "POST",
    path: `/members/:membership_id/${action}`,
    minimum: "admin",
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const membershipId = membershipIdOf(params);
      const { base_revision } = teamBaseRevisionSchema.parse(body);
      const view = await changeMemberStatus(
        organizationId,
        membershipId,
        action,
        base_revision,
        caller,
      );
      return ok(toTeamMemberCard(view));
    },
  };
}

export const TEAM_ROUTES: readonly TeamRoute[] = Object.freeze([
  {
    method: "GET",
    path: "/members",
    minimum: "admin",
    write: false,
    staffObserverReads: true,
    async handle({ organizationId, query }) {
      const filters = teamMemberListQuerySchema.parse(query ?? {});
      const { page, perPage } = paginationSchema.parse(query ?? {});
      const { rows, total } = await listMembers(organizationId, filters, page, perPage);
      return ok(toTeamMemberPage(rows, page, perPage, total));
    },
  },
  {
    method: "GET",
    path: "/members/:membership_id",
    minimum: "admin",
    write: false,
    staffObserverReads: true,
    async handle({ organizationId, params }) {
      return ok(toTeamMemberCard(await getMember(organizationId, membershipIdOf(params))));
    },
  },
  {
    method: "POST",
    path: "/members",
    minimum: "admin",
    write: true,
    async handle({ organizationId, body, caller }) {
      const input = teamMemberInviteSchema.parse(body);
      const view = await inviteMember(organizationId, input, caller);
      return { status: 201, body: toTeamMemberCard(view) };
    },
  },
  {
    method: "POST",
    path: "/members/:membership_id/resend",
    minimum: "admin",
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const membershipId = membershipIdOf(params);
      teamNoFieldSchema.parse(body ?? {});
      return ok(toTeamMemberCard(await resendInvitation(organizationId, membershipId, caller)));
    },
  },
  {
    method: "POST",
    path: "/members/:membership_id/cancel",
    minimum: "admin",
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const membershipId = membershipIdOf(params);
      teamNoFieldSchema.parse(body ?? {});
      await cancelInvitation(organizationId, membershipId, caller);
      return ok(toTeamCancelResult());
    },
  },
  {
    method: "PATCH",
    path: "/members/:membership_id",
    minimum: "admin",
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const membershipId = membershipIdOf(params);
      const patch = teamMemberPatchSchema.parse(body);
      return ok(toTeamMemberCard(await updateMember(organizationId, membershipId, patch, caller)));
    },
  },
  statusRoute("disable"),
  statusRoute("enable"),
  {
    method: "GET",
    path: "/me",
    minimum: "professional_viewer",
    write: false,
    skipModule: true,
    organizationOnly: true,
    async handle({ organizationId, self }) {
      // A partner key is no member of the organization: it has no `me`.
      if (!self) throw errors.forbidden("Only a member of the organization has its own membership");
      return ok(toTeamMe(await getMe(organizationId, self)));
    },
  },
  {
    method: "GET",
    path: "/profiles",
    minimum: "admin",
    write: false,
    staffObserverReads: true,
    part: "team.profiles",
    async handle({ organizationId }) {
      return ok(toTeamProfileList(await listProfiles(organizationId)));
    },
  },
  {
    method: "POST",
    path: "/profiles",
    minimum: "admin",
    write: true,
    part: "team.profiles",
    async handle({ organizationId, body, caller }) {
      const input = teamProfileCreateSchema.parse(body);
      const created = await createProfile(organizationId, input, caller);
      return { status: 201, body: toTeamProfile(created) };
    },
  },
  {
    method: "PATCH",
    path: "/profiles/:profile_id",
    minimum: "admin",
    write: true,
    part: "team.profiles",
    async handle({ organizationId, params, body, caller }) {
      const profileId = profileIdOf(params);
      const patch = teamProfilePatchSchema.parse(body);
      return ok(toTeamProfile(await updateProfile(organizationId, profileId, patch, caller)));
    },
  },
  {
    method: "DELETE",
    path: "/profiles/:profile_id",
    minimum: "admin",
    write: true,
    part: "team.profiles",
    async handle({ organizationId, params, body, caller }) {
      const profileId = profileIdOf(params);
      teamNoFieldSchema.parse(body ?? {});
      await deleteProfile(organizationId, profileId, caller);
      return ok(toTeamProfileDeleteResult());
    },
  },
  {
    method: "GET",
    path: "/professionals",
    minimum: "admin",
    write: false,
    staffObserverReads: true,
    part: "team.agenda",
    async handle({ organizationId, query }) {
      // No page: an organization has few professionals.
      const filters = teamProfessionalListQuerySchema.parse(query ?? {});
      return ok(toTeamProfessionalList(await listProfessionals(organizationId, filters)));
    },
  },
  {
    method: "PUT",
    path: "/members/:membership_id/professional",
    minimum: "admin",
    write: true,
    part: "team.agenda",
    async handle({ organizationId, params, body, caller }) {
      const membershipId = membershipIdOf(params);
      const { professional_id } = teamProfessionalLinkSchema.parse(body);
      const view = await linkProfessional(organizationId, membershipId, professional_id, caller);
      return ok(toTeamMemberCard(view));
    },
  },
  {
    method: "DELETE",
    path: "/members/:membership_id/professional",
    minimum: "admin",
    write: true,
    part: "team.agenda",
    async handle({ organizationId, params, body, caller }) {
      const membershipId = membershipIdOf(params);
      teamNoFieldSchema.parse(body ?? {});
      return ok(toTeamMemberCard(await unlinkProfessional(organizationId, membershipId, caller)));
    },
  },
]);
