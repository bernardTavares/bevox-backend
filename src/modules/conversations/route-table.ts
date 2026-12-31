/**
 * Every route of the conversations that wait for a person, once. The table is
 * mounted by `routes.ts` under
 * `/api/v1/organizations/:organization_id/conversations`, which adds the
 * guards and builds the caller.
 *
 * | Method and path         | Minimum  | Answer                                        |
 * |-------------------------|----------|-----------------------------------------------|
 * | GET /waiting            | operator | 200 a page of the conversations that wait     |
 * | GET /summary            | operator | 200 the counts                                |
 * | GET /:id                | operator | 200 one conversation, with its last messages  |
 * | GET /:id/messages       | operator | 200 its older messages                        |
 * | POST /:id/messages      | operator | 201 the message sent, without its text        |
 * | POST /:id/return-to-ai  | operator | 200 the conversation, back with the AI        |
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
import { returnConversation } from "./owner.js";
import type { PersonRoute, PersonRouteContext } from "./person-routes.js";
import { CONVERSATIONS_MINIMUM } from "./policy.js";
import {
  countWaitingConversations,
  listWaitingConversations,
  readConversation,
  readOlderMessages,
} from "./read.js";
import { sendPersonMessage } from "./reply.js";
import {
  conversationListQuerySchema,
  conversationMessageBodySchema,
  conversationMessagesQuerySchema,
  conversationParamsSchema,
  conversationReturnBodySchema,
  toConversationReturned,
} from "./schemas.js";

export type ConversationRouteContext = PersonRouteContext;

export interface ConversationRoute extends PersonRoute {
  minimum: (typeof CONVERSATIONS_MINIMUM)["read" | "write"];
  handle(ctx: ConversationRouteContext): Promise<{ status: 200 | 201; body: unknown }>;
}

/** The list, its count, one conversation and its older messages: they write nothing. */
const READS: readonly ConversationRoute[] = [
  {
    method: "GET",
    path: "/waiting",
    minimum: CONVERSATIONS_MINIMUM.read,
    write: false,
    async handle({ organizationId, query, caller }) {
      const page = conversationListQuerySchema.parse(query);
      return { status: 200, body: await listWaitingConversations(organizationId, page, caller) };
    },
  },
  {
    method: "GET",
    path: "/summary",
    minimum: CONVERSATIONS_MINIMUM.read,
    write: false,
    async handle({ organizationId, caller }) {
      return { status: 200, body: await countWaitingConversations(organizationId, caller) };
    },
  },
  {
    method: "GET",
    path: "/:id",
    minimum: CONVERSATIONS_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, caller }) {
      const { id } = conversationParamsSchema.parse(params);
      return { status: 200, body: await readConversation(organizationId, id, caller) };
    },
  },
  {
    method: "GET",
    path: "/:id/messages",
    minimum: CONVERSATIONS_MINIMUM.read,
    write: false,
    async handle({ organizationId, params, query, caller }) {
      const { id } = conversationParamsSchema.parse(params);
      const which = conversationMessagesQuerySchema.parse(query);
      return { status: 200, body: await readOlderMessages(organizationId, id, which, caller) };
    },
  },
];

/** A message written by a person, and giving the conversation back to the AI. */
const WRITES: readonly ConversationRoute[] = [
  {
    method: "POST",
    path: "/:id/messages",
    minimum: CONVERSATIONS_MINIMUM.write,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const { id } = conversationParamsSchema.parse(params);
      const message = conversationMessageBodySchema.parse(body);
      const sent = await sendPersonMessage({
        organizationId,
        conversationId: id,
        text: message.text,
        clientMessageId: message.client_message_id,
        lastSeenMessageId: message.last_seen_message_id,
        unconfirmedSeen: message.unconfirmed_seen,
        caller,
      });
      return { status: 201, body: sent };
    },
  },
  {
    method: "POST",
    path: "/:id/return-to-ai",
    minimum: CONVERSATIONS_MINIMUM.write,
    write: true,
    async handle({ organizationId, params, body, caller }) {
      const { id } = conversationParamsSchema.parse(params);
      const { last_seen_message_id: lastSeenMessageId } = conversationReturnBodySchema.parse(body);
      await returnConversation({ organizationId, conversationId: id, lastSeenMessageId, caller });
      return { status: 200, body: toConversationReturned(id) };
    },
  },
];

export const CONVERSATION_ROUTES: readonly ConversationRoute[] = Object.freeze([
  ...READS,
  ...WRITES,
]);
