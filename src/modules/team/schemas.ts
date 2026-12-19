/**
 * Wire formats of an organization's team routes (`route-table.ts`).
 *
 * Inputs (strict: an unknown key is refused; a route parses with `.parse`,
 * and the error handler turns the Zod failure into `INVALID_INPUT`, before
 * the service runs):
 *
 *  - `teamMemberListQuerySchema`: the filters of the list (not strict:
 *    `page` and `per_page` sit next to them and go through the pagination
 *    schema). `q` is a prefix of the person's name; nothing searches the
 *    e-mail here.
 *  - `teamMemberInviteSchema`: an invitation, `name`, `email`, `profile` (a
 *    platform key, `owner`, `admin`, `reception`, `professional`, or a
 *    profile id), and the optional `business_function` and `adjustments`.
 *  - `teamMemberPatchSchema`: a change, `base_revision` and at least one of
 *    `profile`, `adjustments` and `business_function` (`null` clears it).
 *    `adjustments` replaces the membership's whole set.
 *  - `teamBaseRevisionSchema`: the body of a disable or an enable.
 *  - `teamNoFieldSchema`: the body of a resend or a cancel: no field (`{}`
 *    or absent).
 *
 * Adjustments are checked by `validateAdjustments` (`access.ts`): an unknown
 * module or part, a repeated one, or one both added and removed is a 400.
 *
 * Answers, built by the `to*` functions, which end in a parse: only the
 * declared keys leave, and a value of the wrong shape is a server fault.
 * They carry the person's name, e-mail and phone: they are the team's data,
 * read by whoever manages it. Nothing else (a log line, an error, an audit
 * event) does.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml
 * (components `Team*`, and `TeamStaff*` for the staff's bodies with their
 * reason); test/unit/openapi-team-contract.test.ts keeps the two in step.
 */
import { z } from "zod";

import { paginated } from "@/modules/staff-ops/schemas.js";
import { errors } from "@/shared/errors.js";
import { MODULE_NAMES } from "@/shared/module-catalog.js";
import { ORGANIZATION_ROLES } from "@/shared/organization-roles.js";

import { validateAdjustments, type AccessAdjustments, type EffectiveAccess } from "./access.js";
import { inviteeEmailField, inviteeNameField } from "./invitation-schemas.js";
import type {
  TeamMemberDoor,
  TeamMemberInvitationRow,
  TeamMemberProfessional,
  TeamMemberRow,
} from "./members.repository.js";

export const TEAM_MEMBER_STATUSES = ["invited", "active", "disabled"] as const;
export const TEAM_INVITATION_STATUSES = [
  "sent",
  "not_sent",
  "revoked",
  "accepted",
  "failed",
] as const;
export const TEAM_AUTHOR_TYPES = ["user", "partner", "partner_person", "staff", "system"] as const;

/** The longest text of a business function, and of the name prefix of the list. */
export const TEAM_BUSINESS_FUNCTION_MAX = 80;
export const TEAM_QUERY_MAX = 200;

const businessFunctionField = z.string().trim().min(1).max(TEAM_BUSINESS_FUNCTION_MAX);
/** A platform key or a profile id: which one is decided by the service. */
const profileField = z.string().trim().min(1).max(80);
const baseRevisionField = z.number().int().min(1);

// ----- Inputs -----

export const teamMemberListQuerySchema = z.object({
  status: z.enum(TEAM_MEMBER_STATUSES).optional(),
  profile_id: z.string().uuid().optional(),
  business_function: businessFunctionField.optional(),
  q: z.string().trim().min(1).max(TEAM_QUERY_MAX).optional(),
});
export type TeamMemberListFilters = z.output<typeof teamMemberListQuerySchema>;

export const teamMemberInviteSchema = z.strictObject({
  name: inviteeNameField,
  email: inviteeEmailField,
  profile: profileField,
  business_function: businessFunctionField.optional(),
  adjustments: validateAdjustments.optional(),
});
export type TeamMemberInviteBody = z.output<typeof teamMemberInviteSchema>;

export const teamMemberPatchSchema = z
  .strictObject({
    base_revision: baseRevisionField,
    profile: profileField.optional(),
    adjustments: validateAdjustments.optional(),
    business_function: businessFunctionField.nullable().optional(),
  })
  .refine(
    (v) =>
      v.profile !== undefined || v.adjustments !== undefined || v.business_function !== undefined,
    { message: "Nothing to change: send profile, adjustments or business_function" },
  );
export type TeamMemberPatchBody = z.output<typeof teamMemberPatchSchema>;

export const teamBaseRevisionSchema = z.strictObject({ base_revision: baseRevisionField });

export const teamNoFieldSchema = z.strictObject({});

// ----- Answers -----

const isoDate = z.iso.datetime();

export const TeamProfileRefSchema = z.strictObject({
  id: z.string(),
  key: z.string().nullable(),
  name: z.string(),
});

export const TeamMemberSchema = z.strictObject({
  /** The membership's id. */
  id: z.string(),
  person_id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  role: z.enum(ORGANIZATION_ROLES),
  profile: TeamProfileRefSchema,
  business_function: z.string().nullable(),
  status: z.enum(TEAM_MEMBER_STATUSES),
  revision: z.number().int(),
  login_linked: z.boolean(),
  invitation_status: z.enum(TEAM_INVITATION_STATUSES).nullable(),
  created_at: isoDate,
});
export type TeamMember = z.infer<typeof TeamMemberSchema>;

export const TeamMemberPageSchema = z.strictObject({
  data: z.array(TeamMemberSchema),
  pagination: z.strictObject({
    page: z.number().int(),
    per_page: z.number().int(),
    total: z.number().int(),
    total_pages: z.number().int(),
  }),
});
export type TeamMemberPage = z.infer<typeof TeamMemberPageSchema>;

export const TeamAdjustmentsSchema = z.strictObject({
  role: z.enum(ORGANIZATION_ROLES).optional(),
  add_modules: z.array(z.enum(MODULE_NAMES)).optional(),
  remove_modules: z.array(z.enum(MODULE_NAMES)).optional(),
  hide: z.array(z.string()).optional(),
  show: z.array(z.string()).optional(),
});

export const TeamAccessSchema = z.strictObject({
  role: z.enum(ORGANIZATION_ROLES),
  /** The modules the person sees, by name. */
  modules: z.array(z.string()),
  /** The parts of those modules hidden from the person, by name. */
  hidden: z.array(z.string()),
});
export type TeamAccess = z.infer<typeof TeamAccessSchema>;

export const TeamMemberDoorsSchema = z.strictObject({
  login: z.boolean(),
  partners: z.array(z.strictObject({ partner_public_id: z.string(), external_id: z.string() })),
});

export const TeamMemberInvitationSchema = z.strictObject({
  id: z.string(),
  status: z.enum(TEAM_INVITATION_STATUSES),
  error_code: z.string().nullable(),
  created_at: isoDate,
  invited_by: z.strictObject({ type: z.enum(TEAM_AUTHOR_TYPES), id: z.string().nullable() }),
});

export const TeamMemberCardSchema = z.strictObject({
  ...TeamMemberSchema.shape,
  phone: z.string().nullable(),
  adjustments: TeamAdjustmentsSchema,
  access: TeamAccessSchema,
  doors: TeamMemberDoorsSchema,
  professional: z.strictObject({ id: z.string(), name: z.string() }).nullable(),
  invitations: z.array(TeamMemberInvitationSchema),
});
export type TeamMemberCard = z.infer<typeof TeamMemberCardSchema>;

export const TeamCancelResultSchema = z.strictObject({ cancelled: z.literal(true) });
export type TeamCancelResult = z.infer<typeof TeamCancelResultSchema>;

export const TeamMeSchema = z.strictObject({
  member: TeamMemberSchema,
  access: TeamAccessSchema,
});
export type TeamMe = z.infer<typeof TeamMeSchema>;

// ----- Builders -----

/** What a card is built from (`service.ts`). */
export interface TeamMemberCardView {
  member: TeamMemberRow;
  adjustments: AccessAdjustments;
  access: EffectiveAccess;
  doors: TeamMemberDoor[];
  professional: TeamMemberProfessional | null;
  invitations: TeamMemberInvitationRow[];
}

/** What `me` is built from. */
export interface TeamMeView {
  member: TeamMemberRow;
  access: EffectiveAccess;
}

function parseOrFault<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw errors.internal(`team: unexpected ${what} shape`);
  return result.data;
}

function memberFields(row: TeamMemberRow): TeamMember {
  return {
    id: row.membership_id,
    person_id: row.person_id,
    name: row.name,
    email: row.email,
    role: row.role,
    profile: { id: row.profile.id, key: row.profile.key, name: row.profile.name },
    business_function: row.business_function,
    status: row.status,
    revision: row.revision,
    login_linked: row.login_linked,
    invitation_status: row.invitation_status,
    created_at: row.created_at.toISOString(),
  };
}

/** The flat form of an effective access: modules by name, every hidden part by name. */
export function toTeamAccess(access: EffectiveAccess): TeamAccess {
  return parseOrFault(
    TeamAccessSchema,
    {
      role: access.role,
      modules: access.modules.map((entry) => entry.module),
      hidden: access.modules.flatMap((entry) => entry.hidden),
    },
    "access",
  );
}

export function toTeamMember(row: TeamMemberRow): TeamMember {
  return parseOrFault(TeamMemberSchema, memberFields(row), "member");
}

export function toTeamMemberPage(
  rows: readonly TeamMemberRow[],
  page: number,
  perPage: number,
  total: number,
): TeamMemberPage {
  return parseOrFault(
    TeamMemberPageSchema,
    paginated(rows.map(memberFields), page, perPage, total),
    "member page",
  );
}

export function toTeamMemberCard(view: TeamMemberCardView): TeamMemberCard {
  return parseOrFault(
    TeamMemberCardSchema,
    {
      ...memberFields(view.member),
      phone: view.member.phone,
      adjustments: { ...view.adjustments },
      access: toTeamAccess(view.access),
      doors: {
        login: view.member.login_linked,
        partners: view.doors.map((door) => ({
          partner_public_id: door.partner_public_id,
          external_id: door.external_id,
        })),
      },
      professional: view.professional
        ? { id: view.professional.id, name: view.professional.name }
        : null,
      invitations: view.invitations.map((row) => ({
        id: row.id,
        status: row.status,
        error_code: row.error_code,
        created_at: row.created_at.toISOString(),
        invited_by: { type: row.invited_by_type, id: row.invited_by_id },
      })),
    },
    "member card",
  );
}

export function toTeamCancelResult(): TeamCancelResult {
  return { cancelled: true };
}

export function toTeamMe(view: TeamMeView): TeamMe {
  return parseOrFault(
    TeamMeSchema,
    { member: memberFields(view.member), access: toTeamAccess(view.access) },
    "me",
  );
}
