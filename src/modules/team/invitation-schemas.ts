/**
 * The fields of an invitation to an organization's team, shared by every way
 * in (the invitation service, the owner named when an organization is
 * created, the command line). Zod only: this file imports nothing else, so
 * the wire schemas of other modules can use it.
 */

import { z } from "zod";

/** The longest e-mail address accepted (RFC 5321's path limit). */
export const INVITEE_EMAIL_MAX = 254;

/** The name of a person invited: trimmed, 1 to 200 characters. */
export const inviteeNameField = z.string().trim().min(1).max(200);

/** The e-mail of a person invited: trimmed, an address. */
export const inviteeEmailField = z.string().trim().max(INVITEE_EMAIL_MAX).pipe(z.email());

/**
 * The owner named when an organization is created: invited with the platform
 * profile `owner`. Strict: an unknown key is refused.
 */
export const organizationOwnerSchema = z.strictObject({
  name: inviteeNameField,
  email: inviteeEmailField,
});
export type OrganizationOwnerInput = z.input<typeof organizationOwnerSchema>;
