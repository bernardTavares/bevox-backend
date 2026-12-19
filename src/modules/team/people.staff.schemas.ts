/**
 * Wire formats of the staff's search for a person
 * (`GET /api/v1/staff/people`, `people.staff.routes.ts`).
 *
 *  - `staffPersonQuerySchema`: exactly one of `email` (an exact address,
 *    matched ignoring case) and `person_id` (a UUID). Strict: another
 *    parameter, both, or none is a 400. There is no partial search, by name
 *    or otherwise.
 *  - `StaffPersonSchema`: the person (id, name, e-mail, phone, whether a
 *    login is linked) and its memberships in every organization
 *    (`StaffPersonMembershipSchema`: the organization's id and name, the
 *    membership's id, role, status, profile and business function, and its
 *    effective access).
 *
 * `toStaffPerson` builds the answer and ends in a parse: only the declared
 * keys leave. The same shapes are the `StaffPerson*` components of
 * openapi/bevox-backend-v1.yaml; test/unit/openapi-staff-read-contract.test.ts
 * keeps the two in step.
 */
import { z } from "zod";

import { errors } from "@/shared/errors.js";
import { ORGANIZATION_ROLES } from "@/shared/organization-roles.js";

import { inviteeEmailField } from "./invitation-schemas.js";
import {
  TEAM_MEMBER_STATUSES,
  TeamAccessSchema,
  TeamProfileRefSchema,
  toTeamAccess,
} from "./schemas.js";
import type { StaffPersonView } from "./service.js";

export const staffPersonQuerySchema = z
  .strictObject({
    // An address as an invitation takes it.
    email: inviteeEmailField.optional(),
    person_id: z.string().uuid().optional(),
  })
  .refine((v) => (v.email === undefined) !== (v.person_id === undefined), {
    message: "Send exactly one of email and person_id",
  });
export type StaffPersonQuery = z.output<typeof staffPersonQuerySchema>;

export const StaffPersonMembershipSchema = z.strictObject({
  organization_id: z.string(),
  organization_name: z.string(),
  membership_id: z.string(),
  /** The effective role. */
  role: z.enum(ORGANIZATION_ROLES),
  status: z.enum(TEAM_MEMBER_STATUSES),
  profile: TeamProfileRefSchema,
  business_function: z.string().nullable(),
  access: TeamAccessSchema,
});
export type StaffPersonMembership = z.infer<typeof StaffPersonMembershipSchema>;

export const StaffPersonSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  /** Whether the person has a login. */
  login_linked: z.boolean(),
  memberships: z.array(StaffPersonMembershipSchema),
});
export type StaffPerson = z.infer<typeof StaffPersonSchema>;

export function toStaffPerson(view: StaffPersonView): StaffPerson {
  const result = StaffPersonSchema.safeParse({
    id: view.person.id,
    name: view.person.name,
    email: view.person.email,
    phone: view.person.phone,
    login_linked: view.person.login_linked,
    memberships: view.memberships.map(({ membership, access }) => ({
      organization_id: membership.organization_id,
      organization_name: membership.organization_name,
      membership_id: membership.membership_id,
      role: membership.role,
      status: membership.status,
      profile: {
        id: membership.profile.id,
        key: membership.profile.key,
        name: membership.profile.name,
      },
      business_function: membership.business_function,
      access: toTeamAccess(access),
    })),
  });
  if (!result.success) throw errors.internal("team: unexpected staff person shape");
  return result.data;
}
