/**
 * Every route of how an organization's AI works, once. The table is mounted
 * by `routes.ts` under `/api/v1/organizations/:organization_id/autonomy`,
 * which adds the guards and builds the caller.
 *
 * | Method and path | Minimum | Answer                     |
 * |-----------------|---------|----------------------------|
 * | GET   (none)    | admin   | 200 how the AI works       |
 * | PATCH (none)    | admin   | 200 how the AI works now   |
 *
 * Both routes belong to the module `autonomy`: a Bevox login and a partner's
 * person reach them only with that module in their effective access (the
 * role guard). The minimum of each route comes from the rules
 * (`AUTONOMY_MINIMUM`, `policy.ts`).
 *
 * `write` says that the route writes: the mount puts the idempotency guard
 * on it.
 *
 * The rules are the service's (`service.ts`); each `handle` parses the body
 * with the schema of `schemas.ts` (a bad one throws the Zod error, which the
 * error handler answers with 400 `INVALID_INPUT` before the service runs),
 * calls the service and builds the answer with `toAutonomy`.
 */
import { AUTONOMY_MINIMUM, type AutonomyCaller } from "./policy.js";
import { autonomyPatchSchema, toAutonomy } from "./schemas.js";
import { changeAutonomy, getAutonomy } from "./service.js";

export interface AutonomyRouteContext {
  organizationId: string;
  body: unknown;
  caller: AutonomyCaller;
}

export interface AutonomyRoute {
  method: "GET" | "PATCH";
  /** After the table's prefix. Empty: an organization has one profile. */
  path: "";
  minimum: "admin";
  /** Whether the route writes; a write takes the idempotency guard. */
  write: boolean;
  handle(ctx: AutonomyRouteContext): Promise<{ status: 200; body: unknown }>;
}

export const AUTONOMY_ROUTES: readonly AutonomyRoute[] = Object.freeze([
  {
    method: "GET",
    path: "",
    minimum: AUTONOMY_MINIMUM.read,
    write: false,
    async handle({ organizationId, caller }) {
      const view = await getAutonomy(organizationId, caller);
      return { status: 200, body: toAutonomy(view.profile, view.channelOverrides) };
    },
  },
  {
    method: "PATCH",
    path: "",
    minimum: AUTONOMY_MINIMUM.change,
    write: true,
    async handle({ organizationId, body, caller }) {
      const patch = autonomyPatchSchema.parse(body);
      const view = await changeAutonomy(organizationId, patch, caller);
      return { status: 200, body: toAutonomy(view.profile, view.channelOverrides) };
    },
  },
]);
