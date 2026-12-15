/**
 * Unit — the triage of the searches that found nothing
 * (src/modules/faq/triage.ts): what a triage is sent with, which search is
 * next, what each outcome of the harness does, and what it leaves behind.
 *
 * The repository is replaced by a small store in memory with the same
 * functions (a candidate there is what it is in the database: an item of
 * source `usage` no version of which was ever published), and the audit trail
 * by a recorder. The statements themselves are checked in
 * test/unit/faq-triage-repository.test.ts, the opening and the closing of the
 * request in test/unit/faq-ai-requests.test.ts, and all of it against a real
 * Postgres and Redis in test/integration/faq-triage.test.ts.
 *
 * All texts are invented. `SPOKEN` stands for customer speech: it is in the
 * text of every search, and nothing but the payload of the job may carry it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  aiTriagePayloadSchema,
  type AiTriageResult,
} from "@/integration/knowledge-messages.schema.js";
import type {
  FaqAiRequestRow,
  FaqItemRow,
  FaqTriageCandidateRow,
  FaqVersionRow,
} from "@/modules/faq/repository.js";
import type { AuditAuthor, AuditEventInput } from "@/shared/audit-trail.js";

interface StoredUnanswered {
  id: string;
  organization_id: string;
  status: string;
  query_text: string | null;
  triage_attempts: number;
  created_at: Date;
  item_id: string | null;
  discard_reason: string | null;
  text_erased_at: Date | null;
}
interface StoredItem {
  item: FaqItemRow;
  versions: FaqVersionRow[];
}

const h = vi.hoisted(() => ({
  items: new Map<string, { item: FaqItemRow; versions: FaqVersionRow[] }>(),
  unanswered: new Map<
    string,
    {
      id: string;
      organization_id: string;
      status: string;
      query_text: string | null;
      triage_attempts: number;
      created_at: Date;
      item_id: string | null;
      discard_reason: string | null;
      text_erased_at: Date | null;
    }
  >(),
  /** The language of each organization that exists. */
  organizations: new Map<string, string | null>(),
  audit: [] as Array<{ event: AuditEventInput; author: AuditAuthor }>,
  /** What the repository was asked, in order. */
  events: [] as string[],
  /** A repository function to fail once, by name. */
  failing: null as string | null,
  /** The time the stand-in database gives when a statement says `now()`. */
  dbNow: new Date("2026-03-01T12:00:00.000Z"),
  env: {
    FAQ_AI_TRIAGE_MAX_ATTEMPTS: 2,
    FAQ_MAX_ITEMS_PER_ORGANIZATION: 2000,
  },
}));

vi.mock("@/config/env.js", () => ({ env: () => h.env }));
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: async (_db: unknown, event: AuditEventInput, author: AuditAuthor) => {
    h.audit.push({ event, author });
  },
}));
vi.mock("@/modules/faq/repository.js", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const fail = (name: string) => {
    if (h.failing === name) {
      h.failing = null;
      throw new Error(`the database is not there (${name})`);
    }
  };
  type Stored = { item: FaqItemRow; versions: FaqVersionRow[] };
  const rank = (v: FaqVersionRow) =>
    v.state === "draft" || v.state === "in_review" ? 0 : v.state === "published" ? 1 : 2;
  const head = (stored: Stored): FaqVersionRow =>
    [...stored.versions].sort((a, b) => rank(a) - rank(b) || b.number - a.number)[0]!;
  /** An item of source `usage` no version of which was ever published. */
  const isCandidate = (stored: Stored, organizationId: string) =>
    stored.item.organization_id === organizationId &&
    stored.item.source === "usage" &&
    stored.versions.every((v) => v.published_at === null);
  const live = (v: FaqVersionRow) => ["draft", "in_review", "published"].includes(v.state);
  const byAsked = (a: Stored, b: Stored) =>
    b.item.asked_count - a.item.asked_count ||
    (b.item.last_asked_at?.getTime() ?? -1) - (a.item.last_asked_at?.getTime() ?? -1) ||
    (a.item.id < b.item.id ? -1 : 1);

  return {
    isFaqId: (value: unknown) => typeof value === "string" && UUID.test(value),
    lockFaqOrganization: async (_db: unknown, organizationId: string) => {
      fail("lockFaqOrganization");
      h.events.push("lock-organization");
      return h.organizations.has(organizationId);
    },
    readFaqOrganizationLocale: async (_db: unknown, organizationId: string) =>
      h.organizations.has(organizationId) ? (h.organizations.get(organizationId) ?? null) : null,
    takeNextFaqUnanswered: async (_db: unknown, organizationId: string, maxAttempts: number) => {
      fail("takeNextFaqUnanswered");
      h.events.push(`take-next:${maxAttempts}`);
      const next = [...h.unanswered.values()]
        .filter(
          (row) =>
            row.organization_id === organizationId &&
            row.status === "waiting" &&
            row.query_text !== null &&
            row.triage_attempts < maxAttempts,
        )
        .sort(
          (a, b) =>
            a.triage_attempts - b.triage_attempts ||
            a.created_at.getTime() - b.created_at.getTime() ||
            (a.id < b.id ? -1 : 1),
        )[0];
      if (!next) return null;
      next.triage_attempts += 1;
      return { id: next.id, query_text: next.query_text!, triage_attempts: next.triage_attempts };
    },
    listFaqTriageCandidates: async (_db: unknown, organizationId: string, limit: number) => {
      fail("listFaqTriageCandidates");
      h.events.push(`candidates:${limit}`);
      return [...h.items.values()]
        .filter((stored) => isCandidate(stored, organizationId))
        .sort(byAsked)
        .slice(0, limit)
        .map((stored) => ({ item_id: stored.item.id, question: head(stored).question }));
    },
    lockWaitingFaqUnanswered: async (_db: unknown, organizationId: string, id: string) => {
      fail("lockWaitingFaqUnanswered");
      h.events.push("lock-unanswered");
      const row = h.unanswered.get(id);
      return !!row && row.organization_id === organizationId && row.status === "waiting";
    },
    lockFaqTriageCandidate: async (_db: unknown, organizationId: string, itemId: string) => {
      fail("lockFaqTriageCandidate");
      h.events.push("lock-candidate");
      const stored = h.items.get(itemId);
      return !!stored && isCandidate(stored, organizationId);
    },
    lockFaqTriageCandidateByKey: async (_db: unknown, organizationId: string, key: string) => {
      fail("lockFaqTriageCandidateByKey");
      h.events.push("lock-candidate-by-key");
      const found = [...h.items.values()]
        .filter(
          (stored) => isCandidate(stored, organizationId) && head(stored).question_key === key,
        )
        .sort(
          (a, b) =>
            Number(a.item.archived_at !== null) - Number(b.item.archived_at !== null) ||
            b.item.asked_count - a.item.asked_count ||
            (a.item.id < b.item.id ? -1 : 1),
        )[0];
      return found ? found.item.id : null;
    },
    findLiveFaqQuestionKeys: async (_db: unknown, organizationId: string, keys: string[]) => {
      fail("findLiveFaqQuestionKeys");
      h.events.push("live-keys");
      const found = new Set<string>();
      for (const stored of h.items.values()) {
        if (stored.item.organization_id !== organizationId || stored.item.archived_at !== null) {
          continue;
        }
        for (const v of stored.versions) {
          if (live(v) && keys.includes(v.question_key)) found.add(v.question_key);
        }
      }
      return found;
    },
    countActiveFaqItems: async (_db: unknown, organizationId: string) => {
      fail("countActiveFaqItems");
      h.events.push("count-items");
      return [...h.items.values()].filter(
        (stored) =>
          stored.item.organization_id === organizationId && stored.item.archived_at === null,
      ).length;
    },
    insertFaqItem: async (
      _db: unknown,
      v: {
        id: string;
        organizationId: string;
        source: FaqItemRow["source"];
        createdBy: { type: FaqItemRow["created_by_type"]; id: string | null };
      },
    ) => {
      fail("insertFaqItem");
      h.events.push("insert-item");
      h.items.set(v.id, {
        item: {
          id: v.id,
          organization_id: v.organizationId,
          source: v.source,
          archived_at: null,
          archived_by_type: null,
          archived_by_id: null,
          revision: 1,
          created_by_type: v.createdBy.type,
          created_by_id: v.createdBy.id,
          created_at: h.dbNow,
          updated_at: h.dbNow,
          index_state: "not_indexed",
          index_request_id: null,
          index_requested_at: null,
          index_attempts: 0,
          index_error: null,
          indexed_version_id: null,
          indexed_at: null,
          asked_count: 0,
          last_asked_at: null,
        },
        versions: [],
      });
    },
    insertFaqVersion: async (
      _db: unknown,
      v: {
        id: string;
        organizationId: string;
        itemId: string;
        number: number;
        state: "draft";
        fields: {
          question: string;
          questionKey: string;
          answer: string | null;
          category: string | null;
          keywords: string[];
          sensitive: boolean;
        };
        createdBy: { type: FaqVersionRow["created_by_type"]; id: string | null };
      },
    ) => {
      fail("insertFaqVersion");
      h.events.push("insert-version");
      h.items.get(v.itemId)!.versions.push({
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
        created_at: h.dbNow,
        updated_at: h.dbNow,
        submitted_at: null,
        submitted_by_type: null,
        submitted_by_id: null,
        published_at: null,
        published_by_type: null,
        published_by_id: null,
        validation_state: null,
        validation_json: null,
        validated_at: null,
        validation_request_id: null,
      });
    },
    setFaqVersionState: async (
      _db: unknown,
      organizationId: string,
      versionId: string,
      to: FaqVersionRow["state"],
      author: { type: FaqVersionRow["created_by_type"]; id: string | null },
    ) => {
      fail("setFaqVersionState");
      h.events.push(`version-state:${to}`);
      for (const stored of h.items.values()) {
        for (const v of stored.versions) {
          if (v.id !== versionId || v.organization_id !== organizationId) continue;
          v.state = to;
          if (to === "in_review") {
            v.submitted_at = h.dbNow;
            v.submitted_by_type = author.type;
            v.submitted_by_id = author.id;
          }
        }
      }
    },
    countFaqItemAsked: async (_db: unknown, organizationId: string, itemId: string) => {
      fail("countFaqItemAsked");
      h.events.push("count-asked");
      const stored = h.items.get(itemId);
      if (!stored || stored.item.organization_id !== organizationId) return;
      stored.item.asked_count += 1;
      stored.item.last_asked_at = h.dbNow;
    },
    readFaqItem: async (_db: unknown, organizationId: string, itemId: string) => {
      fail("readFaqItem");
      const stored = h.items.get(itemId);
      if (!stored || stored.item.organization_id !== organizationId) return null;
      const latest = [...stored.versions].sort((a, b) => b.number - a.number)[0]!;
      return {
        item: { ...stored.item },
        published: stored.versions.find((v) => v.state === "published") ?? null,
        pending:
          stored.versions.find((v) => v.state === "draft" || v.state === "in_review") ?? null,
        latest,
      };
    },
    closeFaqUnanswered: async (
      _db: unknown,
      v: {
        organizationId: string;
        unansweredId: string;
        status: string;
        itemId: string | null;
        discardReason: string | null;
      },
    ) => {
      fail("closeFaqUnanswered");
      h.events.push("close-unanswered");
      const row = h.unanswered.get(v.unansweredId);
      if (!row || row.organization_id !== v.organizationId || row.status !== "waiting") {
        return false;
      }
      // One statement: the status, the candidate, the reason and the text, together.
      row.status = v.status;
      row.query_text = null;
      row.text_erased_at = h.dbNow;
      row.item_id = v.itemId;
      row.discard_reason = v.discardReason;
      return true;
    },
  };
});

import {
  applyTriageOutcome,
  buildTriagePayload,
  FAQ_TRIAGE_CANDIDATES_MAX,
  planTriage,
  takeNextTriage,
  triageQuestion,
  type TriageFacts,
} from "@/modules/faq/triage.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f8000";
const OTHER_ORG = "01890a5d-ac96-774b-bcce-b302099f8999";
const REQUEST = "01890a5d-ac96-774b-bcce-b302099f8001";
const UNANSWERED = "01890a5d-ac96-774b-bcce-b302099f8002";
const CANDIDATE = "01890a5d-ac96-774b-bcce-b302099f8003";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099f8004";
const UNKNOWN_ID = "01890a5d-ac96-774b-bcce-b302099f8005";
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const SPOKEN = "SPOKEN-sunday-hours-3b9d";
const TEXT = `hi, are you open this sunday?? ${SPOKEN}`;
const CLEAN = "Do you open on Sundays?";
const CLEAN_KEY = "do you open on sundays?";

const DB_NOW = new Date("2026-03-01T12:00:00.000Z");
const CREATED = new Date("2026-02-01T08:00:00.000Z");
const UPDATED = new Date("2026-02-02T09:30:00.000Z");

const db = {} as never;
const tx = db;

const NO_FACTS: TriageFacts = {
  namedIsCandidate: false,
  candidateWithKey: null,
  askedElsewhere: false,
  atItemLimit: false,
};

let serial = 0;
const nextId = (block: string) =>
  `01890a5d-ac96-774b-${block}-${String(++serial).padStart(12, "0")}`;

function versionRow(over: Partial<FaqVersionRow> = {}): FaqVersionRow {
  return {
    id: nextId("aaaa"),
    item_id: CANDIDATE,
    organization_id: ORG,
    number: 1,
    state: "in_review",
    question: "Do you accept cards?",
    question_key: "do you accept cards?",
    answer: null,
    category: null,
    keywords: [],
    sensitive: false,
    created_by_type: "system",
    created_by_id: null,
    created_at: CREATED,
    updated_at: UPDATED,
    submitted_at: CREATED,
    submitted_by_type: "system",
    submitted_by_id: null,
    published_at: null,
    published_by_type: null,
    published_by_id: null,
    validation_state: null,
    validation_json: null,
    validated_at: null,
    validation_request_id: null,
    ...over,
  };
}

/** An item with one version (or the ones given). By default: a candidate in review. */
function seedItem(
  v: {
    item?: Partial<FaqItemRow>;
    version?: Partial<FaqVersionRow>;
    versions?: Array<Partial<FaqVersionRow>>;
  } = {},
): StoredItem {
  const item: FaqItemRow = {
    id: CANDIDATE,
    organization_id: ORG,
    source: "usage",
    archived_at: null,
    archived_by_type: null,
    archived_by_id: null,
    revision: 3,
    created_by_type: "system",
    created_by_id: null,
    created_at: CREATED,
    updated_at: UPDATED,
    index_state: "not_indexed",
    index_request_id: null,
    index_requested_at: null,
    index_attempts: 0,
    index_error: null,
    indexed_version_id: null,
    indexed_at: null,
    asked_count: 4,
    last_asked_at: CREATED,
    ...v.item,
  };
  const versions = (v.versions ?? [v.version ?? {}]).map((over) =>
    versionRow({ item_id: item.id, organization_id: item.organization_id, ...over }),
  );
  const stored = { item, versions };
  h.items.set(item.id, stored);
  return stored;
}

/** An item that was published: of any source, it is no candidate. */
function seedPublished(over: Partial<FaqItemRow> = {}, question = CLEAN): StoredItem {
  return seedItem({
    item: { id: nextId("bbbb"), source: "form", asked_count: 0, last_asked_at: null, ...over },
    version: {
      state: "published",
      question,
      question_key: question.toLowerCase(),
      answer: "Yes.",
      published_at: CREATED,
      published_by_type: "user",
      published_by_id: USER_ID,
    },
  });
}

function seedUnanswered(over: Partial<StoredUnanswered> = {}): StoredUnanswered {
  const row: StoredUnanswered = {
    id: UNANSWERED,
    organization_id: ORG,
    status: "waiting",
    query_text: TEXT,
    triage_attempts: 1,
    created_at: CREATED,
    item_id: null,
    discard_reason: null,
    text_erased_at: null,
    ...over,
  };
  h.unanswered.set(row.id, row);
  return row;
}

/** The triage request of the search, as the opening left it. */
function request(
  over: Partial<FaqAiRequestRow> = {},
): Pick<FaqAiRequestRow, "id" | "organization_id" | "unanswered_id"> {
  return { id: REQUEST, organization_id: ORG, unanswered_id: UNANSWERED, ...over };
}

const waiting = () => h.unanswered.get(UNANSWERED)!;
const item = (id = CANDIDATE) => h.items.get(id)!.item;

beforeEach(() => {
  serial = 0;
  h.items.clear();
  h.unanswered.clear();
  h.organizations.clear();
  h.organizations.set(ORG, "pt-BR");
  h.organizations.set(OTHER_ORG, "en-GB");
  h.audit.length = 0;
  h.events.length = 0;
  h.failing = null;
  h.dbNow = DB_NOW;
  h.env.FAQ_AI_TRIAGE_MAX_ATTEMPTS = 2;
  h.env.FAQ_MAX_ITEMS_PER_ORGANIZATION = 2000;
});

// ----- What a triage is sent with -----

describe("buildTriagePayload", () => {
  const candidates: FaqTriageCandidateRow[] = [
    { item_id: CANDIDATE, question: "Do you accept cards?" },
    { item_id: UNKNOWN_ID, question: "Is there parking?" },
  ];

  it("carries the text as it is, the language and the candidates in their order", () => {
    const payload = buildTriagePayload({ text: `  ${TEXT}  `, locale: "en-GB", candidates });
    expect(payload).toEqual({ text: `  ${TEXT}  `, locale: "en-GB", candidates });
    expect(aiTriagePayloadSchema.safeParse(payload).success).toBe(true);
    // A copy: the payload does not share the rows.
    expect(payload.candidates[0]).not.toBe(candidates[0]);
  });

  it("an organization with no candidate yet sends an empty list", () => {
    const payload = buildTriagePayload({ text: TEXT, locale: "pt-BR", candidates: [] });
    expect(payload.candidates).toEqual([]);
    expect(aiTriagePayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("falls back to pt-BR when the organization has no usable language, as the other kinds do", () => {
    for (const locale of [null, "", "x", "l".repeat(36)]) {
      expect(buildTriagePayload({ text: TEXT, locale, candidates }).locale).toBe("pt-BR");
    }
  });

  it("carries at most 200 candidates, the first ones", () => {
    expect(FAQ_TRIAGE_CANDIDATES_MAX).toBe(200);
    const many = Array.from({ length: 230 }, (_unused, n) => ({
      item_id: `01890a5d-ac96-774b-8ccc-${String(n).padStart(12, "0")}`,
      question: `Question ${n}?`,
    }));
    const payload = buildTriagePayload({ text: TEXT, locale: "pt-BR", candidates: many });
    expect(payload.candidates).toHaveLength(200);
    expect(payload.candidates[199]!.question).toBe("Question 199?");
    expect(aiTriagePayloadSchema.safeParse(payload).success).toBe(true);
  });

  it("leaves out a candidate the contract does not take, and keeps the others", () => {
    const payload = buildTriagePayload({
      text: TEXT,
      locale: "pt-BR",
      candidates: [
        { item_id: CANDIDATE, question: "" },
        { item_id: CANDIDATE, question: "q".repeat(501) },
        { item_id: "not-a-uuid", question: "Is there parking?" },
        candidates[1]!,
      ],
    });
    expect(payload.candidates).toEqual([candidates[1]]);
    expect(aiTriagePayloadSchema.safeParse(payload).success).toBe(true);
  });
});

// ----- Which search is next -----

describe("takeNextTriage", () => {
  it("takes the next search, counts the attempt, and builds what the triage is sent with", async () => {
    seedUnanswered({ triage_attempts: 0 });
    seedItem();
    seedItem({
      item: { id: nextId("9ddd"), asked_count: 9 },
      version: { question: "Is there parking?", question_key: "is there parking?" },
    });

    const subject = await takeNextTriage(tx, ORG);

    expect(subject).toEqual({
      unansweredId: UNANSWERED,
      attempt: 1,
      payload: {
        text: TEXT,
        locale: "pt-BR",
        // The most asked first.
        candidates: [
          { item_id: expect.stringMatching(/-9ddd-/), question: "Is there parking?" },
          { item_id: CANDIDATE, question: "Do you accept cards?" },
        ],
      },
    });
    expect(aiTriagePayloadSchema.safeParse(subject!.payload).success).toBe(true);
    // The search still waits, with its text and one more attempt.
    expect(waiting()).toMatchObject({ status: "waiting", query_text: TEXT, triage_attempts: 1 });
    // Up to the configured attempts, and up to 200 candidates.
    expect(h.events).toEqual(["take-next:2", "candidates:200"]);
  });

  it("the search tried least goes first, then the oldest", async () => {
    const older = seedUnanswered({ id: nextId("8eee"), triage_attempts: 1, created_at: CREATED });
    const newer = seedUnanswered({ id: nextId("8eee"), triage_attempts: 0, created_at: UPDATED });
    const oldest = seedUnanswered({
      id: nextId("8eee"),
      triage_attempts: 0,
      created_at: new Date(CREATED.getTime() - 1000),
    });

    expect((await takeNextTriage(tx, ORG))!.unansweredId).toBe(oldest.id);
    expect((await takeNextTriage(tx, ORG))!.unansweredId).toBe(newer.id);
    // Both were tried once now, like the first: the oldest of the three.
    expect((await takeNextTriage(tx, ORG))!.unansweredId).toBe(oldest.id);
    expect(older.triage_attempts).toBe(1);
  });

  it("a search at the limit of attempts is not taken again", async () => {
    seedUnanswered({ triage_attempts: 2 });
    expect(await takeNextTriage(tx, ORG)).toBeNull();
    h.env.FAQ_AI_TRIAGE_MAX_ATTEMPTS = 3;
    expect((await takeNextTriage(tx, ORG))!.attempt).toBe(3);
    expect(await takeNextTriage(tx, ORG)).toBeNull();
  });

  it("nothing to take: null, and no candidate is read", async () => {
    seedUnanswered({ status: "expired", query_text: null });
    seedUnanswered({ id: nextId("8eee"), organization_id: OTHER_ORG });
    seedItem();

    expect(await takeNextTriage(tx, ORG)).toBeNull();

    expect(h.events).toEqual(["take-next:2"]);
  });

  it("the candidates are the organization's items from use that were never published, archived ones included", async () => {
    seedUnanswered({ triage_attempts: 0 });
    const draft = seedItem({
      item: { id: nextId("9ddd"), asked_count: 5 },
      version: { state: "draft" },
    });
    const archived = seedItem({
      item: { id: nextId("9ddd"), asked_count: 3, archived_at: UPDATED },
      version: { state: "discarded", question: "Do you sell gift cards?" },
    });
    // Not candidates: published once, written by a person, or another organization's.
    seedPublished({ source: "usage" });
    seedItem({
      item: { id: nextId("9ddd"), source: "usage", asked_count: 50 },
      versions: [
        { number: 1, state: "superseded", published_at: CREATED },
        { number: 2, state: "draft" },
      ],
    });
    seedItem({ item: { id: nextId("9ddd"), source: "form", asked_count: 50 } });
    seedItem({ item: { id: nextId("9ddd"), organization_id: OTHER_ORG, asked_count: 50 } });

    const subject = await takeNextTriage(tx, ORG);

    expect(subject!.payload.candidates).toEqual([
      { item_id: draft.item.id, question: "Do you accept cards?" },
      { item_id: archived.item.id, question: "Do you sell gift cards?" },
    ]);
  });

  it("an error of the database is thrown", async () => {
    seedUnanswered();
    h.failing = "takeNextFaqUnanswered";
    await expect(takeNextTriage(tx, ORG)).rejects.toThrow("the database is not there");
  });
});

// ----- What each outcome means -----

describe("triageQuestion", () => {
  it("is the question as an item stores it: trimmed, with the key an item creation computes", () => {
    expect(
      triageQuestion({ question: `  Do you  open on\tSundays?  `, category: " Hours " }),
    ).toEqual({
      question: "Do you  open on\tSundays?",
      questionKey: CLEAN_KEY,
      category: "Hours",
    });
  });

  it("no category, or a blank one, is none", () => {
    expect(triageQuestion({ question: CLEAN, category: null })!.category).toBeNull();
    expect(triageQuestion({ question: CLEAN, category: "   " })!.category).toBeNull();
  });

  it("a question that is blank is no question", () => {
    expect(triageQuestion({ question: "   ", category: "Hours" })).toBeNull();
    expect(triageQuestion({ question: "\n\t", category: null })).toBeNull();
  });
});

describe("planTriage", () => {
  const match: AiTriageResult = { outcome: "match", item_id: CANDIDATE };
  const fresh: AiTriageResult = { outcome: "new", question: ` ${CLEAN} `, category: "Hours" };

  it("a match with a candidate of the organization: matched with it", () => {
    expect(planTriage(match, { ...NO_FACTS, namedIsCandidate: true })).toEqual({
      status: "matched",
      itemId: CANDIDATE,
    });
  });

  it("a match naming anything else: discarded, invalid_match", () => {
    expect(planTriage(match, NO_FACTS)).toEqual({ status: "discarded", reason: "invalid_match" });
    // What is known about a new question does not make a match valid.
    expect(planTriage(match, { ...NO_FACTS, candidateWithKey: CANDIDATE })).toEqual({
      status: "discarded",
      reason: "invalid_match",
    });
  });

  it("a new question nobody asks yet: created, as an item stores it", () => {
    expect(planTriage(fresh, NO_FACTS)).toEqual({
      status: "created",
      question: CLEAN,
      questionKey: CLEAN_KEY,
      category: "Hours",
    });
  });

  it("a new question a candidate already asks: matched with that candidate", () => {
    expect(planTriage(fresh, { ...NO_FACTS, candidateWithKey: CANDIDATE })).toEqual({
      status: "matched",
      itemId: CANDIDATE,
    });
    // Before anything else: an existing item or a full organization does not stop the count.
    expect(
      planTriage(fresh, {
        ...NO_FACTS,
        candidateWithKey: CANDIDATE,
        askedElsewhere: true,
        atItemLimit: true,
      }),
    ).toEqual({ status: "matched", itemId: CANDIDATE });
  });

  it("a new question another item already asks: discarded, already_exists", () => {
    expect(planTriage(fresh, { ...NO_FACTS, askedElsewhere: true })).toEqual({
      status: "discarded",
      reason: "already_exists",
    });
    expect(planTriage(fresh, { ...NO_FACTS, askedElsewhere: true, atItemLimit: true })).toEqual({
      status: "discarded",
      reason: "already_exists",
    });
  });

  it("a new question for an organization at its item ceiling: discarded, item_limit", () => {
    expect(planTriage(fresh, { ...NO_FACTS, atItemLimit: true })).toEqual({
      status: "discarded",
      reason: "item_limit",
    });
  });

  it("a new question that is blank: discarded, invalid_question", () => {
    expect(planTriage({ outcome: "new", question: "   ", category: null }, NO_FACTS)).toEqual({
      status: "discarded",
      reason: "invalid_question",
    });
  });

  for (const reason of ["not_a_question", "personal_data", "unclear"] as const) {
    it(`a discard for ${reason}: discarded with the harness's reason`, () => {
      expect(
        planTriage(
          { outcome: "discard", reason },
          {
            namedIsCandidate: true,
            candidateWithKey: CANDIDATE,
            askedElsewhere: true,
            atItemLimit: true,
          },
        ),
      ).toEqual({ status: "discarded", reason });
    });
  }
});

// ----- Applying a done result -----

describe("applyTriageOutcome", () => {
  /** The search left waiting, with its text erased in the same step. */
  function expectClosed(v: {
    status: string;
    item_id: string | null;
    discard_reason: string | null;
  }): void {
    expect(waiting()).toEqual({
      id: UNANSWERED,
      organization_id: ORG,
      status: v.status,
      query_text: null,
      triage_attempts: 1,
      created_at: CREATED,
      item_id: v.item_id,
      discard_reason: v.discard_reason,
      text_erased_at: DB_NOW,
    });
    expect(h.events.filter((e) => e === "close-unanswered")).toHaveLength(1);
  }

  describe("a match", () => {
    it("counts one more asking of the candidate, and the search is matched with it", async () => {
      seedUnanswered();
      const before = { ...seedItem().item };

      const said = await applyTriageOutcome(tx, request(), {
        outcome: "match",
        item_id: CANDIDATE,
      });

      expect(item()).toEqual({ ...before, asked_count: 5, last_asked_at: DB_NOW });
      expectClosed({ status: "matched", item_id: CANDIDATE, discard_reason: null });
      expect(said).toEqual({
        outcome: "match",
        unanswered_id: UNANSWERED,
        unanswered_status: "matched",
        item_id: CANDIDATE,
      });
      // Counting is not a content write: no event, and the item's revision and time of change stay.
      expect(h.audit).toEqual([]);
      expect(item().revision).toBe(before.revision);
      expect(item().updated_at).toEqual(before.updated_at);
      expect(h.items.size).toBe(1);
    });

    it("works under the organization's FAQ lock, with the search and the candidate locked", async () => {
      seedUnanswered();
      seedItem();

      await applyTriageOutcome(tx, request(), { outcome: "match", item_id: CANDIDATE });

      expect(h.events).toEqual([
        "lock-organization",
        "lock-unanswered",
        "lock-candidate",
        "count-asked",
        "close-unanswered",
      ]);
    });

    it("an archived candidate is counted and stays archived", async () => {
      seedUnanswered();
      seedItem({
        item: { archived_at: UPDATED, archived_by_type: "user", archived_by_id: USER_ID },
        version: { state: "discarded" },
      });

      await applyTriageOutcome(tx, request(), { outcome: "match", item_id: CANDIDATE });

      expect(item()).toMatchObject({
        asked_count: 5,
        last_asked_at: DB_NOW,
        archived_at: UPDATED,
        archived_by_type: "user",
      });
      expectClosed({ status: "matched", item_id: CANDIDATE, discard_reason: null });
    });

    it("naming anything but a candidate of the organization: discarded, invalid_match, nothing counted", async () => {
      const published = seedPublished({ source: "usage" });
      const written = seedItem({ item: { id: nextId("9ddd"), source: "form" } });
      const theirs = seedItem({ item: { id: nextId("9ddd"), organization_id: OTHER_ORG } });
      const before = [published, written, theirs].map((stored) => ({ ...stored.item }));

      for (const itemId of [published.item.id, written.item.id, theirs.item.id, UNKNOWN_ID]) {
        h.events.length = 0;
        seedUnanswered();

        const said = await applyTriageOutcome(tx, request(), { outcome: "match", item_id: itemId });

        expectClosed({ status: "discarded", item_id: null, discard_reason: "invalid_match" });
        expect(said, itemId).toEqual({
          outcome: "match",
          unanswered_id: UNANSWERED,
          unanswered_status: "discarded",
          reason: "invalid_match",
        });
      }
      expect([published, written, theirs].map((stored) => stored.item)).toEqual(before);
      expect(h.events).not.toContain("count-asked");
    });
  });

  describe("a new question", () => {
    const fresh: AiTriageResult = { outcome: "new", question: ` ${CLEAN} `, category: " Hours " };
    const created = () =>
      [...h.items.values()].find(
        (stored) => stored.item.id !== CANDIDATE && stored.item.created_at === DB_NOW,
      )!;

    it("becomes a candidate: an item from use, by the system, already in review, asked once", async () => {
      seedUnanswered();

      const said = await applyTriageOutcome(tx, request(), fresh);

      expect(h.items.size).toBe(1);
      const { item: made, versions } = created();
      expect(made.id).toMatch(UUID_V7);
      expect(made).toMatchObject({
        organization_id: ORG,
        source: "usage",
        created_by_type: "system",
        created_by_id: null,
        archived_at: null,
        revision: 1,
        asked_count: 1,
        last_asked_at: DB_NOW,
        index_state: "not_indexed",
      });
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({
        number: 1,
        state: "in_review",
        question: CLEAN,
        question_key: CLEAN_KEY,
        answer: null,
        category: "Hours",
        keywords: [],
        sensitive: false,
        created_by_type: "system",
        created_by_id: null,
        submitted_at: DB_NOW,
        submitted_by_type: "system",
        submitted_by_id: null,
        published_at: null,
      });
      expect(versions[0]!.id).toMatch(UUID_V7);
      expectClosed({ status: "created", item_id: made.id, discard_reason: null });
      expect(said).toEqual({
        outcome: "new",
        unanswered_id: UNANSWERED,
        unanswered_status: "created",
        item_id: made.id,
      });
    });

    it("gets the audit event an item creation gets, with the system as the author", async () => {
      seedUnanswered();

      await applyTriageOutcome(tx, request(), fresh);

      const { item: made, versions } = created();
      expect(h.audit).toEqual([
        {
          event: {
            organizationId: ORG,
            entityType: "faq_item",
            entityId: made.id,
            action: "faq.item_created",
            reason: null,
            before: null,
            after: {
              question: CLEAN,
              answer: null,
              category: "Hours",
              keywords: [],
              sensitive: false,
              source: "usage",
              status: "in_review",
              version_id: versions[0]!.id,
              revision: 1,
            },
          },
          author: { kind: "system" },
        },
      ]);
    });

    it("checks, in order: a candidate with the key, another item with it, the ceiling", async () => {
      seedUnanswered();

      await applyTriageOutcome(tx, request(), fresh);

      expect(h.events).toEqual([
        "lock-organization",
        "lock-unanswered",
        "lock-candidate-by-key",
        "live-keys",
        "count-items",
        "insert-item",
        "insert-version",
        "version-state:in_review",
        "count-asked",
        "close-unanswered",
      ]);
    });

    it("that a candidate already asks is a match with that candidate: no second candidate", async () => {
      seedUnanswered();
      seedItem({ version: { question: "do you open on  Sundays?", question_key: CLEAN_KEY } });

      const said = await applyTriageOutcome(tx, request(), fresh);

      expect(h.items.size).toBe(1);
      expect(item()).toMatchObject({ asked_count: 5, last_asked_at: DB_NOW, revision: 3 });
      expectClosed({ status: "matched", item_id: CANDIDATE, discard_reason: null });
      expect(said).toEqual({
        outcome: "new",
        unanswered_id: UNANSWERED,
        unanswered_status: "matched",
        item_id: CANDIDATE,
      });
      expect(h.audit).toEqual([]);
      // Decided at the first check.
      expect(h.events).not.toContain("live-keys");
    });

    it("that a discarded candidate asks is counted on it, and it stays archived", async () => {
      seedUnanswered();
      seedItem({
        item: { archived_at: UPDATED },
        version: { state: "discarded", question: CLEAN, question_key: CLEAN_KEY },
      });

      await applyTriageOutcome(tx, request(), fresh);

      expect(h.items.size).toBe(1);
      expect(item()).toMatchObject({ asked_count: 5, archived_at: UPDATED });
      expectClosed({ status: "matched", item_id: CANDIDATE, discard_reason: null });
    });

    it("a live candidate with the key is counted before an archived one", async () => {
      seedUnanswered();
      seedItem({
        item: { archived_at: UPDATED, asked_count: 40 },
        version: { state: "discarded", question: CLEAN, question_key: CLEAN_KEY },
      });
      const alive = seedItem({
        item: { id: nextId("9ddd"), asked_count: 1 },
        version: { question: CLEAN, question_key: CLEAN_KEY },
      });

      await applyTriageOutcome(tx, request(), fresh);

      expect(item(alive.item.id).asked_count).toBe(2);
      expect(item().asked_count).toBe(40);
      expectClosed({ status: "matched", item_id: alive.item.id, discard_reason: null });
    });

    it("that an item which is not a candidate already asks: discarded, already_exists", async () => {
      const published = seedPublished();
      const before = { ...published.item };
      seedUnanswered();

      const said = await applyTriageOutcome(tx, request(), fresh);

      expect(h.items.size).toBe(1);
      expect(published.item).toEqual(before);
      expectClosed({ status: "discarded", item_id: null, discard_reason: "already_exists" });
      expect(said).toEqual({
        outcome: "new",
        unanswered_id: UNANSWERED,
        unanswered_status: "discarded",
        reason: "already_exists",
      });
      expect(h.audit).toEqual([]);
      expect(h.events).not.toContain("count-items");
    });

    it("a draft a person wrote with the same question counts as existing too", async () => {
      seedItem({
        item: { id: nextId("9ddd"), source: "form" },
        version: { state: "draft", question: CLEAN, question_key: CLEAN_KEY },
      });
      seedUnanswered();

      await applyTriageOutcome(tx, request(), fresh);

      expectClosed({ status: "discarded", item_id: null, discard_reason: "already_exists" });
    });

    it("an archived item that is not a candidate does not stop the creation", async () => {
      seedPublished({ archived_at: UPDATED });
      h.items.get([...h.items.keys()][0]!)!.versions[0]!.state = "superseded";
      seedUnanswered();

      await applyTriageOutcome(tx, request(), fresh);

      expect(h.items.size).toBe(2);
      expect(waiting().status).toBe("created");
    });

    it("for an organization at its item ceiling: discarded, item_limit, nothing created", async () => {
      h.env.FAQ_MAX_ITEMS_PER_ORGANIZATION = 2;
      seedItem();
      seedPublished({}, "Is there parking?");
      seedUnanswered();

      const said = await applyTriageOutcome(tx, request(), fresh);

      expect(h.items.size).toBe(2);
      expectClosed({ status: "discarded", item_id: null, discard_reason: "item_limit" });
      expect(said).toMatchObject({ unanswered_status: "discarded", reason: "item_limit" });
      expect(h.audit).toEqual([]);
    });

    it("archived items do not count against the ceiling", async () => {
      h.env.FAQ_MAX_ITEMS_PER_ORGANIZATION = 2;
      seedItem({ item: { archived_at: UPDATED }, version: { state: "discarded" } });
      seedPublished({}, "Is there parking?");
      seedUnanswered();

      await applyTriageOutcome(tx, request(), fresh);

      expect(waiting().status).toBe("created");
    });

    it("that is blank: discarded, invalid_question, nothing looked up", async () => {
      seedUnanswered();

      const said = await applyTriageOutcome(tx, request(), {
        outcome: "new",
        question: "   ",
        category: null,
      });

      expectClosed({ status: "discarded", item_id: null, discard_reason: "invalid_question" });
      expect(said).toMatchObject({ unanswered_status: "discarded", reason: "invalid_question" });
      expect(h.events).toEqual(["lock-organization", "lock-unanswered", "close-unanswered"]);
    });

    it("with no category: the candidate has none", async () => {
      seedUnanswered();
      await applyTriageOutcome(tx, request(), { outcome: "new", question: CLEAN, category: null });
      expect(created().versions[0]!.category).toBeNull();
      expect(h.audit[0]!.event.after).toMatchObject({ category: null });
    });
  });

  describe("a discard", () => {
    for (const reason of ["not_a_question", "personal_data", "unclear"] as const) {
      it(`for ${reason}: the search is discarded with that reason, and nothing else changes`, async () => {
        seedUnanswered();
        const before = { ...seedItem().item };

        const said = await applyTriageOutcome(tx, request(), { outcome: "discard", reason });

        expectClosed({ status: "discarded", item_id: null, discard_reason: reason });
        expect(said).toEqual({
          outcome: "discard",
          unanswered_id: UNANSWERED,
          unanswered_status: "discarded",
          reason,
        });
        expect(item()).toEqual(before);
        expect(h.audit).toEqual([]);
        expect(h.events).toEqual(["lock-organization", "lock-unanswered", "close-unanswered"]);
      });
    }
  });

  describe("a search that no longer waits", () => {
    for (const status of ["expired", "matched", "discarded"]) {
      it(`${status} meanwhile: nothing changes, and it says so`, async () => {
        const row = { ...seedUnanswered({ status, query_text: null, text_erased_at: UPDATED }) };
        const before = { ...seedItem().item };

        const said = await applyTriageOutcome(tx, request(), {
          outcome: "match",
          item_id: CANDIDATE,
        });

        expect(said).toEqual({
          outcome: "match",
          unanswered_id: UNANSWERED,
          unanswered_status: "unchanged",
        });
        expect(waiting()).toEqual(row);
        expect(item()).toEqual(before);
        expect(h.events).toEqual(["lock-organization", "lock-unanswered"]);
      });
    }

    it("a new question for it creates nothing", async () => {
      seedUnanswered({ status: "expired", query_text: null });

      await applyTriageOutcome(tx, request(), { outcome: "new", question: CLEAN, category: null });

      expect(h.items.size).toBe(0);
      expect(h.audit).toEqual([]);
    });

    it("a search of another organization, or a request about none, is left alone", async () => {
      const row = { ...seedUnanswered({ organization_id: OTHER_ORG }) };

      expect(
        await applyTriageOutcome(tx, request(), { outcome: "discard", reason: "unclear" }),
      ).toMatchObject({ unanswered_status: "unchanged" });
      expect(
        await applyTriageOutcome(tx, request({ unanswered_id: null }), {
          outcome: "discard",
          reason: "unclear",
        }),
      ).toEqual({ outcome: "discard", unanswered_id: null, unanswered_status: "unchanged" });

      expect(waiting()).toEqual(row);
    });
  });

  it("the text is erased whatever the outcome, with the status, in one step", async () => {
    const outcomes: AiTriageResult[] = [
      { outcome: "match", item_id: CANDIDATE },
      { outcome: "match", item_id: UNKNOWN_ID },
      { outcome: "new", question: CLEAN, category: null },
      { outcome: "new", question: "Do you accept cards?", category: null },
      { outcome: "new", question: " ", category: null },
      { outcome: "discard", reason: "personal_data" },
    ];
    for (const result of outcomes) {
      h.items.clear();
      h.events.length = 0;
      seedItem();
      seedUnanswered();

      await applyTriageOutcome(tx, request(), result);

      expect(waiting().status, JSON.stringify(result)).not.toBe("waiting");
      expect(waiting().query_text, JSON.stringify(result)).toBeNull();
      expect(waiting().text_erased_at).toEqual(DB_NOW);
      expect(h.events.filter((e) => e === "close-unanswered")).toHaveLength(1);
    }
  });

  it("what it says of an outcome carries ids and codes, never a question or the customer's text", async () => {
    const said: unknown[] = [];
    for (const result of [
      { outcome: "match", item_id: CANDIDATE },
      { outcome: "new", question: `${CLEAN} ${SPOKEN}`, category: `Hours ${SPOKEN}` },
      { outcome: "discard", reason: "unclear" },
    ] as AiTriageResult[]) {
      seedItem();
      seedUnanswered();
      said.push(await applyTriageOutcome(tx, request(), result));
    }
    const text = JSON.stringify(said);
    expect(text).not.toContain(SPOKEN);
    expect(text).not.toContain("Sundays");
    expect(text).not.toContain("Hours");
  });

  it("the customer's text reaches no item and no audit event", async () => {
    seedUnanswered();
    await applyTriageOutcome(tx, request(), { outcome: "new", question: CLEAN, category: "Hours" });
    expect(JSON.stringify([...h.items.values()])).not.toContain(SPOKEN);
    expect(JSON.stringify(h.audit)).not.toContain(SPOKEN);
  });

  it("an error of the database is thrown, for the transaction of the request to be undone", async () => {
    for (const name of ["lockFaqOrganization", "countFaqItemAsked", "closeFaqUnanswered"]) {
      seedUnanswered();
      seedItem();
      h.failing = name;
      await expect(
        applyTriageOutcome(tx, request(), { outcome: "match", item_id: CANDIDATE }),
      ).rejects.toThrow("the database is not there");
    }
  });
});
