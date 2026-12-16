/**
 * Unit — the conversation with the auditor of an organization's FAQ: sending
 * a message and applying the answer to it (src/modules/faq/ai-requests.ts,
 * src/modules/faq/audit-chat.ts), and reading the conversation.
 *
 *  - sending: each refusal and their order, the items named and the ones the
 *    job carries, the earlier turns it carries (only the answered ones, the
 *    cut at the limit of the contract, the oldest first), the rows written,
 *    the requests queue and its job options, a job that cannot be queued, and
 *    what is never stored or logged;
 *  - the answer: its message, the cited ids that are not the organization's,
 *    a proposal that is written, one that points at an open finding, one that
 *    is written although an ignored one exists, a stale one and one with a
 *    foreign id (dropped, while the answer stays), the request that keeps
 *    counts only, and the locks, in order;
 *  - a request that failed, a result that comes late, twice or for nobody,
 *    and the deadline;
 *  - the read: the state of each message, who wrote it, its items, the
 *    finding an answer points at as it stands now, the order and the page.
 *
 * The repositories are replaced by a small store in memory with the same
 * functions, the database handle by one whose transaction puts the store
 * back when it fails, the two queues by stand-ins, the audit trail and the
 * logger by recorders. The statements themselves are checked in
 * test/unit/faq-audit-chat-repository.test.ts, and all of it against a real
 * Postgres and Redis in test/integration/faq-audit-chat.test.ts.
 *
 * All texts are invented. `MARKER` stands for content: it is in every
 * message, every answer, every question of an item and every explanation and
 * fix a result brings. Only the job and the rows of the messages and of the
 * findings may carry it: never the request row, a log line or an error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS,
  KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS,
  KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH,
  knowledgeRequestSchema,
  type KnowledgeRequest,
  type KnowledgeResult,
} from "@/integration/knowledge-messages.schema.js";
import type { FaqAuditFindingWrite } from "@/modules/faq/audit-policy.js";
import type {
  FaqAuditChatCounts,
  FaqAuditFindingItemRow,
  FaqAuditFindingRow,
  FaqAuditFindingView,
  FaqAuditItemRow,
  FaqAuditMessageItemRow,
  FaqAuditMessageRow,
  FaqAuditMessageView,
} from "@/modules/faq/audit.repository.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type { FaqAiRequestRow } from "@/modules/faq/repository.js";
import type { AuditAuthor, AuditEventInput } from "@/shared/audit-trail.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

/** An item as the store holds it: what says which text of it is audited, and its questions. */
interface StoredItem {
  id: string;
  organization_id: string;
  archived: boolean;
  published: { id: string; question: string } | null;
  pending: { id: string; state: "draft" | "in_review"; question: string } | null;
}

type StoredFinding = FaqAuditFindingRow & { items_key: string; message_id: string | null };

const h = vi.hoisted(() => ({
  requests: new Map<string, FaqAiRequestRow>(),
  messages: [] as FaqAuditMessageRow[],
  items: new Map<string, StoredItem>(),
  findings: [] as StoredFinding[],
  /** The language of each organization that exists. */
  organizations: new Map<string, string | null>(),
  /** The audit events written, with their author. */
  audits: [] as Array<{ event: AuditEventInput; author: AuditAuthor }>,
  /** What happened, in order: transactions, locks, reads, writes and jobs put on the queue. */
  events: [] as string[],
  /** A repository function to fail once, by name. */
  failing: null as string | null,
  /** Makes the look for an open finding of the same identity find none, once. */
  lookMisses: false,
  /** The time the stand-in database gives when a statement says `now()`. */
  dbNow: new Date("2026-04-01T12:00:00.000Z"),
  log: vi.fn(),
  add: vi.fn(),
  batchAdd: vi.fn(),
  env: {
    FAQ_AI_ENABLED: true,
    FAQ_AI_SUGGEST_PER_MINUTE: 10,
    FAQ_AI_VALIDATE_PER_MINUTE: 10,
    FAQ_AI_REQUEST_TIMEOUT_SECONDS: 120,
    FAQ_AI_TRIAGE_PER_DAY: 300,
    FAQ_AI_TRIAGE_TIMEOUT_SECONDS: 600,
    FAQ_AI_TRIAGE_MAX_ATTEMPTS: 2,
    FAQ_AI_GENERATE_PER_DAY: 5,
    FAQ_AI_GENERATE_TIMEOUT_SECONDS: 900,
    FAQ_AI_EVALUATION_FULL_PER_DAY: 5,
    FAQ_AI_EVALUATION_TIMEOUT_SECONDS: 1800,
    FAQ_AI_AUDIT_PER_DAY: 5,
    FAQ_AI_AUDIT_CHAT_PER_DAY: 60,
    FAQ_AI_AUDIT_TIMEOUT_SECONDS: 900,
  },
}));

vi.mock("@/config/env.js", () => ({ env: () => h.env }));
vi.mock("@/shared/logger.js", () => ({
  logger: () =>
    Object.fromEntries(
      LEVELS.map((level) => [level, (...args: unknown[]) => h.log(level, ...args)]),
    ),
}));
vi.mock("@/lib/queues.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getKnowledgeRequestsQueue: () => ({ add: h.add }),
  knowledgeRequestsQueueReady: () => true,
  getKnowledgeBatchQueue: () => ({ add: h.batchAdd }),
  knowledgeBatchQueueReady: () => true,
}));
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_tx: unknown, event: AuditEventInput, author: AuditAuthor) => {
    h.events.push(`audit:${event.action}`);
    h.audits.push({ event: structuredClone(event), author });
  },
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  prepareGeneration: async () => {
    throw new Error("no generation is asked for in this file");
  },
  recordGenerationRequested: async () => undefined,
  applyGeneratedQuestions: async () => {
    throw new Error("no generation is applied in this file");
  },
}));
vi.mock("@/modules/faq/triage.js", () => ({
  takeNextTriage: async () => null,
  applyTriageOutcome: async () => ({}),
}));
vi.mock("@/modules/faq/evaluation-runs.js", () => ({
  prepareEvaluationRound: async () => {
    throw new Error("no round is asked for in this file");
  },
  fullRoundQuestions: async () => [],
  reviewRoundQuestions: async () => [],
  checkEvaluationResult: async () => null,
  applyEvaluationResult: async () => {
    throw new Error("no round is applied in this file");
  },
}));
vi.mock("@/modules/orchestration/agent-profiles.js", () => ({
  AgentProfilesError: class AgentProfilesError extends Error {},
  getAgentDispatchConfig: async () => ({ system_prompt: "" }),
  readAgentInstructions: async () => "",
}));
vi.mock("@/db/client.js", () => {
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const before = {
        requests: structuredClone([...h.requests]),
        messages: structuredClone(h.messages),
        findings: structuredClone(h.findings),
      };
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.requests.clear();
        for (const [id, row] of before.requests) h.requests.set(id, row);
        h.messages.length = 0;
        h.messages.push(...before.messages);
        h.findings.length = 0;
        h.findings.push(...before.findings);
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function failOnce(name: string): void {
  if (h.failing === name) {
    h.failing = null;
    throw new Error(`the database is not there (${name})`);
  }
}

vi.mock("@/modules/faq/repository.js", () => ({
  isFaqId: (value: unknown) => typeof value === "string" && UUID_SHAPE.test(value),
  lockFaqOrganization: async (_db: unknown, organizationId: string) => {
    failOnce("lockFaqOrganization");
    h.events.push("lock-organization");
    return h.organizations.has(organizationId);
  },
  readFaqOrganizationLocale: async (_db: unknown, organizationId: string) => {
    failOnce("readFaqOrganizationLocale");
    return h.organizations.has(organizationId)
      ? (h.organizations.get(organizationId) ?? null)
      : null;
  },
  countFaqAiRequestsInWindow: async (
    _db: unknown,
    organizationId: string,
    kind: string,
    windowSeconds: number,
  ) => {
    failOnce("countFaqAiRequestsInWindow");
    h.events.push(`count-requests:${kind}:${windowSeconds}`);
    const since = h.dbNow.getTime() - windowSeconds * 1000;
    const inside = [...h.requests.values()].filter(
      (row) =>
        row.organization_id === organizationId &&
        row.kind === kind &&
        row.created_at.getTime() > since,
    );
    const oldest = inside.reduce<Date | null>(
      (min, row) => (min === null || row.created_at < min ? row.created_at : min),
      null,
    );
    return { count: inside.length, oldest, now: h.dbNow };
  },
  hasQueuedFaqAiRequest: async (_db: unknown, organizationId: string, kind: string) => {
    h.events.push(`queued-request:${kind}`);
    return [...h.requests.values()].some(
      (row) =>
        row.organization_id === organizationId && row.kind === kind && row.state === "queued",
    );
  },
  insertFaqAiRequest: async (
    _db: unknown,
    v: {
      id: string;
      organizationId: string;
      kind: FaqAiRequestRow["kind"];
      requestedBy: { type: FaqAiRequestRow["requested_by_type"]; id: string | null };
      itemId: string | null;
      versionId: string | null;
      unansweredId: string | null;
      timeoutSeconds: number;
    },
  ) => {
    failOnce("insertFaqAiRequest");
    h.events.push(`insert-request:${v.kind}`);
    const row: FaqAiRequestRow = {
      id: v.id,
      organization_id: v.organizationId,
      kind: v.kind,
      state: "queued",
      requested_by_type: v.requestedBy.type,
      requested_by_id: v.requestedBy.id,
      item_id: v.itemId,
      version_id: v.versionId,
      unanswered_id: v.unansweredId,
      result_json: null,
      error_code: null,
      input_tokens: null,
      output_tokens: null,
      cost_usd_micros: null,
      model: null,
      deadline_at: new Date(h.dbNow.getTime() + v.timeoutSeconds * 1000),
      created_at: h.dbNow,
      finished_at: null,
    };
    h.requests.set(row.id, row);
    return { ...row };
  },
  findFaqAiRequest: async (_db: unknown, organizationId: string, requestId: string) => {
    const row = h.requests.get(requestId);
    return row && row.organization_id === organizationId ? { ...row } : null;
  },
  closeFaqAiRequest: async (
    _db: unknown,
    v: {
      organizationId: string;
      requestId: string;
      kind: string;
      state: "done" | "failed";
      result: unknown;
      errorCode: string | null;
      usage: {
        input_tokens: number;
        output_tokens: number;
        cost_usd_micros: number | null;
        model: string;
      } | null;
    },
  ) => {
    failOnce("closeFaqAiRequest");
    h.events.push(`close-request:${v.state}`);
    const row = h.requests.get(v.requestId);
    if (
      !row ||
      row.organization_id !== v.organizationId ||
      row.kind !== v.kind ||
      row.state !== "queued"
    ) {
      return null;
    }
    row.state = v.state;
    row.result_json = v.result ?? null;
    row.error_code = v.errorCode;
    row.input_tokens = v.usage?.input_tokens ?? null;
    row.output_tokens = v.usage?.output_tokens ?? null;
    row.cost_usd_micros = v.usage?.cost_usd_micros ?? null;
    row.model = v.usage?.model ?? null;
    row.finished_at = h.dbNow;
    return { ...row };
  },
  expireFaqAiRequests: async (_db: unknown, now: Date, limit: number) => {
    const due = [...h.requests.values()]
      .filter((row) => row.state === "queued" && row.deadline_at.getTime() < now.getTime())
      .slice(0, limit);
    for (const row of due) {
      row.state = "failed";
      row.error_code = "timeout";
      row.finished_at = now;
    }
    return due.map((row) => ({ id: row.id, organization_id: row.organization_id, kind: row.kind }));
  },
  listFaqTriageDueOrganizations: async () => [],
  listFaqActiveServices: async () => [],
  readFaqItem: async () => null,
  writeFaqVersionValidation: async () => false,
}));

vi.mock("@/modules/faq/evaluation.repository.js", () => ({
  findFaqItemsOfOrganization: async (
    _db: unknown,
    organizationId: string,
    itemIds: readonly string[],
  ) => {
    failOnce("findFaqItemsOfOrganization");
    // A list with no id sends nothing to the database.
    if (itemIds.length === 0) return new Set<string>();
    h.events.push(`find-items:${itemIds.length}`);
    return new Set(
      itemIds
        .map((id) => id.toLowerCase())
        .filter((id) => h.items.get(id)?.organization_id === organizationId),
    );
  },
  countActiveFaqEvaluationQuestions: async () => 0,
  countFaqEvaluationRunsInWindow: async () => {
    throw new Error("no round is counted in this file");
  },
}));

vi.mock("@/modules/faq/audit.repository.js", () => {
  const ownItems = (organizationId: string, itemIds: readonly string[]): StoredItem[] =>
    [...new Set(itemIds.map((id) => id.toLowerCase()))]
      .map((id) => h.items.get(id))
      .filter((item): item is StoredItem => item?.organization_id === organizationId)
      // The rows come, and are locked, in the order of their ids.
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  const auditRow = (item: StoredItem): FaqAuditItemRow => ({
    item_id: item.id,
    archived: item.archived,
    published: item.published === null ? null : { id: item.published.id },
    pending: item.pending === null ? null : { id: item.pending.id, state: item.pending.state },
  });
  /** A finding with its items as they stand now. */
  const findingView = (finding: StoredFinding): FaqAuditFindingView => {
    const { items_key: _key, message_id: _message, ...row } = finding;
    const items: FaqAuditFindingItemRow[] = [];
    finding.item_ids.forEach((itemId, at) => {
      const item = h.items.get(itemId);
      const versionId = finding.version_ids[at]!;
      const version = [item?.published, item?.pending].find((v) => v?.id === versionId);
      if (!item || !version) return;
      items.push({
        item_id: itemId,
        version_id: versionId,
        question: version.question,
        archived: item.archived,
        published_version_id: item.published?.id ?? null,
        pending_state: item.pending?.state ?? null,
      });
    });
    return { ...structuredClone(row), items };
  };
  /** A message as an answer shows it: with its request, its items and its finding, as they stand now. */
  const messageView = (message: FaqAuditMessageRow): FaqAuditMessageView | null => {
    const request = h.requests.get(message.request_id);
    if (!request) return null;
    const items: FaqAuditMessageItemRow[] = [];
    for (const itemId of message.item_ids) {
      const item = h.items.get(itemId.toLowerCase());
      if (!item || item.organization_id !== message.organization_id) continue;
      items.push({
        item_id: item.id,
        // The question of the head version: the pending one; without one, the published.
        question: (item.pending ?? item.published)!.question,
        archived: item.archived,
        published_version_id: item.published?.id ?? null,
        pending_state: item.pending?.state ?? null,
      });
    }
    const finding = h.findings.find(
      (f) => f.id === message.finding_id && f.organization_id === message.organization_id,
    );
    return {
      ...structuredClone(message),
      request_state: request.state,
      request_error_code: request.error_code,
      request_deadline_at: request.deadline_at,
      items,
      finding: finding ? findingView(finding) : null,
    };
  };
  /** The newest first; of two messages of one instant, the answer first. */
  const newestFirst = (a: FaqAuditMessageRow, b: FaqAuditMessageRow): number =>
    b.created_at.getTime() - a.created_at.getTime() ||
    Number(b.role === "assistant") - Number(a.role === "assistant") ||
    (a.id < b.id ? 1 : -1);

  return {
    readFaqAuditItems: async (
      _db: unknown,
      organizationId: string,
      itemIds: readonly string[],
    ): Promise<FaqAuditItemRow[]> => {
      failOnce("readFaqAuditItems");
      if (itemIds.length === 0) return [];
      h.events.push(`read-items:${itemIds.length}`);
      return ownItems(organizationId, itemIds).map(auditRow);
    },
    lockFaqAuditItems: async (
      _db: unknown,
      organizationId: string,
      itemIds: readonly string[],
    ): Promise<FaqAuditItemRow[]> => {
      failOnce("lockFaqAuditItems");
      if (itemIds.length === 0) return [];
      const own = ownItems(organizationId, itemIds);
      h.events.push(`lock-items:${own.map((item) => item.id.slice(-2)).join(",")}`);
      return own.map(auditRow);
    },
    listFaqAuditChatTurns: async (_db: unknown, organizationId: string, limit: number) => {
      failOnce("listFaqAuditChatTurns");
      h.events.push(`history:${limit}`);
      const questions = h.messages
        .filter((m) => m.organization_id === organizationId && m.role === "user")
        // The last ones, by the time of the question.
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? 1 : -1));
      const turns: Array<{ question: string; answer: string }> = [];
      for (const question of questions) {
        const answer = h.messages.find(
          (m) => m.request_id === question.request_id && m.role === "assistant",
        );
        if (answer) turns.push({ question: question.text, answer: answer.text });
      }
      // The oldest first.
      return turns.slice(0, limit).reverse();
    },
    insertFaqAuditMessage: async (
      _db: unknown,
      v: {
        id: string;
        organizationId: string;
        role: FaqAuditMessageRow["role"];
        text: string;
        requestId: string;
        author: { type: FaqAuditMessageRow["author_type"] & string; id: string | null } | null;
        itemIds: readonly string[];
        findingId: string | null;
      },
    ) => {
      failOnce("insertFaqAuditMessage");
      h.events.push(`insert-message:${v.role}`);
      // As the foreign key and the unique index would: one message of each role per request.
      if (!h.requests.has(v.requestId)) throw new Error("violates foreign key constraint");
      if (h.messages.some((m) => m.request_id === v.requestId && m.role === v.role)) {
        throw new Error("duplicate key value violates unique constraint");
      }
      const row: FaqAuditMessageRow = {
        id: v.id,
        organization_id: v.organizationId,
        role: v.role,
        text: v.text,
        request_id: v.requestId,
        author_type: v.author?.type ?? null,
        author_id: v.author?.id ?? null,
        item_ids: [...v.itemIds],
        finding_id: v.findingId,
        created_at: h.dbNow,
      };
      h.messages.push(row);
      return structuredClone(row);
    },
    findFaqAuditOpenFinding: async (
      _db: unknown,
      organizationId: string,
      v: { type: string; itemsKey: string },
    ) => {
      failOnce("findFaqAuditOpenFinding");
      h.events.push("open-finding");
      if (h.lookMisses) {
        h.lookMisses = false;
        return null;
      }
      const open = h.findings.find(
        (f) =>
          f.organization_id === organizationId &&
          f.state === "open" &&
          f.type === v.type &&
          f.items_key === v.itemsKey,
      );
      return open?.id ?? null;
    },
    insertFaqAuditChatFinding: async (
      _db: unknown,
      v: {
        organizationId: string;
        messageId: string;
        finding: FaqAuditFindingWrite & { id: string };
      },
    ) => {
      failOnce("insertFaqAuditChatFinding");
      h.events.push("insert-finding");
      const f = v.finding;
      // As the unique index of the open ones would.
      const taken = h.findings.some(
        (other) =>
          other.organization_id === v.organizationId &&
          other.state === "open" &&
          other.type === f.type &&
          other.items_key === f.itemsKey,
      );
      if (taken) return false;
      h.findings.push({
        id: f.id,
        organization_id: v.organizationId,
        origin: "chat",
        run_id: null,
        message_id: v.messageId,
        type: f.type,
        severity: f.severity,
        state: "open",
        explanation: f.explanation,
        item_ids: [...f.itemIds],
        version_ids: [...f.versionIds],
        items_key: f.itemsKey,
        fix:
          f.fix === null
            ? null
            : {
                kind: f.fix.kind,
                item_id: f.fix.itemId,
                archive_item_ids: [...(f.fix.archiveItemIds ?? [])],
                question: f.fix.question,
                answer: f.fix.answer,
              },
        state_changed_at: null,
        state_changed_by_type: null,
        state_changed_by_id: null,
        applied_version_id: null,
        created_at: h.dbNow,
      });
      return true;
    },
    keepFaqAuditChatCounts: async (
      _db: unknown,
      v: { organizationId: string; requestId: string; counts: FaqAuditChatCounts },
    ) => {
      failOnce("keepFaqAuditChatCounts");
      h.events.push("keep-counts");
      const row = h.requests.get(v.requestId);
      if (
        !row ||
        row.organization_id !== v.organizationId ||
        row.kind !== "audit_chat" ||
        row.state !== "done"
      ) {
        return false;
      }
      row.result_json = { ...v.counts };
      return true;
    },
    readFaqAuditMessage: async (_db: unknown, organizationId: string, messageId: string) => {
      failOnce("readFaqAuditMessage");
      h.events.push("read-message");
      const message = h.messages.find(
        (m) => m.id === messageId && m.organization_id === organizationId,
      );
      return message ? messageView(message) : null;
    },
    listFaqAuditMessagesPage: async (
      _db: unknown,
      organizationId: string,
      page: { limit: number; offset: number },
    ) => {
      h.events.push(`list-messages:${page.limit}:${page.offset}`);
      const all = h.messages
        .filter((m) => m.organization_id === organizationId)
        .sort(newestFirst)
        .map(messageView)
        .filter((view): view is FaqAuditMessageView => view !== null);
      return { rows: all.slice(page.offset, page.offset + page.limit), total: all.length };
    },
  };
});

import {
  applyAiResult,
  closeOverdueAiRequests,
  FAQ_AI_AUDIT_CHAT_WINDOW_SECONDS,
  getAiRequest,
  readAiResult,
  requestAuditMessage,
} from "@/modules/faq/ai-requests.js";
import { FAQ_AUDIT_CHAT_HISTORY_TURNS, listAuditMessages } from "@/modules/faq/audit-chat.js";
import { auditItemsKey } from "@/modules/faq/audit-policy.js";
import { __resetIndexEnqueueForTests } from "@/modules/faq/request-queue.js";
import {
  FAQ_AUDIT_MESSAGE_ITEMS_MAX,
  FAQ_AUDIT_MESSAGE_MAX,
  toFaqAuditMessage,
  toFaqAuditMessagePage,
} from "@/modules/faq/schemas.js";
import { KNOWLEDGE_AI_REQUEST_JOB_OPTIONS } from "@/lib/queues.js";

const id = (n: number) => `01890a5d-ac96-774b-bcce-b3020a4${String(n).padStart(5, "0")}`;
const ORG = id(0);
const OTHER_ORG = id(99_999);
const USER_ID = id(1);
const PARTNER_ID = id(2);
const PERSON_ID = id(3);
const STAFF_ID = id(4);
const UNKNOWN_ID = id(5);
/** Items: A and B published, C in review, D a draft, E archived, F published with a change in review. */
const A = id(10);
const B = id(11);
const C = id(12);
const D = id(13);
const E = id(14);
const F = id(15);
const FOREIGN = id(16);
const VA = id(110);
const VB = id(111);
const VC = id(112);
const VD = id(113);
const VE = id(114);
const VF = id(115);
const VF_PENDING = id(215);
const V_FOREIGN = id(116);
const V_OLD = id(300);
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const MARKER = "MARKER-audit-chat-9d2e";
const TEXT = `What do we have about cancelling? ${MARKER}`;
const ANSWER = `Two items talk about cancelling, and they agree. ${MARKER}`;
const EXPLANATION = `The two items give different opening hours. ${MARKER}`;
const FIX_QUESTION = `What are your opening hours? ${MARKER}`;
const FIX_ANSWER = `We open at nine, from Monday to Saturday. ${MARKER}`;

const USER: AuditAuthor = { kind: "user", userId: USER_ID };
const DB_NOW = new Date("2026-04-01T12:00:00.000Z");

function callerOf(
  role: "viewer" | "operator" | "admin" = "admin",
  author: AuditAuthor = USER,
  reason: string | null = null,
): FaqCaller {
  return {
    author,
    reason,
    atLeast: (minimum) => role === "admin" || (role === "operator" && minimum === "operator"),
  };
}

function seedItem(
  itemId: string,
  v: {
    organizationId?: string;
    published?: string;
    pending?: { id: string; state: "draft" | "in_review" };
    archived?: boolean;
  },
): void {
  h.items.set(itemId, {
    id: itemId,
    organization_id: v.organizationId ?? ORG,
    archived: v.archived ?? false,
    published:
      v.published === undefined
        ? null
        : { id: v.published, question: `Published question of ${itemId.slice(-2)}? ${MARKER}` },
    pending:
      v.pending === undefined
        ? null
        : {
            id: v.pending.id,
            state: v.pending.state,
            question: `Pending question of ${itemId.slice(-2)}? ${MARKER}`,
          },
  });
}

/** The organization of most cases: one item in each state the conversation tells apart. */
function seedBase(): void {
  seedItem(A, { published: VA });
  seedItem(B, { published: VB });
  seedItem(C, { pending: { id: VC, state: "in_review" } });
  seedItem(D, { pending: { id: VD, state: "draft" } });
  seedItem(E, { published: VE, archived: true });
  seedItem(F, { published: VF, pending: { id: VF_PENDING, state: "in_review" } });
  seedItem(FOREIGN, { organizationId: OTHER_ORG, published: V_FOREIGN });
}

let seq = 0;

/** A finding already in the tables. */
function seedFinding(over: Partial<StoredFinding> = {}): StoredFinding {
  seq += 1;
  const itemIds = over.item_ids ?? [A, B];
  const versionIds = over.version_ids ?? [VA, VB];
  const finding: StoredFinding = {
    id: id(5000 + seq),
    organization_id: ORG,
    origin: "report",
    run_id: id(6000 + seq),
    message_id: null,
    type: "contradiction",
    severity: "high",
    state: "open",
    explanation: EXPLANATION,
    item_ids: itemIds,
    version_ids: versionIds,
    items_key: auditItemsKey(
      itemIds.map((itemId, at) => ({ item_id: itemId, version_id: versionIds[at]! })),
    ),
    fix: null,
    state_changed_at: null,
    state_changed_by_type: null,
    state_changed_by_id: null,
    applied_version_id: null,
    created_at: new Date(DB_NOW.getTime() - 3_600_000 + seq * 1000),
    ...over,
  };
  h.findings.push(finding);
  return finding;
}

/**
 * A turn already in the tables: its request, the message of the person and,
 * when the request was done, the answer to it.
 */
function seedTurn(
  v: {
    at?: Date;
    state?: FaqAiRequestRow["state"];
    errorCode?: string | null;
    question?: string;
    answer?: string;
    organizationId?: string;
    author?: { type: FaqAuditMessageRow["author_type"]; id: string | null };
    itemIds?: string[];
    cited?: string[];
    findingId?: string | null;
  } = {},
): { requestId: string; questionId: string; answerId: string | null } {
  seq += 1;
  const at = v.at ?? DB_NOW;
  const state = v.state ?? "done";
  const organizationId = v.organizationId ?? ORG;
  const requestId = id(7000 + seq);
  h.requests.set(requestId, {
    id: requestId,
    organization_id: organizationId,
    kind: "audit_chat",
    state,
    requested_by_type: "user",
    requested_by_id: USER_ID,
    item_id: null,
    version_id: null,
    unanswered_id: null,
    result_json: state === "done" ? {} : null,
    error_code: state === "failed" ? (v.errorCode ?? "llm_failed") : null,
    input_tokens: null,
    output_tokens: null,
    cost_usd_micros: null,
    model: null,
    deadline_at: new Date(at.getTime() + 120_000),
    created_at: at,
    finished_at: state === "queued" ? null : at,
  });
  const questionId = id(8000 + seq);
  h.messages.push({
    id: questionId,
    organization_id: organizationId,
    role: "user",
    text: v.question ?? `Question of turn ${seq}? ${MARKER}`,
    request_id: requestId,
    author_type: v.author === undefined ? "user" : v.author.type,
    author_id: v.author === undefined ? USER_ID : v.author.id,
    item_ids: v.itemIds ?? [],
    finding_id: null,
    created_at: at,
  });
  if (state !== "done") return { requestId, questionId, answerId: null };
  const answerId = id(9000 + seq);
  h.messages.push({
    id: answerId,
    organization_id: organizationId,
    role: "assistant",
    text: v.answer ?? `Answer of turn ${seq}. ${MARKER}`,
    request_id: requestId,
    author_type: null,
    author_id: null,
    item_ids: v.cited ?? [],
    finding_id: v.findingId ?? null,
    created_at: at,
  });
  return { requestId, questionId, answerId };
}

type Entry = Record<string, unknown>;

const ref = (itemId: string, versionId: string) => ({ item_id: itemId, version_id: versionId });

/** What the harness says of the finding an answer proposes. */
function proposed(over: Entry = {}): Entry {
  return {
    type: "contradiction",
    severity: "high",
    items: [ref(A, VA), ref(B, VB)],
    explanation: EXPLANATION,
    fix: null,
    ...over,
  };
}

const USAGE = {
  input_tokens: 5200,
  output_tokens: 640,
  cost_usd_micros: 2300,
  model: "example/audit-chat-model",
};

/** The result the harness sends for a message it answered. */
function answered(requestId: string, said: Entry = {}, over: Entry = {}): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind: "ai.audit_chat",
    status: "done",
    result: { answer: ANSWER, cited_item_ids: [], proposal: null, ...said },
    usage: USAGE,
    ...over,
  } as KnowledgeResult;
}

function failed(requestId: string, code: string): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind: "ai.audit_chat",
    status: "failed",
    error: { code, message: "The request could not be carried out." },
  } as KnowledgeResult;
}

const stored = (requestId: string) => h.requests.get(requestId)!;
const everythingLogged = () => JSON.stringify(h.log.mock.calls);
const jobs = () => h.add.mock.calls as Array<[string, KnowledgeRequest, Record<string, unknown>]>;
const payloadOf = (at = 0) =>
  jobs()[at]![1].payload as {
    locale: string;
    message: string;
    history: Array<{ role: string; text: string }>;
    item_ids: string[];
  };
/** The answer to the message of a request, as the store holds it. */
const answerOf = (requestId: string) =>
  h.messages.find((m) => m.request_id === requestId && m.role === "assistant");
const questionOf = (requestId: string) =>
  h.messages.find((m) => m.request_id === requestId && m.role === "user")!;

async function rejection(promise: Promise<unknown>): Promise<{
  code?: string;
  httpStatus?: number;
  message: string;
  details?: Record<string, unknown>;
}> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err as { code?: string; message: string },
  );
}

function send(
  body: Entry = {},
  caller: FaqCaller = callerOf("admin"),
  organizationId = ORG,
): Promise<FaqAuditMessageView> {
  return requestAuditMessage(organizationId, { text: TEXT, ...body } as never, caller);
}

beforeEach(() => {
  h.requests.clear();
  h.messages.length = 0;
  h.items.clear();
  h.findings.length = 0;
  h.organizations.clear();
  h.organizations.set(ORG, "en-GB");
  h.organizations.set(OTHER_ORG, "pt-BR");
  h.audits.length = 0;
  h.events.length = 0;
  h.failing = null;
  h.lookMisses = false;
  h.dbNow = DB_NOW;
  h.log.mockReset();
  h.add.mockReset();
  h.add.mockResolvedValue({ id: "job" });
  h.batchAdd.mockReset();
  h.env.FAQ_AI_ENABLED = true;
  h.env.FAQ_AI_AUDIT_CHAT_PER_DAY = 60;
  h.env.FAQ_AI_REQUEST_TIMEOUT_SECONDS = 120;
  seq = 0;
  __resetIndexEnqueueForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

// ----- Sending a message -----

describe("requestAuditMessage", () => {
  it("writes the request and the message, and puts the job on the requests queue", async () => {
    seedBase();

    const message = await send();

    expect(message.id).toMatch(UUID_V7);
    expect(message.request_id).toMatch(UUID_V7);
    expect(message).toEqual({
      id: message.id,
      organization_id: ORG,
      role: "user",
      text: TEXT,
      request_id: message.request_id,
      author_type: "user",
      author_id: USER_ID,
      item_ids: [],
      finding_id: null,
      created_at: DB_NOW,
      request_state: "queued",
      request_error_code: null,
      request_deadline_at: new Date(DB_NOW.getTime() + 120_000),
      items: [],
      finding: null,
    });
    // The message shows the deadline of its request: until when to wait for the answer.
    expect(toFaqAuditMessage(message).deadline_at).toBe(
      new Date(DB_NOW.getTime() + 120_000).toISOString(),
    );
    // The request: of the kind `audit_chat`, by who wrote, about no item, with
    // the deadline of the short requests.
    expect(stored(message.request_id)).toMatchObject({
      kind: "audit_chat",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: USER_ID,
      item_id: null,
      version_id: null,
      unanswered_id: null,
      result_json: null,
      deadline_at: new Date(DB_NOW.getTime() + 120_000),
    });
    expect(h.messages).toHaveLength(1);

    // One job, on the requests queue, with the options of a request a person
    // waits for, the request id as its id.
    expect(h.batchAdd).not.toHaveBeenCalled();
    expect(jobs()).toHaveLength(1);
    const [name, request, options] = jobs()[0]!;
    expect(name).toBe("ai.audit_chat");
    expect(options).toEqual({ ...KNOWLEDGE_AI_REQUEST_JOB_OPTIONS, jobId: message.request_id });
    expect(options["attempts"]).toBe(2);
    expect(knowledgeRequestSchema.safeParse(request).success).toBe(true);
    expect(request).toEqual({
      request_id: message.request_id,
      organization_id: ORG,
      kind: "ai.audit_chat",
      payload: { locale: "en-GB", message: TEXT, history: [], item_ids: [] },
    });
  });

  it("does it in one transaction under the organization's lock, and queues after the commit", async () => {
    seedBase();
    h.add.mockImplementation(async () => {
      h.events.push("queue");
      return { id: "job" };
    });

    await send({ item_ids: [B, A] });

    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      // The limit of the day, before anything of the message is looked at.
      `count-requests:audit_chat:${FAQ_AI_AUDIT_CHAT_WINDOW_SECONDS}`,
      // The items named, in one statement, and with no lock.
      "read-items:2",
      `history:${FAQ_AUDIT_CHAT_HISTORY_TURNS}`,
      "insert-request:audit_chat",
      "insert-message:user",
      "read-message",
      "commit",
      "queue",
    ]);
    expect(FAQ_AI_AUDIT_CHAT_WINDOW_SECONDS).toBe(86_400);
    // Writing to the auditor is recorded in no audit event: the rows are the record.
    expect(h.audits).toEqual([]);
  });

  it("the text is trimmed, and is at most what the contract takes", async () => {
    const message = await send({ text: `   ${TEXT}  ` });
    expect(message.text).toBe(TEXT);
    expect(payloadOf().message).toBe(TEXT);

    expect(FAQ_AUDIT_MESSAGE_MAX).toBe(KNOWLEDGE_AUDIT_CHAT_MESSAGE_MAX_LENGTH);
    expect(FAQ_AUDIT_MESSAGE_ITEMS_MAX).toBe(KNOWLEDGE_AUDIT_CHAT_ITEM_IDS_MAX_ITEMS);
    const longest = await send({ text: "t".repeat(FAQ_AUDIT_MESSAGE_MAX) });
    expect(longest.text).toHaveLength(1000);
  });

  it("stores and logs none of the organization's text but on the message", async () => {
    seedBase();

    const message = await send({ item_ids: [A] });

    expect(JSON.stringify(jobs()[0]![1])).toContain(MARKER);
    expect(JSON.stringify(h.messages)).toContain(MARKER);
    expect(JSON.stringify(stored(message.request_id))).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("records who wrote, whoever it is, on the request and on the message", async () => {
    const authors: Array<[AuditAuthor, string, string | null]> = [
      [
        { kind: "partner", partnerId: PARTNER_ID, credentialPrefix: "bvx_test" },
        "partner",
        PARTNER_ID,
      ],
      [
        { kind: "partner_person", partnerId: PARTNER_ID, personId: PERSON_ID },
        "partner_person",
        PERSON_ID,
      ],
      [{ kind: "staff", staffId: STAFF_ID, role: "bevox_support" }, "staff", STAFF_ID],
    ];
    for (const [author, type, by] of authors) {
      const message = await send({}, callerOf("admin", author));
      expect(message).toMatchObject({ author_type: type, author_id: by });
      expect(stored(message.request_id)).toMatchObject({
        requested_by_type: type,
        requested_by_id: by,
      });
      expect(toFaqAuditMessage(message).author).toEqual({ type, id: by });
    }
    // Each message is its own request: none waits for another.
    expect(h.requests.size).toBe(3);
  });

  it("gives a message the configured time of the short requests to be answered", async () => {
    h.env.FAQ_AI_REQUEST_TIMEOUT_SECONDS = 300;
    const message = await send();
    expect(stored(message.request_id).deadline_at).toEqual(new Date(DB_NOW.getTime() + 300_000));
  });

  it("writes in the organization's language, or in the fallback without one", async () => {
    h.organizations.set(ORG, null);
    await send();
    expect(payloadOf().locale).toBe("pt-BR");
  });

  describe("the items named", () => {
    it("are all kept on the message, in the order given; the job carries the ones that are published now", async () => {
      seedBase();

      // A and B published, C in review, D a draft, E archived, F published with a change in review.
      const message = await send({ item_ids: [F, D, B, E, C, A] });

      expect(message.item_ids).toEqual([F, D, B, E, C, A]);
      expect(questionOf(message.request_id).item_ids).toEqual([F, D, B, E, C, A]);
      // Not archived, and with a published version: whatever pending change it has.
      expect(payloadOf().item_ids).toEqual([F, B, A]);
      // Read in one statement, and none of them is locked.
      expect(h.events.filter((e) => e.startsWith("read-items"))).toEqual(["read-items:6"]);
      expect(h.events.some((e) => e.startsWith("lock-items"))).toBe(false);
      // The message shows each of them with the question of its head version.
      expect(message.items.map((item) => item.item_id)).toEqual([F, D, B, E, C, A]);
      expect(toFaqAuditMessage(message).items).toEqual([
        { item_id: F, question: `Pending question of 15? ${MARKER}`, status: "published" },
        { item_id: D, question: `Pending question of 13? ${MARKER}`, status: "draft" },
        { item_id: B, question: `Published question of 11? ${MARKER}`, status: "published" },
        { item_id: E, question: `Published question of 14? ${MARKER}`, status: "archived" },
        { item_id: C, question: `Pending question of 12? ${MARKER}`, status: "in_review" },
        { item_id: A, question: `Published question of 10? ${MARKER}`, status: "published" },
      ]);
    });

    it("named with other letters are the same items", async () => {
      seedBase();
      const message = await send({ item_ids: [A.toUpperCase()] });
      expect(payloadOf().item_ids).toHaveLength(1);
      expect(payloadOf().item_ids[0]!.toLowerCase()).toBe(A);
      expect(message.items.map((item) => item.item_id)).toEqual([A]);
    });

    it("with none published, the job carries none and the message keeps them all", async () => {
      seedBase();
      const message = await send({ item_ids: [C, D] });
      expect(payloadOf().item_ids).toEqual([]);
      expect(message.item_ids).toEqual([C, D]);
    });
  });

  describe("the earlier turns", () => {
    it("are the ones that have an answer, the question then the answer, the oldest first", async () => {
      const minutes = (n: number) => new Date(DB_NOW.getTime() - n * 60_000);
      seedTurn({ at: minutes(30), question: `First? ${MARKER}`, answer: `One. ${MARKER}` });
      // Neither a message still waiting for its answer nor one whose request failed.
      seedTurn({ at: minutes(20), state: "failed", question: `Lost? ${MARKER}` });
      seedTurn({ at: minutes(10), question: `Second? ${MARKER}`, answer: `Two. ${MARKER}` });
      seedTurn({ at: minutes(5), state: "queued", question: `Waiting? ${MARKER}` });
      // Another organization's conversation is not this one's.
      seedTurn({ at: minutes(1), organizationId: OTHER_ORG, question: `Theirs? ${MARKER}` });

      await send();

      expect(payloadOf().history).toEqual([
        { role: "user", text: `First? ${MARKER}` },
        { role: "assistant", text: `One. ${MARKER}` },
        { role: "user", text: `Second? ${MARKER}` },
        { role: "assistant", text: `Two. ${MARKER}` },
      ]);
      expect(JSON.stringify(payloadOf())).not.toContain("Lost?");
      expect(JSON.stringify(payloadOf())).not.toContain("Waiting?");
      expect(JSON.stringify(payloadOf())).not.toContain("Theirs?");
    });

    it("are cut to what the contract takes: the last ten turns, twenty messages", async () => {
      expect(KNOWLEDGE_AUDIT_CHAT_HISTORY_MAX_ITEMS).toBe(20);
      expect(FAQ_AUDIT_CHAT_HISTORY_TURNS).toBe(10);
      for (let n = 1; n <= 13; n += 1) {
        seedTurn({
          at: new Date(DB_NOW.getTime() - (14 - n) * 60_000),
          question: `Question ${n}?`,
          answer: `Answer ${n}.`,
        });
      }

      await send();

      const { history } = payloadOf();
      expect(history).toHaveLength(20);
      // The three oldest turns are left out, and the rest keeps its order.
      expect(history[0]).toEqual({ role: "user", text: "Question 4?" });
      expect(history[1]).toEqual({ role: "assistant", text: "Answer 4." });
      expect(history[18]).toEqual({ role: "user", text: "Question 13?" });
      expect(history[19]).toEqual({ role: "assistant", text: "Answer 13." });
      expect(knowledgeRequestSchema.safeParse(jobs()[0]![1]).success).toBe(true);
    });

    it("two people who write at once each get a request, and neither carries the other's turn", async () => {
      const first = await send({ text: `First of two? ${MARKER}` });
      const second = await send(
        { text: `Second of two? ${MARKER}` },
        callerOf("admin", { kind: "partner_person", partnerId: PARTNER_ID, personId: PERSON_ID }),
      );

      expect(first.request_id).not.toBe(second.request_id);
      expect(stored(first.request_id).state).toBe("queued");
      expect(stored(second.request_id).state).toBe("queued");
      expect(payloadOf(1).history).toEqual([]);

      // Once the first is answered, the next message carries its turn.
      await applyAiResult(answered(first.request_id));
      await send({ text: `Third? ${MARKER}` });
      expect(payloadOf(2).history).toEqual([
        { role: "user", text: `First of two? ${MARKER}` },
        { role: "assistant", text: ANSWER },
      ]);
    });
  });

  describe("refuses, in this order", () => {
    it("a caller below admin, before anything is read", async () => {
      h.env.FAQ_AI_ENABLED = false;
      for (const role of ["viewer", "operator"] as const) {
        // Even with a body that does not fit, and the requests turned off.
        const err = await rejection(send({ text: "" }, callerOf(role)));
        expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
      }
      expect(h.events).toEqual([]);
      expect(h.requests.size).toBe(0);
    });

    it("a body that does not fit: 400, naming the field and never its value", async () => {
      h.env.FAQ_AI_ENABLED = false;
      const bodies: Array<[Entry, string]> = [
        [{ text: "   " }, "text"],
        [{ text: `${MARKER}${"t".repeat(FAQ_AUDIT_MESSAGE_MAX)}` }, "text"],
        [{ text: 7 }, "text"],
        [{ item_ids: Array.from({ length: 11 }, (_, n) => id(400 + n)) }, "item_ids"],
        [{ item_ids: [A, A.toUpperCase()] }, "item_ids"],
        [{ item_ids: ["abc"] }, "item_ids"],
        [{ item_ids: A }, "item_ids"],
        // A staff member gives no reason here: it is an unknown field.
        [{ reason: "Example reason" }, "input"],
        [{ history: [] }, "input"],
      ];
      for (const [body, field] of bodies) {
        const err = await rejection(send(body));
        expect(err, JSON.stringify(body)).toMatchObject({
          code: "INVALID_INPUT",
          httpStatus: 400,
          details: { field },
        });
        expect(err.message).not.toContain(MARKER);
      }
      const missing = await rejection(requestAuditMessage(ORG, {} as never, callerOf("admin")));
      expect(missing).toMatchObject({ code: "INVALID_INPUT", details: { field: "text" } });
      expect(h.events).toEqual([]);

      // Ten items are as many as a message names.
      h.env.FAQ_AI_ENABLED = true;
      for (let n = 0; n < 10; n += 1) seedItem(id(400 + n), { published: id(500 + n) });
      const ten = await send({ item_ids: Array.from({ length: 10 }, (_, n) => id(400 + n)) });
      expect(ten.item_ids).toHaveLength(10);
    });

    it("with the requests that call a model turned off: 503, and nothing is read", async () => {
      h.env.FAQ_AI_ENABLED = false;

      const err = await rejection(send());

      expect(err).toMatchObject({ code: "FAQ_AI_DISABLED", httpStatus: 503 });
      expect(h.events).toEqual([]);
      expect(h.add).not.toHaveBeenCalled();
    });

    it("an organization that does not exist", async () => {
      const err = await rejection(send({}, callerOf("admin"), UNKNOWN_ID));
      expect(err).toMatchObject({ code: "NOT_FOUND" });
      expect(h.events).toEqual(["begin", "lock-organization", "rollback"]);
    });

    it("past the limit of the day: 429 with the wait, in its own scope, and no row", async () => {
      seedBase();
      h.env.FAQ_AI_AUDIT_CHAT_PER_DAY = 3;
      // Three messages in the last 24 hours, whatever became of them.
      seedTurn({ at: new Date(DB_NOW.getTime() - 23 * 3_600_000), state: "failed" });
      seedTurn({ at: new Date(DB_NOW.getTime() - 7_200_000) });
      seedTurn({ at: new Date(DB_NOW.getTime() - 60_000), state: "queued" });
      // Before that day, and of another organization: neither counts.
      seedTurn({ at: new Date(DB_NOW.getTime() - 25 * 3_600_000) });
      seedTurn({ organizationId: OTHER_ORG });
      const before = { requests: h.requests.size, messages: h.messages.length };
      h.events.length = 0;

      // Even with an item that is not the organization's: the limit is said first.
      const err = await rejection(send({ item_ids: [FOREIGN] }));

      expect(err).toMatchObject({
        code: "RATE_LIMITED",
        httpStatus: 429,
        // Until the oldest of them leaves the window: one hour.
        details: { retry_after_seconds: 3600, scope: "faq-ai-audit-chat" },
      });
      expect(h.events).toEqual([
        "begin",
        "lock-organization",
        "count-requests:audit_chat:86400",
        "rollback",
      ]);
      expect({ requests: h.requests.size, messages: h.messages.length }).toEqual(before);
      expect(h.add).not.toHaveBeenCalled();

      // An hour later the oldest one left the window.
      h.dbNow = new Date(DB_NOW.getTime() + 3_601_000);
      expect((await send()).request_state).toBe("queued");
    });

    it("an item that is not the organization's: the same 404 as an unknown item, and no row", async () => {
      seedBase();
      for (const missing of [FOREIGN, UNKNOWN_ID]) {
        h.events.length = 0;
        const err = await rejection(send({ item_ids: [A, missing, B] }));
        expect(err, missing).toMatchObject({
          code: "NOT_FOUND",
          httpStatus: 404,
          details: { resource: "FAQ item", id: missing },
        });
        // After the limit, and before the earlier turns are even read.
        expect(h.events).toEqual([
          "begin",
          "lock-organization",
          "count-requests:audit_chat:86400",
          "read-items:3",
          "rollback",
        ]);
      }
      expect(h.requests.size).toBe(0);
      expect(h.messages).toEqual([]);
      expect(h.add).not.toHaveBeenCalled();
    });

    it("a payload the contract refuses is a server fault, never queued", async () => {
      // An earlier answer longer than the contract takes: no row can hold one, so nothing here cuts it.
      seedTurn({ answer: `${MARKER} ${"a".repeat(2000)}` });
      const before = { requests: h.requests.size, messages: h.messages.length };

      const err = await rejection(send());

      expect(err.code).toBe("INTERNAL");
      // Named by its field: the message of an issue can quote the value.
      expect(err.message).toContain("payload.history.1.text");
      expect(err.message).not.toContain(MARKER);
      expect({ requests: h.requests.size, messages: h.messages.length }).toEqual(before);
      expect(h.add).not.toHaveBeenCalled();
    });

    it("when the job cannot be queued: the request is left failed, not_queued, the answer is 502, and the message stays", async () => {
      seedBase();
      h.add.mockRejectedValue(Object.assign(new Error(`down ${MARKER}`), { code: "ECONNREFUSED" }));

      const err = await rejection(send({ item_ids: [A] }));

      expect(err).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", httpStatus: 502 });
      const [requestId] = [...h.requests.keys()];
      expect(err.details).toEqual({
        dependency: "knowledge_requests_queue",
        request_id: requestId,
      });
      expect(stored(requestId!)).toMatchObject({
        state: "failed",
        error_code: "not_queued",
        finished_at: DB_NOW,
      });
      expect(everythingLogged()).not.toContain(MARKER);
      // The message stays, with that state: the person sends it again as a new one.
      const { rows } = await listAuditMessages(ORG, 1, 20, callerOf("admin"));
      expect(rows).toHaveLength(1);
      expect(toFaqAuditMessage(rows[0]!)).toMatchObject({
        role: "user",
        text: TEXT,
        state: "failed",
        error_code: "not_queued",
      });
      // And it counts against the limit, whatever became of it.
      h.env.FAQ_AI_AUDIT_CHAT_PER_DAY = 1;
      h.add.mockResolvedValue({ id: "job" });
      __resetIndexEnqueueForTests();
      expect((await rejection(send())).code).toBe("RATE_LIMITED");
    });
  });

  it("is not read as a request: its id answers as one that does not exist", async () => {
    const message = await send();

    const err = await rejection(getAiRequest(ORG, message.request_id, callerOf("admin")));

    expect(err).toMatchObject({ code: "NOT_FOUND" });
  });
});

// ----- The answer -----

describe("the result of a message", () => {
  /** A message on its way, sent the real way, in the organization of most cases. */
  async function sent(itemIds: string[] = []): Promise<string> {
    seedBase();
    const message = await send({ item_ids: itemIds });
    h.events.length = 0;
    h.log.mockReset();
    return message.request_id;
  }

  it("done: writes the answer, of the auditor and of nobody, on the request of the turn", async () => {
    const requestId = await sent([A]);

    expect(await applyAiResult(answered(requestId, { cited_item_ids: [B, A] }))).toBe("applied");

    const answer = answerOf(requestId)!;
    expect(answer.id).toMatch(UUID_V7);
    expect(answer).toEqual({
      id: answer.id,
      organization_id: ORG,
      role: "assistant",
      text: ANSWER,
      request_id: requestId,
      author_type: null,
      author_id: null,
      // The items the answer cites, in the order they came.
      item_ids: [B, A],
      finding_id: null,
      created_at: DB_NOW,
    });
    expect(h.messages).toHaveLength(2);
    expect(h.findings).toEqual([]);
    // No audit event: the rows are the record.
    expect(h.audits).toEqual([]);
  });

  it("done: the request keeps counts only, and what the model consumed", async () => {
    const requestId = await sent();

    await applyAiResult(
      answered(requestId, { cited_item_ids: [A, B], proposal: proposed({ fix: null }) }),
    );

    expect(stored(requestId)).toMatchObject({
      state: "done",
      error_code: null,
      result_json: {
        cited_items: 2,
        cited_dropped: 0,
        proposal: true,
        proposal_kept: true,
        proposal_outcome: "written",
      },
      input_tokens: USAGE.input_tokens,
      output_tokens: USAGE.output_tokens,
      cost_usd_micros: USAGE.cost_usd_micros,
      model: USAGE.model,
      finished_at: DB_NOW,
    });
    // Never the answer, an explanation or a fix: those are on the rows of the
    // message and of the finding.
    expect(JSON.stringify(stored(requestId))).not.toContain(MARKER);
    expect(JSON.stringify(h.messages)).toContain(ANSWER);
    expect(JSON.stringify(h.findings)).toContain(EXPLANATION);
  });

  it("done: says it in one log line, with ids and counts and no text", async () => {
    const requestId = await sent();

    await applyAiResult(
      answered(requestId, {
        cited_item_ids: [A, FOREIGN],
        proposal: proposed({ items: [ref(A, V_OLD), ref(B, VB)] }),
      }),
    );

    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log.mock.calls[0]).toEqual([
      "info",
      {
        request_id: requestId,
        organization_id: ORG,
        kind: "ai.audit_chat",
        state: "done",
        input_tokens: USAGE.input_tokens,
        output_tokens: USAGE.output_tokens,
        cited_items: 1,
        cited_dropped: 1,
        proposal: true,
        proposal_kept: false,
        proposal_outcome: "stale",
      },
      "faq ai: a request ended",
    ]);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("a cited id that is not an item of the organization is dropped, and nothing fails for it", async () => {
    const requestId = await sent();

    expect(
      await applyAiResult(answered(requestId, { cited_item_ids: [FOREIGN, B, UNKNOWN_ID, E, A] })),
    ).toBe("applied");

    // The ones of the organization, in the order they came: an archived one is still one.
    expect(answerOf(requestId)!.item_ids).toEqual([B, E, A]);
    expect(stored(requestId).result_json).toMatchObject({ cited_items: 3, cited_dropped: 2 });
    const [shown] = (await listAuditMessages(ORG, 1, 20, callerOf("admin"))).rows;
    expect(shown!.items.map((item) => item.item_id)).toEqual([B, E, A]);
  });

  describe("a proposal", () => {
    it("is written as a finding: open, of origin chat, of the answer's message, with its items, versions and fix", async () => {
      const requestId = await sent();
      const fix = {
        kind: "merge",
        keep_item_id: C,
        archive_item_ids: [A],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      };

      await applyAiResult(
        answered(requestId, {
          proposal: proposed({
            type: "overlap",
            severity: "medium",
            items: [ref(C, VC), ref(A, VA)],
            fix,
          }),
        }),
      );

      const answer = answerOf(requestId)!;
      expect(h.findings).toHaveLength(1);
      const [finding] = h.findings;
      expect(finding!.id).toMatch(UUID_V7);
      expect(finding).toEqual({
        id: finding!.id,
        organization_id: ORG,
        origin: "chat",
        run_id: null,
        message_id: answer.id,
        type: "overlap",
        severity: "medium",
        state: "open",
        explanation: EXPLANATION,
        // In the order they came, each at the version that was read.
        item_ids: [C, A],
        version_ids: [VC, VA],
        // The pairs in a fixed order, whatever the order they came in.
        items_key: `${A}:${VA},${C}:${VC}`,
        // The item a merge keeps takes the text; the others are the ones to archive.
        fix: {
          kind: "merge",
          item_id: C,
          archive_item_ids: [A],
          question: FIX_QUESTION,
          answer: FIX_ANSWER,
        },
        state_changed_at: null,
        state_changed_by_type: null,
        state_changed_by_id: null,
        applied_version_id: null,
        created_at: DB_NOW,
      });
      // And the message points at it.
      expect(answer.finding_id).toBe(finding!.id);
      expect(stored(requestId).result_json).toMatchObject({
        proposal: true,
        proposal_kept: true,
        proposal_outcome: "written",
      });
    });

    it("a rewrite is written with the item that takes the text, and nothing to archive", async () => {
      const requestId = await sent();

      await applyAiResult(
        answered(requestId, {
          proposal: proposed({
            fix: { kind: "rewrite", item_id: B, question: FIX_QUESTION, answer: FIX_ANSWER },
          }),
        }),
      );

      expect(h.findings[0]!.fix).toEqual({
        kind: "rewrite",
        item_id: B,
        archive_item_ids: [],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      });
    });

    it("equal to an open finding: nothing is written, and the message points at that one", async () => {
      const requestId = await sent();
      const open = seedFinding();

      // The same type about the same versions of the same items, in another order.
      await applyAiResult(
        answered(requestId, {
          proposal: proposed({ severity: "low", items: [ref(B, VB), ref(A, VA)] }),
        }),
      );

      expect(h.findings).toEqual([open]);
      expect(answerOf(requestId)!.finding_id).toBe(open.id);
      expect(h.events).not.toContain("insert-finding");
      expect(stored(requestId).result_json).toMatchObject({
        proposal: true,
        proposal_kept: true,
        proposal_outcome: "known",
      });
    });

    it("an ignored finding of the same identity does not stop it: the person asked for this one", async () => {
      const requestId = await sent();
      const ignored = seedFinding({ state: "ignored" });

      await applyAiResult(answered(requestId, { proposal: proposed() }));

      expect(h.findings).toHaveLength(2);
      const written = h.findings[1]!;
      expect(written).toMatchObject({
        origin: "chat",
        state: "open",
        items_key: ignored.items_key,
      });
      expect(answerOf(requestId)!.finding_id).toBe(written.id);
      // The ignored one stays as it was.
      expect(h.findings[0]).toEqual(ignored);
    });

    it("the same items under another type, or one that became outdated or was applied, hold nothing back", async () => {
      const requestId = await sent();
      seedFinding({ type: "overlap" });
      seedFinding({ state: "outdated" });
      seedFinding({ state: "applied", version_ids: [VA, VB] });

      await applyAiResult(answered(requestId, { proposal: proposed() }));

      expect(h.findings).toHaveLength(4);
      expect(answerOf(requestId)!.finding_id).toBe(h.findings[3]!.id);
    });

    it("stale: one of its items is not at its audited version any more; it is dropped, and the answer stays", async () => {
      const cases: Array<[string, () => void, Entry]> = [
        ["another published version", () => undefined, { items: [ref(A, V_OLD), ref(B, VB)] }],
        ["archived meanwhile", () => (h.items.get(B)!.archived = true), {}],
        [
          "back to draft meanwhile",
          () => (h.items.get(C)!.pending!.state = "draft"),
          { items: [ref(A, VA), ref(C, VC)] },
        ],
        // A change in review of a published item is not what the AI answers from.
        ["a pending change", () => undefined, { items: [ref(A, VA), ref(F, VF_PENDING)] }],
        ["a draft never published", () => undefined, { items: [ref(A, VA), ref(D, VD)] }],
      ];
      for (const [label, change, over] of cases) {
        h.requests.clear();
        h.messages.length = 0;
        h.items.clear();
        const requestId = await sent();
        change();

        expect(await applyAiResult(answered(requestId, { proposal: proposed(over) })), label).toBe(
          "applied",
        );

        expect(h.findings, label).toEqual([]);
        expect(answerOf(requestId), label).toMatchObject({ text: ANSWER, finding_id: null });
        expect(stored(requestId), label).toMatchObject({
          state: "done",
          result_json: { proposal: true, proposal_kept: false, proposal_outcome: "stale" },
        });
      }
    });

    it("that names an id that is not an item of the organization is dropped, and the answer stays", async () => {
      for (const missing of [ref(FOREIGN, V_FOREIGN), ref(UNKNOWN_ID, V_OLD)]) {
        h.requests.clear();
        h.messages.length = 0;
        h.items.clear();
        const requestId = await sent();

        expect(
          await applyAiResult(
            answered(requestId, {
              cited_item_ids: [A],
              proposal: proposed({ items: [ref(A, VA), missing] }),
            }),
          ),
        ).toBe("applied");

        expect(h.findings).toEqual([]);
        expect(answerOf(requestId)).toMatchObject({
          text: ANSWER,
          item_ids: [A],
          finding_id: null,
        });
        expect(stored(requestId)).toMatchObject({
          state: "done",
          result_json: { proposal: true, proposal_kept: false, proposal_outcome: "unknown_item" },
        });
        // No row of an item was locked for a proposal that is not kept.
        expect(h.events.some((e) => e.startsWith("lock-items"))).toBe(false);
      }
    });

    it("one the statement left as it was points at the open finding it met", async () => {
      const requestId = await sent();
      const open = seedFinding();
      h.lookMisses = true;

      await applyAiResult(answered(requestId, { proposal: proposed() }));

      expect(h.findings).toEqual([open]);
      expect(answerOf(requestId)!.finding_id).toBe(open.id);
      expect(stored(requestId).result_json).toMatchObject({ proposal_outcome: "known" });
    });
  });

  it("takes the organization's lock, then the rows of the items the proposal names in the order of their ids, then writes", async () => {
    const requestId = await sent();

    await applyAiResult(
      answered(requestId, {
        cited_item_ids: [B],
        proposal: proposed({ items: [ref(F, VF), ref(C, VC), ref(A, VA)] }),
      }),
    );

    expect(h.events).toEqual([
      "begin",
      "close-request:done",
      // Then the organization's lock, and which of the ids are its items: the
      // cited ones and the ones of the proposal, in one statement.
      "lock-organization",
      "find-items:4",
      // The items of the proposal, in the order of their ids.
      "lock-items:10,12,15",
      "open-finding",
      "insert-finding",
      "insert-message:assistant",
      "keep-counts",
      "commit",
    ]);
  });

  it("with no item cited and no proposal: the lock, the answer and the counts, and no look at an item", async () => {
    const requestId = await sent();

    await applyAiResult(answered(requestId));

    expect(h.events).toEqual([
      "begin",
      "close-request:done",
      "lock-organization",
      "insert-message:assistant",
      "keep-counts",
      "commit",
    ]);
    expect(stored(requestId).result_json).toEqual({
      cited_items: 0,
      cited_dropped: 0,
      proposal: false,
      proposal_kept: false,
      proposal_outcome: null,
    });
  });

  describe("out of the contract", () => {
    const bad: Array<[string, Entry]> = [
      ["no answer", { answer: undefined }],
      ["a blank answer", { answer: "" }],
      ["an answer longer than the contract takes", { answer: `${MARKER}${"a".repeat(2000)}` }],
      ["cited ids that are no list", { cited_item_ids: A }],
      ["a cited id twice", { cited_item_ids: [A, A] }],
      ["no proposal at all", { proposal: undefined }],
      ["a proposal about one item", { proposal: proposed({ items: [ref(A, VA)] }) }],
      ["a proposal of a type nobody knows", { proposal: proposed({ type: "typo" }) }],
      [
        "a proposal whose fix names an item it is not about",
        {
          proposal: proposed({
            fix: { kind: "rewrite", item_id: C, question: FIX_QUESTION, answer: FIX_ANSWER },
          }),
        },
      ],
    ];
    for (const [label, said] of bad) {
      it(`${label}: failed, internal, and no answer is written`, async () => {
        const requestId = await sent();

        expect(await applyAiResult(answered(requestId, said))).toBe("applied");

        expect(stored(requestId)).toMatchObject({
          state: "failed",
          error_code: "internal",
          result_json: null,
        });
        expect(answerOf(requestId)).toBeUndefined();
        expect(h.findings).toEqual([]);
        expect(h.events).toEqual(["begin", "close-request:failed", "commit"]);
        // The fault is named by its place, never by a value.
        expect(h.log.mock.calls[0]![0]).toBe("warn");
        expect(everythingLogged()).not.toContain(MARKER);
      });
    }

    it("a key a later harness adds is ignored: in the result, in the proposal and in its fix", async () => {
      const requestId = await sent();

      expect(
        await applyAiResult(
          answered(requestId, {
            confidence: 0.4,
            proposal: proposed({
              note: "later",
              fix: {
                kind: "rewrite",
                item_id: A,
                question: FIX_QUESTION,
                answer: FIX_ANSWER,
                tone: "later",
              },
            }),
          }),
        ),
      ).toBe("applied");

      expect(stored(requestId).state).toBe("done");
      expect(h.findings).toHaveLength(1);
      expect(JSON.stringify(h.findings)).not.toContain("later");
    });

    it("readAiResult reads a result of the kind as applyAiResult does", () => {
      const read = readAiResult("audit_chat", {
        answer: ANSWER,
        cited_item_ids: [A],
        proposal: proposed({ later: true }),
        later: true,
      });
      expect(read).toEqual({
        ok: true,
        value: { answer: ANSWER, cited_item_ids: [A], proposal: proposed() },
      });
      expect(readAiResult("audit_chat", { answer: ANSWER, cited_item_ids: [] })).toEqual({
        ok: false,
        issue: expect.any(String) as string,
        field: "proposal",
      });
    });
  });

  it("failed: the message of the person shows the code, and there is no answer", async () => {
    const requestId = await sent();

    expect(await applyAiResult(failed(requestId, "llm_invalid_output"))).toBe("applied");

    expect(stored(requestId)).toMatchObject({
      state: "failed",
      error_code: "llm_invalid_output",
      result_json: null,
    });
    expect(answerOf(requestId)).toBeUndefined();
    // No lock, no look at an item: a failed message leaves nothing but its request's state.
    expect(h.events).toEqual(["begin", "close-request:failed", "commit"]);
    const { rows, total } = await listAuditMessages(ORG, 1, 20, callerOf("admin"));
    expect(total).toBe(1);
    expect(toFaqAuditMessage(rows[0]!)).toMatchObject({
      role: "user",
      state: "failed",
      error_code: "llm_invalid_output",
      finding: null,
    });
  });

  it("repeated, late, unknown or of another organization: concluded without effect, and nothing is applied twice", async () => {
    const requestId = await sent();
    const result = answered(requestId, { cited_item_ids: [A], proposal: proposed() });

    expect(await applyAiResult({ ...result, request_id: UNKNOWN_ID })).toBe("unknown");
    expect(await applyAiResult({ ...result, organization_id: OTHER_ORG })).toBe("unknown");
    expect(h.messages).toHaveLength(1);
    expect(stored(requestId).state).toBe("queued");

    expect(await applyAiResult(result)).toBe("applied");
    const after = structuredClone({
      request: stored(requestId),
      messages: h.messages,
      findings: h.findings,
    });
    expect(after.messages).toHaveLength(2);
    expect(after.findings).toHaveLength(1);

    // The same result again, another one for the same request, and a failure.
    expect(await applyAiResult(result)).toBe("already_closed");
    expect(
      await applyAiResult(answered(requestId, { answer: "Another answer.", cited_item_ids: [B] })),
    ).toBe("already_closed");
    expect(await applyAiResult(failed(requestId, "internal"))).toBe("already_closed");

    expect({ request: stored(requestId), messages: h.messages, findings: h.findings }).toEqual(
      after,
    );
  });

  it("the deadline closes the request as failed, timeout; an answer that comes after changes nothing", async () => {
    const requestId = await sent();

    expect(await closeOverdueAiRequests(new Date(DB_NOW.getTime() + 119_000))).toBe(0);
    expect(await closeOverdueAiRequests(new Date(DB_NOW.getTime() + 121_000))).toBe(1);

    expect(stored(requestId)).toMatchObject({ state: "failed", error_code: "timeout" });
    // The kind is logged by its name on the queue.
    expect(h.log.mock.calls[0]![1]).toMatchObject({
      request_id: requestId,
      kind: "ai.audit_chat",
      error_code: "timeout",
    });
    expect(await applyAiResult(answered(requestId, { proposal: proposed() }))).toBe(
      "already_closed",
    );
    expect(answerOf(requestId)).toBeUndefined();
    expect(h.findings).toEqual([]);
    const [shown] = (await listAuditMessages(ORG, 1, 20, callerOf("admin"))).rows;
    expect(toFaqAuditMessage(shown!)).toMatchObject({ state: "failed", error_code: "timeout" });
    // The person sends it again, as a new message.
    expect((await send()).request_state).toBe("queued");
  });

  it("an unexpected failure while it is applied undoes everything: the request stays queued for the result to be tried again", async () => {
    const requestId = await sent();
    const result = answered(requestId, { cited_item_ids: [A], proposal: proposed() });

    for (const name of [
      "findFaqItemsOfOrganization",
      "lockFaqAuditItems",
      "insertFaqAuditChatFinding",
      "insertFaqAuditMessage",
      "keepFaqAuditChatCounts",
    ]) {
      h.failing = name;
      await expect(applyAiResult(result)).rejects.toThrow("the database is not there");
      expect(stored(requestId).state, name).toBe("queued");
      expect(h.findings, name).toEqual([]);
      expect(h.messages, name).toHaveLength(1);
    }

    expect(await applyAiResult(result)).toBe("applied");
    expect(h.messages).toHaveLength(2);
    expect(h.findings).toHaveLength(1);
  });
});

// ----- Reading the conversation -----

describe("listAuditMessages", () => {
  const minutes = (n: number) => new Date(DB_NOW.getTime() - n * 60_000);

  it("the organization's messages, the newest first, by page", async () => {
    const first = seedTurn({ at: minutes(30) });
    const failedTurn = seedTurn({ at: minutes(20), state: "failed", errorCode: "timeout" });
    const waiting = seedTurn({ at: minutes(10), state: "queued" });
    seedTurn({ at: minutes(5), organizationId: OTHER_ORG });

    const all = await listAuditMessages(ORG, 1, 20, callerOf("admin"));

    expect(all.total).toBe(4);
    expect(all.rows.map((m) => m.id)).toEqual([
      waiting.questionId,
      failedTurn.questionId,
      first.answerId,
      first.questionId,
    ]);
    expect(h.events).toEqual(["list-messages:20:0"]);

    const second = await listAuditMessages(ORG, 2, 3, callerOf("admin"));
    expect(second.rows.map((m) => m.id)).toEqual([first.questionId]);
    expect(second.total).toBe(4);
    expect(h.events[1]).toBe("list-messages:3:3");
    expect(toFaqAuditMessagePage(second.rows, 2, 3, second.total).pagination).toEqual({
      page: 2,
      per_page: 3,
      total: 4,
      total_pages: 2,
    });
    // Another organization reads its own conversation, and nothing of this one.
    const theirs = await listAuditMessages(OTHER_ORG, 1, 20, callerOf("admin"));
    expect(theirs.total).toBe(2);
    expect(theirs.rows.every((m) => m.organization_id === OTHER_ORG)).toBe(true);
  });

  it("of two messages of the same instant, the answer comes after its question: newest first shows it first", async () => {
    // Both turns at the same instant, and the ids against the order.
    const one = seedTurn({ at: DB_NOW });
    const two = seedTurn({ at: DB_NOW });
    const question = h.messages.find((m) => m.id === one.questionId)!;
    const answer = h.messages.find((m) => m.id === one.answerId)!;
    [question.id, answer.id] = [answer.id, question.id];

    const { rows } = await listAuditMessages(ORG, 1, 20, callerOf("admin"));

    expect(rows.map((m) => m.role)).toEqual(["assistant", "assistant", "user", "user"]);
    const answers = rows.filter((m) => m.role === "assistant").map((m) => m.request_id);
    expect(answers.sort()).toEqual([one.requestId, two.requestId].sort());
  });

  it("a message shows its state: the request's for a message of a person, always done for an answer", async () => {
    seedTurn({ at: minutes(30) });
    seedTurn({ at: minutes(20), state: "failed", errorCode: "llm_failed" });
    seedTurn({ at: minutes(10), state: "queued" });

    const { rows } = await listAuditMessages(ORG, 1, 20, callerOf("admin"));
    const shown = rows.map((row) => toFaqAuditMessage(row));

    expect(shown.map((m) => [m.role, m.state, m.error_code])).toEqual([
      ["user", "queued", null],
      ["user", "failed", "llm_failed"],
      ["assistant", "done", null],
      ["user", "done", null],
    ]);
    expect(Object.keys(shown[0]!).sort()).toEqual([
      "author",
      "created_at",
      "deadline_at",
      "error_code",
      "finding",
      "id",
      "items",
      "request_id",
      "role",
      "state",
      "text",
    ]);
    expect(shown[3]).toMatchObject({
      text: `Question of turn 1? ${MARKER}`,
      created_at: minutes(30).toISOString(),
    });
    expect(shown[2]).toMatchObject({ text: `Answer of turn 1. ${MARKER}` });
    // The question and the answer of a turn share its request.
    expect(shown[2]!.request_id).toBe(shown[3]!.request_id);
    // A message of a person shows the deadline of its request, whatever its state; an answer, none.
    expect(shown.map((m) => [m.role, m.deadline_at])).toEqual([
      ["user", new Date(minutes(10).getTime() + 120_000).toISOString()],
      ["user", new Date(minutes(20).getTime() + 120_000).toISOString()],
      ["assistant", null],
      ["user", new Date(minutes(30).getTime() + 120_000).toISOString()],
    ]);
  });

  it("a message of a person shows who wrote it; an answer has no author", async () => {
    seedTurn({ at: minutes(40), author: { type: "user", id: USER_ID } });
    seedTurn({ at: minutes(30), author: { type: "partner", id: PARTNER_ID }, state: "queued" });
    seedTurn({
      at: minutes(20),
      author: { type: "partner_person", id: PERSON_ID },
      state: "queued",
    });
    seedTurn({ at: minutes(10), author: { type: "staff", id: STAFF_ID }, state: "queued" });

    const { rows } = await listAuditMessages(ORG, 1, 20, callerOf("admin"));

    expect(rows.map((row) => toFaqAuditMessage(row).author)).toEqual([
      { type: "staff", id: STAFF_ID },
      { type: "partner_person", id: PERSON_ID },
      { type: "partner", id: PARTNER_ID },
      null,
      { type: "user", id: USER_ID },
    ]);
  });

  it("shows the items named and the items cited, each with the question of its head version and its status now", async () => {
    seedBase();
    seedTurn({ itemIds: [A, C], cited: [F, E] });
    // Since then: A got a change in review.
    h.items.get(A)!.pending = { id: id(900), state: "in_review", question: "A new wording?" };

    const { rows } = await listAuditMessages(ORG, 1, 20, callerOf("admin"));
    const [answer, question] = rows.map((row) => toFaqAuditMessage(row));

    expect(question!.items).toEqual([
      { item_id: A, question: "A new wording?", status: "published" },
      { item_id: C, question: `Pending question of 12? ${MARKER}`, status: "in_review" },
    ]);
    expect(answer!.items).toEqual([
      { item_id: F, question: `Pending question of 15? ${MARKER}`, status: "published" },
      { item_id: E, question: `Published question of 14? ${MARKER}`, status: "archived" },
    ]);
  });

  it("an answer that points at a finding shows it as the list of findings does, with its state now", async () => {
    seedBase();
    const finding = seedFinding({
      origin: "chat",
      run_id: null,
      fix: {
        kind: "rewrite",
        item_id: A,
        archive_item_ids: [],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      },
    });
    seedTurn({ findingId: finding.id });

    const read = async () => {
      const { rows } = await listAuditMessages(ORG, 1, 20, callerOf("admin"));
      return rows.map((row) => toFaqAuditMessage(row));
    };
    const [answer, question] = await read();

    expect(question!.finding).toBeNull();
    expect(answer!.finding).toEqual({
      id: finding.id,
      origin: "chat",
      run_id: null,
      type: "contradiction",
      severity: "high",
      state: "open",
      explanation: EXPLANATION,
      items: [
        {
          item_id: A,
          version_id: VA,
          question: `Published question of 10? ${MARKER}`,
          status: "published",
        },
        {
          item_id: B,
          version_id: VB,
          question: `Published question of 11? ${MARKER}`,
          status: "published",
        },
      ],
      fix: {
        kind: "rewrite",
        item_id: A,
        archive_item_ids: [],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      },
      created_at: finding.created_at.toISOString(),
      state_changed_at: null,
      state_changed_by: null,
      applied_version_id: null,
    });

    // A person set it aside since: the message shows it as it is now.
    finding.state = "ignored";
    finding.state_changed_at = DB_NOW;
    finding.state_changed_by_type = "user";
    finding.state_changed_by_id = USER_ID;
    expect((await read())[0]!.finding).toMatchObject({
      id: finding.id,
      state: "ignored",
      state_changed_by: { type: "user", id: USER_ID },
    });
  });

  it("refuses a caller below admin, a page out of range and an id that is no UUID", async () => {
    seedTurn();
    h.events.length = 0;
    // The conversation holds what admins wrote: whoever only reads the FAQ does not read it.
    for (const role of ["viewer", "operator"] as const) {
      const err = await rejection(listAuditMessages(ORG, 1, 20, callerOf(role)));
      expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    }
    for (const [page, perPage, field] of [
      [0, 20, "page"],
      [1.5, 20, "page"],
      [1, 0, "per_page"],
      [1, 101, "per_page"],
    ] as const) {
      const err = await rejection(listAuditMessages(ORG, page, perPage, callerOf("admin")));
      expect(err).toMatchObject({ code: "INVALID_INPUT", details: { field } });
    }
    const err = await rejection(listAuditMessages("abc", 1, 20, callerOf("admin")));
    expect(err).toMatchObject({ code: "NOT_FOUND" });
    expect(h.events).toEqual([]);
    expect((await listAuditMessages(ORG, 1, 100, callerOf("admin"))).rows).toHaveLength(2);
  });
});
