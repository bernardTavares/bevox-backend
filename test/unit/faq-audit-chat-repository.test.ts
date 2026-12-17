/**
 * Unit — the statements of the conversation with the auditor of an
 * organization's FAQ (src/modules/faq/audit.repository.ts): what each one
 * sends to the database, as text and parameters, and what it makes of the
 * rows that come back. The database handle is a recorder; the statements run
 * against a real Postgres in test/integration/faq-audit-chat.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization;
 *  - the items a message names are read in one statement, with no lock;
 *  - the earlier turns are the ones that have an answer, the last ones, and
 *    come back the oldest first;
 *  - a message is inserted with its request, its author or none, its items
 *    and its finding, and its text travels as a parameter;
 *  - the finding an answer proposes is held against the open ones only, and
 *    is inserted with the origin `chat` and its message, in a statement that
 *    leaves an open finding of the same identity as it is;
 *  - the request of a message keeps counts, and only once it is done;
 *  - the conversation is listed the newest first, of one instant the answer
 *    first, with the items and the findings of the whole page read by joins:
 *    five statements at most, whatever the number of messages.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  findFaqAuditOpenFinding,
  insertFaqAuditChatFinding,
  insertFaqAuditMessage,
  keepFaqAuditChatCounts,
  listFaqAuditChatTurns,
  listFaqAuditMessagesPage,
  readFaqAuditItems,
  readFaqAuditMessage,
  type FaqAuditChatCounts,
} from "@/modules/faq/audit.repository.js";
import type { FaqDbOrTx } from "@/modules/faq/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b3020a500000";
const ITEM = "01890a5d-ac96-774b-bcce-b3020a500001";
const OTHER_ITEM = "01890a5d-ac96-774b-bcce-b3020a500002";
const VERSION = "01890a5d-ac96-774b-bcce-b3020a500003";
const OTHER_VERSION = "01890a5d-ac96-774b-bcce-b3020a500004";
const REQUEST = "01890a5d-ac96-774b-bcce-b3020a500005";
const FINDING = "01890a5d-ac96-774b-bcce-b3020a500006";
const MESSAGE = "01890a5d-ac96-774b-bcce-b3020a500007";
const ANSWER = "01890a5d-ac96-774b-bcce-b3020a500008";
const USER_ID = "01890a5d-ac96-774b-bcce-b3020a500009";
const PG_TEXT = "2026-03-01 12:30:45.123+00";
const ISO = "2026-03-01T12:30:45.123Z";
/** The deadline of the request of a turn, as the driver hands it and as it is shown. */
const DEADLINE_PG_TEXT = "2026-03-01 12:32:45.123+00";
const DEADLINE_ISO = "2026-03-01T12:32:45.123Z";

/** In every message, and in the explanation and the fix of a finding: content. */
const MARKER = "MARKER-audit-chat-statement-7b1c";

const execute = vi.fn();
const db = { execute } as unknown as FaqDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

const MESSAGE_COLUMNS =
  "m.id, m.organization_id, m.role, m.text, m.request_id, m.author_type, m.author_id, m.item_ids, m.finding_id, m.created_at";

const MESSAGES_OF = `SELECT ${MESSAGE_COLUMNS}, a.state AS request_state, a.error_code AS request_error_code, a.deadline_at AS request_deadline_at FROM faq_audit_messages m JOIN faq_ai_requests a ON a.id = m.request_id AND a.organization_id = m.organization_id WHERE m.organization_id = $1`;

const ITEMS_OF_MESSAGES =
  "SELECT m.id AS message_id, u.item_id, h.question, (i.archived_at IS NOT NULL) AS archived, pub.id AS published_version_id, pen.state AS pending_state FROM faq_audit_messages m CROSS JOIN LATERAL unnest(m.item_ids) WITH ORDINALITY AS u(item_id, ord) JOIN faq_items i ON i.id = u.item_id AND i.organization_id = m.organization_id LEFT JOIN faq_item_versions pub ON pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published' LEFT JOIN faq_item_versions pen ON pen.item_id = i.id AND pen.organization_id = i.organization_id AND pen.state IN ('draft', 'in_review') JOIN LATERAL ( SELECT hv.question FROM faq_item_versions hv WHERE hv.item_id = i.id AND hv.organization_id = i.organization_id ORDER BY CASE WHEN hv.state IN ('draft', 'in_review') THEN 0 WHEN hv.state = 'published' THEN 1 ELSE 2 END, hv.number DESC LIMIT 1 ) h ON true WHERE m.organization_id = $1 AND m.id = ANY(";

const FINDING_COLUMNS =
  "f.id, f.organization_id, f.origin, f.run_id, f.type, f.severity, f.state, f.explanation, f.item_ids, f.version_ids, f.fix_kind, f.fix_item_id, f.fix_archive_item_ids, f.fix_question, f.fix_answer, f.state_changed_at, f.state_changed_by_type, f.state_changed_by_id, f.applied_version_id, f.created_at";

const ITEMS_OF_FINDINGS =
  "SELECT f.id AS finding_id, u.item_id, u.version_id, v.question, (i.archived_at IS NOT NULL) AS archived, pub.id AS published_version_id, pen.state AS pending_state FROM faq_audit_findings f CROSS JOIN LATERAL unnest(f.item_ids, f.version_ids) WITH ORDINALITY AS u(item_id, version_id, ord)";

/** The message of a person, as the driver hands its row with its request. */
const QUESTION_ROW = {
  id: MESSAGE,
  organization_id: ORG,
  role: "user",
  text: `What do we have about cancelling? ${MARKER}`,
  request_id: REQUEST,
  author_type: "user",
  author_id: USER_ID,
  item_ids: [ITEM, OTHER_ITEM],
  finding_id: null,
  created_at: PG_TEXT,
  request_state: "done",
  request_error_code: null,
  request_deadline_at: DEADLINE_PG_TEXT,
};

/** The answer to it, which points at a finding. */
const ANSWER_ROW = {
  id: ANSWER,
  organization_id: ORG,
  role: "assistant",
  text: `Two items talk about cancelling. ${MARKER}`,
  request_id: REQUEST,
  author_type: null,
  author_id: null,
  item_ids: [OTHER_ITEM],
  finding_id: FINDING,
  created_at: PG_TEXT,
  request_state: "done",
  request_error_code: null,
  request_deadline_at: DEADLINE_PG_TEXT,
};

/** The finding the answer points at, as the driver hands its row. */
const FINDING_ROW = {
  id: FINDING,
  organization_id: ORG,
  origin: "chat",
  run_id: null,
  type: "contradiction",
  severity: "high",
  state: "open",
  explanation: `The two items disagree. ${MARKER}`,
  item_ids: [ITEM, OTHER_ITEM],
  version_ids: [VERSION, OTHER_VERSION],
  fix_kind: null,
  fix_item_id: null,
  fix_archive_item_ids: null,
  fix_question: null,
  fix_answer: null,
  state_changed_at: null,
  state_changed_by_type: null,
  state_changed_by_id: null,
  applied_version_id: null,
  created_at: PG_TEXT,
};

const COUNTS: FaqAuditChatCounts = {
  cited_items: 2,
  cited_dropped: 1,
  proposal: true,
  proposal_kept: true,
  proposal_outcome: "written",
};

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

// ----- Sending a message -----

describe("readFaqAuditItems", () => {
  it("reads what says which text of each item is audited, in one statement and with no lock", async () => {
    execute.mockResolvedValueOnce({
      rows: [
        {
          item_id: ITEM,
          archived: false,
          published_version_id: VERSION,
          pending_version_id: OTHER_VERSION,
          pending_state: "in_review",
        },
        {
          item_id: OTHER_ITEM,
          archived: true,
          published_version_id: null,
          pending_version_id: null,
          pending_state: null,
        },
      ],
    });

    const rows = await readFaqAuditItems(db, ORG, [OTHER_ITEM, ITEM]);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT i.id AS item_id, (i.archived_at IS NOT NULL) AS archived, pub.id AS published_version_id, pen.id AS pending_version_id, pen.state AS pending_state FROM faq_items i LEFT JOIN faq_item_versions pub ON pub.item_id = i.id AND pub.organization_id = i.organization_id AND pub.state = 'published' LEFT JOIN faq_item_versions pen ON pen.item_id = i.id AND pen.organization_id = i.organization_id AND pen.state IN ('draft', 'in_review') WHERE i.organization_id = $1 AND i.id = ANY(ARRAY[$2, $3]::uuid[]) ORDER BY i.id",
    );
    expect(params).toEqual([ORG, OTHER_ITEM, ITEM]);
    expect(sql).not.toContain("FOR UPDATE");
    // No text of an item is read to send a message.
    expect(sql).not.toContain("question");
    expect(rows).toEqual([
      {
        item_id: ITEM,
        archived: false,
        published: { id: VERSION },
        pending: { id: OTHER_VERSION, state: "in_review" },
      },
      { item_id: OTHER_ITEM, archived: true, published: null, pending: null },
    ]);
  });

  it("with no id, or an id that is no UUID, sends nothing", async () => {
    expect(await readFaqAuditItems(db, ORG, [])).toEqual([]);
    expect(await readFaqAuditItems(db, ORG, ["abc"])).toEqual([]);
    expect(await readFaqAuditItems(db, "abc", [ITEM])).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("listFaqAuditChatTurns", () => {
  it("reads the last turns that have an answer, and hands them the oldest first", async () => {
    execute.mockResolvedValueOnce({
      rows: [
        { question: `Newest? ${MARKER}`, answer: `Three. ${MARKER}` },
        { question: "Middle?", answer: "Two." },
        { question: "Oldest?", answer: "One." },
      ],
    });

    const turns = await listFaqAuditChatTurns(db, ORG, 10);

    const { sql, params } = sent();
    // The answer is joined, not looked up: a message with none is in no turn.
    expect(sql).toBe(
      "SELECT u.text AS question, a.text AS answer FROM faq_audit_messages u JOIN faq_audit_messages a ON a.request_id = u.request_id AND a.organization_id = u.organization_id AND a.role = 'assistant' WHERE u.organization_id = $1 AND u.role = 'user' ORDER BY u.created_at DESC, u.id DESC LIMIT $2",
    );
    expect(params).toEqual([ORG, 10]);
    expect(turns).toEqual([
      { question: "Oldest?", answer: "One." },
      { question: "Middle?", answer: "Two." },
      { question: `Newest? ${MARKER}`, answer: `Three. ${MARKER}` },
    ]);
  });

  it("with none, an organization that is no UUID or no turn asked for: no turn", async () => {
    expect(await listFaqAuditChatTurns(db, ORG, 10)).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await listFaqAuditChatTurns(db, "abc", 10)).toEqual([]);
    expect(await listFaqAuditChatTurns(db, ORG, 0)).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("insertFaqAuditMessage", () => {
  const INSERT =
    "INSERT INTO faq_audit_messages (id, organization_id, role, text, request_id, author_type, author_id, item_ids, finding_id) VALUES ";
  const RETURNING =
    " RETURNING id, organization_id, role, text, request_id, author_type, author_id, item_ids, finding_id, created_at";

  it("inserts the message of a person, with who wrote it and the items named", async () => {
    const {
      request_state: _state,
      request_error_code: _code,
      request_deadline_at: _deadline,
      ...row
    } = QUESTION_ROW;
    execute.mockResolvedValueOnce({ rows: [row] });

    const message = await insertFaqAuditMessage(db, {
      id: MESSAGE,
      organizationId: ORG,
      role: "user",
      text: QUESTION_ROW.text,
      requestId: REQUEST,
      author: { type: "user", id: USER_ID },
      itemIds: [ITEM, OTHER_ITEM],
      findingId: null,
    });

    const { sql, params } = sent();
    expect(sql).toBe(
      `${INSERT}($1, $2, $3, $4, $5, $6, $7, ARRAY[$8, $9]::uuid[], $10)${RETURNING}`,
    );
    expect(params).toEqual([
      MESSAGE,
      ORG,
      "user",
      QUESTION_ROW.text,
      REQUEST,
      "user",
      USER_ID,
      ITEM,
      OTHER_ITEM,
      null,
    ]);
    // The text travels as a parameter, never in the statement.
    expect(sql).not.toContain(MARKER);
    expect(message).toEqual({ ...row, created_at: new Date(ISO) });
  });

  it("inserts an answer with no author, no item and the finding it points at", async () => {
    const {
      request_state: _state,
      request_error_code: _code,
      request_deadline_at: _deadline,
      ...row
    } = ANSWER_ROW;
    execute.mockResolvedValueOnce({ rows: [{ ...row, item_ids: [] }] });

    const message = await insertFaqAuditMessage(db, {
      id: ANSWER,
      organizationId: ORG,
      role: "assistant",
      text: ANSWER_ROW.text,
      requestId: REQUEST,
      author: null,
      itemIds: [],
      findingId: FINDING,
    });

    const { sql, params } = sent();
    expect(sql).toBe(`${INSERT}($1, $2, $3, $4, $5, $6, $7, '{}'::uuid[], $8)${RETURNING}`);
    expect(params).toEqual([
      ANSWER,
      ORG,
      "assistant",
      ANSWER_ROW.text,
      REQUEST,
      null,
      null,
      FINDING,
    ]);
    expect(message).toMatchObject({
      role: "assistant",
      author_type: null,
      author_id: null,
      item_ids: [],
      finding_id: FINDING,
    });
  });

  it("a message that does not come back is a server fault", async () => {
    await expect(
      insertFaqAuditMessage(db, {
        id: MESSAGE,
        organizationId: ORG,
        role: "user",
        text: "x",
        requestId: REQUEST,
        author: { type: "system", id: null },
        itemIds: [],
        findingId: null,
      }),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });
});

// ----- The answer -----

describe("findFaqAuditOpenFinding", () => {
  it("looks for the open finding of that type about that set of versions, and no other state", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: FINDING }] });

    expect(await findFaqAuditOpenFinding(db, ORG, { type: "overlap", itemsKey: "k1" })).toBe(
      FINDING,
    );

    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT f.id FROM faq_audit_findings f WHERE f.organization_id = $1 AND f.state = 'open' AND f.type = $2 AND f.items_key = $3 LIMIT 1",
    );
    expect(params).toEqual([ORG, "overlap", "k1"]);
    // An ignored finding does not hold a proposal back.
    expect(sql).not.toContain("ignored");
  });

  it("with none, or an organization that is no UUID: null", async () => {
    expect(await findFaqAuditOpenFinding(db, ORG, { type: "overlap", itemsKey: "k1" })).toBeNull();
    expect(
      await findFaqAuditOpenFinding(db, "abc", { type: "overlap", itemsKey: "k1" }),
    ).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe("insertFaqAuditChatFinding", () => {
  const base = {
    id: FINDING,
    type: "contradiction" as const,
    severity: "high" as const,
    explanation: `The two items disagree. ${MARKER}`,
    itemIds: [ITEM, OTHER_ITEM],
    versionIds: [VERSION, OTHER_VERSION],
    itemsKey: "k1",
  };
  const INSERT =
    "INSERT INTO faq_audit_findings (id, organization_id, origin, message_id, type, severity, explanation, item_ids, version_ids, items_key, fix_kind, fix_item_id, fix_archive_item_ids, fix_question, fix_answer) VALUES ";

  it("inserts the finding, open by default and of origin chat, with the message that proposed it and its fix", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: FINDING }] });

    const inserted = await insertFaqAuditChatFinding(db, {
      organizationId: ORG,
      messageId: ANSWER,
      finding: {
        ...base,
        fix: {
          kind: "merge",
          itemId: ITEM,
          archiveItemIds: [OTHER_ITEM],
          question: `Q ${MARKER}`,
          answer: `A ${MARKER}`,
        },
      },
    });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toBe(
      `${INSERT}($1, $2, 'chat', $3, $4, $5, $6, ARRAY[$7, $8]::uuid[], ARRAY[$9, $10]::uuid[], $11, $12, $13, ARRAY[$14]::uuid[], $15, $16) ON CONFLICT DO NOTHING RETURNING id`,
    );
    expect(params).toEqual([
      FINDING,
      ORG,
      ANSWER,
      "contradiction",
      "high",
      `The two items disagree. ${MARKER}`,
      ITEM,
      OTHER_ITEM,
      VERSION,
      OTHER_VERSION,
      "k1",
      "merge",
      ITEM,
      OTHER_ITEM,
      `Q ${MARKER}`,
      `A ${MARKER}`,
    ]);
    // The text travels as parameters, never in the statement.
    expect(sql).not.toContain(MARKER);
    // No report is named, and the state is the column's default.
    expect(sql).not.toContain("run_id");
    expect(sql).not.toContain("state");
    expect(inserted).toBe(true);
  });

  it("a finding with no fix has nothing of one, and one the organization has open is left as it is", async () => {
    expect(
      await insertFaqAuditChatFinding(db, {
        organizationId: ORG,
        messageId: ANSWER,
        finding: { ...base, fix: null },
      }),
    ).toBe(false);

    const { sql, params } = sent();
    expect(sql).toBe(
      `${INSERT}($1, $2, 'chat', $3, $4, $5, $6, ARRAY[$7, $8]::uuid[], ARRAY[$9, $10]::uuid[], $11, $12, $13, NULL, $14, $15) ON CONFLICT DO NOTHING RETURNING id`,
    );
    expect(params.slice(11)).toEqual([null, null, null, null]);
  });
});

describe("keepFaqAuditChatCounts", () => {
  it("writes the counts on the request of a message, only once it is done", async () => {
    execute.mockResolvedValueOnce({ rows: [{ id: REQUEST }] });

    expect(
      await keepFaqAuditChatCounts(db, { organizationId: ORG, requestId: REQUEST, counts: COUNTS }),
    ).toBe(true);

    const { sql, params } = sent();
    expect(sql).toBe(
      "UPDATE faq_ai_requests SET result_json = $1::jsonb WHERE organization_id = $2 AND id = $3 AND kind = 'audit_chat' AND state = 'done' RETURNING id",
    );
    expect(params).toEqual([JSON.stringify(COUNTS), ORG, REQUEST]);
    expect(JSON.parse(String(params[0]))).toEqual(COUNTS);
    expect(
      await keepFaqAuditChatCounts(db, { organizationId: ORG, requestId: REQUEST, counts: COUNTS }),
    ).toBe(false);
  });
});

// ----- Reading the conversation -----

describe("listFaqAuditMessagesPage", () => {
  it("lists the newest first, of one instant the answer first, with the items and the findings of the page read by joins", async () => {
    execute
      .mockResolvedValueOnce({ rows: [ANSWER_ROW, QUESTION_ROW] })
      .mockResolvedValueOnce({ rows: [{ n: 7 }] })
      .mockResolvedValueOnce({
        rows: [
          {
            message_id: ANSWER,
            item_id: OTHER_ITEM,
            question: `Do you take cards? ${MARKER}`,
            archived: true,
            published_version_id: null,
            pending_state: null,
          },
          {
            message_id: MESSAGE,
            item_id: ITEM,
            question: `What are your opening hours? ${MARKER}`,
            archived: false,
            published_version_id: VERSION,
            pending_state: "draft",
          },
          {
            message_id: MESSAGE,
            item_id: OTHER_ITEM,
            question: `Do you take cards? ${MARKER}`,
            archived: true,
            published_version_id: null,
            pending_state: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [FINDING_ROW] })
      .mockResolvedValueOnce({
        rows: [
          {
            finding_id: FINDING,
            item_id: ITEM,
            version_id: VERSION,
            question: "What are your opening hours?",
            archived: false,
            published_version_id: VERSION,
            pending_state: null,
          },
        ],
      });

    const page = await listFaqAuditMessagesPage(db, ORG, { limit: 20, offset: 40 });

    // Five statements, whatever the number of messages.
    expect(execute).toHaveBeenCalledTimes(5);
    expect(sent(0).sql).toBe(
      `${MESSAGES_OF} ORDER BY m.created_at DESC, (m.role = 'assistant') DESC, m.id DESC LIMIT $2 OFFSET $3`,
    );
    expect(sent(0).params).toEqual([ORG, 20, 40]);
    expect(sent(1).sql).toBe(
      "SELECT count(*)::int AS n FROM faq_audit_messages m WHERE m.organization_id = $1",
    );
    expect(sent(1).params).toEqual([ORG]);
    // The items of every message of the page, in the order each names them.
    expect(sent(2).sql).toBe(`${ITEMS_OF_MESSAGES}ARRAY[$2, $3]::uuid[]) ORDER BY m.id, u.ord`);
    expect(sent(2).params).toEqual([ORG, ANSWER, MESSAGE]);
    // The findings the answers point at, each once, and then their items.
    expect(sent(3).sql).toBe(
      `SELECT ${FINDING_COLUMNS} FROM faq_audit_findings f WHERE f.organization_id = $1 AND f.id = ANY(ARRAY[$2]::uuid[])`,
    );
    expect(sent(3).params).toEqual([ORG, FINDING]);
    expect(sent(4).sql.startsWith(ITEMS_OF_FINDINGS)).toBe(true);
    expect(sent(4).params).toEqual([ORG, FINDING]);

    expect(page.total).toBe(7);
    expect(page.rows.map((row) => row.id)).toEqual([ANSWER, MESSAGE]);
    const [answer, question] = page.rows;
    expect(answer).toMatchObject({
      role: "assistant",
      request_id: REQUEST,
      author_type: null,
      author_id: null,
      item_ids: [OTHER_ITEM],
      finding_id: FINDING,
      created_at: new Date(ISO),
      request_state: "done",
      request_error_code: null,
      request_deadline_at: new Date(DEADLINE_ISO),
      items: [
        {
          item_id: OTHER_ITEM,
          question: `Do you take cards? ${MARKER}`,
          archived: true,
          published_version_id: null,
          pending_state: null,
        },
      ],
    });
    expect(answer!.finding).toMatchObject({
      id: FINDING,
      origin: "chat",
      state: "open",
      fix: null,
      items: [{ item_id: ITEM, version_id: VERSION, question: "What are your opening hours?" }],
    });
    expect(question).toMatchObject({
      role: "user",
      author_type: "user",
      author_id: USER_ID,
      finding: null,
      items: [
        { item_id: ITEM, pending_state: "draft", published_version_id: VERSION },
        { item_id: OTHER_ITEM, archived: true },
      ],
    });
  });

  it("with no message: the two statements of the page, and no more", async () => {
    expect(await listFaqAuditMessagesPage(db, ORG, { limit: 20, offset: 0 })).toEqual({
      rows: [],
      total: 0,
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("messages with no item and no finding ask for neither; a failed request shows its code", async () => {
    execute.mockResolvedValueOnce({
      rows: [
        {
          ...QUESTION_ROW,
          item_ids: [],
          request_state: "failed",
          request_error_code: "timeout",
        },
      ],
    });

    const page = await listFaqAuditMessagesPage(db, ORG, { limit: 20, offset: 0 });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(page.rows).toEqual([
      {
        id: MESSAGE,
        organization_id: ORG,
        role: "user",
        text: QUESTION_ROW.text,
        request_id: REQUEST,
        author_type: "user",
        author_id: USER_ID,
        item_ids: [],
        finding_id: null,
        created_at: new Date(ISO),
        request_state: "failed",
        request_error_code: "timeout",
        request_deadline_at: new Date(DEADLINE_ISO),
        items: [],
        finding: null,
      },
    ]);
  });

  it("an item that is no longer there, and a finding that is not the organization's, are not shown", async () => {
    execute
      .mockResolvedValueOnce({ rows: [ANSWER_ROW] })
      .mockResolvedValueOnce({ rows: [{ n: 1 }] })
      // No row for the item, and none for the finding.
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const page = await listFaqAuditMessagesPage(db, ORG, { limit: 20, offset: 0 });

    expect(execute).toHaveBeenCalledTimes(4);
    expect(page.rows[0]).toMatchObject({ items: [], finding: null, finding_id: FINDING });
  });

  it("item ids that are no list are a server fault", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ...QUESTION_ROW, item_ids: "x" }] });
    await expect(listFaqAuditMessagesPage(db, ORG, { limit: 20, offset: 0 })).rejects.toMatchObject(
      { code: "INTERNAL" },
    );
  });
});

describe("readFaqAuditMessage", () => {
  it("reads one message of the organization as the list shows one", async () => {
    execute.mockResolvedValueOnce({ rows: [{ ...QUESTION_ROW, item_ids: [] }] });

    const message = await readFaqAuditMessage(db, ORG, MESSAGE);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(sent().sql).toBe(`${MESSAGES_OF} AND m.id = $2`);
    expect(sent().params).toEqual([ORG, MESSAGE]);
    expect(message).toMatchObject({
      id: MESSAGE,
      request_state: "done",
      request_deadline_at: new Date(DEADLINE_ISO),
      items: [],
      finding: null,
    });
  });

  it("a message that is not the organization's, or an id that is no UUID: null", async () => {
    expect(await readFaqAuditMessage(db, ORG, MESSAGE)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await readFaqAuditMessage(db, ORG, "abc")).toBeNull();
    expect(await readFaqAuditMessage(db, "abc", MESSAGE)).toBeNull();
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
