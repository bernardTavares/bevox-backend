/**
 * The reports of the auditor of an organization's FAQ and its findings
 * (`ai.audit`, harness contract 1.6.0).
 *
 * The auditor looks for problems between the items of an organization: two
 * or more items that contradict each other, that repeat each other, or that
 * can be mistaken for each other. A person asks for a report; the harness
 * compares the items that are alike and answers findings, each about some
 * items at the version that was read, with a severity, an explanation and
 * sometimes a fix it proposes. The backend keeps the findings, shows them,
 * lets a person set one aside, and marks one outdated when a text it was
 * about is no longer current. Applying a fix is not done here: it is
 * `audit-actions.ts`.
 *
 * A report is an AI request (`faq_ai_requests`, kind `audit`) and a row of
 * `faq_audit_runs` with the same id. The request itself (one at a time, its
 * limit, its row, its job on the batch queue, its deadline) is opened and
 * closed by `ai-requests.ts`, which calls these:
 *
 *  - `prepareAuditReport`: what the transaction that opens a report does
 *    once the limit let it through: what the report is asked with, or why it
 *    is not asked for.
 *  - `checkAuditResult`: whether a done result agrees with what the tables
 *    hold, in the transaction that closes the request and before the
 *    statement that closes it. A result that does not closes the request as
 *    failed, and nothing of it is written.
 *  - `applyAuditResult`: what a done result changes, in that same
 *    transaction: the findings that are new, the counts of the report, and
 *    one audit event when a finding was written.
 *
 * What makes a finding outdated is every transition of an item it names
 * (`outdateItemFindings`, called by `service.ts` in the transaction of the
 * transition). A new report never closes a finding it did not find again.
 *
 * And what the routes call: `listAuditRuns` and `listAuditFindings`, which
 * ask for the role that reads the FAQ, and `ignoreAuditFinding`, which asks
 * for `FAQ_MINIMUM.manage_audit`. `summarizeAudit` is what the summary of the
 * FAQ says of the auditor.
 *
 * The explanation of a finding and the text of its fix are the
 * organization's content. They go from the result to the rows of the
 * findings and nowhere else: nothing here hands one to a log line, an error
 * or the request row, which keeps counts only.
 */

import { getDb } from "@/db/client.js";
import {
  KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS,
  KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS,
  type AiAuditPayload,
  type AiAuditResult,
} from "@/integration/knowledge-messages.schema.js";
import { writeAuditEvent } from "@/shared/audit-trail.js";
import { errors } from "@/shared/errors.js";
import { uuidv7 } from "@/shared/uuid.js";

import {
  auditedVersion,
  auditFindingIdentity,
  auditFindingItemIds,
  auditFindingStale,
  auditItemsKey,
  planAuditReport,
  sortAuditFindings,
} from "./audit-policy.js";
import {
  faqAuditRunExists,
  insertFaqAuditFindings,
  insertFaqAuditRun,
  keepFaqAuditCounts,
  listFaqAuditFindingsPage,
  listFaqAuditInReview,
  listFaqAuditKnownFindings,
  listFaqAuditPublished,
  listFaqAuditRunsPage,
  lockFaqAuditFinding,
  lockFaqAuditItems,
  outdateFaqAuditFindings,
  readFaqAuditFinding,
  setFaqAuditFindingIgnored,
  setFaqAuditRunCounts,
  summarizeFaqAudit,
  type FaqAuditFindingView,
  type FaqAuditReportRow,
  type FaqAuditRunCounts,
  type FaqAuditRunRow,
  type FaqAuditSummaryRow,
} from "./audit.repository.js";
import { findFaqItemsOfOrganization } from "./evaluation.repository.js";
import { faqAuthorRef, faqCallerReason, requireFaqMinimum, type FaqCaller } from "./policy.js";
import {
  isFaqId,
  lockFaqOrganization,
  type FaqAiRequestRow,
  type FaqDbOrTx,
  type FaqItemView,
} from "./repository.js";
import {
  checkFaqInput,
  faqAuditFindingListQuerySchema,
  faqItemStateOf,
  type FaqAuditFindingListFilters,
} from "./schemas.js";

export type {
  FaqAuditFindingOrigin,
  FaqAuditFindingState,
  FaqAuditFindingType,
  FaqAuditSeverity,
} from "./audit-policy.js";
export type {
  FaqAuditFindingView,
  FaqAuditRunRow,
  FaqAuditSummaryRow,
} from "./audit.repository.js";

const PER_PAGE_MAX = 100;

// ----- Opening a report -----

/** What the transaction that opens a report is left with. */
export type FaqAuditReportPreparation =
  | { ready: false; reason: "nothing_to_compare" }
  | { ready: false; reason: "too_many_items"; limit: number }
  | {
      ready: true;
      /** Carries the text of the items in review: for the job, and nothing else. */
      payload: AiAuditPayload;
      /**
       * Writes the report, with the id of its request and what it was asked
       * with, once the request row exists. Returns the report as an answer
       * shows it.
       */
      opened(request: FaqAiRequestRow): Promise<FaqAuditRunRow>;
    };

/** A report as an answer shows it, from its own row and the row of its request. */
function runOf(report: FaqAuditReportRow, request: FaqAiRequestRow): FaqAuditRunRow {
  return {
    ...report,
    state: request.state,
    error_code: request.error_code,
    requested_by_type: request.requested_by_type,
    requested_by_id: request.requested_by_id,
    deadline_at: request.deadline_at,
    finished_at: request.finished_at,
  };
}

/**
 * What the transaction that opens a report does, under the organization's
 * FAQ lock, which the caller holds, and after the limit let the report
 * through: it reads what the report is asked with (`planAuditReport`).
 *
 *  - the published items: every item that is not archived and has a
 *    published version, at that version, whatever pending change it has. One
 *    more than a request carries is read, which is enough to know there are
 *    too many: then there is no report (`too_many_items`), because a report
 *    never leaves published items out without saying so;
 *  - the items in review: the ones with nothing published whose pending
 *    version is in review, with the text of that version, the ones submitted
 *    last first, at most as many as a request carries; how many did not fit
 *    is counted;
 *  - with fewer than two items in all there is nothing to compare
 *    (`nothing_to_compare`).
 *
 * Nothing is written until the caller has inserted the request row and
 * calls `opened` with it: then the report is inserted with the same id and
 * the three counts of what it was asked with.
 */
export async function prepareAuditReport(
  tx: FaqDbOrTx,
  organizationId: string,
  v: { locale: string | null },
): Promise<FaqAuditReportPreparation> {
  const published = await listFaqAuditPublished(
    tx,
    organizationId,
    KNOWLEDGE_AUDIT_PUBLISHED_MAX_ITEMS + 1,
  );
  const inReview = await listFaqAuditInReview(
    tx,
    organizationId,
    KNOWLEDGE_AUDIT_IN_REVIEW_MAX_ITEMS,
  );
  const plan = planAuditReport({
    locale: v.locale,
    published,
    inReview: inReview.rows,
    inReviewTotal: inReview.total,
  });
  if (!plan.ready) return plan;

  return {
    ready: true,
    payload: plan.payload,
    async opened(request) {
      const report = await insertFaqAuditRun(tx, {
        id: request.id,
        organizationId,
        publishedCount: plan.publishedCount,
        inReviewCount: plan.inReviewCount,
        inReviewLeftOut: plan.inReviewLeftOut,
      });
      return runOf(report, request);
    },
  };
}

// ----- The result of a report -----

/**
 * What became of a report's result, as counts: what the report and its
 * request keep, and what a log line may say. Never a text.
 */
export interface FaqAuditApplied extends FaqAuditRunCounts {
  /** The findings the result brought. */
  findings: number;
}

/**
 * Whether the done result of a report agrees with what the tables hold, in
 * the transaction that closes its request and before the statement that
 * closes it. Returns the first fault, or null:
 *
 *  - the request has no report;
 *  - a finding names an item that is not the organization's.
 *
 * `issue` is a short code and `field` a path: never a value.
 */
export async function checkAuditResult(
  tx: FaqDbOrTx,
  request: { id: string; organization_id: string },
  result: AiAuditResult,
): Promise<{ issue: string; field: string } | null> {
  if (!(await faqAuditRunExists(tx, request.organization_id, request.id))) {
    return { issue: "no_report", field: "request_id" };
  }
  const own = new Set(
    [
      ...(await findFaqItemsOfOrganization(
        tx,
        request.organization_id,
        auditFindingItemIds(result.findings),
      )),
    ].map((id) => id.toLowerCase()),
  );
  for (const [findingAt, finding] of result.findings.entries()) {
    for (const [itemAt, entry] of finding.items.entries()) {
      if (!own.has(entry.item_id.toLowerCase())) {
        return { issue: "unknown_item", field: `findings.${findingAt}.items.${itemAt}.item_id` };
      }
    }
  }
  return null;
}

/**
 * Applies the done result of a report, in the transaction that closed its
 * request, once `checkAuditResult` found no fault in it.
 *
 * It takes the organization's FAQ lock, and then locks the rows of the items
 * the findings name, in the order of their ids. A transition of an item
 * locks the item's row, and a publication takes the organization's lock
 * first: this order cannot deadlock with them, and no item changes between
 * what is read here and what is written.
 *
 * Then, with the audited version of each of those items as it is now
 * (`sortAuditFindings`):
 *
 *  - a finding about a version that is no longer the audited one is stale:
 *    counted, not written;
 *  - a finding the organization already has, open or ignored, with the same
 *    type about the same versions of the same items, is known: counted, not
 *    written. So is the second of two such findings of one result;
 *  - every other finding is written, `open`, of origin `report`, with the
 *    report it came from, in one statement.
 *
 * The report takes what the harness counted and what was done here, and its
 * request keeps the same counts and nothing else of the result. When at
 * least one finding was written, one audit event of the organization says
 * so, by the system, with the three counts and no text.
 *
 * An unexpected error is thrown, for the caller's transaction to be undone:
 * the request stays open and the result is tried again.
 */
export async function applyAuditResult(
  tx: FaqDbOrTx,
  request: Pick<FaqAiRequestRow, "id" | "organization_id">,
  result: AiAuditResult,
): Promise<FaqAuditApplied> {
  const organizationId = request.organization_id;
  await lockFaqOrganization(tx, organizationId);
  const items = await lockFaqAuditItems(tx, organizationId, auditFindingItemIds(result.findings));
  const audited = new Map<string, string | null>(
    items.map((item) => [item.item_id.toLowerCase(), auditedVersion(item)?.id ?? null]),
  );

  // Only a finding that is not stale can be a known one.
  const keys = new Set<string>();
  for (const finding of result.findings) {
    if (!auditFindingStale(finding.items, audited)) keys.add(auditItemsKey(finding.items));
  }
  const known = new Set(
    (await listFaqAuditKnownFindings(tx, organizationId, [...keys])).map((finding) =>
      auditFindingIdentity(finding.type, finding.items_key),
    ),
  );
  const sorted = sortAuditFindings(result.findings, { audited, known });
  const inserted = await insertFaqAuditFindings(tx, {
    organizationId,
    runId: request.id,
    findings: sorted.written.map((finding) => ({ ...finding, id: uuidv7() })),
  });

  const counts: FaqAuditRunCounts = {
    audited: result.audited,
    skipped: result.skipped,
    groups: result.groups,
    groups_left_out: result.groups_left_out,
    findings_left_out: result.findings_left_out,
    findings_new: inserted,
    // A finding the statement left as it was is one the organization has open.
    findings_known: sorted.known + (sorted.written.length - inserted),
    findings_stale: sorted.stale,
  };
  if (!(await setFaqAuditRunCounts(tx, { organizationId, runId: request.id, counts }))) {
    throw errors.internal("faq audit: the report to write the counts on was not found");
  }
  // The request was closed, as done, by the statement before this function.
  if (!(await keepFaqAuditCounts(tx, { organizationId, requestId: request.id, counts }))) {
    throw errors.internal("faq audit: the report's request to keep the counts on was not found");
  }
  if (inserted > 0) {
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_audit_run",
        entityId: request.id,
        action: "faq.audit_findings_reported",
        before: null,
        after: {
          findings_new: counts.findings_new,
          findings_known: counts.findings_known,
          findings_stale: counts.findings_stale,
        },
      },
      { kind: "system" },
    );
  }
  return { ...counts, findings: result.findings.length };
}

// ----- What makes a finding outdated -----

/**
 * Marks as outdated the findings that are about a text of the item that is
 * no longer current, in the transaction of a transition of the item, after
 * the writes of the transition and with the item's row locked. `view` is the
 * item as it is after those writes.
 *
 *  - The open findings that name the item with a version that is not its
 *    audited version now (`auditedVersion`) become `outdated`, by the
 *    system. A publication that turns a version in review into the published
 *    one keeps the version's id and its text: its findings stay.
 *  - `leftReviewVersionId` is the version a return to draft took out of
 *    review: the ignored findings that name it become `outdated` too. Its
 *    text can now change under the same id, and an ignored finding must not
 *    hide a finding about the new text.
 *
 * One statement, whatever the number of findings. No audit event: the event
 * of the transition is its cause. Returns how many findings became outdated.
 */
export async function outdateItemFindings(
  tx: FaqDbOrTx,
  view: FaqItemView,
  leftReviewVersionId: string | null,
): Promise<number> {
  return outdateFaqAuditFindings(tx, {
    organizationId: view.item.organization_id,
    itemId: view.item.id,
    auditedVersionId: auditedVersion(faqItemStateOf(view))?.id ?? null,
    leftReviewVersionId,
  });
}

// ----- Ignoring a finding -----

/**
 * Sets an open finding aside: it becomes `ignored`, with who did it and
 * when, and a new report that finds the same problem between the same
 * versions of the same items does not bring it back.
 *
 * In one transaction, with the finding's row locked: two people who ignore
 * the same finding at once are served one after the other, and the second is
 * refused as for any finding that is not open. The change is recorded as
 * `faq.audit_finding_ignored` (`entity_type` `faq_audit_finding`), with the
 * state before and after and the reason of a staff member.
 *
 * Refuses with `NOT_FOUND` for a finding that is not the organization's (the
 * same as for one that does not exist), and with `FAQ_INVALID_STATE`,
 * `finding_not_open`, for one that is not `open`, naming its state.
 */
export async function ignoreAuditFinding(
  organizationId: string,
  findingId: string,
  caller: FaqCaller,
): Promise<FaqAuditFindingView> {
  requireFaqMinimum(caller, "manage_audit");
  const by = faqAuthorRef(caller.author);

  return getDb().transaction(async (tx) => {
    const found = await lockFaqAuditFinding(tx, organizationId, findingId);
    if (!found) throw errors.notFound("FAQ audit finding", findingId);
    if (found.state !== "open") throw errors.faqAuditFindingNotOpen(found.state);
    if (!(await setFaqAuditFindingIgnored(tx, { organizationId, findingId, by }))) {
      throw errors.internal("faq audit: the finding to ignore was not found under its lock");
    }
    await writeAuditEvent(
      tx,
      {
        organizationId,
        entityType: "faq_audit_finding",
        entityId: findingId,
        action: "faq.audit_finding_ignored",
        reason: faqCallerReason(caller),
        before: { state: found.state },
        after: { state: "ignored" },
      },
      caller.author,
    );
    const view = await readFaqAuditFinding(tx, organizationId, findingId);
    if (!view) throw errors.internal("faq audit: the finding vanished inside its transaction");
    return view;
  });
}

// ----- Reads -----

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

/** A page of the organization's reports, the newest first, and how many there are. */
export async function listAuditRuns(
  organizationId: string,
  page: number,
  perPage: number,
  caller: FaqCaller,
): Promise<{ rows: FaqAuditRunRow[]; total: number }> {
  requireFaqMinimum(caller, "read");
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
  return listFaqAuditRunsPage(getDb(), organizationId, checkPage(page, perPage));
}

/**
 * A page of the organization's findings and how many there are with the same
 * filters: the most severe first, then the newest. Each finding comes with
 * its items: the version it is about, the question of that version, and the
 * item as it stands now.
 */
export async function listAuditFindings(
  organizationId: string,
  filters: FaqAuditFindingListFilters,
  page: number,
  perPage: number,
  caller: FaqCaller,
): Promise<{ rows: FaqAuditFindingView[]; total: number }> {
  requireFaqMinimum(caller, "read");
  if (!isFaqId(organizationId)) throw errors.notFound("Organization", organizationId);
  const checked = checkFaqInput(faqAuditFindingListQuerySchema, filters);
  return listFaqAuditFindingsPage(getDb(), organizationId, checked, checkPage(page, perPage));
}

/**
 * What the summary of the FAQ says of the auditor: how many findings are
 * open, and how many of them are contradictions; the newest report that was
 * done; and the report on its way.
 */
export async function summarizeAudit(
  db: FaqDbOrTx,
  organizationId: string,
): Promise<FaqAuditSummaryRow> {
  return summarizeFaqAudit(db, organizationId);
}
