/**
 * The sign-up gate: whether a person may create its own organization now.
 *
 * `createOrganizationForLogin` (`lifecycle.ts`) asks it inside the
 * creation's transaction, with the person's row locked and before anything
 * is written. False refuses the creation with 403 `FORBIDDEN` and
 * `details.reason` `signup_not_released`.
 *
 * Today sign-up is open: `openSignupGate` lets every person through. A gate
 * that releases people by turns takes its place here, and nothing else
 * changes. The gate is a dependency of the creating function so that a test
 * can give one that refuses; no route can choose or skip it.
 */

import type { LoginPersonRow } from "@/modules/team/repository.js";

import type { OrganizationDbOrTx } from "./repository.js";

/**
 * Whether this person may create its own organization now. It runs in the
 * transaction given; it logs nothing of the person.
 */
export type SignupGate = (tx: OrganizationDbOrTx, person: LoginPersonRow) => Promise<boolean>;

/** Sign-up is open: every person may. */
export const openSignupGate: SignupGate = async () => true;
