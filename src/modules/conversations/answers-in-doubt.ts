/**
 * The answers of the AI, as they were or edited by a person, that the
 * customer may have received and that their conversation does not show: what
 * `in-doubt.ts` says besides the messages people wrote. An answer is one of
 * these whatever became of it since: it waits, it was rejected so that a
 * person answers in its place, it expired, the channel refused a later try,
 * or another text of it was sent.
 *
 * One entry is one text of one answer. Two tries at the same text are the
 * same entry, and none once the conversation shows that text: a second copy
 * is not told, one that is nowhere to be read is.
 *
 * What says how a try ended is the delivery's own record (`metaapi_send`,
 * under the execution's id): the last one written between the try and the
 * next. A try with none is running, or its request died. The text of a try is
 * in the execution (`result_payload`): the AI's own, or the one its decision
 * noted (`SendingNote.tries`).
 *
 * Which executions are asked about. The tries of the last day, by the trail's
 * index of the organization and the day. With `since`, which reads further
 * back, only the ones the conversation's own trail names: those that left the
 * AI with it, handed over or taken.
 *
 * The texts are compared inside the database, and leave it only when asked
 * for (`withText`): the list of the conversations reads none.
 *
 * Reads only: nothing here writes, and nothing here logs.
 */
import { sql } from "drizzle-orm";

import { attemptAuthor } from "@/modules/approvals/decide.repository.js";

import type { PersonAuthor } from "./person-routes.js";
import { HANDOFF_ACTIONS, TAKEN_BY_PERSON } from "./policy.js";
import type { ConversationsDbOrTx } from "./repository.js";

/** One try at sending a text of an answer. */
export interface AnswerTry {
  id: string;
  at: Date;
  /** How long ago it was recorded, by the database's clock. */
  ageMs: number;
  /** How it ended; null while it runs, and for one whose request died. */
  end: { code: string | null } | null;
}

/** A text of an answer that the customer may have and the conversation does not show. */
export interface AnswerInDoubt {
  conversationId: string;
  /** Who wrote the text, for one a person edited; null for the AI's own, and for a person nobody recorded. */
  author: PersonAuthor | null;
  edited: boolean;
  /** The text; null when it is not known, or was not asked for. */
  text: string | null;
  /** When it was first tried. */
  firstAt: Date;
  /** The tries that may have delivered it, the newest first: never empty. */
  tries: AnswerTry[];
}

type Raw = Record<string, unknown>;

const texts = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

export async function readAnswersInDoubt(
  db: ConversationsDbOrTx,
  organizationId: string,
  conversationIds: readonly string[],
  options: { since?: Date; withText?: boolean } = {},
): Promise<AnswerInDoubt[]> {
  if (conversationIds.length === 0) return [];
  const { since, withText = false } = options;
  const conversations = texts(conversationIds);
  const lastDay = sql`now() - interval '24 hours'`;
  const from = since === undefined ? lastDay : sql`${since.toISOString()}::timestamptz`;
  const namedByTheConversation =
    since === undefined
      ? sql``
      : sql`UNION
            SELECT COALESCE(o.execution_id, (o.after_json->>'execution_id')::uuid)
              FROM audit_events o
             WHERE o.organization_id = ${organizationId}
               AND o.entity_type = 'conversation' AND o.entity_id IN (${conversations})
               AND o.action IN (${texts([...HANDOFF_ACTIONS, TAKEN_BY_PERSON])})
               AND o.created_at > ${from}`;
  const res = await db.execute(
    sql`WITH asked AS MATERIALIZED (
          SELECT a.entity_id AS id
            FROM audit_events a
           WHERE a.organization_id = ${organizationId} AND a.created_at > ${lastDay}
             AND a.entity_type = 'execution' AND a.action = 'execution.send_attempted'
          ${namedByTheConversation}
        ),
        answers AS MATERIALIZED (
          SELECT e.id, e.conversation_id, cps.conversation_key,
                 e.result_payload->>'response_text' AS response_text,
                 e.result_payload->'sending'->'tries' AS noted
            FROM (SELECT DISTINCT id FROM asked) asked
            JOIN executions e ON e.id = asked.id AND e.organization_id = ${organizationId}
            LEFT JOIN conversation_pipeline_state cps
              ON cps.conversation_id = e.conversation_id
             AND cps.organization_id = e.organization_id
           WHERE e.conversation_id IN (${conversations})
        ),
        tries AS (
          SELECT answers.id AS execution_id, a.id, a.created_at, a.actor_type, a.actor_id, a.after_json,
                 (a.after_json->>'edited' = 'true') IS TRUE AS edited,
                 lead(a.created_at) OVER (PARTITION BY a.entity_id ORDER BY a.created_at, a.id)
                   AS next_at,
                 (jsonb_typeof(answers.noted) = 'object' AND answers.noted ? a.id::text) IS TRUE
                   AS is_noted,
                 CASE WHEN jsonb_typeof(answers.noted) = 'object' AND answers.noted ? a.id::text
                      THEN answers.noted->>a.id::text
                      WHEN (a.after_json->>'edited' = 'true') IS TRUE THEN NULL
                      ELSE answers.response_text END AS text
            FROM answers
            JOIN audit_events a
              ON a.entity_type = 'execution' AND a.entity_id = answers.id
             AND a.organization_id = ${organizationId}
             AND a.action = 'execution.send_attempted' AND a.created_at > ${from}
        )
        SELECT answers.conversation_id, answers.id AS execution_id,
               tries.id, tries.actor_type, tries.actor_id::text AS actor_id, tries.after_json,
               tries.edited, md5(tries.text) AS same_text,
               ${withText ? sql`tries.text` : sql`NULL::text`} AS text,
               (extract(epoch FROM tries.created_at) * 1000)::float8 AS at_ms,
               (extract(epoch FROM clock_timestamp() - tries.created_at) * 1000)::float8 AS age_ms,
               ended.action AS end_action, ended.error_code, ended.unconfirmed,
               EXISTS (SELECT 1 FROM message_records m
                        WHERE m.conversation_key = answers.conversation_key
                          AND m.direction = 'outgoing'
                          AND m.sender_snapshot_json->>'execution_id' = answers.id::text
                          AND (m.external_message_id = ended.provider_message_id
                               OR m.content_text = tries.text
                               -- A try from before its text was noted, of an answer that
                               -- was sent: nothing says that it was another text.
                               OR (tries.text IS NULL AND NOT tries.is_noted))) AS shown
          FROM tries
          JOIN answers ON answers.id = tries.execution_id
          LEFT JOIN LATERAL (
                 SELECT s.action, s.after_json->>'error_code' AS error_code,
                        s.after_json->>'provider_message_id' AS provider_message_id,
                        (s.after_json->>'send_unconfirmed' = 'true') IS TRUE AS unconfirmed
                   FROM audit_events s
                  WHERE s.entity_type = 'metaapi_send' AND s.entity_id = answers.id
                    AND s.organization_id = ${organizationId}
                    AND s.created_at >= tries.created_at
                    AND (tries.next_at IS NULL OR s.created_at < tries.next_at)
                  ORDER BY s.created_at DESC
                  LIMIT 1
               ) ended ON TRUE
         ORDER BY tries.created_at DESC, tries.id DESC`,
  );

  /** By execution and text, the newest try first. */
  const byText = new Map<string, Raw[]>();
  for (const row of res.rows as Raw[]) {
    const key = `${String(row["execution_id"])} ${String(row["same_text"])}`;
    byText.set(key, [...(byText.get(key) ?? []), row]);
  }
  return [...byText.values()].flatMap((rows): AnswerInDoubt[] => {
    if (rows.some((row) => row["shown"] === true)) return [];
    const maybe = rows.filter(
      (row) =>
        row["end_action"] === null ||
        row["end_action"] === "metaapi.send.success" ||
        row["unconfirmed"] === true,
    );
    if (maybe.length === 0) return [];
    const first = rows.at(-1)!;
    return [
      {
        conversationId: String(first["conversation_id"]),
        author: first["edited"] === true ? attemptAuthor(first) : null,
        edited: first["edited"] === true,
        text: typeof first["text"] === "string" ? first["text"] : null,
        firstAt: new Date(Number(first["at_ms"])),
        tries: maybe.map((row) => ({
          id: String(row["id"]),
          at: new Date(Number(row["at_ms"])),
          ageMs: Number(row["age_ms"]),
          end:
            row["end_action"] === null
              ? null
              : {
                  code:
                    row["end_action"] === "metaapi.send.success"
                      ? null
                      : String(row["error_code"] ?? "UNKNOWN"),
                },
        })),
      },
    ];
  });
}
