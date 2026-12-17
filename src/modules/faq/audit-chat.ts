/**
 * The conversation with the auditor of an organization's FAQ
 * (`ai.audit_chat`, harness contract 1.6.0).
 *
 * A person who manages the auditor writes to it in their own words: what the
 * base says about a subject, whether two items say the same thing. Each
 * message is one AI request (`faq_ai_requests`, kind `audit_chat`), a short
 * one, on the requests queue, and gets one answer. The answer may bring a
 * proposal: a finding, which the person then applies, merges or sets aside
 * through the routes of the findings (`audit-runs.ts`, `audit-actions.ts`).
 * An organization has one conversation, shared by whoever manages its
 * auditor (`faq_audit_messages`): the message of a person and the answer to
 * it are two rows of the same request.
 *
 * The request itself (its limit, its row, its job, its deadline) is opened
 * and closed by `ai-requests.ts`, which calls these:
 *
 *  - `prepareAuditMessage`: what the transaction that opens a message does
 *    once the limit let it through: the items named, what the job carries,
 *    and then the message row.
 *  - `applyAuditChatResult`: what a done result changes, in the transaction
 *    that closed the request: the answer, and the finding it proposes when
 *    one is kept.
 *
 * Several people may write at once: each message is its own request, and
 * what each carries of the conversation simply does not have the other's
 * turn yet. A request that fails, or passes its deadline, leaves the message
 * of the person with that state and no answer: the person sends it again, as
 * a new message.
 *
 * And what the route calls: `listAuditMessages`, which asks for
 * `FAQ_MINIMUM.manage_audit`, as writing does: the conversation holds what
 * whoever manages the auditor wrote.
 *
 * A message, an answer, the explanation of a proposal and the text of its
 * fix are the organization's content. They go to the job, to the rows of the
 * messages and of the findings, and nowhere else: nothing here hands one to
 * a log line, an error or the request row, which keeps counts and codes.
 */

import { getDb } from "@/db/client.js";
import {
  KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS,
  type AiAuditChatPayload,
  type AiAuditChatResult,
  type AiAuditFinding,
} from "@/integration/knowledge-messages.schema.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  auditedVersion,
  auditFindingItemIds,
  sortAuditFindings,
  type FaqAuditProposalOutcome,
} from "./audit-policy.js";
import {
  findFaqAuditOpenFinding,
  insertFaqAuditChatFinding,
  insertFaqAuditMessage,
  keepFaqAuditChatCounts,
  listFaqAuditChatTurns,
  listFaqAuditMessagesPage,
  lockFaqAuditItems,
  readFaqAuditItems,
  readFaqAuditMessage,
  type FaqAuditChatCounts,
  type FaqAuditChatTurnRow,
  type FaqAuditMessageView,
} from "./audit.repository.js";
import { findFaqItemsOfOrganization } from "./evaluation.repository.js";
import { faqAiLocale, requireFaqMinimum, type FaqCaller } from "./policy.js";
import {
  isFaqId,
  lockFaqOrganization,
  type FaqAiRequestRow,
  type FaqAuthorRef,
  type FaqDbOrTx,
} from "./repository.js";

export type { FaqAuditMessageRole, FaqAuditProposalOutcome } from "./audit-policy.js";
export type {
  FaqAuditChatCounts,
  FaqAuditMessageItemRow,
  FaqAuditMessageRow,
  FaqAuditMessageView,
} from "./audit.repository.js";

const PER_PAGE_MAX = 100;

/**
 * Earlier turns one message carries at most: a turn is two messages of the
 * contract's history, the one of the person and the answer to it.
 */
export const FAQ_AUDIT_CHAT_HISTORY_TURNS = Math.floor(KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS / 2);

// ----- Sending a message -----

/** What the transaction that opens a message is left with. */
export interface FaqAuditMessagePreparation {
  /** Carries the message and the earlier turns: for the job, and nothing else. */
  payload: AiAuditChatPayload;
  /**
   * Writes the message of the person, with the request of its turn, once the
   * request row exists. Returns the message as an answer shows it.
   */
  opened(request: FaqAiRequestRow): Promise<FaqAuditMessageView>;
}

/**
 * What an `ai.audit_chat` carries: the language, the message, the items the
 * harness can read (`itemIds`) and the earlier turns, the oldest first, each
 * as the message of the person and then the answer to it.
 */
export function buildAuditChatPayload(v: {
  locale: string | null;
  text: string;
  itemIds: readonly string[];
  turns: readonly FaqAuditChatTurnRow[];
}): AiAuditChatPayload {
  return {
    locale: faqAiLocale(v.locale),
    message: v.text,
    history: v.turns.flatMap((turn) => [
      { role: "user" as const, text: turn.question },
      { role: "assistant" as const, text: turn.answer },
    ]),
    item_ids: [...v.itemIds],
  };
}

/**
 * What the transaction that opens a message does, under the organization's
 * FAQ lock, which the caller holds, and after the limit let the message
 * through:
 *
 *  - the items the person named are read, in one statement and with no lock.
 *    Each must be an item of the organization: `NOT_FOUND` otherwise, naming
 *    the first that is not, the same as for an unknown item anywhere else;
 *  - the job carries the ones that are published now (not archived, and with
 *    a published version, whatever pending change it has): the harness reads
 *    their text from its search copy, which holds nothing else. The message
 *    row keeps every id the person named, in the order given;
 *  - the job carries the last turns of the conversation that have an answer,
 *    at most `FAQ_AUDIT_CHAT_HISTORY_TURNS`, the oldest first. A message
 *    whose request is still on its way, or failed, is in no turn.
 *
 * Nothing is written until the caller has inserted the request row and
 * calls `opened` with it: then the message is inserted, of the person, with
 * who wrote it, the items named and that request.
 */
export async function prepareAuditMessage(
  tx: FaqDbOrTx,
  organizationId: string,
  v: {
    locale: string | null;
    text: string;
    itemIds: readonly string[];
    author: FaqAuthorRef;
  },
): Promise<FaqAuditMessagePreparation> {
  const named = new Map(
    (await readFaqAuditItems(tx, organizationId, v.itemIds)).map((item) => [
      item.item_id.toLowerCase(),
      item,
    ]),
  );
  const published: string[] = [];
  for (const itemId of v.itemIds) {
    const item = named.get(itemId.toLowerCase());
    if (item === undefined) throw errors.notFound("FAQ item", itemId);
    if (!item.archived && item.published !== null) published.push(itemId);
  }
  const turns = await listFaqAuditChatTurns(tx, organizationId, FAQ_AUDIT_CHAT_HISTORY_TURNS);

  return {
    payload: buildAuditChatPayload({
      locale: v.locale,
      text: v.text,
      itemIds: published,
      turns,
    }),
    async opened(request) {
      const message = await insertFaqAuditMessage(tx, {
        id: uuidv7(),
        organizationId,
        role: "user",
        text: v.text,
        requestId: request.id,
        author: v.author,
        itemIds: v.itemIds,
        findingId: null,
      });
      const view = await readFaqAuditMessage(tx, organizationId, message.id);
      if (!view) throw errors.internal("faq audit: the message vanished inside its transaction");
      return view;
    },
  };
}

// ----- The answer -----

/**
 * What became of the answer to a message, as counts and codes: what its
 * request keeps, and what a log line may say. Never a text.
 */
export type FaqAuditChatApplied = FaqAuditChatCounts;

/** What became of the finding an answer proposed, and the finding the answer points at. */
interface ProposalKept {
  outcome: FaqAuditProposalOutcome;
  findingId: string | null;
}

/**
 * What becomes of the finding an answer proposes, by the rules the findings
 * of a report follow, with the differences of a conversation: nothing fails
 * for it, and only an open finding holds it back.
 *
 *  1. it names an id that is not an item of the organization (`own` holds
 *     the ones that are, in lower case): dropped, with no row locked;
 *  2. the rows of its items are locked, in the order of their ids, and read:
 *     one of them is not at its audited version any more: dropped;
 *  3. the organization has an open finding of the same type about the same
 *     versions of the same items: nothing is written, and that one is it;
 *  4. otherwise it is written, `open`, of origin `chat`, with the message
 *     that proposed it. An ignored finding of the same identity does not
 *     stop it: the person asked for this one.
 */
async function keepProposal(
  tx: FaqDbOrTx,
  organizationId: string,
  messageId: string,
  proposal: AiAuditFinding,
  own: ReadonlySet<string>,
): Promise<ProposalKept> {
  if (proposal.items.some((entry) => !own.has(entry.item_id.toLowerCase()))) {
    return { outcome: "unknown_item", findingId: null };
  }
  const items = await lockFaqAuditItems(tx, organizationId, auditFindingItemIds([proposal]));
  const audited = new Map<string, string | null>(
    items.map((item) => [item.item_id.toLowerCase(), auditedVersion(item)?.id ?? null]),
  );
  // Stale, or the row to write: nothing is known here but what is looked up below.
  const [finding] = sortAuditFindings([proposal], { audited, known: new Set() }).written;
  if (finding === undefined) return { outcome: "stale", findingId: null };

  const identity = { type: finding.type, itemsKey: finding.itemsKey };
  const open = await findFaqAuditOpenFinding(tx, organizationId, identity);
  if (open !== null) return { outcome: "known", findingId: open };

  const findingId = uuidv7();
  const inserted = await insertFaqAuditChatFinding(tx, {
    organizationId,
    messageId,
    finding: { ...finding, id: findingId },
  });
  if (inserted) return { outcome: "written", findingId };
  // The statement left a finding the organization has open as it was: that one is it.
  const met = await findFaqAuditOpenFinding(tx, organizationId, identity);
  if (met === null) {
    throw errors.internal("faq audit: the proposal of a message was neither written nor met");
  }
  return { outcome: "known", findingId: met };
}

/**
 * Applies the done result of a message, in the transaction that closed its
 * request.
 *
 * It takes the organization's FAQ lock, as the result of a report does, and
 * looks up, in one statement, which of the ids the result names are items
 * of the organization: the ones the answer cites and the ones of its
 * proposal.
 *
 *  - The proposal, when there is one, becomes a finding or is dropped
 *    (`keepProposal`): the rows of its items are locked in the order of
 *    their ids, after the organization's lock. A transition of an item locks
 *    the item's row, and a publication takes the organization's lock first:
 *    this order cannot deadlock with them.
 *  - The answer is written: one message of the auditor, with no author, on
 *    the request of the turn, with the cited ids that are items of the
 *    organization, in the order they came, and the finding it points at. A
 *    cited id that is not one is dropped, and nothing fails for it.
 *  - The request keeps counts and codes, and nothing else of the result.
 *
 * No audit event: the rows are the record. What a person later does with the
 * finding writes the events those actions write.
 *
 * An unexpected error is thrown, for the caller's transaction to be undone:
 * the request stays open and the result is tried again.
 */
export async function applyAuditChatResult(
  tx: FaqDbOrTx,
  request: Pick<FaqAiRequestRow, "id" | "organization_id">,
  result: AiAuditChatResult,
): Promise<FaqAuditChatApplied> {
  const organizationId = request.organization_id;
  await lockFaqOrganization(tx, organizationId);

  const { proposal } = result;
  const named = new Set(result.cited_item_ids.map((id) => id.toLowerCase()));
  if (proposal !== null) for (const id of auditFindingItemIds([proposal])) named.add(id);
  const own = new Set(
    [...(await findFaqItemsOfOrganization(tx, organizationId, [...named].sort()))].map((id) =>
      id.toLowerCase(),
    ),
  );
  const cited = result.cited_item_ids.filter((id) => own.has(id.toLowerCase()));

  const messageId = uuidv7();
  const kept =
    proposal === null ? null : await keepProposal(tx, organizationId, messageId, proposal, own);
  await insertFaqAuditMessage(tx, {
    id: messageId,
    organizationId,
    role: "assistant",
    text: result.answer,
    requestId: request.id,
    author: null,
    itemIds: cited,
    findingId: kept?.findingId ?? null,
  });

  const counts: FaqAuditChatCounts = {
    cited_items: cited.length,
    cited_dropped: result.cited_item_ids.length - cited.length,
    proposal: proposal !== null,
    proposal_kept: kept !== null && kept.findingId !== null,
    proposal_outcome: kept?.outcome ?? null,
  };
  // The request was closed, as done, by the statement before this function.
  if (!(await keepFaqAuditChatCounts(tx, { organizationId, requestId: request.id, counts }))) {
    throw errors.internal("faq audit: the message's request to keep the counts on was not found");
  }
  return counts;
}

// ----- Reading the conversation -----

function checkPage(page: number, perPage: number): { limit: number; offset: number } {
  if (!Number.isInteger(page) || page < 1) {
    throw errors.invalidInput("page: must be an integer of at least 1", { field: "page" });
  }
  if (!Number.isInteger(perPage) || perPage < 1 || perPage > PER_PAGE_MAX) {
    throw errors.invalidInput(`per_page: must be an integer from 1 to ${PER_PAGE_MAX}`, {
      field: "per_page",
    });
  }
  return { limit: perPage, offset: (page - 1) * perPage };
}

/**
 * A page of the organization's conversation with the auditor and how many
 * messages it has: the newest first, and of two messages of the same
 * instant the answer first. Each message comes with where the request of
 * its turn stands, its items (the question of the head version of each, and
 * the item as it stands now) and, for an answer that points at one, the
 * finding as it stands now.
 *
 * Asks for `FAQ_MINIMUM.manage_audit`, not for the role that reads the FAQ:
 * the conversation holds what whoever manages the auditor wrote.
 */
export async function listAuditMessages(
  organizationId: string,
  page: number,
  perPage: number,
  caller: FaqCaller,
): Promise<{ rows: FaqAuditMessageView[]; total: number }> {
  requireFaqMinimum(caller, "manage_audit");
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
  return listFaqAuditMessagesPage(getDb(), organizationId, checkPage(page, perPage));
}
