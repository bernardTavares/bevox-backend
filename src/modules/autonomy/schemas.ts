/**
 * The wire formats of how an organization's AI works.
 *
 * The one body, checked before the service runs (`autonomyPatchSchema`): the
 * revision the caller read and at least one of the mode and the three stored
 * objects. A body with an unknown key is a 400, and so is one that sends
 * nothing to change. `reason` is trimmed; one made only of spaces is refused.
 * Whether a reason is required is the service's to say: it depends on the
 * mode stored.
 *
 * **A refusal never repeats what the caller wrote.** The message of every
 * refusal names the field and the bound, never a value; the one message that
 * would quote the caller, the one that names an unknown key, is replaced
 * here by a fixed one (`closed`). So a reason put in a body never comes back
 * in the 400.
 *
 * The answer is built field by field by `toAutonomy`, which ends in a parse:
 * only the declared keys leave, and a value of the wrong shape is a server
 * fault.
 *
 * The same shapes are declared in openapi/bevox-backend-v1.yaml (components
 * `Autonomy*`); test/unit/openapi-autonomy-contract.test.ts keeps the two in
 * step.
 */

import { z } from "zod";

import { errors } from "@/shared/errors.js";

import { AUTONOMY_MODES, AUTONOMY_STORED_FIELDS } from "./policy.js";
import type { AutonomyProfileRow, ChannelOverrideRow } from "./repository.js";

// ----- The body -----

/**
 * A closed body: an unknown key is refused, and the refusal does not name
 * it. The key is the caller's own text; every other message is about a
 * declared field and its bounds.
 */
function closed<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.strictObject(shape, {
    error: (issue) => (issue.code === "unrecognized_keys" ? "Unrecognized key" : undefined),
  });
}

/** The most characters of a reason, after it is trimmed. */
export const AUTONOMY_REASON_MAX = 500;

const modeField = z.enum(AUTONOMY_MODES);
/** An object of any keys: stored as it comes, applied by nothing. */
const storedObjectField = z.record(z.string(), z.unknown());

export const autonomyPatchSchema = closed({
  base_revision: z.number().int().min(1),
  current_mode: modeField.optional(),
  reason: z.string().trim().min(1).max(AUTONOMY_REASON_MAX).optional(),
  allowed_actions_json: storedObjectField.optional(),
  required_approvals_json: storedObjectField.optional(),
  confidence_thresholds_json: storedObjectField.optional(),
}).superRefine((body, ctx) => {
  const sent =
    body.current_mode !== undefined ||
    AUTONOMY_STORED_FIELDS.some((field) => body[field] !== undefined);
  if (!sent) {
    ctx.addIssue({
      code: "custom",
      path: [],
      message: "send current_mode or one of the stored objects",
    });
  }
});
export type AutonomyPatchBody = z.output<typeof autonomyPatchSchema>;

// ----- The answer -----

/** A channel of the organization that has a mode of its own. */
export const AutonomyChannelOverrideSchema = z.strictObject({
  channel_connection_id: z.string(),
  mode: modeField,
});
export type AutonomyChannelOverride = z.infer<typeof AutonomyChannelOverrideSchema>;

/** How the organization's AI works. */
export const AutonomySchema = z.strictObject({
  id: z.string(),
  organization_id: z.string(),
  current_mode: modeField,
  revision: z.number().int().min(1),
  channel_overrides: z.array(AutonomyChannelOverrideSchema),
  allowed_actions_json: storedObjectField.nullable(),
  required_approvals_json: storedObjectField.nullable(),
  confidence_thresholds_json: storedObjectField.nullable(),
  /** A decimal text, as the database keeps it. */
  readiness_score: z.string().nullable(),
});
export type Autonomy = z.infer<typeof AutonomySchema>;

// ----- The builder -----

export function toAutonomy(
  profile: AutonomyProfileRow,
  channelOverrides: readonly ChannelOverrideRow[],
): Autonomy {
  const result = AutonomySchema.safeParse({
    id: profile.id,
    organization_id: profile.organization_id,
    current_mode: profile.current_mode,
    revision: profile.revision,
    channel_overrides: channelOverrides.map((override) => ({
      channel_connection_id: override.channel_connection_id,
      mode: override.mode,
    })),
    allowed_actions_json: profile.allowed_actions_json,
    required_approvals_json: profile.required_approvals_json,
    confidence_thresholds_json: profile.confidence_thresholds_json,
    readiness_score: profile.readiness_score,
  });
  // Nothing of the value: a stored object is whatever a caller sent.
  if (!result.success) throw errors.internal("autonomy: unexpected profile shape");
  return result.data;
}
