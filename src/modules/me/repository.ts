/**
 * What the login's own routes read. The module has no table of its own: the
 * person and the memberships are the team's (`src/modules/team/`), read
 * through the team's repository, so that every read of a membership stays
 * where the team keeps them.
 *
 *  - `readLoginMemberships`: every membership of the person, in every
 *    organization that is not deleted, by organization name, with whether
 *    each has an open invitation (`listLoginMemberships`). A read only.
 */

import {
  type LoginMembershipRow,
  listLoginMemberships,
} from "@/modules/team/members.repository.js";

/** Every membership of the person in the organizations that are not deleted, by name. */
export async function readLoginMemberships(personId: string): Promise<LoginMembershipRow[]> {
  return listLoginMemberships(personId);
}
