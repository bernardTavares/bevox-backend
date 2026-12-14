/**
 * Keeps the search copy of the published FAQ items in step (harness contract
 * 1.3.0). The backend owns the content; the harness keeps a copy of the
 * published items for search, and the two sides talk over two queues: the
 * backend puts a `KnowledgeRequest` on the requests queue and the harness
 * answers each one it finished with a `KnowledgeResult` on the results queue.
 *
 * The item is its own outbox. Inside the transaction of a write that changes
 * what is published, `markIndexPending` records on the item that a request
 * was sent (`index_state` `pending`, a new `index_request_id`) and returns
 * the request; after the commit, `enqueueIndexRequest` puts it on the queue.
 * When that fails the item still says `pending`, and the sweep sends the
 * request again.
 *
 *  - `desiredIndexOp`: what the copy should hold for an item, from the item
 *    alone.
 *  - `applyIndexResult`: the harness's answer. Only the result of the item's
 *    current request counts; any other is stale.
 *  - `runFaqSweep`: sends again what got no answer, gives up after
 *    `FAQ_INDEX_MAX_ATTEMPTS`, and erases the old text of the unanswered
 *    searches.
 *  - `resyncItem`, `resyncAll`: a person asks for a resend. A resend of a
 *    whole organization goes in two rounds: the items right away, and once
 *    more when the harness confirms the reconcile that came with them.
 *
 * Index bookkeeping is not a write to the item: it never adds to the item's
 * `revision` and never changes `updated_at`.
 *
 * A request carries the item's `revision`, and the harness never goes
 * backwards: a request with a revision lower than the one the copy holds
 * changes nothing. That is what makes a request that arrives late harmless.
 *
 * Nothing here puts the question, the answer, the keywords or the category
 * of an item in a log line or an audit event: they carry ids, the version,
 * the kind, counts and short codes. An error is logged by its class and its
 * code, never by its text.
 */

import { env } from "@/config/env.js";
import { getDb } from "@/db/client.js";
import {
  isKnowledgeAiKind,
  KNOWLEDGE_INDEX_ERROR_CODES,
  KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS,
  KNOWLEDGE_REQUEST_KINDS,
  knowledgeRequestSchema,
  knowledgeResultSchema,
  type KnowledgeIndexErrorCode,
  type KnowledgeRequest,
  type KnowledgeResult,
  type KnowledgeResultErrorCode,
} from "@/integration/knowledge-messages.schema.js";
import {
  getKnowledgeRequestsQueue,
  KNOWLEDGE_RECONCILE_JOB_OPTIONS,
  KNOWLEDGE_REQUEST_JOB_OPTIONS,
  knowledgeRequestsQueueReady,
} from "@/lib/queues.js";
import { writeAuditEvent, type AuditAuthor } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { logger } from "@/shared/logger.js";
import { sqlStateOf } from "@/shared/sqlstate.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  faqCallerReason,
  requireFaqMinimum,
  type FaqCaller,
  type FaqIndexError,
  type FaqIndexState,
} from "./policy.js";
import {
  expireFaqUnanswered,
  faqOrganizationExists,
  findFaqItemByIndexRequest,
  isFaqId,
  listFaqIndexKeepIds,
  lockDueFaqIndexItems,
  lockFaqItemsBlock,
  publishedFaqVersionsOf,
  readFaqItem,
  setFaqIndexed,
  setFaqIndexFailed,
  setFaqIndexPending,
  setFaqNotIndexed,
  type FaqDbOrTx,
  type FaqItemRow,
  type FaqItemView,
  type FaqVersionRow,
} from "./repository.js";

export type { FaqIndexError, FaqIndexState } from "./policy.js";

/** How long a write waits for the queue to take its request. */
export const INDEX_ENQUEUE_WAIT_MS = 2_000;
/** After a failed enqueue, how long the next ones do not wait for a queue that is not connected. */
export const INDEX_ENQUEUE_PAUSE_MS = 30_000;
/** Items one transaction of the sweep takes. */
export const FAQ_SWEEP_BATCH_SIZE = 100;
/** Transactions one run of the sweep makes at most; the next run takes the rest. */
export const FAQ_SWEEP_MAX_BATCHES = 10;
/** Items one transaction of a resync of the whole organization takes. */
export const FAQ_RESYNC_BLOCK_SIZE = 200;

const SYSTEM: AuditAuthor = { kind: "system" };

type Json = Record<string, unknown>;

// ----- What the copy should hold -----

export type FaqIndexOp = "upsert" | "delete" | "none";

/**
 * What the search copy should hold for this item, from the item alone.
 *
 * | Item                                  | Copy may hold something | Op     |
 * |---------------------------------------|-------------------------|--------|
 * | not archived, with a published version| any                     | upsert |
 * | archived, or no published version     | yes                     | delete |
 * | archived, or no published version     | no                      | none   |
 *
 * The copy may hold something when the item's state is not `not_indexed`
 * (a request was sent at some point and nothing said the copy is empty) or
 * when a version is on record as indexed.
 */
export function desiredIndexOp(item: {
  archived: boolean;
  publishedVersionId: string | null;
  indexedVersionId: string | null;
  indexState: FaqIndexState;
}): FaqIndexOp {
  if (!item.archived && item.publishedVersionId !== null) return "upsert";
  if (item.indexState !== "not_indexed" || item.indexedVersionId !== null) return "delete";
  return "none";
}

/** What the index needs of an item: its row and its published version. */
interface IndexSubject {
  item: FaqItemRow;
  published: FaqVersionRow | null;
}

function opOf(subject: IndexSubject): FaqIndexOp {
  return desiredIndexOp({
    archived: subject.item.archived_at !== null,
    publishedVersionId: subject.published?.id ?? null,
    indexedVersionId: subject.item.indexed_version_id,
    indexState: subject.item.index_state,
  });
}

/**
 * The request that asks for `op`, with a new id, or null when the item's
 * published content does not fit the contract (a version without an answer,
 * which no publication leaves): such a request is not sent.
 */
function buildRequest(subject: IndexSubject, op: "upsert" | "delete"): KnowledgeRequest | null {
  const envelope = { request_id: uuidv7(), organization_id: subject.item.organization_id };
  const candidate =
    op === "delete"
      ? {
          ...envelope,
          kind: "index.delete",
          payload: { item_id: subject.item.id, revision: subject.item.revision },
        }
      : {
          ...envelope,
          kind: "index.upsert",
          payload: {
            item_id: subject.item.id,
            version_id: subject.published?.id,
            revision: subject.item.revision,
            question: subject.published?.question,
            answer: subject.published?.answer,
            keywords: subject.published?.keywords,
            category: subject.published?.category,
            sensitive: subject.published?.sensitive,
          },
        };
  const parsed = knowledgeRequestSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

// ----- Logs: ids, the kind and short codes, never content -----

/** The class of an error, for a log line that must not carry its text. */
function errorClass(err: unknown): string {
  return err instanceof Error ? err.constructor.name : typeof err;
}

/** A short code of an error (`ECONNREFUSED`, a SQLSTATE), looked up along its causes. */
function errorCode(err: unknown): string | undefined {
  const sqlState = sqlStateOf(err);
  if (sqlState !== undefined) return sqlState;
  let current: unknown = err;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{2,39}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** What a log line may say about an error: its class and, when it has one, its code. */
export function indexErrorFields(err: unknown): { error: string; code?: string } {
  const code = errorCode(err);
  return code === undefined ? { error: errorClass(err) } : { error: errorClass(err), code };
}

/** What a log line may say about a request: its ids and its kind. */
function requestFields(request: KnowledgeRequest): Json {
  const fields: Json = {
    request_id: request.request_id,
    organization_id: request.organization_id,
    kind: request.kind,
  };
  // The two kinds that are about one item of the search copy.
  if (request.kind === "index.upsert" || request.kind === "index.delete") {
    fields["item_id"] = request.payload.item_id;
  }
  return fields;
}

// ----- The mark, inside the write's transaction -----

type IndexMark =
  | { kind: "none" }
  /** The content does not fit the contract: the item was marked failed, nothing to send. */
  | { kind: "unsendable" }
  | { kind: "request"; request: KnowledgeRequest };

/**
 * Marks the item pending for what the copy should hold now, in the caller's
 * transaction, with the item's row already locked. `requestedAt` null means
 * the database's clock.
 */
async function markSubject(
  tx: FaqDbOrTx,
  subject: IndexSubject,
  opts: { attempts: number; requestedAt: Date | null },
): Promise<IndexMark> {
  const op = opOf(subject);
  if (op === "none") return { kind: "none" };
  const { item } = subject;

  const request = buildRequest(subject, op);
  if (request === null) {
    await setFaqIndexFailed(tx, item.organization_id, item.id, "invalid_payload");
    await writeAuditEvent(
      tx,
      {
        organizationId: item.organization_id,
        entityType: "faq_item",
        entityId: item.id,
        action: "faq.item_index_failed",
        before: { index_state: item.index_state, indexed_version_id: item.indexed_version_id },
        after: {
          index_state: "failed",
          error: "invalid_payload",
          kind: `index.${op}`,
          version_id: subject.published?.id ?? null,
        },
      },
      SYSTEM,
    );
    logger().warn(
      { organization_id: item.organization_id, item_id: item.id, kind: `index.${op}` },
      "faq index: the item's published content does not fit the contract; nothing was sent",
    );
    return { kind: "unsendable" };
  }

  await setFaqIndexPending(tx, {
    organizationId: item.organization_id,
    itemId: item.id,
    requestId: request.request_id,
    attempts: opts.attempts,
    requestedAt: opts.requestedAt,
  });
  return { kind: "request", request };
}

/**
 * Inside the write's transaction, with the item's row locked by the caller:
 * marks the item pending with a new request id. Returns the request to
 * enqueue after the commit, or null when there is nothing to send (the copy
 * should hold nothing and holds nothing, or the synchronization is off).
 *
 * The request carries the item's revision as it is now: call it after the
 * write's own step of the revision.
 */
export async function markIndexPending(
  tx: FaqDbOrTx,
  organizationId: string,
  itemId: string,
): Promise<KnowledgeRequest | null> {
  if (!env().FAQ_INDEX_ENABLED) return null;
  const view = await readFaqItem(tx, organizationId, itemId);
  if (!view) return null;
  const mark = await markSubject(tx, view, { attempts: 1, requestedAt: null });
  return mark.kind === "request" ? mark.request : null;
}

// ----- The enqueue, after the commit -----

class EnqueueTimeout extends Error {}

/** Until when a queue that is not connected is not waited for. */
let enqueuePausedUntil = 0;

function jobOptionsOf(request: KnowledgeRequest) {
  const base =
    request.kind === "index.reconcile"
      ? KNOWLEDGE_RECONCILE_JOB_OPTIONS
      : KNOWLEDGE_REQUEST_JOB_OPTIONS;
  // The request id is unique: adding the same request twice adds one job.
  return { ...base, jobId: request.request_id };
}

const NOT_QUEUED = "faq index: the request was not queued; the sweep sends it again";

/**
 * After the commit: puts the request on the queue, the kind as the job's
 * name. Never throws: the write that asked for it is already done, and its
 * answer must not depend on Redis. A failure is logged with the ids and the
 * kind and left to the sweep, which sends the request again.
 *
 * The wait is bounded (`INDEX_ENQUEUE_WAIT_MS`). After a failure, while the
 * queue is still not connected, the next requests are not even tried for
 * `INDEX_ENQUEUE_PAUSE_MS`: a bulk action must not wait once per item for a
 * Redis that is down. A job given up on may still reach the queue when Redis
 * comes back; the harness takes a repeated or late request without harm.
 */
export async function enqueueIndexRequest(request: KnowledgeRequest): Promise<void> {
  const fields = requestFields(request);
  if (Date.now() < enqueuePausedUntil && !knowledgeRequestsQueueReady()) {
    logger().warn({ ...fields, error: "queue_unreachable" }, NOT_QUEUED);
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    const adding = getKnowledgeRequestsQueue().add(request.kind, request, jobOptionsOf(request));
    // Given up on after the wait: whatever it does later is nobody's to handle.
    adding.catch(() => undefined);
    await Promise.race([
      adding,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new EnqueueTimeout()), INDEX_ENQUEUE_WAIT_MS);
      }),
    ]);
    enqueuePausedUntil = 0;
  } catch (err) {
    enqueuePausedUntil = Date.now() + INDEX_ENQUEUE_PAUSE_MS;
    const failure = err instanceof EnqueueTimeout ? { error: "timeout" } : indexErrorFields(err);
    logger().warn({ ...fields, ...failure }, NOT_QUEUED);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Puts a reconcile on the queue, or throws `UPSTREAM_UNAVAILABLE`. Unlike an
 * item's request, a reconcile is never given up on while it may still reach
 * the queue: one that arrived after newer requests would delete what they
 * indexed. So the queue must be connected first (waited for at most
 * `INDEX_ENQUEUE_WAIT_MS`), and then the add is awaited to its end.
 */
async function enqueueReconcile(request: KnowledgeRequest): Promise<void> {
  const queue = getKnowledgeRequestsQueue();
  let timer: NodeJS.Timeout | undefined;
  try {
    const connecting = queue.waitUntilReady();
    connecting.catch(() => undefined);
    await Promise.race([
      connecting,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new EnqueueTimeout()), INDEX_ENQUEUE_WAIT_MS);
      }),
    ]);
    if (!knowledgeRequestsQueueReady()) throw new EnqueueTimeout();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    await queue.add(request.kind, request, jobOptionsOf(request));
  } catch (err) {
    const failure = err instanceof EnqueueTimeout ? { error: "timeout" } : indexErrorFields(err);
    logger().warn(
      { ...requestFields(request), ...failure },
      "faq index: the reconcile was not queued",
    );
    throw errors.upstreamUnavailable(undefined, { dependency: "knowledge_requests_queue" });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Forgets the pause after a failed enqueue. Tests only. */
export function __resetIndexEnqueueForTests(): void {
  enqueuePausedUntil = 0;
}

// ----- The harness's answer -----

export type IndexResultOutcome = "applied" | "stale" | "invalid" | "unhandled";

/**
 * The code an item records for a failed request. The two codes of a model
 * call are not codes of an index request; one that comes with it anyway is
 * the harness's own error.
 */
function indexErrorOf(code: KnowledgeResultErrorCode): KnowledgeIndexErrorCode {
  return (KNOWLEDGE_INDEX_ERROR_CODES as readonly string[]).includes(code)
    ? (code as KnowledgeIndexErrorCode)
    : "internal";
}

/** What a log line may say about a result that does not fit the contract. */
function invalidResultFields(raw: unknown, issue: { code?: string; path: PropertyKey[] }): Json {
  const fields: Json = { issue: issue.code ?? "invalid", field: issue.path.map(String).join(".") };
  if (typeof raw !== "object" || raw === null) return fields;
  const r = raw as Json;
  // Only values that are what the contract says they are: an id is an id.
  if (isFaqId(r["request_id"])) fields["request_id"] = r["request_id"];
  if (isFaqId(r["organization_id"])) fields["organization_id"] = r["organization_id"];
  const kind = r["kind"];
  if (typeof kind === "string" && (KNOWLEDGE_REQUEST_KINDS as readonly string[]).includes(kind)) {
    fields["kind"] = kind;
  }
  return fields;
}

/** The result of a request about one item (`index.upsert`, `index.delete`). */
async function applyItemResult(result: KnowledgeResult): Promise<IndexResultOutcome> {
  return getDb().transaction(async (tx) => {
    const item = await findFaqItemByIndexRequest(tx, result.organization_id, result.request_id);
    // Results can repeat, and the result of a request that was replaced is
    // not the current truth.
    if (!item) return "stale";

    const event = {
      organizationId: item.organization_id,
      entityType: "faq_item",
      entityId: item.id,
    };
    const before = { index_state: item.index_state, indexed_version_id: item.indexed_version_id };
    const fail = async (error: FaqIndexError): Promise<IndexResultOutcome> => {
      await setFaqIndexFailed(tx, item.organization_id, item.id, error);
      await writeAuditEvent(
        tx,
        {
          ...event,
          action: "faq.item_index_failed",
          before,
          after: {
            index_state: "failed",
            error,
            request_id: result.request_id,
            kind: result.kind,
            revision: item.revision,
          },
        },
        SYSTEM,
      );
      return "applied";
    };

    if (result.status === "failed") return fail(indexErrorOf(result.error.code));
    // The copy holds a newer revision of the item than this request carried.
    if (result.result["applied"] === false) return fail("superseded");

    if (result.kind === "index.upsert") {
      // The version the request carried: the harness names it; without it,
      // the item's published version, which a request in force always is.
      const named = result.result["version_id"];
      const versionId = isFaqId(named)
        ? named
        : ((await publishedFaqVersionsOf(tx, [item.id])).get(item.id)?.id ?? null);
      await setFaqIndexed(tx, item.organization_id, item.id, versionId);
      await writeAuditEvent(
        tx,
        {
          ...event,
          action: "faq.item_indexed",
          before,
          after: {
            index_state: "indexed",
            indexed_version_id: versionId,
            request_id: result.request_id,
            revision: item.revision,
          },
        },
        SYSTEM,
      );
      return "applied";
    }

    await setFaqNotIndexed(tx, item.organization_id, item.id);
    await writeAuditEvent(
      tx,
      {
        ...event,
        action: "faq.item_unindexed",
        before,
        after: {
          index_state: "not_indexed",
          indexed_version_id: null,
          request_id: result.request_id,
          revision: item.revision,
        },
      },
      SYSTEM,
    );
    return "applied";
  });
}

/**
 * The result of an `index.reconcile`: no item, recorded on the organization.
 *
 * A reconcile that was done is followed by a second round: every item of
 * the organization that has something to send is sent again. The harness
 * only promises to apply the requests sent after a reconcile's `done`:
 *
 *  - an item published while the reconcile was on the queue or running is
 *    not in its `keep`, so the reconcile may have deleted what that
 *    publication indexed, with the item still shown as `indexed` here;
 *  - a request of the first round that ran before the reconcile forgot the
 *    revisions the copy held (after an older state of the data was
 *    restored) came back `superseded`.
 *
 * The second round is sent after the confirmation is recorded, block by
 * block, and sends no reconcile, so it never starts another round. A result
 * of the first round that arrives afterwards is stale. Not after a reconcile
 * that failed, and not with the synchronization off. When the round fails
 * half way the error is thrown: the queue tries the result again, and the
 * round runs again from the start, which the harness takes without harm.
 */
async function applyReconcileResult(result: KnowledgeResult): Promise<IndexResultOutcome> {
  const db = getDb();
  if (!(await faqOrganizationExists(db, result.organization_id))) return "stale";
  const deleted = result.status === "done" ? result.result["deleted"] : undefined;
  await writeAuditEvent(
    db,
    {
      organizationId: result.organization_id,
      entityType: "faq_index",
      entityId: result.organization_id,
      action: result.status === "done" ? "faq.index_reconciled" : "faq.index_reconcile_failed",
      after:
        result.status === "done"
          ? {
              request_id: result.request_id,
              deleted: typeof deleted === "number" && Number.isInteger(deleted) ? deleted : null,
            }
          : { request_id: result.request_id, error: result.error.code },
    },
    SYSTEM,
  );

  if (result.status === "done" && env().FAQ_INDEX_ENABLED) {
    const requested = await sendOrganizationItems(result.organization_id);
    logger().info(
      { organization_id: result.organization_id, request_id: result.request_id, requested },
      "faq index: the reconcile was confirmed; the organization's items were sent again",
    );
  }
  return "applied";
}

/**
 * Applies one result of the harness.
 *
 *  - `invalid`: the result does not fit `KnowledgeResult`. It is dropped
 *    with one log line that carries no part of it but its ids and its kind.
 *  - `stale`: no item of that organization awaits that request (a repeated
 *    result, or the result of a request that was replaced since). Nothing
 *    changes.
 *  - `applied`: the item's state and one audit event by the system, in one
 *    transaction.
 *  - `unhandled`: the result of a request that calls a model (`ai.*`,
 *    contract 1.4.0). Nothing handles one yet: nothing changes, and one log
 *    line says that it arrived.
 *
 * | Result                                  | Item afterwards         | Audit action            |
 * |-----------------------------------------|-------------------------|-------------------------|
 * | done, upsert                            | `indexed`, the version  | `faq.item_indexed`      |
 * | done, delete                            | `not_indexed`           | `faq.item_unindexed`    |
 * | done, `applied: false`                  | `failed`, `superseded`  | `faq.item_index_failed` |
 * | failed                                  | `failed`, the code      | `faq.item_index_failed` |
 *
 * Of `result` only `applied` and `version_id` are read: a key a later
 * harness adds does not make a result invalid. An `index.reconcile` has no
 * item: its result is recorded on the organization (`faq.index_reconciled`
 * with the count, or `faq.index_reconcile_failed` with the code), and one
 * that was done is followed by a second round of the organization's items
 * (`applyReconcileResult`).
 *
 * An unexpected error (the database is down) is thrown.
 */
export async function applyIndexResult(raw: unknown): Promise<IndexResultOutcome> {
  const parsed = knowledgeResultSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    logger().warn(
      invalidResultFields(raw, { code: issue?.code, path: issue?.path ?? [] }),
      "faq index: a result outside the contract was dropped",
    );
    return "invalid";
  }
  const result = parsed.data;
  if (isKnowledgeAiKind(result.kind)) {
    // The backend sends no request of these kinds yet, so nothing here awaits
    // such a result: it is read and left alone, and its job is done. The
    // handling arrives with the next change. Of the result only its ids, its
    // kind and its status are logged: the rest is text a model wrote.
    logger().warn(
      {
        request_id: result.request_id,
        organization_id: result.organization_id,
        kind: result.kind,
        status: result.status,
      },
      "faq ai: the result of a request that calls a model arrived and nothing handles it yet",
    );
    return "unhandled";
  }
  const outcome =
    result.kind === "index.reconcile"
      ? await applyReconcileResult(result)
      : await applyItemResult(result);
  logger().debug(
    {
      request_id: result.request_id,
      organization_id: result.organization_id,
      kind: result.kind,
      status: result.status,
      outcome,
    },
    "faq index: result read",
  );
  return outcome;
}

// ----- The sweep -----

/**
 * One batch of the sweep, in one transaction: the items whose request
 * waited too long, each either given up on or marked with a new request.
 */
async function sweepBatch(
  now: Date,
  before: Date,
  maxAttempts: number,
): Promise<{ seen: number; failed: number; requests: KnowledgeRequest[] }> {
  return getDb().transaction(async (tx) => {
    const items = await lockDueFaqIndexItems(tx, before, FAQ_SWEEP_BATCH_SIZE);
    const retry = items.filter((item) => item.index_attempts < maxAttempts);
    const published =
      retry.length > 0
        ? await publishedFaqVersionsOf(
            tx,
            retry.map((item) => item.id),
          )
        : new Map<string, FaqVersionRow>();

    let failed = 0;
    const requests: KnowledgeRequest[] = [];
    for (const item of items) {
      if (item.index_attempts >= maxAttempts) {
        await setFaqIndexFailed(tx, item.organization_id, item.id, "timeout");
        await writeAuditEvent(
          tx,
          {
            organizationId: item.organization_id,
            entityType: "faq_item",
            entityId: item.id,
            action: "faq.item_index_failed",
            before: { index_state: item.index_state, indexed_version_id: item.indexed_version_id },
            after: {
              index_state: "failed",
              error: "timeout",
              request_id: item.index_request_id,
              attempts: item.index_attempts,
              revision: item.revision,
            },
          },
          SYSTEM,
        );
        failed += 1;
        continue;
      }
      // What the item needs now, not what was sent before.
      const mark = await markSubject(
        tx,
        { item, published: published.get(item.id) ?? null },
        { attempts: item.index_attempts + 1, requestedAt: now },
      );
      if (mark.kind === "request") requests.push(mark.request);
      else if (mark.kind === "unsendable") failed += 1;
      // A pending item always has something to send; if it ever has not, it waits for nothing.
      else await setFaqNotIndexed(tx, item.organization_id, item.id);
    }
    return { seen: items.length, failed, requests };
  });
}

/**
 * The periodic sweep. `now` is the clock of the run.
 *
 *  1. Always: the unanswered searches (`faq_unanswered`) that have waited
 *     longer than `FAQ_UNANSWERED_TEXT_HOURS` lose their text and become
 *     `expired`. First, so that it never waits on the rest.
 *  2. With the synchronization on: every item `pending` whose request was
 *     sent more than `FAQ_INDEX_RETRY_SECONDS` ago. One that was already sent
 *     `FAQ_INDEX_MAX_ATTEMPTS` times is marked `failed` with `timeout`. Any
 *     other gets a new request for what the item needs now, with one more
 *     attempt, put on the queue after the batch's commit.
 *
 * Batches of `FAQ_SWEEP_BATCH_SIZE`, at most `FAQ_SWEEP_MAX_BATCHES` per
 * run, each its own transaction with the rows locked and the locked ones
 * skipped: two worker processes never send the same item.
 */
export async function runFaqSweep(
  now: Date,
): Promise<{ resent: number; failed: number; erased: number }> {
  const cfg = env();
  const erased = await expireFaqUnanswered(
    getDb(),
    new Date(now.getTime() - cfg.FAQ_UNANSWERED_TEXT_HOURS * 3_600_000),
    now,
  );

  let resent = 0;
  let failed = 0;
  if (cfg.FAQ_INDEX_ENABLED) {
    const before = new Date(now.getTime() - cfg.FAQ_INDEX_RETRY_SECONDS * 1000);
    for (let batch = 0; batch < FAQ_SWEEP_MAX_BATCHES; batch++) {
      const done = await sweepBatch(now, before, cfg.FAQ_INDEX_MAX_ATTEMPTS);
      failed += done.failed;
      for (const request of done.requests) await enqueueIndexRequest(request);
      resent += done.requests.length;
      if (done.seen < FAQ_SWEEP_BATCH_SIZE) break;
    }
  }
  return { resent, failed, erased };
}

// ----- Asking for a resend -----

/**
 * Sends the item to the search copy again: marks it pending with what the
 * copy should hold now and puts the request on the queue. It does not touch
 * the content, the revision or the time of change. Recorded as
 * `faq.item_resync_requested`, by the caller.
 *
 * Refuses with `FAQ_INVALID_STATE` when there is nothing to send (the item
 * has no published version and the copy holds nothing of it) and when the
 * synchronization is off.
 */
export async function resyncItem(
  organizationId: string,
  itemId: string,
  caller: FaqCaller,
): Promise<FaqItemView> {
  requireFaqMinimum(caller, "resync");
  if (!env().FAQ_INDEX_ENABLED) throw errors.faqIndexDisabled();

  const { view, request } = await getDb().transaction(async (tx) => {
    const current = await readFaqItem(tx, organizationId, itemId, { forUpdate: true });
    if (!current) throw errors.notFound("FAQ item", itemId);
    const mark = await markSubject(tx, current, { attempts: 1, requestedAt: null });
    if (mark.kind === "none") throw errors.faqNothingToIndex(itemId);

    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_item",
        entityId: itemId,
        action: "faq.item_resync_requested",
        reason: faqCallerReason(caller),
        before: { index_state: current.item.index_state, index_error: current.item.index_error },
        after:
          mark.kind === "request"
            ? {
                index_state: "pending",
                request_id: mark.request.request_id,
                kind: mark.request.kind,
                revision: current.item.revision,
              }
            : { index_state: "failed", error: "invalid_payload", revision: current.item.revision },
      },
      caller.author,
    );
    const after = await readFaqItem(tx, organizationId, itemId);
    if (!after) throw errors.internal("faq: the item vanished inside its transaction");
    return { view: after, request: mark.kind === "request" ? mark.request : null };
  });

  if (request) await enqueueIndexRequest(request);
  return view;
}

/**
 * One round of an organization's items: every item that has something to
 * send is marked pending with a new request and put on the queue, in blocks
 * of `FAQ_RESYNC_BLOCK_SIZE` by id, each block its own transaction with its
 * rows locked, its requests enqueued after its commit. Never one transaction
 * over the whole organization. Returns how many requests were marked.
 */
async function sendOrganizationItems(organizationId: string): Promise<number> {
  const db = getDb();
  let requested = 0;
  let afterId: string | null = null;
  for (;;) {
    const cursor: string | null = afterId;
    const block = await db.transaction(async (tx) => {
      const items = await lockFaqItemsBlock(tx, organizationId, cursor, FAQ_RESYNC_BLOCK_SIZE);
      const published = await publishedFaqVersionsOf(
        tx,
        items.map((item) => item.id),
      );
      const requests: KnowledgeRequest[] = [];
      for (const item of items) {
        const mark = await markSubject(
          tx,
          { item, published: published.get(item.id) ?? null },
          { attempts: 1, requestedAt: null },
        );
        if (mark.kind === "request") requests.push(mark.request);
      }
      return { seen: items.length, last: items[items.length - 1]?.id ?? null, requests };
    });
    for (const request of block.requests) await enqueueIndexRequest(request);
    requested += block.requests.length;
    if (block.seen < FAQ_RESYNC_BLOCK_SIZE || block.last === null) break;
    afterId = block.last;
  }
  return requested;
}

/**
 * Sends the whole organization to the search copy again.
 *
 *  1. One `index.reconcile` whose `keep` names every item the copy should
 *     hold (not archived, with a published version): the harness deletes
 *     every other document of the organization and forgets the revisions it
 *     held, so the requests that follow always apply. Skipped
 *     (`reconciled: false`) when there are more items to keep than a
 *     reconcile can name.
 *  2. Then a first round of the items (`sendOrganizationItems`), right
 *     away, so they are searchable without waiting for the reconcile. The
 *     items are read after the reconcile is on the queue, so an item
 *     published in between is sent after it.
 *  3. Later, when the harness confirms the reconcile, a second round
 *     (`applyReconcileResult`): only what is sent after that confirmation is
 *     sure to stand. `requested` counts the first round.
 *
 * Recorded once, as `faq.resync_all_requested`, by the caller. Refuses with
 * `FAQ_INVALID_STATE` when the synchronization is off, and with
 * `UPSTREAM_UNAVAILABLE` when the reconcile cannot be put on the queue
 * (nothing was marked then).
 */
export async function resyncAll(
  organizationId: string,
  caller: FaqCaller,
): Promise<{ requested: number; reconciled: boolean }> {
  requireFaqMinimum(caller, "resync");
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
  if (!env().FAQ_INDEX_ENABLED) throw errors.faqIndexDisabled();
  const db = getDb();

  const keep = await listFaqIndexKeepIds(
    db,
    organizationId,
    KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS + 1,
  );
  const reconciled = keep.length <= KNOWLEDGE_RECONCILE_KEEP_MAX_ITEMS;
  let reconcileRequestId: string | null = null;
  if (reconciled) {
    reconcileRequestId = uuidv7();
    await enqueueReconcile({
      request_id: reconcileRequestId,
      organization_id: organizationId,
      kind: "index.reconcile",
      payload: { keep },
    });
  }

  const requested = await sendOrganizationItems(organizationId);

  await writeAuditEvent(
    db,
    {
      organizationId,
      entityType: "faq_index",
      entityId: organizationId,
      action: "faq.resync_all_requested",
      reason: faqCallerReason(caller),
      after: {
        requested,
        reconciled,
        kept: reconciled ? keep.length : null,
        reconcile_request_id: reconcileRequestId,
      },
    },
    caller.author,
  );
  return { requested, reconciled };
}
