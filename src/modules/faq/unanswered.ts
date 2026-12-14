/**
 * The FAQ's waiting line: searches of the knowledge base that found nothing
 * while the AI answered a customer (table `faq_unanswered`). They arrive in
 * `knowledge_gaps` of the `/complete` callback (harness contract 1.3.0),
 * already read by `parseKnowledgeGaps`.
 *
 * The text of a search is customer speech. It is written to the waiting line
 * and nowhere else: this module never puts it in a log line, an audit event
 * or an error.
 */

import { getDb } from "@/db/client.js";
import type { KnowledgeGap } from "@/integration/harness-callbacks.schema.js";
import { logger } from "@/shared/logger.js";
import { sqlStateOf } from "@/shared/sqlstate.js";
import { uuidv7 } from "@/shared/uuid.js";

import { insertFaqUnanswered } from "./repository.js";

/** The class of an error, for a log line that must not carry its text. */
function errorClass(err: unknown): string {
  return err instanceof Error ? err.constructor.name : typeof err;
}

/**
 * Stores the searches that found nothing in one execution, one `waiting` row
 * per search. An empty list does nothing.
 *
 * Best effort: never throws. Recording what the AI could not answer must not
 * break the flow that reports it. A failure is logged at error level with
 * the organization, the execution, how many searches were lost, the class of
 * the error and its SQLSTATE; never the error itself, whose text carries the
 * query parameters, and so the customer's words.
 */
export async function recordUnanswered(input: {
  organizationId: string;
  executionId: string;
  conversationId: string | null;
  gaps: readonly KnowledgeGap[];
}): Promise<void> {
  if (input.gaps.length === 0) return;
  try {
    await insertFaqUnanswered(
      getDb(),
      input.gaps.map((gap) => ({
        id: uuidv7(),
        organizationId: input.organizationId,
        executionId: input.executionId,
        conversationId: input.conversationId,
        mode: gap.mode,
        queryText: gap.query,
        bestScore: gap.best_score,
      })),
    );
  } catch (err) {
    try {
      logger().error(
        {
          organization_id: input.organizationId,
          execution_id: input.executionId,
          count: input.gaps.length,
          error: errorClass(err),
          sqlstate: sqlStateOf(err),
        },
        "faq: storing the unanswered searches failed",
      );
    } catch {
      // Nothing left to report with: the searches are lost, the caller goes on.
    }
  }
}
