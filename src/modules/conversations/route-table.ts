/**
 * Every route of the conversations that wait for a person, once. The table is
 * mounted by `routes.ts` under
 * `/api/v1/organizations/:organization_id/conversations`, which adds the
 * guards and builds the caller.
 *
 * The table is two lists, joined at the end: the reads and the writes (a
 * message a person writes, and giving a conversation back to the AI). A route
 * enters the list of what it does, never a mount.
 *
 * Every route belongs to the module `conversations`: a Bevox login and a
 * partner's person reach it only with that module in their effective access
 * (the role guard). A partner key reaches none (`requirePerson`, in the
 * mount). The minimum of each route comes from the rules
 * (`CONVERSATIONS_MINIMUM`, `policy.ts`).
 *
 * `write` says that the route writes: the mount puts the idempotency guard
 * on it.
 *
 * Each `handle` parses what it takes with the schemas of `schemas.ts` (a bad
 * one throws the Zod error, which the error handler answers with 400
 * `INVALID_INPUT` before anything is read), calls its service and answers
 * with a function that builds the answer field by field.
 */
import type { PersonRoute, PersonRouteContext } from "./person-routes.js";
import type { CONVERSATIONS_MINIMUM } from "./policy.js";

export type ConversationRouteContext = PersonRouteContext;

export interface ConversationRoute extends PersonRoute {
  minimum: (typeof CONVERSATIONS_MINIMUM)["read" | "write"];
  handle(ctx: ConversationRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

/** The list, its count, one conversation and its older messages: they write nothing. */
const READS: readonly ConversationRoute[] = [];

/** A message written by a person, and giving the conversation back to the AI. */
const WRITES: readonly ConversationRoute[] = [];

export const CONVERSATION_ROUTES: readonly ConversationRoute[] = Object.freeze([
  ...READS,
  ...WRITES,
]);
