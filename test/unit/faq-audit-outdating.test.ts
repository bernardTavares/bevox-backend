/**
 * Unit — what makes a finding of the auditor outdated: every transition of
 * an item (src/modules/faq/service.ts), which hands the item as the action
 * left it to `outdateItemFindings` (src/modules/faq/audit-runs.ts).
 *
 *  - an action that changes the item's audited version outdates the open
 *    findings that name the version it had: the publication of another
 *    version, an archiving, a discarded change that archives the item, and a
 *    return to draft of an item with nothing published;
 *  - an action that leaves the audited version as it is outdates nothing: a
 *    version in review published as it is, a submit, a return to draft or a
 *    discarded change of a published item, an unarchiving;
 *  - a return to draft also outdates the ignored findings that name the
 *    version that left review, and nothing else outdates an ignored one;
 *  - only the findings of that item and of that organization, by the system;
 *  - the item answered counts the findings that are still open;
 *  - a save looks at none.
 *
 * And what the summary of the FAQ says of the auditor: the service puts what
 * the auditor's tables say next to the counts of the items and the
 * evaluation's.
 *
 * The item lives in a small store in memory that the stand-ins of the
 * repository change as the statements would, so that the item read after
 * the writes is the item as the action left it. The findings live in another,
 * and the stand-in of the one statement that outdates them does what the
 * statement says: the statement itself is checked in
 * test/unit/faq-audit-repository.test.ts, and all of it against a real
 * Postgres in test/integration/faq-audit-runs.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FaqAuditSummaryRow } from "@/modules/faq/audit.repository.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type {
  FaqItemRow,
  FaqItemView,
  FaqSummaryCounts,
  FaqVersionView,
} from "@/modules/faq/repository.js";

interface StoredFinding {
  id: string;
  organization_id: string;
  state: "open" | "ignored" | "applied" | "outdated";
  item_ids: string[];
  version_ids: string[];
  state_changed_by_type: string | null;
  state_changed_at: Date | null;
}

const h = vi.hoisted(() => ({
  item: null as FaqItemRow | null,
  versions: [] as FaqVersionView[],
  findings: [] as StoredFinding[],
  /** What happened, in order. */
  events: [] as string[],
  /** What the statement that outdates findings was called with. */
  outdateArgs: [] as unknown[],
  now: new Date("2026-04-02T10:00:00.000Z"),
  /** What the two reads of the summary answer, and what they were asked. */
  counts: null as FaqSummaryCounts | null,
  audit: null as FaqAuditSummaryRow | null,
  summaryAsked: [] as string[],
}));

vi.mock("@/config/env.js", () => ({ env: () => ({ FAQ_MAX_ITEMS_PER_ORGANIZATION: 2000 }) }));
vi.mock("@/db/client.js", () => {
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      h.events.push("begin");
      const result = await run(handle);
      h.events.push("commit");
      return result;
    },
  };
  return { getDb: () => handle };
});
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_tx: unknown, event: { action: string }) => {
    h.events.push(`audit:${event.action}`);
  },
}));
vi.mock("@/modules/faq/index-sync.js", () => ({
  markIndexPending: async () => null,
  enqueueIndexRequest: async () => undefined,
}));
vi.mock("@/modules/faq/evaluation-questions.js", () => ({
  addUsageQuestion: async () => true,
  summarizeEvaluation: async (_db: unknown, organizationId: string) => {
    h.summaryAsked.push(`evaluation:${organizationId}`);
    return { active_questions: 0 };
  },
}));
vi.mock("@/modules/faq/evaluation.repository.js", () => ({
  bumpFaqContentVersion: async () => 1,
}));
vi.mock("@/modules/faq/evaluation-review.js", () => ({
  confirmPublication: async () => null,
  planRoundPromotion: async () => null,
  promoteRound: async () => true,
  reviewSubmitted: async (_organizationId: string, view: unknown) => view,
}));
vi.mock("@/modules/faq/repository.js", () => {
  const versionOf = (id: string) => {
    const version = h.versions.find((v) => v.id === id);
    if (!version) throw new Error(`no version ${id}`);
    return version;
  };
  const itemOf = () => {
    if (!h.item) throw new Error("no item");
    return h.item;
  };
  return {
    isFaqId: () => true,
    lockFaqOrganization: async () => true,
    countActiveFaqItems: async () => 1,
    summarizeFaq: async (_db: unknown, organizationId: string) => {
      h.summaryAsked.push(`items:${organizationId}`);
      return h.counts;
    },
    readFaqItem: async (
      _db: unknown,
      organizationId: string,
      itemId: string,
    ): Promise<FaqItemView | null> => {
      const item = h.item;
      if (!item || item.id !== itemId || item.organization_id !== organizationId) return null;
      h.events.push("read-item");
      const latest = h.versions.reduce((a, b) => (b.number > a.number ? b : a));
      return {
        item: { ...item },
        published: h.versions.find((v) => v.state === "published") ?? null,
        pending: h.versions.find((v) => v.state === "draft" || v.state === "in_review") ?? null,
        latest,
        evaluation: { measured: 0, passed: 0 },
        // As the statement counts them: the open findings that name the item.
        open_findings: h.findings.filter(
          (f) =>
            f.organization_id === organizationId &&
            f.state === "open" &&
            f.item_ids.includes(itemId),
        ).length,
      };
    },
    maxFaqVersionNumber: async () => Math.max(0, ...h.versions.map((v) => v.number)),
    lastPublishedFaqVersion: async () =>
      [...h.versions]
        .filter((v) => v.published_at !== null)
        .sort((a, b) => b.number - a.number)[0] ?? null,
    setFaqVersionState: async (
      _db: unknown,
      _organizationId: string,
      versionId: string,
      to: FaqVersionView["state"],
    ) => {
      h.events.push(`version:${to}`);
      const version = versionOf(versionId);
      version.state = to;
      if (to === "published") version.published_at = h.now;
    },
    insertFaqVersion: async (_db: unknown, v: { id: string; number: number; state: "draft" }) => {
      h.events.push("insert-version");
      h.versions.push(version(v.id, v.number, v.state));
    },
    archiveFaqItemRow: async () => {
      h.events.push("archive-item");
      itemOf().archived_at = h.now;
    },
    unarchiveFaqItemRow: async () => {
      h.events.push("unarchive-item");
      itemOf().archived_at = null;
    },
    touchFaqItem: async () => {
      h.events.push("touch");
      itemOf().revision += 1;
    },
    updateFaqDraftVersion: async () => true,
  };
});
vi.mock("@/modules/faq/audit.repository.js", () => ({
  // What the one statement does: the open findings that name the item with
  // a version that is not its audited one, and the ignored ones that name the
  // version that left review.
  outdateFaqAuditFindings: async (
    _db: unknown,
    v: {
      organizationId: string;
      itemId: string;
      auditedVersionId: string | null;
      leftReviewVersionId: string | null;
    },
  ) => {
    h.events.push("outdate-findings");
    h.outdateArgs.push({ ...v });
    let outdated = 0;
    for (const finding of h.findings) {
      const at = finding.item_ids.indexOf(v.itemId);
      if (finding.organization_id !== v.organizationId || at === -1) continue;
      const named = finding.version_ids[at];
      const open = finding.state === "open" && named !== v.auditedVersionId;
      const ignored =
        v.leftReviewVersionId !== null &&
        finding.state === "ignored" &&
        named === v.leftReviewVersionId;
      if (!open && !ignored) continue;
      finding.state = "outdated";
      finding.state_changed_by_type = "system";
      finding.state_changed_at = h.now;
      outdated += 1;
    }
    return outdated;
  },
  summarizeFaqAudit: async (_db: unknown, organizationId: string) => {
    h.summaryAsked.push(`audit:${organizationId}`);
    return h.audit;
  },
}));

import { toFaqSummary } from "@/modules/faq/schemas.js";
import { saveItem, summarize, transitionItem } from "@/modules/faq/service.js";

const ORG = "01890a5d-ac96-774b-bcce-b3020a1a0000";
const OTHER_ORG = "01890a5d-ac96-774b-bcce-b3020a1a0999";
const ITEM = "01890a5d-ac96-774b-bcce-b3020a1a0001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b3020a1a0002";
const THIRD_ITEM = "01890a5d-ac96-774b-bcce-b3020a1a0003";
const V1 = "01890a5d-ac96-774b-bcce-b3020a1a0011";
const V2 = "01890a5d-ac96-774b-bcce-b3020a1a0012";
const OTHER_VERSION = "01890a5d-ac96-774b-bcce-b3020a1a0021";
const THIRD_VERSION = "01890a5d-ac96-774b-bcce-b3020a1a0031";
const AT = new Date("2026-04-01T09:00:00.000Z");

const ADMIN: FaqCaller = {
  author: { kind: "user", userId: null },
  atLeast: () => true,
  reason: null,
};

function version(id: string, number: number, state: FaqVersionView["state"]): FaqVersionView {
  return {
    id,
    item_id: ITEM,
    organization_id: ORG,
    number,
    state,
    question: "What are your opening hours?",
    question_key: "what are your opening hours?",
    answer: "We open at nine.",
    category: null,
    keywords: [],
    sensitive: false,
    created_by_type: "user",
    created_by_id: null,
    created_at: AT,
    updated_at: AT,
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: state === "published" || state === "superseded" ? AT : null,
    published_by_type: null,
    published_by_id: null,
    validation_state: null,
    validation_json: null,
    validated_at: null,
    validation_request_id: null,
    evaluation_skip: null,
    evaluation_run: null,
    audit_finding_id: null,
    merge_archive_item_ids: null,
    merge_archive: [],
  };
}

/** The item of the store: its versions by state, archived or not. */
function seedItem(opts: {
  published?: boolean;
  pending?: "draft" | "in_review";
  archived?: boolean;
}): void {
  h.item = {
    id: ITEM,
    organization_id: ORG,
    source: "form",
    archived_at: opts.archived ? AT : null,
    archived_by_type: null,
    archived_by_id: null,
    revision: 3,
    created_by_type: "user",
    created_by_id: null,
    created_at: AT,
    updated_at: AT,
    index_state: "not_indexed",
    index_request_id: null,
    index_requested_at: null,
    index_attempts: 0,
    index_error: null,
    indexed_version_id: null,
    indexed_at: null,
    asked_count: 0,
    last_asked_at: null,
  };
  h.versions = [];
  // An archived item keeps the version it had published, superseded.
  if (opts.archived) h.versions.push(version(V1, 1, "superseded"));
  if (opts.published) h.versions.push(version(V1, 1, "published"));
  if (opts.pending) h.versions.push(version(V2, opts.published ? 2 : 1, opts.pending));
}

let seeded = 0;

/** A finding between the item, at the version given, and another item. */
function seedFinding(versionId: string, over: Partial<StoredFinding> = {}): StoredFinding {
  seeded += 1;
  const finding: StoredFinding = {
    id: `01890a5d-ac96-774b-bcce-b3020a1a1${String(seeded).padStart(3, "0")}`,
    organization_id: ORG,
    state: "open",
    // The item is not always the first one a finding names.
    item_ids: seeded % 2 === 0 ? [ITEM, OTHER_ITEM] : [OTHER_ITEM, ITEM],
    version_ids: seeded % 2 === 0 ? [versionId, OTHER_VERSION] : [OTHER_VERSION, versionId],
    state_changed_by_type: null,
    state_changed_at: null,
    ...over,
  };
  h.findings.push(finding);
  return finding;
}

beforeEach(() => {
  h.item = null;
  h.versions = [];
  h.findings = [];
  h.events.length = 0;
  h.outdateArgs.length = 0;
  h.counts = null;
  h.audit = null;
  h.summaryAsked.length = 0;
  seeded = 0;
});

describe("an action that changes the audited version of an item", () => {
  it("the publication of a change: the open findings about the version that was published are outdated", async () => {
    seedItem({ published: true, pending: "in_review" });
    const about = seedFinding(V1);
    const second = seedFinding(V1);

    const view = await transitionItem(ORG, ITEM, "publish", 3, ADMIN);

    expect(view.published?.id).toBe(V2);
    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: V2, leftReviewVersionId: null },
    ]);
    for (const finding of [about, second]) {
      expect(finding).toMatchObject({
        state: "outdated",
        state_changed_by_type: "system",
        state_changed_at: h.now,
      });
    }
    // The item answered counts what is still open: nothing.
    expect(view.open_findings).toBe(0);
  });

  it("an archiving: every open finding that names the item is outdated", async () => {
    seedItem({ published: true });
    const about = seedFinding(V1);

    const view = await transitionItem(ORG, ITEM, "archive", 3, ADMIN);

    expect(view.item.archived_at).not.toBeNull();
    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: null, leftReviewVersionId: null },
    ]);
    expect(about.state).toBe("outdated");
    expect(view.open_findings).toBe(0);
  });

  it("an archiving of an item in review that was never published: the same", async () => {
    seedItem({ pending: "in_review" });
    const about = seedFinding(V2);

    await transitionItem(ORG, ITEM, "archive", 3, ADMIN);

    expect(about.state).toBe("outdated");
  });

  it("a discarded change that archives the item: its open findings are outdated", async () => {
    seedItem({ pending: "in_review" });
    const about = seedFinding(V2);

    const view = await transitionItem(ORG, ITEM, "discard_change", 3, ADMIN);

    expect(view.item.archived_at).not.toBeNull();
    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: null, leftReviewVersionId: null },
    ]);
    expect(about.state).toBe("outdated");
  });

  it("a return to draft of an item with nothing published: it is not audited any more", async () => {
    seedItem({ pending: "in_review" });
    const about = seedFinding(V2);

    const view = await transitionItem(ORG, ITEM, "return_to_draft", 3, ADMIN);

    expect(view.pending?.state).toBe("draft");
    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: null, leftReviewVersionId: V2 },
    ]);
    expect(about).toMatchObject({ state: "outdated", state_changed_by_type: "system" });
    expect(view.open_findings).toBe(0);
  });
});

describe("an action that leaves the audited version as it is", () => {
  it("a version in review published as it is keeps its id and its text: its findings stay", async () => {
    seedItem({ pending: "in_review" });
    const about = seedFinding(V2);

    const view = await transitionItem(ORG, ITEM, "publish", 3, ADMIN);

    expect(view.published?.id).toBe(V2);
    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: V2, leftReviewVersionId: null },
    ]);
    expect(about).toMatchObject({ state: "open", state_changed_by_type: null });
    expect(view.open_findings).toBe(1);
  });

  const cases = [
    ["submit", { published: true, pending: "draft" }, V1],
    ["return_to_draft", { published: true, pending: "in_review" }, V1],
    ["discard_change", { published: true, pending: "draft" }, V1],
    ["discard_change", { published: true, pending: "in_review" }, V1],
  ] as const;

  for (const [action, state, audited] of cases) {
    it(`${action} of ${JSON.stringify(state)}: the published version is still what a report reads`, async () => {
      seedItem(state);
      const about = seedFinding(V1);

      const view = await transitionItem(ORG, ITEM, action, 3, ADMIN);

      expect(h.outdateArgs).toHaveLength(1);
      expect(h.outdateArgs[0]).toMatchObject({ auditedVersionId: audited });
      expect(about.state).toBe("open");
      expect(view.open_findings).toBe(1);
      // Nothing was outdated: the item was read once before the writes and once after.
      expect(h.events.filter((e) => e === "read-item")).toHaveLength(2);
    });
  }

  it("a submit of an item never published: its version in review becomes what a report reads", async () => {
    seedItem({ pending: "draft" });

    await transitionItem(ORG, ITEM, "submit", 3, ADMIN);

    expect(h.outdateArgs).toEqual([
      { organizationId: ORG, itemId: ITEM, auditedVersionId: V2, leftReviewVersionId: null },
    ]);
  });

  it("an unarchiving gives a draft back: nothing is audited, and what was outdated stays outdated", async () => {
    seedItem({ archived: true });
    const old = seedFinding(V1, { state: "outdated", state_changed_by_type: "system" });
    const ignored = seedFinding(V1, { state: "ignored", state_changed_by_type: "user" });

    const view = await transitionItem(ORG, ITEM, "unarchive", 3, ADMIN);

    expect(view.pending?.state).toBe("draft");
    expect(h.outdateArgs[0]).toMatchObject({ auditedVersionId: null, leftReviewVersionId: null });
    expect(old.state).toBe("outdated");
    expect(ignored.state).toBe("ignored");
  });
});

describe("the ignored findings", () => {
  it("a return to draft outdates the ones that name the version that left review", async () => {
    seedItem({ pending: "in_review" });
    const ignored = seedFinding(V2, { state: "ignored", state_changed_by_type: "user" });
    const applied = seedFinding(V2, { state: "applied", state_changed_by_type: "user" });

    await transitionItem(ORG, ITEM, "return_to_draft", 3, ADMIN);

    // Its text can change under the same id now: the ignored finding must
    // not hide a finding about the new text.
    expect(ignored).toMatchObject({ state: "outdated", state_changed_by_type: "system" });
    expect(applied).toMatchObject({ state: "applied", state_changed_by_type: "user" });
  });

  it("a return to draft of a published item's change leaves the ones about the published version", async () => {
    seedItem({ published: true, pending: "in_review" });
    const ignored = seedFinding(V1, { state: "ignored", state_changed_by_type: "user" });

    await transitionItem(ORG, ITEM, "return_to_draft", 3, ADMIN);

    expect(h.outdateArgs[0]).toMatchObject({ auditedVersionId: V1, leftReviewVersionId: V2 });
    expect(ignored.state).toBe("ignored");
  });

  it("no other action outdates an ignored finding: it is what keeps a new report from bringing it back", async () => {
    const actions = [
      ["publish", { published: true, pending: "in_review" }, V1],
      ["archive", { published: true }, V1],
      ["discard_change", { pending: "in_review" }, V2],
      ["submit", { published: true, pending: "draft" }, V1],
    ] as const;
    for (const [action, state, versionId] of actions) {
      h.findings = [];
      seedItem(state);
      const ignored = seedFinding(versionId, { state: "ignored", state_changed_by_type: "user" });

      await transitionItem(ORG, ITEM, action, 3, ADMIN);

      expect(ignored.state, action).toBe("ignored");
    }
  });
});

describe("which findings", () => {
  it("only the ones that name the item, of its organization", async () => {
    seedItem({ published: true });
    const about = seedFinding(V1);
    const elsewhere = seedFinding(V1, {
      item_ids: [OTHER_ITEM, THIRD_ITEM],
      version_ids: [OTHER_VERSION, THIRD_VERSION],
    });
    const otherOrganization = seedFinding(V1, { organization_id: OTHER_ORG });

    await transitionItem(ORG, ITEM, "archive", 3, ADMIN);

    expect(about.state).toBe("outdated");
    expect(elsewhere.state).toBe("open");
    expect(otherOrganization.state).toBe("open");
  });

  it("the item answered counts the findings that are still open, read again after they were outdated", async () => {
    seedItem({ published: true, pending: "in_review" });
    seedFinding(V1);
    // About the item at a version it never had as its audited one: not this action's doing, and open.
    const kept = seedFinding(V2);

    const view = await transitionItem(ORG, ITEM, "publish", 3, ADMIN);

    expect(kept.state).toBe("open");
    expect(view.open_findings).toBe(1);
    // With no lock before the publication's locks, under the lock before the
    // writes, after them, and once more because a finding was outdated.
    expect(h.events.filter((e) => e === "read-item")).toHaveLength(4);
    const order = (name: string) => h.events.lastIndexOf(name);
    expect(order("outdate-findings")).toBeGreaterThan(order("touch"));
    expect(order("audit:faq.item_published")).toBeGreaterThan(order("outdate-findings"));
    expect(order("commit")).toBeGreaterThan(order("audit:faq.item_published"));
    // No audit event of its own: the event of the transition is its cause.
    expect(h.events.filter((e) => e.startsWith("audit:"))).toEqual(["audit:faq.item_published"]);
  });
});

describe("a save", () => {
  it("looks at no finding: it never changes which text of an item a report is about", async () => {
    seedItem({ published: true });
    const about = seedFinding(V1);

    await saveItem(ORG, ITEM, 3, { answer: "We open at ten." }, ADMIN);

    expect(h.outdateArgs).toEqual([]);
    expect(about.state).toBe("open");
  });
});

describe("the summary of the FAQ", () => {
  const COUNTS: FaqSummaryCounts = {
    draft: 1,
    in_review: 2,
    published: 5,
    archived: 0,
    with_pending_change: 1,
    pending_in_review: 2,
    index_pending: 0,
    index_failed: 0,
    unanswered_waiting: 0,
    usage_candidates: 0,
    // As the statement counts them: validated, and in no open contradiction.
    validated: 3,
  };
  const REPORT = "01890a5d-ac96-774b-bcce-b3020a1a2001";
  const QUEUED = "01890a5d-ac96-774b-bcce-b3020a1a2002";

  it("says of the auditor what its tables say, next to the counts and the evaluation", async () => {
    h.counts = COUNTS;
    h.audit = {
      open_findings: 4,
      open_contradictions: 1,
      last_run: {
        id: REPORT,
        organization_id: ORG,
        published_count: 5,
        in_review_count: 2,
        in_review_left_out: 0,
        audited: 7,
        skipped: 0,
        groups: 3,
        groups_left_out: 0,
        findings_left_out: 0,
        findings_new: 4,
        findings_known: 1,
        findings_stale: 0,
        created_at: AT,
        state: "done",
        error_code: null,
        requested_by_type: "user",
        requested_by_id: null,
        deadline_at: AT,
        finished_at: h.now,
      },
      queued_run_id: QUEUED,
    };

    const view = await summarize(ORG, ADMIN);

    expect(view).toEqual({ ...COUNTS, evaluation: { active_questions: 0 }, audit: h.audit });
    // The three reads are of the organization.
    expect(h.summaryAsked).toEqual([`items:${ORG}`, `evaluation:${ORG}`, `audit:${ORG}`]);
  });

  it("the answer shows the last report as the list of reports shows one", () => {
    const summary = toFaqSummary({
      ...COUNTS,
      evaluation: {
        active_questions: 0,
        min_questions: 50,
        max_questions: 200,
        measured: 0,
        passed: 0,
        results_current: null,
        results_run_id: null,
        last_full_run: null,
        queued_full_run_id: null,
        queued_generation_id: null,
      },
      audit: {
        open_findings: 4,
        open_contradictions: 1,
        last_run: {
          id: REPORT,
          organization_id: ORG,
          published_count: 5,
          in_review_count: 2,
          in_review_left_out: 0,
          audited: 7,
          skipped: 0,
          groups: 3,
          groups_left_out: 0,
          findings_left_out: 0,
          findings_new: 4,
          findings_known: 1,
          findings_stale: 0,
          created_at: AT,
          state: "done",
          error_code: null,
          requested_by_type: "system",
          requested_by_id: null,
          deadline_at: new Date(AT.getTime() + 900_000),
          finished_at: h.now,
        },
        queued_run_id: QUEUED,
      },
    });

    expect(summary.validated).toBe(3);
    expect(summary.audit).toEqual({
      open_findings: 4,
      open_contradictions: 1,
      last_run: {
        id: REPORT,
        state: "done",
        error_code: null,
        requested_at: AT.toISOString(),
        deadline_at: new Date(AT.getTime() + 900_000).toISOString(),
        finished_at: h.now.toISOString(),
        requested_by: { type: "system", id: null },
        published_count: 5,
        in_review_count: 2,
        in_review_left_out: 0,
        audited: 7,
        skipped: 0,
        groups: 3,
        groups_left_out: 0,
        findings_left_out: 0,
        findings_new: 4,
        findings_known: 1,
        findings_stale: 0,
      },
      queued_run_id: QUEUED,
    });
    // An organization that never asked for a report.
    expect(
      toFaqSummary({
        ...COUNTS,
        evaluation: summary.evaluation,
        audit: { open_findings: 0, open_contradictions: 0, last_run: null, queued_run_id: null },
      }).audit,
    ).toEqual({ open_findings: 0, open_contradictions: 0, last_run: null, queued_run_id: null });
  });

  it("is read by whoever reads the FAQ, and by nobody below", async () => {
    h.counts = COUNTS;
    const viewer: FaqCaller = { ...ADMIN, atLeast: () => false };

    await expect(summarize(ORG, viewer)).rejects.toMatchObject({
      code: "FORBIDDEN",
      details: { required_role: "operator" },
    });
    expect(h.summaryAsked).toEqual([]);
  });
});
