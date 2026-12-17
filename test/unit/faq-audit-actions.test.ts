/**
 * Unit — the two actions on a finding of the auditor
 * (src/modules/faq/audit-actions.ts): `applyAuditFinding` turns a rewrite,
 * and `mergeAuditFinding` a merge, into a pending change of an item that is
 * already in review. Nothing is published by either.
 *
 *  - who may: whoever manages the auditor, and nobody below;
 *  - a finding of another organization and one that does not exist get the
 *    same 404;
 *  - the locks, in their order: the organization's FAQ lock, the rows of the
 *    items in the order of their ids, then the row of the finding; what
 *    decides is what is read under them;
 *  - each refusal, in its order, as 409 `FAQ_INVALID_STATE` with the action,
 *    the reason and ids only; and the fault of an item that is not at the
 *    version the finding names, which is a server fault and no refusal;
 *  - what is written: the version (its fields, its state, its author, the
 *    finding it came from and the items a merge archives), the item's
 *    revision, the finding, the two audit events and the reason of a staff
 *    member;
 *  - the review round of the change, started after the commit exactly as
 *    after a submit; the action stands whatever becomes of it;
 *  - two people acting on one finding: the second is refused.
 *
 * The two repositories are replaced by a small store in memory with the same
 * functions, the database handle by one whose transaction puts the store
 * back when it fails, the audit trail and the logger by recorders. The rules
 * are checked on their own in test/unit/faq-audit-fix-policy.test.ts, the
 * statements in test/unit/faq-audit-actions-repository.test.ts, and all of
 * it against a real Postgres and Redis in
 * test/integration/faq-audit-actions.test.ts.
 *
 * All texts are invented. `MARKER` stands for content: it is in every
 * question and answer, in the explanation and in the fix. The audit trail of
 * the organization may carry it; a refusal, a fault and a log line never.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  FaqAuditFindingRow,
  FaqAuditFindingView,
  FaqAuditItemRow,
} from "@/modules/faq/audit.repository.js";
import type { FaqCaller } from "@/modules/faq/policy.js";
import type {
  FaqAuthorRef,
  FaqItemRow,
  FaqItemView,
  FaqVersionFields,
  FaqVersionView,
} from "@/modules/faq/repository.js";
import type { AuditAuthor, AuditEventInput } from "@/shared/audit-trail.js";
import type { AppError } from "@/shared/errors.js";

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;

const h = vi.hoisted(() => ({
  items: new Map<string, FaqItemRow>(),
  versions: [] as FaqVersionView[],
  findings: new Map<string, FaqAuditFindingRow>(),
  /** What happened, in order. */
  events: [] as string[],
  audits: [] as Array<{ event: AuditEventInput; author: AuditAuthor }>,
  logs: [] as Array<{ level: string; args: unknown[] }>,
  /** The stand-in of the function that opens a review round. */
  startReviewRound: vi.fn(),
  /** Run once, right after the organization's lock is taken: what another request committed meanwhile. */
  underTheLock: null as (() => void) | null,
  now: new Date("2026-05-04T10:00:00.000Z"),
}));

vi.mock("@/config/env.js", () => ({ env: () => ({ FAQ_AI_ENABLED: true }) }));
vi.mock("@/shared/logger.js", () => ({
  logger: () =>
    Object.fromEntries(
      LEVELS.map((level) => [level, (...args: unknown[]) => h.logs.push({ level, args })]),
    ),
}));
vi.mock("@/db/client.js", () => {
  const handle = {
    async transaction<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      const before = {
        items: structuredClone([...h.items]),
        versions: structuredClone(h.versions),
        findings: structuredClone([...h.findings]),
        audits: [...h.audits],
      };
      h.events.push("begin");
      try {
        const result = await run(handle);
        h.events.push("commit");
        return result;
      } catch (err) {
        h.items = new Map(before.items);
        h.versions = before.versions;
        h.findings = new Map(before.findings);
        h.audits = before.audits;
        h.events.push("rollback");
        throw err;
      }
    },
  };
  return { getDb: () => handle };
});
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_tx: unknown, event: AuditEventInput, author: AuditAuthor) => {
    h.events.push(`audit:${event.action}`);
    h.audits.push({ event: structuredClone(event), author });
  },
}));
vi.mock("@/modules/faq/ai-requests.js", () => ({
  startReviewRound: (...args: unknown[]) => h.startReviewRound(...args) as unknown,
}));
vi.mock("@/modules/faq/request-queue.js", () => ({
  indexErrorFields: (err: unknown) => ({ error: err instanceof Error ? err.name : "unknown" }),
}));
vi.mock("@/modules/faq/repository.js", () => {
  const versionsOf = (itemId: string) => h.versions.filter((v) => v.item_id === itemId);
  return {
    isFaqId: (value: unknown) =>
      typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value),
    lockFaqOrganization: async () => {
      h.events.push("lock-organization");
      const meanwhile = h.underTheLock;
      h.underTheLock = null;
      meanwhile?.();
      return true;
    },
    readFaqItem: async (
      _db: unknown,
      organizationId: string,
      itemId: string,
    ): Promise<FaqItemView | null> => {
      const item = h.items.get(itemId);
      if (!item || item.organization_id !== organizationId) return null;
      h.events.push(`read-item:${itemId}`);
      const versions = versionsOf(itemId);
      const latest = versions.reduce((a, b) => (b.number > a.number ? b : a));
      return structuredClone({
        item,
        published: versions.find((v) => v.state === "published") ?? null,
        pending: versions.find((v) => v.state === "draft" || v.state === "in_review") ?? null,
        latest,
        evaluation: { measured: 0, passed: 0 },
        open_findings: [...h.findings.values()].filter(
          (f) => f.state === "open" && f.item_ids.includes(itemId),
        ).length,
      });
    },
    maxFaqVersionNumber: async (_db: unknown, _organizationId: string, itemId: string) =>
      Math.max(0, ...versionsOf(itemId).map((v) => v.number)),
    insertFaqVersion: async (
      _db: unknown,
      v: {
        id: string;
        organizationId: string;
        itemId: string;
        number: number;
        state: "draft" | "in_review";
        fields: FaqVersionFields;
        createdBy: FaqAuthorRef;
        audit?: { findingId: string; mergeArchiveItemIds: readonly string[] | null };
      },
    ) => {
      h.events.push(`insert-version:${v.state}`);
      // What the unique index of the pending versions refuses.
      if (versionsOf(v.itemId).some((x) => x.state === "draft" || x.state === "in_review")) {
        throw new Error("the item already has a pending version");
      }
      const submitted = v.state === "in_review";
      h.versions.push({
        id: v.id,
        item_id: v.itemId,
        organization_id: v.organizationId,
        number: v.number,
        state: v.state,
        question: v.fields.question,
        question_key: v.fields.questionKey,
        answer: v.fields.answer,
        category: v.fields.category,
        keywords: [...v.fields.keywords],
        sensitive: v.fields.sensitive,
        created_by_type: v.createdBy.type,
        created_by_id: v.createdBy.id,
        created_at: h.now,
        updated_at: h.now,
        submitted_at: submitted ? h.now : null,
        submitted_by_type: submitted ? v.createdBy.type : null,
        submitted_by_id: submitted ? v.createdBy.id : null,
        published_at: null,
        published_by_type: null,
        published_by_id: null,
        validation_state: null,
        validation_json: null,
        validated_at: null,
        validation_request_id: null,
        evaluation_skip: null,
        evaluation_run: null,
        audit_finding_id: v.audit?.findingId ?? null,
        merge_archive_item_ids: v.audit?.mergeArchiveItemIds
          ? [...v.audit.mergeArchiveItemIds]
          : null,
        merge_archive: [],
      });
    },
    touchFaqItem: async (_db: unknown, _organizationId: string, itemId: string) => {
      h.events.push(`touch:${itemId}`);
      h.items.get(itemId)!.revision += 1;
    },
  };
});
vi.mock("@/modules/faq/audit.repository.js", () => ({
  readFaqAuditFindingRow: async (
    _db: unknown,
    organizationId: string,
    findingId: string,
    opts: { forUpdate?: boolean } = {},
  ): Promise<FaqAuditFindingRow | null> => {
    h.events.push(opts.forUpdate ? "lock-finding" : "read-finding");
    const finding = h.findings.get(findingId);
    return finding && finding.organization_id === organizationId ? structuredClone(finding) : null;
  },
  // The rows are locked in the order of their ids, whatever the order they were named in.
  lockFaqAuditItems: async (
    _db: unknown,
    organizationId: string,
    itemIds: readonly string[],
  ): Promise<FaqAuditItemRow[]> => {
    const found = [...itemIds]
      .sort()
      .map((id) => h.items.get(id))
      .filter((item): item is FaqItemRow => !!item && item.organization_id === organizationId);
    if (itemIds.length > 0) h.events.push(`lock-items:${found.map((item) => item.id).join(",")}`);
    return found.map((item) => {
      const versions = h.versions.filter((v) => v.item_id === item.id);
      const published = versions.find((v) => v.state === "published");
      const pending = versions.find((v) => v.state === "draft" || v.state === "in_review");
      return {
        item_id: item.id,
        archived: item.archived_at !== null,
        published: published ? { id: published.id } : null,
        pending: pending ? { id: pending.id, state: pending.state as "draft" | "in_review" } : null,
      };
    });
  },
  readFaqVersionsSensitive: async (
    _db: unknown,
    organizationId: string,
    versionIds: readonly string[],
  ) => {
    h.events.push(`read-sensitive:${versionIds.length}`);
    return new Map(
      h.versions
        .filter((v) => v.organization_id === organizationId && versionIds.includes(v.id))
        .map((v) => [v.id.toLowerCase(), v.sensitive] as const),
    );
  },
  setFaqAuditFindingApplied: async (
    _db: unknown,
    v: { organizationId: string; findingId: string; by: FaqAuthorRef; versionId: string },
  ) => {
    h.events.push("finding-applied");
    const finding = h.findings.get(v.findingId);
    if (!finding || finding.organization_id !== v.organizationId || finding.state !== "open") {
      return false;
    }
    finding.state = "applied";
    finding.state_changed_at = h.now;
    finding.state_changed_by_type = v.by.type;
    finding.state_changed_by_id = v.by.id;
    finding.applied_version_id = v.versionId;
    return true;
  },
  readFaqAuditFinding: async (
    _db: unknown,
    organizationId: string,
    findingId: string,
  ): Promise<FaqAuditFindingView | null> => {
    const finding = h.findings.get(findingId);
    if (!finding || finding.organization_id !== organizationId) return null;
    h.events.push("read-finding-view");
    return {
      ...structuredClone(finding),
      items: finding.item_ids.map((itemId, at) => {
        const versions = h.versions.filter((v) => v.item_id === itemId);
        const pending = versions.find((v) => v.state === "draft" || v.state === "in_review");
        return {
          item_id: itemId,
          version_id: finding.version_ids[at]!,
          question: versions.find((v) => v.id === finding.version_ids[at])?.question ?? "",
          archived: (h.items.get(itemId)?.archived_at ?? null) !== null,
          published_version_id: versions.find((v) => v.state === "published")?.id ?? null,
          pending_state: (pending?.state as "draft" | "in_review" | undefined) ?? null,
        };
      }),
    };
  },
}));

import { applyAuditFinding, mergeAuditFinding } from "@/modules/faq/audit-actions.js";
import { toFaqAuditFindingAction } from "@/modules/faq/schemas.js";

const id = (n: number) => `01890a5d-ac96-774b-bcce-b3020a6${String(n).padStart(5, "0")}`;
const ORG = id(0);
const OTHER_ORG = id(999);
/** Three items, named in the order of their ids. */
const ITEM_A = id(1);
const ITEM_B = id(2);
const ITEM_C = id(3);
const VA = id(11);
const VB = id(12);
const VC = id(13);
const PENDING = id(21);
const FINDING = id(31);
const RUN = id(32);
const USER_ID = id(41);
const STAFF_ID = id(42);
const PARTNER_ID = id(43);
const PERSON_ID = id(44);
const ROUND = id(51);
const AT = new Date("2026-05-01T09:00:00.000Z");

const MARKER = "MARKER-audit-action-9d41";
const FIX_QUESTION = `What are your opening hours? ${MARKER}`;
const FIX_ANSWER = `We open at nine, from Monday to Saturday. ${MARKER}`;

const ADMIN: FaqCaller = {
  author: { kind: "user", userId: USER_ID },
  atLeast: () => true,
  reason: null,
};

function seedItem(
  itemId: string,
  versionId: string,
  state: "published" | "in_review" | "draft" = "published",
  over: Partial<FaqVersionView> = {},
): void {
  h.items.set(itemId, {
    id: itemId,
    organization_id: ORG,
    source: "form",
    archived_at: null,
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
  });
  seedVersion(itemId, versionId, 1, state, over);
}

function seedVersion(
  itemId: string,
  versionId: string,
  number: number,
  state: FaqVersionView["state"],
  over: Partial<FaqVersionView> = {},
): void {
  h.versions.push({
    id: versionId,
    item_id: itemId,
    organization_id: ORG,
    number,
    state,
    question: `Question of ${itemId}? ${MARKER}`,
    question_key: `question of ${itemId}? ${MARKER.toLowerCase()}`,
    answer: `Answer of ${itemId}. ${MARKER}`,
    category: `Hours ${MARKER}`,
    keywords: ["hours", `opening ${MARKER}`],
    sensitive: false,
    created_by_type: "user",
    created_by_id: null,
    created_at: AT,
    updated_at: AT,
    submitted_at: null,
    submitted_by_type: null,
    submitted_by_id: null,
    published_at: state === "published" ? AT : null,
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
    ...over,
  });
}

/** An open finding between the three items, with a rewrite of the first. */
function seedRewrite(over: Partial<FaqAuditFindingRow> = {}): FaqAuditFindingRow {
  const finding: FaqAuditFindingRow = {
    id: FINDING,
    organization_id: ORG,
    origin: "report",
    run_id: RUN,
    type: "contradiction",
    severity: "high",
    state: "open",
    explanation: `The items give different opening hours. ${MARKER}`,
    item_ids: [ITEM_B, ITEM_A, ITEM_C],
    version_ids: [VB, VA, VC],
    fix: {
      kind: "rewrite",
      item_id: ITEM_A,
      archive_item_ids: [],
      question: FIX_QUESTION,
      answer: FIX_ANSWER,
    },
    state_changed_at: null,
    state_changed_by_type: null,
    state_changed_by_id: null,
    applied_version_id: null,
    created_at: AT,
    ...over,
  };
  h.findings.set(finding.id, finding);
  return finding;
}

/** The same finding with a merge: the second item stays, the other two are archived. */
function seedMerge(over: Partial<FaqAuditFindingRow> = {}): FaqAuditFindingRow {
  return seedRewrite({
    type: "overlap",
    fix: {
      kind: "merge",
      item_id: ITEM_B,
      archive_item_ids: [ITEM_C, ITEM_A],
      question: FIX_QUESTION,
      answer: FIX_ANSWER,
    },
    ...over,
  });
}

/** The three items, each published at the version the finding names. */
function seedCatalog(): void {
  seedItem(ITEM_A, VA);
  seedItem(ITEM_B, VB);
  seedItem(ITEM_C, VC);
}

async function refusalOf(promise: Promise<unknown>): Promise<AppError> {
  return promise.then(
    () => {
      throw new Error("expected a refusal");
    },
    (err: unknown) => err as AppError,
  );
}

const pendingOf = (itemId: string) =>
  h.versions.find(
    (v) => v.item_id === itemId && (v.state === "draft" || v.state === "in_review"),
  ) ?? null;

/** A request that was refused wrote nothing: no version, no revision, no finding, no event, no round. */
function expectNothingWritten(): void {
  expect(
    h.events.filter(
      (e) => e.startsWith("insert-version") || e.startsWith("touch:") || e === "finding-applied",
    ),
  ).toEqual([]);
  expect([...h.items.values()].map((item) => item.revision)).toEqual(
    [...h.items.values()].map(() => 3),
  );
  expect(h.audits).toEqual([]);
  expect(h.events).not.toContain("commit");
  expect(h.startReviewRound).not.toHaveBeenCalled();
}

beforeEach(() => {
  h.items = new Map();
  h.versions = [];
  h.findings = new Map();
  h.events.length = 0;
  h.audits = [];
  h.logs.length = 0;
  h.underTheLock = null;
  h.startReviewRound.mockReset();
  // No test question in use: nothing is recorded on the version.
  h.startReviewRound.mockResolvedValue({ started: false, reason: "no_questions" });
});

// ----- Who may -----

describe("who may act on a finding", () => {
  it("nobody below the role that manages the auditor, before anything is read", async () => {
    seedCatalog();
    seedRewrite();
    const operator: FaqCaller = { ...ADMIN, atLeast: (minimum) => minimum === "operator" };

    for (const act of [applyAuditFinding, mergeAuditFinding]) {
      const err = await refusalOf(act(ORG, FINDING, operator));
      expect(err).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    }
    expect(h.events).toEqual([]);
  });

  it("a finding of another organization and one that does not exist get the same 404, with no lock taken", async () => {
    seedCatalog();
    seedRewrite();

    for (const act of [applyAuditFinding, mergeAuditFinding]) {
      const elsewhere = await refusalOf(act(OTHER_ORG, FINDING, ADMIN));
      const unknown = await refusalOf(act(ORG, id(77), ADMIN));
      for (const err of [elsewhere, unknown]) {
        expect(err).toMatchObject({ code: "NOT_FOUND", httpStatus: 404 });
        expect(err.details).toMatchObject({ resource: "FAQ audit finding" });
      }
      expect(elsewhere.message.replace(FINDING, "x")).toBe(unknown.message.replace(id(77), "x"));
    }
    expect(h.events.filter((e) => e.startsWith("lock-"))).toEqual([]);
    expect(h.findings.get(FINDING)!.state).toBe("open");
  });
});

// ----- Apply -----

describe("applyAuditFinding", () => {
  it("creates a version of the item, in review: the published fields with the text of the fix, by the caller, from the finding", async () => {
    seedCatalog();
    seedRewrite();

    const { finding, item } = await applyAuditFinding(ORG, FINDING, ADMIN);

    const created = pendingOf(ITEM_A)!;
    expect(created).toMatchObject({
      item_id: ITEM_A,
      organization_id: ORG,
      // Numbered after the last one.
      number: 2,
      state: "in_review",
      question: FIX_QUESTION,
      question_key: FIX_QUESTION.toLowerCase(),
      answer: FIX_ANSWER,
      // What the published version has, as it is.
      category: `Hours ${MARKER}`,
      keywords: ["hours", `opening ${MARKER}`],
      sensitive: false,
      created_by_type: "user",
      created_by_id: USER_ID,
      submitted_at: h.now,
      submitted_by_type: "user",
      submitted_by_id: USER_ID,
      audit_finding_id: FINDING,
      // Not a merge: its publication archives nothing.
      merge_archive_item_ids: null,
    });
    // The published version stays in force, untouched.
    expect(h.versions.find((v) => v.id === VA)).toMatchObject({
      state: "published",
      question: `Question of ${ITEM_A}? ${MARKER}`,
    });
    // Nothing is published, and no other item is touched.
    expect(h.versions.filter((v) => v.state === "published").map((v) => v.id)).toEqual([
      VA,
      VB,
      VC,
    ]);
    expect([pendingOf(ITEM_B), pendingOf(ITEM_C)]).toEqual([null, null]);

    // The answer: the finding as the list shows one, and the item as the item route shows it.
    expect(finding).toMatchObject({
      id: FINDING,
      state: "applied",
      applied_version_id: created.id,
      state_changed_at: h.now,
      state_changed_by_type: "user",
      state_changed_by_id: USER_ID,
    });
    expect(finding.items.map((entry) => entry.item_id)).toEqual([ITEM_B, ITEM_A, ITEM_C]);
    expect(item.item.id).toBe(ITEM_A);
    expect(item.published?.id).toBe(VA);
    expect(item.pending).toMatchObject({ id: created.id, state: "in_review" });
    const answer = toFaqAuditFindingAction({ finding, item });
    expect(Object.keys(answer)).toEqual(["finding", "item"]);
    expect(answer.finding).toMatchObject({ state: "applied", applied_version_id: created.id });
    expect(answer.item).toMatchObject({
      id: ITEM_A,
      status: "published",
      has_pending_change: true,
      pending_state: "in_review",
      revision: 4,
    });
    expect(answer.item.pending).toMatchObject({ audit_finding_id: FINDING, merge_archive: [] });
  });

  it("the item's revision moves one step, as for any write of the item", async () => {
    seedCatalog();
    seedRewrite();

    const { item } = await applyAuditFinding(ORG, FINDING, ADMIN);

    expect(item.item.revision).toBe(4);
    expect(h.items.get(ITEM_A)!.revision).toBe(4);
    expect(h.items.get(ITEM_B)!.revision).toBe(3);
    expect(h.events.filter((e) => e.startsWith("touch:"))).toEqual([`touch:${ITEM_A}`]);
  });

  it("the finding becomes applied, with who and when and the version created", async () => {
    seedCatalog();
    seedRewrite();

    await applyAuditFinding(ORG, FINDING, ADMIN);

    expect(h.findings.get(FINDING)).toMatchObject({
      state: "applied",
      state_changed_at: h.now,
      state_changed_by_type: "user",
      state_changed_by_id: USER_ID,
      applied_version_id: pendingOf(ITEM_A)!.id,
    });
  });

  it("records two events: the change of the item's text as a save writes it, and the finding applied", async () => {
    seedCatalog();
    seedRewrite();

    await applyAuditFinding(ORG, FINDING, ADMIN);

    const created = pendingOf(ITEM_A)!;
    expect(h.audits.map((a) => a.event.action)).toEqual([
      "faq.item_updated",
      "faq.audit_finding_applied",
    ]);
    const [onItem, onFinding] = h.audits;
    expect(onItem!.event).toEqual({
      organizationId: ORG,
      entityType: "faq_item",
      entityId: ITEM_A,
      action: "faq.item_updated",
      reason: null,
      // What changed, before and after, with the version and the revision.
      before: {
        question: `Question of ${ITEM_A}? ${MARKER}`,
        answer: `Answer of ${ITEM_A}. ${MARKER}`,
        version_id: VA,
        revision: 3,
      },
      after: {
        question: FIX_QUESTION,
        answer: FIX_ANSWER,
        version_id: created.id,
        revision: 4,
        state: "in_review",
        audit_finding_id: FINDING,
      },
    });
    expect(onFinding!.event).toEqual({
      organizationId: ORG,
      entityType: "faq_audit_finding",
      entityId: FINDING,
      action: "faq.audit_finding_applied",
      reason: null,
      before: { state: "open" },
      after: { state: "applied", applied_version_id: created.id },
    });
    for (const audit of h.audits) expect(audit.author).toEqual({ kind: "user", userId: USER_ID });
    // Both in the transaction of the action.
    expect(h.events.indexOf("audit:faq.audit_finding_applied")).toBeLessThan(
      h.events.indexOf("commit"),
    );
  });

  it("a field of the fix that is what the item already says is not recorded as a change", async () => {
    seedCatalog();
    seedRewrite();
    h.versions.find((v) => v.id === VA)!.question = FIX_QUESTION;

    await applyAuditFinding(ORG, FINDING, ADMIN);

    const onItem = h.audits[0]!.event;
    expect(onItem.before).toEqual({
      answer: `Answer of ${ITEM_A}. ${MARKER}`,
      version_id: VA,
      revision: 3,
    });
    expect(onItem.after).toMatchObject({ answer: FIX_ANSWER, state: "in_review" });
    expect(onItem.after).not.toHaveProperty("question");
  });

  it("records who acted, whoever it is, and the reason of a staff member on both events", async () => {
    const callers: Array<[FaqCaller, { type: string; id: string | null }]> = [
      [
        {
          author: { kind: "partner", partnerId: PARTNER_ID, credentialPrefix: "bvx_test" },
          atLeast: () => true,
          reason: null,
        },
        { type: "partner", id: PARTNER_ID },
      ],
      [
        {
          author: { kind: "partner_person", partnerId: PARTNER_ID, personId: PERSON_ID },
          atLeast: () => true,
          reason: null,
        },
        { type: "partner_person", id: PERSON_ID },
      ],
      [
        {
          author: { kind: "staff", staffId: STAFF_ID, role: "bevox_support" },
          atLeast: () => true,
          reason: "  Example reason  ",
        },
        { type: "staff", id: STAFF_ID },
      ],
    ];
    for (const [caller, by] of callers) {
      h.items = new Map();
      h.versions = [];
      h.audits = [];
      seedCatalog();
      seedRewrite();

      await applyAuditFinding(ORG, FINDING, caller);

      expect(pendingOf(ITEM_A)).toMatchObject({
        created_by_type: by.type,
        created_by_id: by.id,
        submitted_by_type: by.type,
        submitted_by_id: by.id,
      });
      expect(h.findings.get(FINDING)).toMatchObject({
        state_changed_by_type: by.type,
        state_changed_by_id: by.id,
      });
      expect(h.audits).toHaveLength(2);
      for (const audit of h.audits) {
        expect(audit.author).toEqual(caller.author);
        expect(audit.event.reason).toBe(caller.reason === null ? null : "Example reason");
      }
    }
  });

  it("takes the organization's lock, then the row of the item, then the row of the finding, and decides under them", async () => {
    seedCatalog();
    seedRewrite();

    await applyAuditFinding(ORG, FINDING, ADMIN);

    const locks = h.events.filter(
      (e) => e.startsWith("lock-") || e === "read-finding" || e === "begin" || e === "commit",
    );
    expect(locks).toEqual([
      "begin",
      // Which item it is, before any lock.
      "read-finding",
      "lock-organization",
      `lock-items:${ITEM_A}`,
      "lock-finding",
      "commit",
    ]);
    // Nothing is written before the three are held.
    expect(h.events.indexOf("insert-version:in_review")).toBeGreaterThan(
      h.events.indexOf("lock-finding"),
    );
    // A rewrite is of one item: nothing to compare the marks of.
    expect(h.events.filter((e) => e.startsWith("read-sensitive"))).toEqual([]);
  });

  describe("refuses with 409 FAQ_INVALID_STATE, in this order", () => {
    it("1. a finding that is not open, naming its state", async () => {
      for (const state of ["ignored", "applied", "outdated"] as const) {
        h.items = new Map();
        h.versions = [];
        h.events.length = 0;
        seedCatalog();
        // Also when it has no fix and its item has a pending change.
        seedRewrite({ state, fix: null });
        seedVersion(ITEM_A, PENDING, 2, "draft");

        const err = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

        expect(err, state).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
        expect(err.details).toEqual({ action: "apply", reason: "finding_not_open", state });
        expect(h.events).toContain("rollback");
        expect(h.audits).toEqual([]);
        expect(h.findings.get(FINDING)!.state).toBe(state);
      }
    });

    it("2. a finding with no fix, or with a fix that is not a rewrite", async () => {
      for (const seed of [() => seedRewrite({ fix: null }), () => seedMerge()]) {
        h.items = new Map();
        h.versions = [];
        h.events.length = 0;
        seedCatalog();
        seed();
        // Also when an item of the finding has a pending change.
        seedVersion(ITEM_A, PENDING, 2, "in_review");

        const err = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

        expect(err).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
        expect(err.details).toEqual({ action: "apply", reason: "fix_unavailable" });
        // No item to lock: the organization's lock, then the finding's own row.
        expect(h.events.filter((e) => e.startsWith("lock-"))).toEqual([
          "lock-organization",
          "lock-finding",
        ]);
        expect(h.findings.get(FINDING)!.state).toBe("open");
      }
    });

    it("3. an item with a pending version, draft or in review, naming the item", async () => {
      for (const state of ["draft", "in_review"] as const) {
        h.items = new Map();
        h.versions = [];
        h.events.length = 0;
        seedCatalog();
        seedRewrite();
        seedVersion(ITEM_A, PENDING, 2, state);

        const err = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

        expect(err, state).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
        expect(err.details).toEqual({ action: "apply", reason: "pending_change", item_id: ITEM_A });
        expect(pendingOf(ITEM_A)!.id).toBe(PENDING);
        expect(h.findings.get(FINDING)!.state).toBe("open");
        expectNothingWritten();
      }
    });

    it("a refusal carries the action, the reason and ids: never a text of the organization", async () => {
      seedCatalog();
      seedRewrite();
      seedVersion(ITEM_A, PENDING, 2, "draft");

      const err = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

      expect(`${err.message} ${JSON.stringify(err.details)}`).not.toContain(MARKER);
    });
  });

  describe("an item that is not at the version the finding names is a server fault, not a refusal", () => {
    it("published at another version: the finding should have been outdated already", async () => {
      seedCatalog();
      seedRewrite({ version_ids: [VB, id(19), VC] });

      const err = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

      expect(err).toMatchObject({ code: "INTERNAL", httpStatus: 500 });
      // Ids and a short code only.
      expect(err.message).toContain(FINDING);
      expect(err.message).toContain(ITEM_A);
      expect(err.message).toContain("not_at_version");
      expect(err.message).not.toContain(MARKER);
      expect(h.findings.get(FINDING)!.state).toBe("open");
      expectNothingWritten();
    });

    it("archived, or not the organization's any more", async () => {
      seedCatalog();
      seedRewrite();
      h.items.get(ITEM_A)!.archived_at = AT;
      expect(await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN))).toMatchObject({
        code: "INTERNAL",
      });

      h.items.delete(ITEM_A);
      const gone = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));
      expect(gone).toMatchObject({ code: "INTERNAL" });
      expect(gone.message).toContain("item_not_found");
      expect(h.findings.get(FINDING)!.state).toBe("open");
    });
  });

  it("what another request committed while the locks were awaited is what decides", async () => {
    seedCatalog();
    seedRewrite();
    // Somebody ignored the finding between the first read and the locks.
    h.underTheLock = () => {
      h.findings.get(FINDING)!.state = "ignored";
    };

    const err = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

    expect(err.details).toEqual({ action: "apply", reason: "finding_not_open", state: "ignored" });
    expect(pendingOf(ITEM_A)).toBeNull();
  });

  it("two people applying the same finding: one wins, the other gets the 409, and one version is created", async () => {
    seedCatalog();
    seedRewrite();

    await applyAuditFinding(ORG, FINDING, ADMIN);
    const second = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

    expect(second).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
    expect(second.details).toEqual({
      action: "apply",
      reason: "finding_not_open",
      state: "applied",
    });
    expect(h.versions.filter((v) => v.item_id === ITEM_A)).toHaveLength(2);
    expect(h.audits).toHaveLength(2);
    expect(h.items.get(ITEM_A)!.revision).toBe(4);
  });
});

// ----- Merge -----

describe("mergeAuditFinding", () => {
  it("creates a version of the item that stays, in review, with the items its publication archives; nothing is archived yet", async () => {
    seedCatalog();
    seedMerge();

    const { finding, item } = await mergeAuditFinding(ORG, FINDING, ADMIN);

    const created = pendingOf(ITEM_B)!;
    expect(created).toMatchObject({
      item_id: ITEM_B,
      number: 2,
      state: "in_review",
      question: FIX_QUESTION,
      answer: FIX_ANSWER,
      category: `Hours ${MARKER}`,
      keywords: ["hours", `opening ${MARKER}`],
      sensitive: false,
      created_by_type: "user",
      created_by_id: USER_ID,
      submitted_by_id: USER_ID,
      audit_finding_id: FINDING,
      // In the order of the ids, whatever the order the fix named them in.
      merge_archive_item_ids: [ITEM_A, ITEM_C],
    });
    // The other items are as they were: published, not archived, with no pending version.
    for (const itemId of [ITEM_A, ITEM_C]) {
      expect(h.items.get(itemId)).toMatchObject({ archived_at: null, revision: 3 });
      expect(pendingOf(itemId)).toBeNull();
    }
    expect(h.versions.filter((v) => v.state === "published").map((v) => v.id)).toEqual([
      VA,
      VB,
      VC,
    ]);
    expect(h.items.get(ITEM_B)!.revision).toBe(4);

    expect(finding).toMatchObject({
      state: "applied",
      applied_version_id: created.id,
      state_changed_by_type: "user",
      state_changed_by_id: USER_ID,
    });
    // The item answered is the one that stays.
    expect(item.item.id).toBe(ITEM_B);
    expect(item.pending).toMatchObject({ id: created.id, state: "in_review" });
  });

  it("records the change of the item that stays, with the items to archive, and the finding merged", async () => {
    seedCatalog();
    seedMerge();
    const staff: FaqCaller = {
      author: { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" },
      atLeast: () => true,
      reason: "Example reason",
    };

    await mergeAuditFinding(ORG, FINDING, staff);

    const created = pendingOf(ITEM_B)!;
    expect(h.audits.map((a) => a.event)).toEqual([
      {
        organizationId: ORG,
        entityType: "faq_item",
        entityId: ITEM_B,
        action: "faq.item_updated",
        reason: "Example reason",
        before: {
          question: `Question of ${ITEM_B}? ${MARKER}`,
          answer: `Answer of ${ITEM_B}. ${MARKER}`,
          version_id: VB,
          revision: 3,
        },
        after: {
          question: FIX_QUESTION,
          answer: FIX_ANSWER,
          version_id: created.id,
          revision: 4,
          state: "in_review",
          audit_finding_id: FINDING,
          merge_archive_item_ids: [ITEM_A, ITEM_C],
        },
      },
      {
        organizationId: ORG,
        entityType: "faq_audit_finding",
        entityId: FINDING,
        action: "faq.audit_finding_merged",
        reason: "Example reason",
        before: { state: "open" },
        after: { state: "applied", applied_version_id: created.id },
      },
    ]);
    for (const audit of h.audits) expect(audit.author).toEqual(staff.author);
    expect(created).toMatchObject({ created_by_type: "staff", created_by_id: STAFF_ID });
  });

  it("takes the organization's lock, then the rows of every item in the order of their ids, then the row of the finding", async () => {
    seedCatalog();
    seedMerge();

    await mergeAuditFinding(ORG, FINDING, ADMIN);

    expect(
      h.events.filter((e) => e.startsWith("lock-") || e === "read-finding" || e === "begin"),
    ).toEqual([
      "begin",
      "read-finding",
      "lock-organization",
      // The item that stays is the second one: it is locked in its place.
      `lock-items:${ITEM_A},${ITEM_B},${ITEM_C}`,
      "lock-finding",
    ]);
    // The marks are read once the rows are locked, and before anything is written.
    const order = (name: string) => h.events.indexOf(name);
    expect(order("read-sensitive:3")).toBeGreaterThan(
      order(`lock-items:${ITEM_A},${ITEM_B},${ITEM_C}`),
    );
    expect(order("insert-version:in_review")).toBeGreaterThan(order("lock-finding"));
  });

  it("an item to archive that was never published and is in review is fine: the finding read it there", async () => {
    seedItem(ITEM_A, VA);
    seedItem(ITEM_B, VB);
    seedItem(ITEM_C, VC, "in_review");
    seedMerge();

    await mergeAuditFinding(ORG, FINDING, ADMIN);

    expect(pendingOf(ITEM_B)).toMatchObject({ merge_archive_item_ids: [ITEM_A, ITEM_C] });
    // It is still in review, at the version the finding named.
    expect(pendingOf(ITEM_C)).toMatchObject({ id: VC, state: "in_review" });
  });

  describe("refuses with 409 FAQ_INVALID_STATE, in this order", () => {
    it("1. a finding that is not open, naming its state", async () => {
      seedCatalog();
      seedMerge({ state: "outdated", fix: null });
      seedVersion(ITEM_B, PENDING, 2, "draft");

      const err = await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN));

      expect(err).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
      expect(err.details).toEqual({
        action: "merge",
        reason: "finding_not_open",
        state: "outdated",
      });
    });

    it("2. a finding with no fix, or with a fix that is not a merge", async () => {
      for (const seed of [() => seedMerge({ fix: null }), () => seedRewrite()]) {
        h.items = new Map();
        h.versions = [];
        seedCatalog();
        seed();
        seedVersion(ITEM_B, PENDING, 2, "draft");

        const err = await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN));

        expect(err).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
        expect(err.details).toEqual({ action: "merge", reason: "fix_unavailable" });
      }
    });

    it("3. the item that stays has a pending version, before any item to archive is looked at", async () => {
      seedCatalog();
      seedMerge();
      seedVersion(ITEM_A, id(22), 2, "draft");
      seedVersion(ITEM_B, PENDING, 2, "in_review");

      const err = await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN));

      expect(err.details).toEqual({ action: "merge", reason: "pending_change", item_id: ITEM_B });
      expectNothingWritten();
    });

    it("4. a published item to archive has a pending version: the first one, in the order of the ids", async () => {
      seedCatalog();
      seedMerge();
      seedVersion(ITEM_C, id(23), 2, "draft");
      seedVersion(ITEM_A, id(22), 2, "in_review");

      const err = await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN));

      expect(err).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
      expect(err.details).toEqual({ action: "merge", reason: "pending_change", item_id: ITEM_A });
      expect(h.findings.get(FINDING)!.state).toBe("open");
      expectNothingWritten();
    });

    it("5. the items are not all sensitive or all not sensitive: no text for them all", async () => {
      seedItem(ITEM_A, VA);
      seedItem(ITEM_B, VB);
      seedItem(ITEM_C, VC, "published", { sensitive: true });
      seedMerge();

      const err = await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN));

      expect(err).toMatchObject({ code: "FAQ_INVALID_STATE", httpStatus: 409 });
      expect(err.details).toEqual({ action: "merge", reason: "fix_unavailable" });
      expectNothingWritten();

      // A pending change is said before it.
      seedVersion(ITEM_A, id(22), 2, "draft");
      const first = await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN));
      expect(first.details).toEqual({ action: "merge", reason: "pending_change", item_id: ITEM_A });
    });

    it("all sensitive is merged: the version takes the mark of the item that stays", async () => {
      for (const [itemId, versionId] of [
        [ITEM_A, VA],
        [ITEM_B, VB],
        [ITEM_C, VC],
      ] as const) {
        seedItem(itemId, versionId, "published", { sensitive: true });
      }
      seedMerge();

      await mergeAuditFinding(ORG, FINDING, ADMIN);

      expect(pendingOf(ITEM_B)).toMatchObject({ sensitive: true, state: "in_review" });
    });
  });

  describe("an item that is not at the version the finding names is a server fault, not a refusal", () => {
    it("the item that stays, or an item to archive, published at another version", async () => {
      for (const versions of [
        [VB, id(19), VC],
        [id(19), VA, VC],
      ]) {
        h.items = new Map();
        h.versions = [];
        h.events.length = 0;
        seedCatalog();
        seedMerge({ version_ids: versions });

        const err = await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN));

        expect(err).toMatchObject({ code: "INTERNAL", httpStatus: 500 });
        expect(err.message).toContain("not_at_version");
        expect(err.message).not.toContain(MARKER);
        expect(h.findings.get(FINDING)!.state).toBe("open");
        expectNothingWritten();
      }
    });

    it("an item to archive that was archived, or went back to a draft", async () => {
      seedCatalog();
      seedMerge();
      h.items.get(ITEM_C)!.archived_at = AT;
      expect(await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN))).toMatchObject({
        code: "INTERNAL",
      });

      h.items = new Map();
      h.versions = [];
      seedItem(ITEM_A, VA);
      seedItem(ITEM_B, VB);
      seedItem(ITEM_C, VC, "draft");
      expect(await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN))).toMatchObject({
        code: "INTERNAL",
      });
      expect(h.findings.get(FINDING)!.state).toBe("open");
    });
  });

  it("two people on the same finding, with either action: one wins, the other gets the 409", async () => {
    seedCatalog();
    seedMerge();

    await mergeAuditFinding(ORG, FINDING, ADMIN);
    const merged = await refusalOf(mergeAuditFinding(ORG, FINDING, ADMIN));
    const applied = await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

    expect(merged.details).toEqual({
      action: "merge",
      reason: "finding_not_open",
      state: "applied",
    });
    expect(applied.details).toEqual({
      action: "apply",
      reason: "finding_not_open",
      state: "applied",
    });
    expect(h.versions.filter((v) => v.item_id === ITEM_B)).toHaveLength(2);
    expect(h.audits).toHaveLength(2);
  });
});

// ----- The review round of the change -----

describe("the review round of the change", () => {
  it("is started after the commit, exactly as after a submit: for the version created, by the caller", async () => {
    seedCatalog();
    seedRewrite();

    await applyAuditFinding(ORG, FINDING, ADMIN);

    expect(h.startReviewRound).toHaveBeenCalledTimes(1);
    expect(h.startReviewRound).toHaveBeenCalledWith(ORG, {
      requestedBy: { type: "user", id: USER_ID },
      versionIds: [pendingOf(ITEM_A)!.id],
    });
  });

  it("is not started inside the transaction of the action", async () => {
    seedCatalog();
    seedMerge();
    h.startReviewRound.mockImplementation(async () => {
      h.events.push("start-review-round");
      return { started: false, reason: "no_questions" };
    });

    await mergeAuditFinding(ORG, FINDING, ADMIN);

    expect(h.events.indexOf("start-review-round")).toBeGreaterThan(h.events.indexOf("commit"));
    expect(h.startReviewRound).toHaveBeenCalledWith(ORG, {
      requestedBy: { type: "user", id: USER_ID },
      versionIds: [pendingOf(ITEM_B)!.id],
    });
  });

  it("the item answered shows the evaluation of the change: it is read again once the round is recorded", async () => {
    seedCatalog();
    seedRewrite();
    h.startReviewRound.mockImplementation(async () => {
      pendingOf(ITEM_A)!.evaluation_run = {
        id: ROUND,
        state: "queued",
        error_code: null,
        version_id: pendingOf(ITEM_A)!.id,
        content_version: 3,
        evaluated_count: null,
        passed_before: null,
        measured_before: null,
        passed_after: null,
        measured_after: null,
        worsened_count: null,
      };
      return { started: true, run_id: ROUND };
    });

    const { finding, item } = await applyAuditFinding(ORG, FINDING, ADMIN);

    expect(item.pending?.evaluation_run).toMatchObject({ id: ROUND, state: "queued" });
    expect(toFaqAuditFindingAction({ finding, item }).item.pending?.evaluation).toMatchObject({
      state: "running",
      run_id: ROUND,
    });
  });

  it("with the requests turned off the version records why, and the action stands", async () => {
    seedCatalog();
    seedRewrite();
    h.startReviewRound.mockImplementation(async () => {
      pendingOf(ITEM_A)!.evaluation_skip = "ai_disabled";
      return { started: false, reason: "disabled" };
    });

    const { item } = await applyAuditFinding(ORG, FINDING, ADMIN);

    expect(item.pending).toMatchObject({ state: "in_review", evaluation_skip: "ai_disabled" });
    expect(h.findings.get(FINDING)!.state).toBe("applied");
  });

  it("the action stands when the round cannot be started: one log line with ids, and the item as the action left it", async () => {
    for (const act of [applyAuditFinding, mergeAuditFinding]) {
      h.items = new Map();
      h.versions = [];
      h.audits = [];
      h.logs.length = 0;
      h.events.length = 0;
      seedCatalog();
      if (act === applyAuditFinding) seedRewrite();
      else seedMerge();
      h.startReviewRound.mockRejectedValue(new Error(`the database is down ${MARKER}`));

      const { finding, item } = await act(ORG, FINDING, ADMIN);

      expect(finding.state).toBe("applied");
      expect(item.pending).toMatchObject({ state: "in_review", evaluation_run: null });
      expect(h.events).toContain("commit");
      expect(h.events).not.toContain("rollback");
      expect(h.audits).toHaveLength(2);
      expect(h.logs.map((line) => line.level)).toEqual(["error"]);
      expect(JSON.stringify(h.logs)).not.toContain(MARKER);
    }
  });

  it("no round is started for a refused action", async () => {
    seedCatalog();
    seedRewrite({ state: "ignored" });

    await refusalOf(applyAuditFinding(ORG, FINDING, ADMIN));

    expect(h.startReviewRound).not.toHaveBeenCalled();
  });
});
