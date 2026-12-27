/**
 * What the login's own routes read and write. The module has no table of its
 * own: the person and the memberships are the team's (`src/modules/team/`),
 * reached through the team's repository, so that every read of a membership
 * stays where the team keeps them.
 *
 *  - `readLoginMemberships`: every membership of the person, in every
 *    organization that is not deleted, by organization name, with whether
 *    each has an open invitation (`listLoginMemberships`). A read only;
 *  - `writeLoginLanguage`: the language of the person
 *    (`updatePersonLanguage`).
 */

import {
  type LoginMembershipRow,
  listLoginMemberships,
} from "@/modules/team/members.repository.js";
import { type LoginPersonRow, updatePersonLanguage } from "@/modules/team/repository.js";

/** Every membership of the person in the organizations that are not deleted, by name. */
export async function readLoginMemberships(personId: string): Promise<LoginMembershipRow[]> {
  return listLoginMemberships(personId);
}

/** Sets the person's language (null clears it); the person as stored, or null when unknown. */
export async function writeLoginLanguage(
  personId: string,
  language: string | null,
): Promise<LoginPersonRow | null> {
  return updatePersonLanguage(personId, language);
}
