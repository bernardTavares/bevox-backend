/**
 * The 4 harness → backend callback routes (PRD §10.4). All authenticated
 * via the execution-token plugin (`X-Execution-Token`):
 *
 *   - POST  /api/v1/executions/:id/status   (PATCH kept as alias)
 *   - POST  /api/v1/executions/:id/traces
 *   - POST  /api/v1/executions/:id/stream
 *   - POST  /api/v1/executions/:id/complete   (Marco-1 STUB)
 *
 * The harness is `organization_id`-native (ADR-019): callback bodies carry
 * `organization_id` directly — no translation. `/complete` is a Marco-1 stub:
 * it validates + persists execution state with the ADR-011 concurrency
 * guard, but the inference/proposal/SSE work is deferred to Marco 2.
 */

import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { completeErrorSummary } from "@/modules/executions/attempts.js";
import { resolveComplete } from "@/modules/executions/complete-service.js";
import { releaseGuardAndPromote } from "@/modules/orchestration/guard.js";
import { getRedis } from "@/lib/redis.js";
import { publishRealtime } from "@/modules/realtime/publish.js";
import {
  assertTokenBoundToRoute,
  resolveExecutionToken,
  resolveExecutionTokenAnyStatus,
} from "@/plugins/execution-token.js";
import { errors, isAppError } from "@/shared/errors.js";

import {
  CompleteCallbackSchema,
  StatusCallbackSchema,
  StreamCallbackSchema,
  TracesCallbackSchema,
  type TracesCallbackAnswer,
} from "./harness-callbacks.schema.js";
import {
  applyStatusTransition,
  findExecution,
  findExecutionContext,
  finalizeCompletion,
  handoffAiConversationToQueue,
  insertExecutionAudit,
  lockForCompletion,
  markExecutionDeadLetter,
  storeTraceBatch,
} from "./harness-callbacks.repository.js";
import { judgeTraceBatch } from "./harness-traces.js";

const idParamSchema = z.object({
  id: z.string().uuid(),
});

/** The SQLSTATE of a database error, looked up along its causes. */
function sqlStateOf(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * A dead letter is a failed execution, so it follows the rule of a failed
 * /complete: the conversation goes to the human queue and an audit event
 * records why. Nothing is sent to the customer.
 *
 * Only while the AI still owns the conversation: after a failed /complete it
 * is already in the queue (no second event), and one a person took stays
 * with that person.
 */
async function handoffDeadLetteredConversation(executionId: string): Promise<void> {
  const [execution, context] = await Promise.all([
    findExecution(executionId),
    findExecutionContext(executionId),
  ]);
  // Both exist for an execution that was just transitioned
  // (executions.conversation_id is NOT NULL); otherwise there is no
  // conversation to hand off.
  if (!execution || !context) return;
  await handoffAiConversationToQueue({
    organizationId: execution.organization_id,
    conversationId: context.conversation_id,
    executionId,
    action: "conversation.handoff_execution_failed",
    reason: "dead_letter",
  });
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  // POST /api/v1/executions/:id/status  (PATCH kept as a backward-compatible alias)
  //
  // The harness contract (bevox-agent-harness `openapi/agent-harness-v1.yaml`)
  // declares `post` on /status and the harness sends POST. This route used to
  // be PATCH-only, so every harness status call (running, dead_letter) was a
  // 404. Both methods share one handler.
  //
  // Dead-letter-aware auth (dispatch-contract amendment 2026-06-03, Option 2):
  // the 3 other callbacks keep the default terminal-excluding token resolution;
  // only `status='dead_letter'` resolves regardless of status, because the
  // authoritative dead_letter transition (ADR-019 Amendment 1) must act on
  // terminal executions (e.g. `error`).
  app.route({
    method: ["POST", "PATCH"],
    url: "/api/v1/executions/:id/status",
    preHandler: async (req) => {
      const headerVal = req.headers["x-execution-token"];
      const token = Array.isArray(headerVal) ? headerVal[0] : headerVal;
      if (typeof token !== "string" || token.length === 0) {
        throw errors.unauthenticated("Missing X-Execution-Token header");
      }
      const status = (req.body as { status?: unknown } | undefined)?.status;
      const ctx =
        status === "dead_letter"
          ? await resolveExecutionTokenAnyStatus(token)
          : await resolveExecutionToken(token);
      assertTokenBoundToRoute(req.params, ctx);
      req.executionContext = ctx;
    },
    handler: async (req, reply) => {
      const { id } = idParamSchema.parse(req.params);
      const body = StatusCallbackSchema.parse(req.body);
      if (body.status === "dead_letter") {
        const outcome = await markExecutionDeadLetter(id, body.failedReason);
        if (outcome === "not_found") throw errors.notFound("Execution", id);
        if (outcome === "transitioned") {
          // Handoff BEFORE the release: the release settles a pending open
          // buffer window by the conversation owner, so the window is closed
          // (skipped_owner) instead of being dispatched to the AI.
          // A handoff that fails must not keep the guard held: the harness
          // retry of this callback is an idempotent no-op and would never
          // release it. The failure is logged and the release goes ahead.
          try {
            await handoffDeadLetteredConversation(id);
          } catch (err) {
            req.log.error({ err, execution_id: id }, "dead letter: conversation handoff failed");
          }
          await releaseGuardAndPromote(id, "dead_letter");
        }
        return reply.status(200).send({ ok: true, outcome });
      }
      const ok = await applyStatusTransition(id, body.status, body.attempt);
      if (!ok) throw errors.notFound("Execution", id);
      if (body.status === "cancelled") await releaseGuardAndPromote(id, "cancelled");
      return reply.status(200).send({ ok: true });
    },
  });

  // POST /api/v1/executions/:id/traces (contract 1.2.0)
  //
  // Only a body that is wrong as a whole is refused (400: `traces` not a list,
  // or more than 100 items). Each entry is then judged on its own: the valid
  // ones are stored, the others refused and counted (see harness-traces.ts).
  // Nothing of an entry is logged: only the execution id and counts.
  app.post(
    "/api/v1/executions/:id/traces",
    { preHandler: [app.requireExecutionToken()] },
    async (req, reply) => {
      const { id } = idParamSchema.parse(req.params);
      const body = TracesCallbackSchema.parse(req.body);
      const exec = await findExecution(id);
      if (!exec) throw errors.notFound("Execution", id);
      const judged = judgeTraceBatch(body.traces);

      let answer: TracesCallbackAnswer;
      try {
        answer = await storeTraceBatch(id, exec.organization_id, judged);
      } catch (err) {
        if (isAppError(err)) throw err;
        // A database error carries the query parameters, which hold the
        // entries: log only its SQLSTATE and answer a plain 500.
        req.log.error(
          { execution_id: id, sqlstate: sqlStateOf(err) },
          "traces: storing the batch failed",
        );
        throw errors.internal("Storing the trace batch failed");
      }

      if (answer.rejected > 0) {
        req.log.warn({ execution_id: id, ...answer }, "traces: entries refused");
      }
      if (answer.accepted > 0) {
        // The batch is committed: a publish that fails must not turn it into
        // an error (a resend would store nothing and publish nothing).
        try {
          await publishRealtime(exec.organization_id, "execution.traces", {
            execution_id: id,
            count: answer.accepted,
          });
        } catch (err) {
          req.log.warn(
            { err, execution_id: id, count: answer.accepted },
            "traces: realtime publish failed",
          );
        }
      }
      return reply.status(200).send(answer);
    },
  );

  // POST /api/v1/executions/:id/stream
  app.post(
    "/api/v1/executions/:id/stream",
    { preHandler: [app.requireExecutionToken()] },
    async (req, reply) => {
      const { id } = idParamSchema.parse(req.params);
      const body = StreamCallbackSchema.parse(req.body);
      const exec = await findExecution(id);
      if (!exec) throw errors.notFound("Execution", id);
      const r = getRedis();
      const key = `stream:${id}`;
      // O EXPIRE é um TTL DESLIZANTE de 1h (resetado a cada chunk) de
      // propósito: execuções longas (>1h) não perdem o buffer no meio do
      // stream. A sequência rpush→expire→publishRealtime é fail-loud e
      // não-isolada: se `expire` falha após `rpush` a key fica sem TTL até
      // ser drenada, e um 500 após `rpush` pode duplicar chunks em retry do
      // harness (aceitável: o buffer de stream é observability efêmera; o
      // `index` é carregado para ordenação/dedupe client-side).
      await r.rpush(key, JSON.stringify({ index: body.index, chunk: body.chunk }));
      await r.expire(key, 3600);
      await publishRealtime(exec.organization_id, "execution.stream", {
        execution_id: id,
        index: body.index,
        chunk: body.chunk,
      });
      return reply.status(200).send({ accepted: true, index: body.index });
    },
  );

  // POST /api/v1/executions/:id/complete — Marco-1 STUB.
  app.post(
    "/api/v1/executions/:id/complete",
    { preHandler: [app.requireExecutionToken()] },
    async (req, reply) => {
      const { id } = idParamSchema.parse(req.params);
      const body = CompleteCallbackSchema.parse(req.body);

      const existing = await findExecution(id);
      if (!existing) throw errors.notFound("Execution", id);

      // Harness is organization_id-native (ADR-019): read organization_id
      // directly from the callback body; fall back to the row when absent.
      const bodyOrgId = (req.body as Record<string, unknown>)["organization_id"];
      const organizationId =
        typeof bodyOrgId === "string" && bodyOrgId.length > 0
          ? bodyOrgId
          : existing.organization_id;

      // ADR-011 concurrency guard: atomic dispatching/processing/
      // waiting_input → completing. No row → already terminal/raced → 409.
      const locked = await lockForCompletion(id);
      if (!locked) {
        throw errors.conflict("Execution is not in a completable state", {
          execution_id: id,
        });
      }

      // ADR-007 §6 desfecho (ADR-019 — sobre a execução, sem AISuggestion).
      // O bloco Marco-1 acima (lock/finalize/audit) é PRESERVADO; este passo
      // decide entrega vs retenção ANTES do finalize.
      const outcome = await resolveComplete({
        organizationId,
        executionId: id,
        executionMode: locked.execution_mode,
        strategy: body.strategy,
        responseText: body.response_text,
        proposals: body.proposals ?? [],
        handoffReason: body.handoff_reason,
      });

      const resultPayload = {
        response_text: body.response_text,
        sentiment: body.sentiment,
        strategy: body.strategy,
        usage: body.usage,
        proposals: body.proposals ?? [],
        ...(body.handoff_reason ? { handoff_reason: body.handoff_reason } : {}),
        ...outcome.resultPayloadExtra,
      };
      await finalizeCompletion(
        id,
        outcome.finalStatus,
        resultPayload,
        outcome.finalStatus === "waiting_approval"
          ? { suggestion_type: outcome.suggestionType }
          : {},
        // The attempt's error summary: a code from the failure_reason the
        // outcome already carries, never the answer nor the handoff reason.
        outcome.finalStatus === "error"
          ? completeErrorSummary(outcome.resultPayloadExtra["failure_reason"])
          : null,
      );
      // Terminal outcome → hand the conversation back to the pipeline so the
      // next cutoff can dispatch (see CompleteOutcome.releaseConversationGuard).
      if (outcome.releaseConversationGuard && outcome.finalStatus !== "waiting_approval") {
        await releaseGuardAndPromote(id, outcome.finalStatus);
      }

      await insertExecutionAudit({
        organizationId,
        executionId: id,
        action: `execution.complete.${outcome.finalStatus}`,
        afterJson: {
          execution_mode: locked.execution_mode,
          final_status: outcome.finalStatus,
          suggestion_type: outcome.suggestionType,
          strategy: body.strategy,
        },
      });

      return reply.status(200).send({ ok: true, status: outcome.finalStatus });
    },
  );
};

export const harnessCallbackRoutes = plugin;
