/**
 * Unit — the reports of the auditor of an organization's FAQ and its
 * findings: asking for a report and applying its result
 * (src/modules/faq/ai-requests.ts, src/modules/faq/audit-runs.ts), setting a
 * finding aside, and the reads.
 *
 *  - asking: each refusal and their order, what the job carries (with the
 *    cut of the items in review and its count), the rows written, the batch
 *    queue, and what is never stored or logged;
 *  - the result: a finding that is stale, one that is known against an open
 *    finding and against an ignored one, one that comes twice, the ones
 *    written, the counts, the audit event, an item of another organization,
 *    each way a result can be out of the contract, and the locks, in order;
 *  - a result that comes late, twice or for nobody, and the deadline;
 *  - ignoring a finding: who may, what is recorded, and each refusal;
 *  - the reads: the reports, the findings, and what the summary says.
 *
 * The repositories are replaced by a small store in memory with the same
 * functions, the database handle by one whose transaction puts the store
 * back when it fails, the two queues by stand-ins, the audit trail and the
 * logger by recorders. The statements themselves are checked in
 * test/unit/faq-audit-repository.test.ts, and all of it against a real
 * Postgres and Redis in test/integration/faq-audit-runs.test.ts.
 *
 * All texts are invented. `MARKER` stands for content: it is in every
 * question and answer of an item, and in every explanation and fix a result
 * brings. Only the job and the rows of the findings may carry it: never the
 * request row, the report row, a log line, an error or the audit event of a
 * report.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS,
  KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS,
  knowledgeRequestSchema,
  type KnowledgeRequest,
  type KnowledgeResult,
} from "@/integration/knowledge-messages.schema.js";
import type { FaqAuditFindingWrite } from "@/modules/faq/audit-policy.js";
import type {
  FaqAuditFindingFilterValues,
  FaqAuditFindingItemRow,
  FaqAuditFindingRow,
  FaqAuditFindingView,
  FaqAuditItemRow,
  FaqAuditReportRow,
  FaqAuditRunCounts,
  FaqAuditRunRow,
} from "@/modules/faq/audit.repository.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type { FaqAiRequestRow } from "@/modules/faq/repository.js";
import type { AuditAuthor, AuditEventInput } from "@/shared/audit-trail.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

/** An item as the store holds it: what says which text of it a report is about, and that text. */
interface StoredItem {
  id: string;
  organization_id: string;
  archived: boolean;
  published: { id: string; question: string } | null;
  pending: {
    id: string;
    state: "draft" | "in_review";
    question: string;
    answer: string | null;
    keywords: string[];
    category: string | null;
    sensitive: boolean;
    submitted_at: Date | null;
  } | null;
}

type StoredFinding = FaqAuditFindingRow & { items_key: string };

const h = vi.hoisted(() => ({
  requests: new Map<string, FaqAiRequestRow>(),
  reports: new Map<string, FaqAuditReportRow>(),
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
  /** Makes the look for the findings the organization already has find none, once. */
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
        reports: structuredClone([...h.reports]),
        findings: structuredClone(h.findings),
        audits: [...h.audits],
      };
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.requests.clear();
        for (const [id, row] of before.requests) h.requests.set(id, row);
        h.reports.clear();
        for (const [id, row] of before.reports) h.reports.set(id, row);
        h.findings.length = 0;
        h.findings.push(...before.findings);
        h.audits.length = 0;
        h.audits.push(...before.audits);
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
    failOnce("hasQueuedFaqAiRequest");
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
    h.events.push(`find-items:${itemIds.length}`);
    return new Set(
      itemIds.filter((id) => h.items.get(id.toLowerCase())?.organization_id === organizationId),
    );
  },
  countActiveFaqEvaluationQuestions: async () => 0,
  countFaqEvaluationRunsInWindow: async () => {
    throw new Error("no round is counted in this file");
  },
}));

vi.mock("@/modules/faq/audit.repository.js", () => {
  const SEVERITY: Record<string, number> = { high: 0, medium: 1, low: 2 };
  const itemsOfOrganization = (organizationId: string) =>
    [...h.items.values()].filter((item) => item.organization_id === organizationId);
  /** A report as an answer shows it: with its request. */
  const shown = (report: FaqAuditReportRow): FaqAuditRunRow | null => {
    const request = h.requests.get(report.id);
    if (!request) return null;
    return {
      ...report,
      state: request.state,
      error_code: request.error_code,
      requested_by_type: request.requested_by_type,
      requested_by_id: request.requested_by_id,
      deadline_at: request.deadline_at,
      finished_at: request.finished_at,
    };
  };
  /** A finding with its items as they stand now. */
  const viewOf = (finding: StoredFinding): FaqAuditFindingView => {
    const { items_key: _key, ...row } = finding;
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

  return {
    listFaqAuditPublished: async (_db: unknown, organizationId: string, limit: number) => {
      failOnce("listFaqAuditPublished");
      h.events.push(`list-published:${limit}`);
      return itemsOfOrganization(organizationId)
        .filter((item) => !item.archived && item.published !== null)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((item) => ({ item_id: item.id, version_id: item.published!.id }));
    },
    listFaqAuditInReview: async (_db: unknown, organizationId: string, limit: number) => {
      failOnce("listFaqAuditInReview");
      h.events.push(`list-in-review:${limit}`);
      const all = itemsOfOrganization(organizationId)
        .filter(
          (item) =>
            !item.archived && item.published === null && item.pending?.state === "in_review",
        )
        // The ones submitted last first.
        .sort(
          (a, b) =>
            (b.pending!.submitted_at?.getTime() ?? 0) - (a.pending!.submitted_at?.getTime() ?? 0) ||
            (a.pending!.id < b.pending!.id ? 1 : -1),
        );
      return {
        rows: all.slice(0, limit).map((item) => ({
          item_id: item.id,
          version_id: item.pending!.id,
          question: item.pending!.question,
          answer: item.pending!.answer,
          keywords: [...item.pending!.keywords],
          category: item.pending!.category,
          sensitive: item.pending!.sensitive,
        })),
        total: all.length,
      };
    },
    insertFaqAuditRun: async (
      _db: unknown,
      v: {
        id: string;
        organizationId: string;
        publishedCount: number;
        inReviewCount: number;
        inReviewLeftOut: number;
      },
    ) => {
      failOnce("insertFaqAuditRun");
      h.events.push("insert-report");
      // As the foreign key would: the report is its request.
      if (!h.requests.has(v.id)) throw new Error("violates foreign key constraint");
      const row: FaqAuditReportRow = {
        id: v.id,
        organization_id: v.organizationId,
        published_count: v.publishedCount,
        in_review_count: v.inReviewCount,
        in_review_left_out: v.inReviewLeftOut,
        audited: null,
        skipped: null,
        groups: null,
        groups_left_out: null,
        findings_left_out: null,
        findings_new: null,
        findings_known: null,
        findings_stale: null,
        created_at: h.dbNow,
      };
      h.reports.set(row.id, row);
      return { ...row };
    },
    faqAuditRunExists: async (_db: unknown, organizationId: string, runId: string) => {
      failOnce("faqAuditRunExists");
      h.events.push("report-exists");
      return h.reports.get(runId)?.organization_id === organizationId;
    },
    lockFaqAuditItems: async (
      _db: unknown,
      organizationId: string,
      itemIds: readonly string[],
    ): Promise<FaqAuditItemRow[]> => {
      failOnce("lockFaqAuditItems");
      if (itemIds.length === 0) return [];
      const own = itemIds
        .map((id) => h.items.get(id))
        .filter((item): item is StoredItem => item?.organization_id === organizationId)
        // The rows are locked in the order of their ids.
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      h.events.push(`lock-items:${own.map((item) => item.id.slice(-2)).join(",")}`);
      return own.map((item) => ({
        item_id: item.id,
        archived: item.archived,
        published: item.published === null ? null : { id: item.published.id },
        pending: item.pending === null ? null : { id: item.pending.id, state: item.pending.state },
      }));
    },
    listFaqAuditKnownFindings: async (
      _db: unknown,
      organizationId: string,
      itemsKeys: readonly string[],
    ) => {
      failOnce("listFaqAuditKnownFindings");
      h.events.push(`known-findings:${itemsKeys.length}`);
      if (h.lookMisses) {
        h.lookMisses = false;
        return [];
      }
      return h.findings
        .filter(
          (finding) =>
            finding.organization_id === organizationId &&
            (finding.state === "open" || finding.state === "ignored") &&
            itemsKeys.includes(finding.items_key),
        )
        .map((finding) => ({ type: finding.type, items_key: finding.items_key }));
    },
    insertFaqAuditFindings: async (
      _db: unknown,
      v: {
        organizationId: string;
        runId: string;
        findings: ReadonlyArray<FaqAuditFindingWrite & { id: string }>;
      },
    ) => {
      failOnce("insertFaqAuditFindings");
      // One statement, whatever the number of findings.
      h.events.push(`insert-findings:${v.findings.length}`);
      let inserted = 0;
      for (const f of v.findings) {
        // As the unique index of the open ones would.
        const taken = h.findings.some(
          (other) =>
            other.organization_id === v.organizationId &&
            other.state === "open" &&
            other.type === f.type &&
            other.items_key === f.itemsKey,
        );
        if (taken) continue;
        h.findings.push({
          id: f.id,
          organization_id: v.organizationId,
          origin: "report",
          run_id: v.runId,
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
        inserted += 1;
      }
      return inserted;
    },
    setFaqAuditRunCounts: async (
      _db: unknown,
      v: { organizationId: string; runId: string; counts: FaqAuditRunCounts },
    ) => {
      failOnce("setFaqAuditRunCounts");
      h.events.push("set-report-counts");
      const report = h.reports.get(v.runId);
      if (!report || report.organization_id !== v.organizationId) return false;
      Object.assign(report, v.counts);
      return true;
    },
    keepFaqAuditCounts: async (
      _db: unknown,
      v: { organizationId: string; requestId: string; counts: FaqAuditRunCounts },
    ) => {
      failOnce("keepFaqAuditCounts");
      h.events.push("keep-counts");
      const row = h.requests.get(v.requestId);
      if (
        !row ||
        row.organization_id !== v.organizationId ||
        row.kind !== "audit" ||
        row.state !== "done"
      ) {
        return false;
      }
      row.result_json = { ...v.counts };
      return true;
    },
    outdateFaqAuditFindings: async () => {
      throw new Error("no transition is made in this file");
    },
    lockFaqAuditFinding: async (_db: unknown, organizationId: string, findingId: string) => {
      failOnce("lockFaqAuditFinding");
      h.events.push("lock-finding");
      const finding = h.findings.find(
        (f) => f.id === findingId && f.organization_id === organizationId,
      );
      return finding ? { state: finding.state } : null;
    },
    setFaqAuditFindingIgnored: async (
      _db: unknown,
      v: {
        organizationId: string;
        findingId: string;
        by: { type: FaqAuditFindingRow["state_changed_by_type"]; id: string | null };
      },
    ) => {
      failOnce("setFaqAuditFindingIgnored");
      h.events.push("ignore-finding");
      const finding = h.findings.find(
        (f) => f.id === v.findingId && f.organization_id === v.organizationId,
      );
      if (!finding || finding.state !== "open") return false;
      finding.state = "ignored";
      finding.state_changed_at = h.dbNow;
      finding.state_changed_by_type = v.by.type;
      finding.state_changed_by_id = v.by.id;
      return true;
    },
    readFaqAuditFinding: async (_db: unknown, organizationId: string, findingId: string) => {
      failOnce("readFaqAuditFinding");
      const finding = h.findings.find(
        (f) => f.id === findingId && f.organization_id === organizationId,
      );
      return finding ? viewOf(finding) : null;
    },
    listFaqAuditFindingsPage: async (
      _db: unknown,
      organizationId: string,
      filters: FaqAuditFindingFilterValues,
      page: { limit: number; offset: number },
    ) => {
      h.events.push(`list-findings:${JSON.stringify(filters)}:${page.limit}:${page.offset}`);
      const all = h.findings
        .filter(
          (f) =>
            f.organization_id === organizationId &&
            (filters.state === undefined || f.state === filters.state) &&
            (filters.type === undefined || f.type === filters.type) &&
            (filters.severity === undefined || f.severity === filters.severity) &&
            (filters.origin === undefined || f.origin === filters.origin) &&
            (filters.item_id === undefined || f.item_ids.includes(filters.item_id)),
        )
        // The most severe first, then the newest.
        .sort(
          (a, b) =>
            SEVERITY[a.severity]! - SEVERITY[b.severity]! ||
            b.created_at.getTime() - a.created_at.getTime() ||
            (a.id < b.id ? 1 : -1),
        );
      return {
        rows: all.slice(page.offset, page.offset + page.limit).map(viewOf),
        total: all.length,
      };
    },
    listFaqAuditRunsPage: async (
      _db: unknown,
      organizationId: string,
      page: { limit: number; offset: number },
    ) => {
      h.events.push(`list-reports:${page.limit}:${page.offset}`);
      const all = [...h.reports.values()]
        .filter((report) => report.organization_id === organizationId)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? 1 : -1))
        .map(shown)
        .filter((row): row is FaqAuditRunRow => row !== null);
      return { rows: all.slice(page.offset, page.offset + page.limit), total: all.length };
    },
    summarizeFaqAudit: async (_db: unknown, organizationId: string) => {
      const open = h.findings.filter(
        (f) => f.organization_id === organizationId && f.state === "open",
      );
      const reports = [...h.reports.values()]
        .filter((report) => report.organization_id === organizationId)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map(shown)
        .filter((row): row is FaqAuditRunRow => row !== null);
      return {
        open_findings: open.length,
        open_contradictions: open.filter((f) => f.type === "contradiction").length,
        last_run: reports.find((row) => row.state === "done") ?? null,
        queued_run_id: reports.find((row) => row.state === "queued")?.id ?? null,
      };
    },
  };
});

import {
  applyAiResult,
  closeOverdueAiRequests,
  FAQ_AI_AUDIT_WINDOW_SECONDS,
  getAiRequest,
  readAiResult,
  requestAuditRun,
} from "@/modules/faq/ai-requests.js";
import { auditItemsKey } from "@/modules/faq/audit-policy.js";
import {
  ignoreAuditFinding,
  listAuditFindings,
  listAuditRuns,
  summarizeAudit,
} from "@/modules/faq/audit-runs.js";
import { __resetIndexEnqueueForTests } from "@/modules/faq/request-queue.js";
import { toFaqAuditFinding, toFaqAuditRun } from "@/modules/faq/schemas.js";
import { getDb } from "@/db/client.js";
import { KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS } from "@/lib/queues.js";

const id = (n: number) => `01890a5d-ac96-774b-bcce-b3020a2${String(n).padStart(5, "0")}`;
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

const MARKER = "MARKER-audit-report-4c7d";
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
    pending?: { id: string; state: "draft" | "in_review"; submittedAt?: Date; question?: string };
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
            question: v.pending.question ?? `Pending question of ${itemId.slice(-2)}? ${MARKER}`,
            answer: `Pending answer of ${itemId.slice(-2)}. ${MARKER}`,
            keywords: ["hours"],
            category: "Hours",
            sensitive: false,
            submitted_at:
              v.pending.state === "in_review" ? (v.pending.submittedAt ?? DB_NOW) : null,
          },
  });
}

/** The organization of most cases: one item in each state a report tells apart. */
function seedBase(): void {
  seedItem(A, { published: VA });
  seedItem(B, { published: VB });
  seedItem(C, { pending: { id: VC, state: "in_review" } });
  seedItem(D, { pending: { id: VD, state: "draft" } });
  seedItem(E, { published: VE, archived: true });
  seedItem(F, { published: VF, pending: { id: VF_PENDING, state: "in_review" } });
  seedItem(FOREIGN, { organizationId: OTHER_ORG, published: V_FOREIGN });
}

let findingSeq = 0;

/** A finding already in the tables. */
function seedFinding(over: Partial<StoredFinding> = {}): StoredFinding {
  findingSeq += 1;
  const itemIds = over.item_ids ?? [A, B];
  const versionIds = over.version_ids ?? [VA, VB];
  const finding: StoredFinding = {
    id: id(5000 + findingSeq),
    organization_id: ORG,
    origin: "report",
    run_id: null,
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
    created_at: new Date(DB_NOW.getTime() - 3_600_000 + findingSeq * 1000),
    ...over,
  };
  h.findings.push(finding);
  return finding;
}

/** A request of the kind `audit` already in the tables, with its report. */
function seedReport(over: Partial<FaqAiRequestRow> = {}): FaqAiRequestRow {
  const row: FaqAiRequestRow = {
    id: over.id ?? id(7000 + h.requests.size),
    organization_id: ORG,
    kind: "audit",
    state: "queued",
    requested_by_type: "user",
    requested_by_id: USER_ID,
    item_id: null,
    version_id: null,
    unanswered_id: null,
    result_json: null,
    error_code: null,
    input_tokens: null,
    output_tokens: null,
    cost_usd_micros: null,
    model: null,
    deadline_at: new Date(DB_NOW.getTime() + 900_000),
    created_at: DB_NOW,
    finished_at: null,
    ...over,
  };
  h.requests.set(row.id, row);
  h.reports.set(row.id, {
    id: row.id,
    organization_id: row.organization_id,
    published_count: 3,
    in_review_count: 1,
    in_review_left_out: 0,
    audited: null,
    skipped: null,
    groups: null,
    groups_left_out: null,
    findings_left_out: null,
    findings_new: null,
    findings_known: null,
    findings_stale: null,
    created_at: row.created_at,
  });
  return row;
}

type Entry = Record<string, unknown>;

const ref = (itemId: string, versionId: string) => ({ item_id: itemId, version_id: versionId });

/** What the harness says of one finding. */
function found(over: Entry = {}): Entry {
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
  input_tokens: 21_000,
  output_tokens: 1800,
  cost_usd_micros: 9100,
  model: "example/audit-model",
};

/** The result the harness sends for a report it finished. */
function done(
  requestId: string,
  findings: Entry[],
  said: Entry = {},
  over: Entry = {},
): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind: "ai.audit",
    status: "done",
    result: {
      audited: 4,
      skipped: 0,
      groups: 2,
      groups_left_out: 0,
      findings,
      findings_left_out: 0,
      ...said,
    },
    usage: USAGE,
    ...over,
  } as KnowledgeResult;
}

function failed(requestId: string, code: string): KnowledgeResult {
  return {
    request_id: requestId,
    organization_id: ORG,
    kind: "ai.audit",
    status: "failed",
    error: { code, message: "The request could not be carried out." },
  } as KnowledgeResult;
}

const stored = (requestId: string) => h.requests.get(requestId)!;
const report = (requestId: string) => h.reports.get(requestId)!;
const everythingLogged = () => JSON.stringify(h.log.mock.calls);
const jobs = () =>
  h.batchAdd.mock.calls as Array<[string, KnowledgeRequest, Record<string, unknown>]>;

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

beforeEach(() => {
  h.requests.clear();
  h.reports.clear();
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
  h.batchAdd.mockReset();
  h.batchAdd.mockResolvedValue({ id: "job" });
  h.env.FAQ_AI_ENABLED = true;
  h.env.FAQ_AI_AUDIT_PER_DAY = 5;
  h.env.FAQ_AI_AUDIT_TIMEOUT_SECONDS = 900;
  findingSeq = 0;
  __resetIndexEnqueueForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

// ----- Asking for a report -----

describe("requestAuditRun", () => {
  it("writes the request and the report, and puts the job on the batch queue", async () => {
    seedBase();

    const run = await requestAuditRun(ORG, callerOf("admin"));

    expect(run.id).toMatch(UUID_V7);
    expect(run).toEqual({
      id: run.id,
      organization_id: ORG,
      published_count: 3,
      in_review_count: 1,
      in_review_left_out: 0,
      audited: null,
      skipped: null,
      groups: null,
      groups_left_out: null,
      findings_left_out: null,
      findings_new: null,
      findings_known: null,
      findings_stale: null,
      created_at: DB_NOW,
      state: "queued",
      error_code: null,
      requested_by_type: "user",
      requested_by_id: USER_ID,
      deadline_at: new Date(DB_NOW.getTime() + 900_000),
      finished_at: null,
    });
    // The report shows the deadline of its request, as a round shows its own.
    expect(toFaqAuditRun(run).deadline_at).toBe(new Date(DB_NOW.getTime() + 900_000).toISOString());
    // The request: of the kind `audit`, by who asked, about no item, with the deadline of a report.
    expect(stored(run.id)).toMatchObject({
      kind: "audit",
      state: "queued",
      requested_by_type: "user",
      requested_by_id: USER_ID,
      item_id: null,
      version_id: null,
      result_json: null,
      deadline_at: new Date(DB_NOW.getTime() + 900_000),
    });
    expect(report(run.id)).toMatchObject({
      published_count: 3,
      in_review_count: 1,
      in_review_left_out: 0,
      findings_new: null,
    });

    // One job, on the batch queue, tried once, the request id as its id.
    expect(h.add).not.toHaveBeenCalled();
    expect(jobs()).toHaveLength(1);
    const [name, request, options] = jobs()[0]!;
    expect(name).toBe("ai.audit");
    expect(options).toEqual({ ...KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS, jobId: run.id });
    expect(options["attempts"]).toBe(1);
    expect(knowledgeRequestSchema.safeParse(request).success).toBe(true);
    expect(request).toEqual({
      request_id: run.id,
      organization_id: ORG,
      kind: "ai.audit",
      payload: {
        locale: "en-GB",
        // Every item with a published version that is not archived, at that
        // version: the one with a change in review enters as it is published.
        published: [ref(A, VA), ref(B, VB), ref(F, VF)],
        // The item with nothing published whose version is in review, with its text.
        in_review: [
          {
            item_id: C,
            version_id: VC,
            question: `Pending question of 12? ${MARKER}`,
            answer: `Pending answer of 12. ${MARKER}`,
            keywords: ["hours"],
            category: "Hours",
            sensitive: false,
          },
        ],
      },
    });
    // Neither the draft never published nor the archived item is audited.
    expect(JSON.stringify(request)).not.toContain(D);
    expect(JSON.stringify(request)).not.toContain(E);
  });

  it("does it in one transaction under the organization's lock, and queues after the commit", async () => {
    seedBase();

    await requestAuditRun(ORG, callerOf("admin"));

    expect(h.events).toEqual([
      "begin",
      "lock-organization",
      // One report at a time, looked at before the limit of the day.
      "queued-request:audit",
      `count-requests:audit:${FAQ_AI_AUDIT_WINDOW_SECONDS}`,
      // One more than a request carries: enough to know there are too many.
      `list-published:${KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS + 1}`,
      `list-in-review:${KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS}`,
      "insert-request:audit",
      "insert-report",
      "commit",
    ]);
    expect(FAQ_AI_AUDIT_WINDOW_SECONDS).toBe(86_400);
    // Asking is recorded in no audit event: the rows are the record.
    expect(h.audits).toEqual([]);
  });

  it("stores and logs none of the organization's text", async () => {
    seedBase();

    const run = await requestAuditRun(ORG, callerOf("admin"));

    expect(JSON.stringify(jobs()[0]![1])).toContain(MARKER);
    expect(JSON.stringify(stored(run.id))).not.toContain(MARKER);
    expect(JSON.stringify(report(run.id))).not.toContain(MARKER);
    expect(JSON.stringify(run)).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("records who asked, whoever it is", async () => {
    seedBase();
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
      const run = await requestAuditRun(ORG, callerOf("admin", author));
      expect(run).toMatchObject({ requested_by_type: type, requested_by_id: by });
      expect(toFaqAuditRun(run).requested_by).toEqual({ type, id: by });
      // One at a time: the next one asks once this one ended.
      stored(run.id).state = "failed";
      stored(run.id).error_code = "llm_failed";
    }
  });

  it("gives a report the configured time to be answered", async () => {
    seedBase();
    h.env.FAQ_AI_AUDIT_TIMEOUT_SECONDS = 1800;
    const run = await requestAuditRun(ORG, callerOf("admin"));
    expect(stored(run.id).deadline_at).toEqual(new Date(DB_NOW.getTime() + 1_800_000));
    expect(run.deadline_at).toEqual(new Date(DB_NOW.getTime() + 1_800_000));
  });

  it("writes in the organization's language, or in the fallback without one", async () => {
    seedBase();
    h.organizations.set(ORG, null);
    await requestAuditRun(ORG, callerOf("admin"));
    expect((jobs()[0]![1].payload as { locale: string }).locale).toBe("pt-BR");
  });

  describe("the items in review", () => {
    it("are cut to what one request carries, the ones submitted last first, and the rest is counted", async () => {
      const total = KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS + 3;
      for (let n = 0; n < total; n += 1) {
        seedItem(id(1000 + n), {
          pending: {
            id: id(2000 + n),
            state: "in_review",
            // The higher the number, the later it was submitted.
            submittedAt: new Date(DB_NOW.getTime() - (total - n) * 60_000),
          },
        });
      }

      const run = await requestAuditRun(ORG, callerOf("admin"));

      expect(run).toMatchObject({
        published_count: 0,
        in_review_count: KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS,
        in_review_left_out: 3,
      });
      const payload = jobs()[0]![1].payload as { in_review: Array<{ item_id: string }> };
      expect(payload.in_review).toHaveLength(KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS);
      expect(payload.in_review[0]!.item_id).toBe(id(1000 + total - 1));
      // The three submitted first are the ones that did not fit.
      const sent = new Set(payload.in_review.map((entry) => entry.item_id));
      for (const n of [0, 1, 2]) expect(sent.has(id(1000 + n)), String(n)).toBe(false);
      expect(sent.has(id(1003))).toBe(true);
    });
  });

  describe("refuses", () => {
    it("a caller below admin, before anything is read", async () => {
      seedBase();
      for (const role of ["viewer", "operator"] as const) {
        const err = await rejection(requestAuditRun(ORG, callerOf(role)));
        expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
      }
      expect(h.events).toEqual([]);
      expect(h.requests.size).toBe(0);
    });

    it("with the requests that call a model turned off: 503, and nothing is read", async () => {
      seedBase();
      h.env.FAQ_AI_ENABLED = false;

      const err = await rejection(requestAuditRun(ORG, callerOf("admin")));

      expect(err).toMatchObject({ code: "FAQ_AI_DISABLED", httpStatus: 503 });
      expect(h.events).toEqual([]);
      expect(h.batchAdd).not.toHaveBeenCalled();
    });

    it("an organization that does not exist", async () => {
      const err = await rejection(requestAuditRun(UNKNOWN_ID, callerOf("admin")));
      expect(err).toMatchObject({ code: "NOT_FOUND" });
      expect(h.events).toEqual(["begin", "lock-organization", "rollback"]);
    });

    it("a second report while one is on its way: 409 audit_running, and no row", async () => {
      seedBase();
      const first = await requestAuditRun(ORG, callerOf("admin"));
      h.events.length = 0;

      const err = await rejection(requestAuditRun(ORG, callerOf("admin")));

      expect(err).toMatchObject({
        code: "FAQ_INVALID_STATE",
        httpStatus: 409,
        details: { action: "audit", reason: "audit_running" },
      });
      // Refused before the limit is even counted.
      expect(h.events).toEqual(["begin", "lock-organization", "queued-request:audit", "rollback"]);
      expect([...h.requests.keys()]).toEqual([first.id]);
      expect(h.batchAdd).toHaveBeenCalledTimes(1);
    });

    it("the report of another organization on its way holds nothing back", async () => {
      seedBase();
      seedItem(id(17), { organizationId: OTHER_ORG, published: id(117) });
      await requestAuditRun(OTHER_ORG, callerOf("admin"));

      const run = await requestAuditRun(ORG, callerOf("admin"));

      expect(run.organization_id).toBe(ORG);
      expect(h.requests.size).toBe(2);
    });

    it("past the limit of the day: 429 with the wait, in its own scope, and no row", async () => {
      seedBase();
      h.env.FAQ_AI_AUDIT_PER_DAY = 2;
      // Two reports in the last 24 hours, whatever became of them.
      seedReport({
        state: "failed",
        error_code: "not_queued",
        created_at: new Date(DB_NOW.getTime() - 23 * 3_600_000),
      });
      seedReport({
        state: "done",
        result_json: {},
        created_at: new Date(DB_NOW.getTime() - 3_600_000),
      });

      const err = await rejection(requestAuditRun(ORG, callerOf("admin")));

      expect(err).toMatchObject({
        code: "RATE_LIMITED",
        httpStatus: 429,
        // Until the oldest of them leaves the window: one hour.
        details: { retry_after_seconds: 3600, scope: "faq-ai-audit" },
      });
      expect(h.requests.size).toBe(2);
      expect(h.reports.size).toBe(2);
      expect(h.batchAdd).not.toHaveBeenCalled();
      // The items were not even read.
      expect(h.events.some((e) => e.startsWith("list-"))).toBe(false);

      // A day later the oldest one left the window.
      h.dbNow = new Date(DB_NOW.getTime() + 3_601_000);
      const run = await requestAuditRun(ORG, callerOf("admin"));
      expect(run.state).toBe("queued");
    });

    it("a report on its way is said before the limit", async () => {
      seedBase();
      h.env.FAQ_AI_AUDIT_PER_DAY = 1;
      seedReport();

      const err = await rejection(requestAuditRun(ORG, callerOf("admin")));

      expect(err.details).toEqual({ action: "audit", reason: "audit_running" });
    });

    it("fewer than two items to compare: 409 nothing_to_compare, and no row", async () => {
      // A draft and an archived item are not audited: with them only, nothing.
      seedItem(D, { pending: { id: VD, state: "draft" } });
      seedItem(E, { published: VE, archived: true });
      for (const more of [() => undefined, () => seedItem(A, { published: VA })]) {
        more();
        const err = await rejection(requestAuditRun(ORG, callerOf("admin")));
        expect(err).toMatchObject({
          code: "FAQ_INVALID_STATE",
          httpStatus: 409,
          details: { action: "audit", reason: "nothing_to_compare" },
        });
        expect(Object.keys(err.details!).sort()).toEqual(["action", "reason"]);
      }
      expect(h.requests.size).toBe(0);
      expect(h.reports.size).toBe(0);
      expect(h.batchAdd).not.toHaveBeenCalled();

      // One published and one in review are two.
      seedItem(C, { pending: { id: VC, state: "in_review" } });
      const run = await requestAuditRun(ORG, callerOf("admin"));
      expect(run).toMatchObject({ published_count: 1, in_review_count: 1 });
    });

    it("more published items than one request carries: 409 too_many_items with the limit, and no row", async () => {
      for (let n = 0; n <= KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS; n += 1) {
        seedItem(id(10_000 + n), { published: id(20_000 + n) });
      }

      const err = await rejection(requestAuditRun(ORG, callerOf("admin")));

      expect(err).toMatchObject({
        code: "FAQ_INVALID_STATE",
        httpStatus: 409,
        details: {
          action: "audit",
          reason: "too_many_items",
          limit: KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS,
        },
      });
      expect(h.requests.size).toBe(0);
      expect(h.batchAdd).not.toHaveBeenCalled();

      // At the limit, the report carries them all.
      h.items.delete(id(10_000));
      const run = await requestAuditRun(ORG, callerOf("admin"));
      expect(run.published_count).toBe(KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS);
    });

    it("a payload the contract refuses is a server fault, never queued", async () => {
      seedItem(A, { published: VA });
      // A question longer than the contract takes: no item can hold one, so nothing here cuts it.
      seedItem(C, {
        pending: { id: VC, state: "in_review", question: `${MARKER} ${"q".repeat(520)}` },
      });

      const err = await rejection(requestAuditRun(ORG, callerOf("admin")));

      expect(err.code).toBe("INTERNAL");
      // Named by its field: the message of an issue can quote the value.
      expect(err.message).toContain("payload.in_review.0.question");
      expect(err.message).not.toContain(MARKER);
      expect(h.requests.size).toBe(0);
      expect(h.reports.size).toBe(0);
      expect(h.batchAdd).not.toHaveBeenCalled();
    });

    it("when the job cannot be queued: the request is left failed, not_queued, and the answer is 502", async () => {
      seedBase();
      h.batchAdd.mockRejectedValue(
        Object.assign(new Error(`down ${MARKER}`), { code: "ECONNREFUSED" }),
      );

      const err = await rejection(requestAuditRun(ORG, callerOf("admin")));

      expect(err).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", httpStatus: 502 });
      const [requestId] = [...h.requests.keys()];
      expect(err.details).toEqual({ dependency: "knowledge_batch_queue", request_id: requestId });
      expect(stored(requestId!)).toMatchObject({
        state: "failed",
        error_code: "not_queued",
        finished_at: DB_NOW,
      });
      // The report stays, with what it was asked with: it is shown as failed.
      expect(report(requestId!)).toMatchObject({ published_count: 3, findings_new: null });
      expect(everythingLogged()).not.toContain(MARKER);
      // And it counts against the limit, whatever became of it.
      h.env.FAQ_AI_AUDIT_PER_DAY = 1;
      h.batchAdd.mockResolvedValue({ id: "job" });
      __resetIndexEnqueueForTests();
      expect((await rejection(requestAuditRun(ORG, callerOf("admin")))).code).toBe("RATE_LIMITED");
    });
  });

  it("is not read as a request: its id answers as one that does not exist", async () => {
    seedBase();
    const run = await requestAuditRun(ORG, callerOf("admin"));

    const err = await rejection(getAiRequest(ORG, run.id, callerOf("operator")));

    expect(err).toMatchObject({ code: "NOT_FOUND" });
  });
});

// ----- The result -----

describe("the result of a report", () => {
  /** A report on its way, asked the real way, with the organization of most cases. */
  async function asked(): Promise<string> {
    seedBase();
    const run = await requestAuditRun(ORG, callerOf("admin"));
    h.events.length = 0;
    h.log.mockReset();
    return run.id;
  }

  it("done: writes the findings that are new, with their items in the order they came, and their fix", async () => {
    const requestId = await asked();
    const rewrite = found({
      type: "contradiction",
      severity: "high",
      items: [ref(B, VB), ref(A, VA)],
      fix: { kind: "rewrite", item_id: A, question: FIX_QUESTION, answer: FIX_ANSWER },
    });
    const merge = found({
      type: "overlap",
      severity: "low",
      items: [ref(A, VA), ref(C, VC), ref(F, VF)],
      fix: {
        kind: "merge",
        keep_item_id: C,
        archive_item_ids: [A, F],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      },
    });
    const plain = found({ type: "ambiguity", severity: "medium", items: [ref(B, VB), ref(F, VF)] });

    expect(await applyAiResult(done(requestId, [rewrite, merge, plain]))).toBe("applied");

    expect(h.findings).toHaveLength(3);
    for (const finding of h.findings) {
      expect(finding.id).toMatch(UUID_V7);
      expect(finding).toMatchObject({
        organization_id: ORG,
        origin: "report",
        run_id: requestId,
        state: "open",
        explanation: EXPLANATION,
        state_changed_at: null,
        state_changed_by_type: null,
        state_changed_by_id: null,
        applied_version_id: null,
      });
    }
    expect(h.findings[0]).toMatchObject({
      type: "contradiction",
      severity: "high",
      item_ids: [B, A],
      version_ids: [VB, VA],
      // The pairs in a fixed order, whatever the order they came in.
      items_key: `${A}:${VA},${B}:${VB}`,
      // The item of a rewrite takes the text; nothing is archived.
      fix: {
        kind: "rewrite",
        item_id: A,
        archive_item_ids: [],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      },
    });
    expect(h.findings[1]).toMatchObject({
      type: "overlap",
      severity: "low",
      item_ids: [A, C, F],
      version_ids: [VA, VC, VF],
      // The item a merge keeps takes the text; the others are the ones to archive.
      fix: { kind: "merge", item_id: C, archive_item_ids: [A, F] },
    });
    expect(h.findings[2]).toMatchObject({ type: "ambiguity", severity: "medium", fix: null });
  });

  it("done: the report takes what the harness counted and what was done here; the request keeps counts only", async () => {
    const requestId = await asked();
    const counts = {
      audited: 7,
      skipped: 1,
      groups: 3,
      groups_left_out: 2,
      findings_left_out: 4,
      findings_new: 1,
      findings_known: 0,
      findings_stale: 0,
    };

    await applyAiResult(
      done(requestId, [found()], {
        audited: 7,
        skipped: 1,
        groups: 3,
        groups_left_out: 2,
        findings_left_out: 4,
      }),
    );

    expect(report(requestId)).toMatchObject(counts);
    expect(stored(requestId)).toMatchObject({
      state: "done",
      error_code: null,
      result_json: counts,
      input_tokens: USAGE.input_tokens,
      output_tokens: USAGE.output_tokens,
      cost_usd_micros: USAGE.cost_usd_micros,
      model: USAGE.model,
      finished_at: DB_NOW,
    });
    // Never an explanation nor a fix: those are on the rows of the findings.
    expect(JSON.stringify(stored(requestId))).not.toContain(MARKER);
    expect(JSON.stringify(report(requestId))).not.toContain(MARKER);
    expect(JSON.stringify(h.findings)).toContain(MARKER);
  });

  it("done: one audit event of the organization says findings were written, by the system, with counts only", async () => {
    const requestId = await asked();
    seedFinding({ type: "overlap" });

    await applyAiResult(
      done(requestId, [
        found(),
        found({ type: "overlap" }),
        found({ type: "ambiguity", items: [ref(A, V_OLD), ref(B, VB)] }),
      ]),
    );

    expect(h.audits).toEqual([
      {
        event: {
          organizationId: ORG,
          entityType: "faq_audit_run",
          entityId: requestId,
          action: "faq.audit_findings_reported",
          before: null,
          after: { findings_new: 1, findings_known: 1, findings_stale: 1 },
        },
        author: { kind: "system" },
      },
    ]);
    expect(JSON.stringify(h.audits)).not.toContain(MARKER);
  });

  it("done: says it in one log line, with ids and counts and no text", async () => {
    const requestId = await asked();

    await applyAiResult(done(requestId, [found(), found({ items: [ref(A, V_OLD), ref(B, VB)] })]));

    expect(h.log).toHaveBeenCalledTimes(1);
    expect(h.log.mock.calls[0]).toEqual([
      "info",
      {
        request_id: requestId,
        organization_id: ORG,
        kind: "ai.audit",
        state: "done",
        input_tokens: USAGE.input_tokens,
        output_tokens: USAGE.output_tokens,
        audited: 4,
        skipped: 0,
        groups: 2,
        groups_left_out: 0,
        findings_left_out: 0,
        findings_new: 1,
        findings_known: 0,
        findings_stale: 1,
        findings: 2,
      },
      "faq ai: a request ended",
    ]);
    expect(everythingLogged()).not.toContain(MARKER);
  });

  it("takes the organization's lock, then the rows of the items the findings name in the order of their ids, then writes", async () => {
    const requestId = await asked();

    await applyAiResult(
      done(requestId, [
        found({ items: [ref(F, VF), ref(B, VB)] }),
        found({ type: "overlap", items: [ref(C, VC), ref(A, VA)] }),
      ]),
    );

    expect(h.events).toEqual([
      "begin",
      // Before the request is closed: the result agrees with what the tables hold.
      "report-exists",
      "find-items:4",
      "close-request:done",
      // Then the organization's lock, and the items, in the order of their ids.
      "lock-organization",
      "lock-items:10,11,12,15",
      "known-findings:2",
      // One statement for all the findings.
      "insert-findings:2",
      "set-report-counts",
      "keep-counts",
      "audit:faq.audit_findings_reported",
      "commit",
    ]);
  });

  describe("a stale finding", () => {
    it("names a version that is no longer the item's audited one: counted, not written", async () => {
      const requestId = await asked();
      // While the report ran: A got another published version, B was archived,
      // and C went back to draft.
      h.items.get(A)!.published = { id: id(900), question: "Another text?" };
      h.items.get(B)!.archived = true;
      h.items.get(C)!.pending!.state = "draft";

      await applyAiResult(
        done(requestId, [
          found({ type: "contradiction", items: [ref(A, VA), ref(F, VF)] }),
          found({ type: "overlap", items: [ref(B, VB), ref(F, VF)] }),
          found({ type: "ambiguity", items: [ref(C, VC), ref(F, VF)] }),
        ]),
      );

      expect(h.findings).toEqual([]);
      expect(report(requestId)).toMatchObject({
        findings_new: 0,
        findings_known: 0,
        findings_stale: 3,
      });
      // Nothing was written: no audit event.
      expect(h.audits).toEqual([]);
      expect(stored(requestId).state).toBe("done");
    });

    it("a published item whose change in review was published as it is: the version in review is not what was read", async () => {
      const requestId = await asked();
      // F is audited at its published version, never at its change in review.
      await applyAiResult(done(requestId, [found({ items: [ref(F, VF_PENDING), ref(A, VA)] })]));
      expect(h.findings).toEqual([]);
      expect(report(requestId).findings_stale).toBe(1);
    });
  });

  describe("a known finding", () => {
    it("against an open one: not written again, counted", async () => {
      const requestId = await asked();
      const open = seedFinding();

      await applyAiResult(
        // The same problem, worded another way and with its items the other way round.
        done(requestId, [found({ severity: "low", items: [ref(B, VB), ref(A, VA)] })]),
      );

      expect(h.findings).toEqual([open]);
      expect(report(requestId)).toMatchObject({
        findings_new: 0,
        findings_known: 1,
        findings_stale: 0,
      });
      expect(h.audits).toEqual([]);
    });

    it("against an ignored one: a new report does not bring back what somebody ignored", async () => {
      const requestId = await asked();
      const ignored = seedFinding({
        state: "ignored",
        state_changed_at: DB_NOW,
        state_changed_by_type: "user",
        state_changed_by_id: USER_ID,
      });

      await applyAiResult(done(requestId, [found()]));

      expect(h.findings).toEqual([ignored]);
      expect(ignored.state).toBe("ignored");
      expect(report(requestId)).toMatchObject({ findings_new: 0, findings_known: 1 });
    });

    it("the same items under another type, or at another version, are another finding", async () => {
      const requestId = await asked();
      seedFinding({ state: "ignored" });
      seedFinding({ item_ids: [A, B], version_ids: [V_OLD, VB], state: "ignored" });

      await applyAiResult(done(requestId, [found({ type: "overlap" })]));

      expect(h.findings).toHaveLength(3);
      expect(report(requestId)).toMatchObject({ findings_new: 1, findings_known: 0 });
    });

    it("a finding that became outdated or was applied does not hold a new one back", async () => {
      const requestId = await asked();
      seedFinding({ state: "outdated" });
      seedFinding({ type: "overlap", state: "applied" });

      await applyAiResult(done(requestId, [found(), found({ type: "overlap" })]));

      expect(h.findings.filter((f) => f.state === "open")).toHaveLength(2);
      expect(report(requestId)).toMatchObject({ findings_new: 2, findings_known: 0 });
    });

    it("twice in one result: the second is known", async () => {
      const requestId = await asked();

      await applyAiResult(
        done(requestId, [
          found({ explanation: `First wording. ${MARKER}` }),
          found({ explanation: `Second wording. ${MARKER}`, items: [ref(B, VB), ref(A, VA)] }),
        ]),
      );

      expect(h.findings.map((f) => f.explanation)).toEqual([`First wording. ${MARKER}`]);
      expect(report(requestId)).toMatchObject({ findings_new: 1, findings_known: 1 });
    });

    it("one the statement left as it was is counted as known, not as new", async () => {
      const requestId = await asked();
      const open = seedFinding();
      // An open finding the look did not see: the unique index of the open
      // ones is what holds, and the statement leaves it as it is.
      h.lookMisses = true;

      expect(await applyAiResult(done(requestId, [found(), found({ type: "overlap" })]))).toBe(
        "applied",
      );

      expect(h.findings.filter((f) => f.type === "contradiction")).toEqual([open]);
      expect(report(requestId)).toMatchObject({ findings_new: 1, findings_known: 1 });
      // One was written: the event says so, with the one that was not as known.
      expect(h.audits[0]!.event.after).toEqual({
        findings_new: 1,
        findings_known: 1,
        findings_stale: 0,
      });
    });
  });

  it("with no finding: done with zeros, no lock of an item, no audit event", async () => {
    const requestId = await asked();

    expect(await applyAiResult(done(requestId, []))).toBe("applied");

    expect(h.findings).toEqual([]);
    expect(report(requestId)).toMatchObject({
      audited: 4,
      findings_new: 0,
      findings_known: 0,
      findings_stale: 0,
    });
    expect(h.audits).toEqual([]);
    expect(h.events).toEqual([
      "begin",
      "report-exists",
      "find-items:0",
      "close-request:done",
      "lock-organization",
      "known-findings:0",
      "insert-findings:0",
      "set-report-counts",
      "keep-counts",
      "commit",
    ]);
  });

  it("a finding that names an item of another organization: failed, internal, and nothing of the result is kept", async () => {
    const requestId = await asked();

    expect(
      await applyAiResult(
        done(requestId, [
          found(),
          found({ type: "overlap", items: [ref(A, VA), ref(FOREIGN, V_FOREIGN)] }),
        ]),
      ),
    ).toBe("applied");

    expect(stored(requestId)).toMatchObject({
      state: "failed",
      error_code: "internal",
      result_json: null,
    });
    expect(h.findings).toEqual([]);
    expect(report(requestId)).toMatchObject({ audited: null, findings_new: null });
    expect(h.audits).toEqual([]);
    // Said by a short code and a path, never a value.
    expect(h.log).toHaveBeenCalledTimes(1);
    const [level, fields, message] = h.log.mock.calls[0]! as [
      string,
      Record<string, unknown>,
      string,
    ];
    expect(level).toBe("warn");
    expect(fields).toMatchObject({
      request_id: requestId,
      state: "failed",
      error_code: "internal",
      issue: "unknown_item",
      field: "findings.1.items.1.item_id",
    });
    expect(message).toBe("faq ai: a done result outside the contract closed its request as failed");
    expect(everythingLogged()).not.toContain(MARKER);
    expect(everythingLogged()).not.toContain(FOREIGN);
    // No lock was taken for a result that is not applied.
    expect(h.events).not.toContain("lock-organization");
  });

  it("a request with no report: failed, internal", async () => {
    const requestId = await asked();
    h.reports.delete(requestId);

    await applyAiResult(done(requestId, [found()]));

    expect(stored(requestId)).toMatchObject({ state: "failed", error_code: "internal" });
    expect(h.findings).toEqual([]);
    expect((h.log.mock.calls[0]![1] as Record<string, unknown>)["issue"]).toBe("no_report");
  });

  describe("out of the contract", () => {
    const merge = {
      kind: "merge",
      keep_item_id: A,
      archive_item_ids: [B],
      question: FIX_QUESTION,
      answer: FIX_ANSWER,
    };
    const cases: Array<[string, (requestId: string) => KnowledgeResult]> = [
      ["a count that is missing", (r) => done(r, [found()], { audited: undefined })],
      ["a negative count", (r) => done(r, [found()], { skipped: -1 })],
      ["findings that are no list", (r) => done(r, [], { findings: "none" })],
      ["a finding of a type it does not have", (r) => done(r, [found({ type: "duplicate" })])],
      [
        "a finding of a severity it does not have",
        (r) => done(r, [found({ severity: "critical" })]),
      ],
      ["a finding about one item", (r) => done(r, [found({ items: [ref(A, VA)] })])],
      [
        "a finding that names an item twice",
        (r) => done(r, [found({ items: [ref(A, VA), ref(A, VB)] })]),
      ],
      ["a finding with no explanation", (r) => done(r, [found({ explanation: "" })])],
      ["a finding with no word of its fix", (r) => done(r, [found({ fix: undefined })])],
      [
        "an item of a finding with a key it does not have",
        (r) => done(r, [found({ items: [{ ...ref(A, VA), question: "x" }, ref(B, VB)] })]),
      ],
      [
        "a fix of a kind it does not have",
        (r) => done(r, [found({ fix: { kind: "delete", item_id: A } })]),
      ],
      [
        "a rewrite of an item the finding does not name",
        (r) =>
          done(r, [
            found({
              fix: { kind: "rewrite", item_id: C, question: FIX_QUESTION, answer: FIX_ANSWER },
            }),
          ]),
      ],
      [
        "a merge that archives the item it keeps",
        (r) => done(r, [found({ fix: { ...merge, archive_item_ids: [A] } })]),
      ],
      [
        "a merge that archives nothing",
        (r) => done(r, [found({ fix: { ...merge, archive_item_ids: [] } })]),
      ],
      [
        "a fix with no answer",
        (r) =>
          done(r, [
            found({ fix: { kind: "rewrite", item_id: A, question: FIX_QUESTION, answer: null } }),
          ]),
      ],
    ];

    for (const [name, build] of cases) {
      it(`${name}: failed, internal, and nothing is written`, async () => {
        const requestId = await asked();

        expect(await applyAiResult(build(requestId))).toBe("applied");

        expect(stored(requestId)).toMatchObject({
          state: "failed",
          error_code: "internal",
          result_json: null,
        });
        expect(h.findings).toEqual([]);
        expect(report(requestId).findings_new).toBeNull();
        expect(h.audits).toEqual([]);
        expect(everythingLogged()).not.toContain(MARKER);
      });
    }

    it("a key a later harness adds is ignored: in the result, in a finding and in its fix", async () => {
      const requestId = await asked();

      await applyAiResult(
        done(
          requestId,
          [
            found({
              confidence: 0.9,
              fix: {
                kind: "rewrite",
                item_id: A,
                question: FIX_QUESTION,
                answer: FIX_ANSWER,
                rationale: `Because. ${MARKER}`,
              },
            }),
          ],
          { model_notes: `Notes. ${MARKER}` },
        ),
      );

      expect(stored(requestId).state).toBe("done");
      expect(h.findings).toHaveLength(1);
      expect(JSON.stringify(h.findings)).not.toContain("Because.");
      expect(JSON.stringify(stored(requestId))).not.toContain(MARKER);
    });

    it("readAiResult reads a result of the kind as applyAiResult does", () => {
      const result = done(id(1), [found({ later: true })], { later: 1 });
      if (result.status !== "done") throw new Error("expected a done result");
      const read = readAiResult("audit", result.result);
      expect(read).toMatchObject({
        ok: true,
        value: { audited: 4, findings: [{ type: "contradiction" }] },
      });
      expect(readAiResult("audit", { ...result.result, groups: "two" })).toEqual({
        ok: false,
        issue: "invalid_type",
        field: "groups",
      });
    });
  });

  it("failed: the report shows the code, and nothing of it is written", async () => {
    const requestId = await asked();

    expect(await applyAiResult(failed(requestId, "llm_invalid_output"))).toBe("applied");

    expect(stored(requestId)).toMatchObject({
      state: "failed",
      error_code: "llm_invalid_output",
      result_json: null,
    });
    expect(report(requestId)).toMatchObject({ audited: null, findings_new: null });
    expect(h.findings).toEqual([]);
    // No lock, no look at the items: a failed report leaves nothing but its request's state.
    expect(h.events).toEqual(["begin", "close-request:failed", "commit"]);
    const [shown] = (await listAuditRuns(ORG, 1, 20, callerOf("operator"))).rows;
    expect(toFaqAuditRun(shown!)).toMatchObject({
      state: "failed",
      error_code: "llm_invalid_output",
    });
  });

  it("repeated, late, unknown or of another organization: concluded without effect, and nothing is applied twice", async () => {
    const requestId = await asked();
    const result = done(requestId, [found()]);

    expect(await applyAiResult({ ...result, request_id: UNKNOWN_ID })).toBe("unknown");
    expect(await applyAiResult({ ...result, organization_id: OTHER_ORG })).toBe("unknown");
    expect(h.findings).toEqual([]);
    expect(stored(requestId).state).toBe("queued");

    expect(await applyAiResult(result)).toBe("applied");
    expect(h.findings).toHaveLength(1);
    const after = structuredClone({ request: stored(requestId), report: report(requestId) });

    // The same result again, and another one for the same request.
    expect(await applyAiResult(result)).toBe("already_closed");
    expect(
      await applyAiResult(
        done(requestId, [found({ type: "overlap" }), found({ type: "ambiguity" })]),
      ),
    ).toBe("already_closed");
    expect(await applyAiResult(failed(requestId, "internal"))).toBe("already_closed");

    expect(h.findings).toHaveLength(1);
    expect({ request: stored(requestId), report: report(requestId) }).toEqual(after);
    expect(h.audits).toHaveLength(1);
  });

  it("the deadline closes a report as failed, timeout; a result that comes after changes nothing", async () => {
    const requestId = await asked();

    expect(await closeOverdueAiRequests(new Date(DB_NOW.getTime() + 899_000))).toBe(0);
    expect(await closeOverdueAiRequests(new Date(DB_NOW.getTime() + 901_000))).toBe(1);

    expect(stored(requestId)).toMatchObject({ state: "failed", error_code: "timeout" });
    // The kind is logged by its name on the queue.
    expect(h.log.mock.calls[0]![1]).toMatchObject({
      request_id: requestId,
      kind: "ai.audit",
      error_code: "timeout",
    });
    expect(await applyAiResult(done(requestId, [found()]))).toBe("already_closed");
    expect(h.findings).toEqual([]);
    expect(report(requestId).findings_new).toBeNull();
    // The organization is free to ask again.
    const next = await requestAuditRun(ORG, callerOf("admin"));
    expect(next.state).toBe("queued");
  });

  it("an unexpected failure while it is applied undoes everything: the request stays queued for the result to be tried again", async () => {
    const requestId = await asked();
    const result = done(requestId, [found()]);

    for (const name of ["insertFaqAuditFindings", "setFaqAuditRunCounts", "keepFaqAuditCounts"]) {
      h.failing = name;
      await expect(applyAiResult(result)).rejects.toThrow("the database is not there");
      expect(stored(requestId).state, name).toBe("queued");
      expect(h.findings, name).toEqual([]);
      expect(report(requestId).findings_new, name).toBeNull();
      expect(h.audits, name).toEqual([]);
    }

    expect(await applyAiResult(result)).toBe("applied");
    expect(h.findings).toHaveLength(1);
  });
});

// ----- Ignoring a finding -----

describe("ignoreAuditFinding", () => {
  it("sets an open finding aside, with who and when, and answers it with its items", async () => {
    seedBase();
    const open = seedFinding({ item_ids: [A, C], version_ids: [VA, VC] });

    const view = await ignoreAuditFinding(ORG, open.id, callerOf("admin"));

    expect(open).toMatchObject({
      state: "ignored",
      state_changed_at: DB_NOW,
      state_changed_by_type: "user",
      state_changed_by_id: USER_ID,
    });
    expect(toFaqAuditFinding(view)).toMatchObject({
      id: open.id,
      state: "ignored",
      state_changed_at: DB_NOW.toISOString(),
      state_changed_by: { type: "user", id: USER_ID },
      items: [
        {
          item_id: A,
          version_id: VA,
          question: `Published question of 10? ${MARKER}`,
          status: "published",
        },
        {
          item_id: C,
          version_id: VC,
          question: `Pending question of 12? ${MARKER}`,
          status: "in_review",
        },
      ],
    });
    // The finding's row is locked first; everything in one transaction.
    expect(h.events).toEqual([
      "begin",
      "lock-finding",
      "ignore-finding",
      "audit:faq.audit_finding_ignored",
      "commit",
    ]);
  });

  it("records the change in the audit trail, about the finding, with before and after", async () => {
    seedBase();
    const open = seedFinding();

    await ignoreAuditFinding(ORG, open.id, callerOf("admin"));

    expect(h.audits).toEqual([
      {
        event: {
          organizationId: ORG,
          entityType: "faq_audit_finding",
          entityId: open.id,
          action: "faq.audit_finding_ignored",
          reason: null,
          before: { state: "open" },
          after: { state: "ignored" },
        },
        author: USER,
      },
    ]);
  });

  it("a staff member is recorded with the reason given", async () => {
    seedBase();
    const open = seedFinding();
    const staff: AuditAuthor = { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" };

    await ignoreAuditFinding(ORG, open.id, callerOf("admin", staff, "  Agreed with the clinic.  "));

    expect(open).toMatchObject({ state_changed_by_type: "staff", state_changed_by_id: STAFF_ID });
    expect(h.audits[0]).toMatchObject({
      event: { reason: "Agreed with the clinic.", action: "faq.audit_finding_ignored" },
      author: staff,
    });
  });

  it("refuses a caller below admin, before anything is read", async () => {
    seedBase();
    const open = seedFinding();

    const err = await rejection(ignoreAuditFinding(ORG, open.id, callerOf("operator")));

    expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    expect(h.events).toEqual([]);
    expect(open.state).toBe("open");
  });

  it("a finding of another organization and one that does not exist get the same 404", async () => {
    seedBase();
    const foreign = seedFinding({ organization_id: OTHER_ORG });

    const other = await rejection(ignoreAuditFinding(ORG, foreign.id, callerOf("admin")));
    const missing = await rejection(ignoreAuditFinding(ORG, UNKNOWN_ID, callerOf("admin")));

    for (const err of [other, missing]) {
      expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
      expect(err.details).toMatchObject({ resource: "FAQ audit finding" });
    }
    expect(other.message.replace(foreign.id, "")).toBe(missing.message.replace(UNKNOWN_ID, ""));
    expect(foreign.state).toBe("open");
    expect(h.audits).toEqual([]);
  });

  for (const state of ["ignored", "applied", "outdated"] as const) {
    it(`a finding that is ${state}: 409 finding_not_open, naming its state, and nothing changes`, async () => {
      seedBase();
      const closed = seedFinding({
        state,
        state_changed_at: new Date(DB_NOW.getTime() - 1000),
        state_changed_by_type: "system",
      });
      const before = structuredClone(closed);

      const err = await rejection(ignoreAuditFinding(ORG, closed.id, callerOf("admin")));

      expect(err).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
      expect(err.details).toEqual({ action: "ignore", reason: "finding_not_open", state });
      expect(closed).toEqual(before);
      expect(h.audits).toEqual([]);
      expect(h.events).toEqual(["begin", "lock-finding", "rollback"]);
    });
  }

  it("a second person ignoring the same finding gets the 409, and one event is recorded", async () => {
    // Served one after the other, as the lock of the finding's row serves two
    // people who ignore at once (against a real database in the integration test).
    seedBase();
    const open = seedFinding();

    await ignoreAuditFinding(ORG, open.id, callerOf("admin"));
    const refused = await rejection(
      ignoreAuditFinding(ORG, open.id, callerOf("admin", { kind: "user", userId: id(6) })),
    );

    expect(refused.details).toEqual({
      action: "ignore",
      reason: "finding_not_open",
      state: "ignored",
    });
    // Who ignored it first is who is recorded.
    expect(open.state_changed_by_id).toBe(USER_ID);
    expect(h.audits).toHaveLength(1);
  });

  it("an ignored finding is not brought back by the next report", async () => {
    seedBase();
    const first = await requestAuditRun(ORG, callerOf("admin"));
    await applyAiResult(done(first.id, [found()]));
    const [written] = h.findings;
    await ignoreAuditFinding(ORG, written!.id, callerOf("admin"));

    const second = await requestAuditRun(ORG, callerOf("admin"));
    await applyAiResult(done(second.id, [found({ items: [ref(B, VB), ref(A, VA)] })]));

    expect(h.findings).toHaveLength(1);
    expect(h.findings[0]!.state).toBe("ignored");
    expect(report(second.id)).toMatchObject({ findings_new: 0, findings_known: 1 });
  });
});

// ----- Reads -----

describe("the reads", () => {
  it("listAuditRuns: the organization's reports, the newest first, by page", async () => {
    const old = seedReport({
      state: "done",
      result_json: {},
      created_at: new Date(DB_NOW.getTime() - 7_200_000),
      finished_at: new Date(DB_NOW.getTime() - 7_000_000),
    });
    const middle = seedReport({
      state: "failed",
      error_code: "timeout",
      created_at: new Date(DB_NOW.getTime() - 3_600_000),
    });
    const latest = seedReport();
    seedReport({ id: id(7999), organization_id: OTHER_ORG });

    const first = await listAuditRuns(ORG, 1, 2, callerOf("operator"));
    expect(first.total).toBe(3);
    expect(first.rows.map((row) => row.id)).toEqual([latest.id, middle.id]);
    const second = await listAuditRuns(ORG, 2, 2, callerOf("operator"));
    expect(second.rows.map((row) => row.id)).toEqual([old.id]);
    expect(h.events).toEqual(["list-reports:2:0", "list-reports:2:2"]);

    expect(toFaqAuditRun(first.rows[1]!)).toMatchObject({
      id: middle.id,
      state: "failed",
      error_code: "timeout",
      requested_by: { type: "user", id: USER_ID },
    });
    // The handle of the database is the one the read was given.
    expect(getDb()).toBeDefined();
  });

  it("listAuditRuns: refuses a caller below operator, a page out of range and an id that is no UUID", async () => {
    expect(await rejection(listAuditRuns(ORG, 1, 20, callerOf("viewer")))).toMatchObject({
      code: "FORBIDDEN",
      details: { required_role: "operator" },
    });
    for (const [page, perPage, field] of [
      [0, 20, "page"],
      [1.5, 20, "page"],
      [1, 0, "per_page"],
      [1, 101, "per_page"],
    ] as const) {
      expect(
        await rejection(listAuditRuns(ORG, page, perPage, callerOf("operator"))),
      ).toMatchObject({ code: "INVALID_INPUT", details: { field } });
    }
    expect(await rejection(listAuditRuns("abc", 1, 20, callerOf("operator")))).toMatchObject({
      code: "NOT_FOUND",
    });
    expect(h.events).toEqual([]);
  });

  it("listAuditFindings: the most severe first, then the newest, with the filters given", async () => {
    seedBase();
    const low = seedFinding({ severity: "low", type: "overlap" });
    const highOld = seedFinding({ severity: "high" });
    const medium = seedFinding({
      severity: "medium",
      type: "ambiguity",
      item_ids: [C, F],
      version_ids: [VC, VF],
    });
    const highNew = seedFinding({ severity: "high", type: "overlap", state: "ignored" });
    seedFinding({ organization_id: OTHER_ORG });

    const all = await listAuditFindings(ORG, {}, 1, 20, callerOf("operator"));
    expect(all.total).toBe(4);
    expect(all.rows.map((row) => row.id)).toEqual([highNew.id, highOld.id, medium.id, low.id]);

    const byState = await listAuditFindings(ORG, { state: "open" }, 1, 20, callerOf("operator"));
    expect(byState.rows.map((row) => row.id)).toEqual([highOld.id, medium.id, low.id]);
    const byItem = await listAuditFindings(ORG, { item_id: C }, 1, 20, callerOf("operator"));
    expect(byItem.rows.map((row) => row.id)).toEqual([medium.id]);
    const combined = await listAuditFindings(
      ORG,
      { type: "overlap", severity: "high", origin: "report" },
      1,
      20,
      callerOf("operator"),
    );
    expect(combined.rows.map((row) => row.id)).toEqual([highNew.id]);
    const paged = await listAuditFindings(ORG, {}, 2, 3, callerOf("operator"));
    expect(paged.rows.map((row) => row.id)).toEqual([low.id]);
    expect(paged.total).toBe(4);
  });

  it("listAuditFindings: a finding shows the question of each version and the status of each item now", async () => {
    seedBase();
    seedFinding({
      item_ids: [A, C, F],
      version_ids: [VA, VC, VF],
      fix: {
        kind: "merge",
        item_id: A,
        archive_item_ids: [C, F],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      },
    });
    // Since the finding was written, A was archived.
    h.items.get(A)!.archived = true;

    const { rows } = await listAuditFindings(ORG, {}, 1, 20, callerOf("operator"));

    expect(toFaqAuditFinding(rows[0]!)).toEqual({
      id: rows[0]!.id,
      origin: "report",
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
          status: "archived",
        },
        {
          item_id: C,
          version_id: VC,
          question: `Pending question of 12? ${MARKER}`,
          status: "in_review",
        },
        {
          item_id: F,
          version_id: VF,
          question: `Published question of 15? ${MARKER}`,
          status: "published",
        },
      ],
      fix: {
        kind: "merge",
        item_id: A,
        archive_item_ids: [C, F],
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
      },
      created_at: rows[0]!.created_at.toISOString(),
      state_changed_at: null,
      state_changed_by: null,
      applied_version_id: null,
    });
  });

  it("listAuditFindings: refuses a caller below operator and a filter that does not parse", async () => {
    expect(await rejection(listAuditFindings(ORG, {}, 1, 20, callerOf("viewer")))).toMatchObject({
      code: "FORBIDDEN",
    });
    for (const filters of [
      { state: "closed" },
      { type: "duplicate" },
      { severity: "critical" },
      { origin: "import" },
      { item_id: "abc" },
    ]) {
      expect(
        await rejection(listAuditFindings(ORG, filters as never, 1, 20, callerOf("operator"))),
        JSON.stringify(filters),
      ).toMatchObject({ code: "INVALID_INPUT", details: { field: Object.keys(filters)[0] } });
    }
    expect(await rejection(listAuditFindings(ORG, {}, 0, 20, callerOf("operator")))).toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(h.events).toEqual([]);
  });

  it("summarizeAudit: the open findings, the open contradictions, the last report done and the one on its way", async () => {
    seedBase();
    expect(await summarizeAudit(getDb(), ORG)).toEqual({
      open_findings: 0,
      open_contradictions: 0,
      last_run: null,
      queued_run_id: null,
    });

    const first = await requestAuditRun(ORG, callerOf("admin"));
    expect(await summarizeAudit(getDb(), ORG)).toMatchObject({
      last_run: null,
      queued_run_id: first.id,
    });

    await applyAiResult(
      done(first.id, [found(), found({ type: "overlap" }), found({ type: "ambiguity" })]),
    );
    const summary = await summarizeAudit(getDb(), ORG);
    expect(summary).toMatchObject({
      open_findings: 3,
      open_contradictions: 1,
      queued_run_id: null,
    });
    expect(toFaqAuditRun(summary.last_run!)).toMatchObject({
      id: first.id,
      state: "done",
      findings_new: 3,
    });

    // Ignoring the contradiction takes it out of both counts.
    const contradiction = h.findings.find((f) => f.type === "contradiction")!;
    await ignoreAuditFinding(ORG, contradiction.id, callerOf("admin"));
    expect(await summarizeAudit(getDb(), ORG)).toMatchObject({
      open_findings: 2,
      open_contradictions: 0,
    });
    // And is each organization's own.
    expect(await summarizeAudit(getDb(), OTHER_ORG)).toMatchObject({
      open_findings: 0,
      last_run: null,
    });
  });
});
