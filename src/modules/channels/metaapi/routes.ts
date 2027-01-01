/**
 * HTTP routes — bevox-meta-api inbound + health-check.
 *
 *   POST /api/v1/webhooks/metaapi/events
 *     Plugin SCOPED: buffer content-type parser registrado só neste escopo
 *     (Fastify encapsulation; precedente ingestion/payments webhooks).
 *     TWO body shapes discriminadas pelo conteúdo:
 *       (a) {verification_challenge: string} → 200 {challenge: echo}, NO HMAC.
 *       (b) {event_id, event_type, tenant_id, occurred_at, data} → HMAC
 *           validate + normalize, then the event is kept with its audit
 *           line, its message and what it still needs, in one transaction
 *           (`keepInboundEvent`), and its work is queued. 200 only then:
 *           `accepted` the first time, `replayed` when it was all there.
 *           Postgres decides what was seen, never Redis. An event of a
 *           disabled organization is answered 200 {status: discarded} and
 *           stored nowhere; one of a tenant no organization has yet is a
 *           404, and the gateway brings it again.
 *
 *   GET /api/v1/health/metaapi
 *     Staff-auth only (qualquer role). Verifica:
 *       (a) JWT mint local OK
 *       (b) channel_subscriptions tem ≥1 row active
 *       (c) organization_meta_api_tenant cobre 100% das organizations
 *     200 ok | 503 com checks detail.
 *
 * Single-subscription V1: lookup do signing_secret por status='active'
 * LIMIT 1 (plan §2034-2042). Multi-sub futuro = keyed por X-Bevox-Subscription
 * header sem breaking change desta route.
 *
 * Marco 4 P1.
 */

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { sql } from "drizzle-orm";

import { getDb } from "@/db/client.js";
import { whenQueued } from "@/lib/queues.js";
import { forgetChannelConnection } from "@/modules/channels/repository.js";
import { queueIntake } from "@/modules/orchestration/intake-queue.js";
import { getOrganizationStatus } from "@/modules/organizations/repository.js";
import { errors } from "@/shared/errors.js";
import { logger } from "@/shared/logger.js";
import {
  metaapiInboundEventsTotal,
  metaapiInboundEventDedupeHitsTotal,
  metaapiSubscriptionStatus,
} from "@/shared/metrics.js";

import { mintJwt } from "./client.js";
import { extractInboundMedia, extractInboundMessage } from "./inbound-dispatch.js";
import { keepInboundEvent, type InboundMessage } from "./inbound.repository.js";
import { normalizeMetaApiEvent } from "./normalize.js";
import {
  findOrgByMetaApiTenant,
  findSubscriptionById,
  listOrgsMissingMetaApiTenant,
} from "./repository.js";
import {
  metaApiEventEnvelopeSchema,
  metaApiVerificationChallengeSchema,
  type MetaApiEventEnvelope,
} from "./schemas.js";
import { handleVerificationChallenge, validateBevoxSignature } from "./service.js";
import { errorSummary } from "@/shared/error-log.js";

/** Extrai (externalAccountId, externalConversationId) heurístico do data shape. */
function extractIds(envelope: MetaApiEventEnvelope): {
  externalAccountId: string;
  externalConversationId: string;
} {
  let externalAccountId = envelope.tenant_id ?? "unknown";
  let externalConversationId = envelope.event_id;
  const data = envelope.data;
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    // WhatsApp shape: messaging_product + metadata.phone_number_id + messages[].from
    if (d.metadata && typeof d.metadata === "object") {
      const meta = d.metadata as Record<string, unknown>;
      if (typeof meta.phone_number_id === "string") {
        externalAccountId = meta.phone_number_id;
      }
    }
    if (Array.isArray(d.messages) && d.messages.length > 0) {
      const m = d.messages[0] as Record<string, unknown>;
      if (typeof m.from === "string") {
        externalConversationId = m.from;
      }
    }
    // Instagram shape: recipient.id (account) + sender.id (conversation peer)
    if (d.recipient && typeof d.recipient === "object") {
      const r = d.recipient as Record<string, unknown>;
      if (typeof r.id === "string") {
        externalAccountId = r.id;
      }
    }
    if (d.sender && typeof d.sender === "object") {
      const s = d.sender as Record<string, unknown>;
      if (typeof s.id === "string") {
        externalConversationId = s.id;
      }
    }
  }
  return { externalAccountId, externalConversationId };
}

/** The customer's message an event carries, when it has text or media and a known channel. */
function messageOf(envelope: MetaApiEventEnvelope, provider: string): InboundMessage | null {
  const extracted = extractInboundMessage(envelope);
  const media = extractInboundMedia(envelope);
  if (extracted === null || (provider !== "wa" && provider !== "ig")) return null;
  if (extracted.contentText === null && media === null) return null;
  return { provider, extracted, media };
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  // Raw body buffer (precedente ingestion/payments webhook): content-type parser
  // SCOPED ao plugin — sem mudança global. JSON parsing acontece downstream.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) =>
    done(null, body),
  );

  // ----- POST /api/v1/webhooks/metaapi/events -----
  app.post("/api/v1/webhooks/metaapi/events", async (req: FastifyRequest, reply) => {
    const raw = req.body as Buffer;
    const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from("");
    const rawBody = rawBuf.toString("utf8");

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw errors.invalidInput("Invalid JSON payload");
    }

    // Path (a): verification challenge (no HMAC required).
    const challengeResult = metaApiVerificationChallengeSchema.safeParse(parsed);
    if (challengeResult.success) {
      const echo = handleVerificationChallenge(challengeResult.data);
      return reply.status(200).send(echo);
    }

    // Path (b): canonical event envelope with HMAC.
    const envelopeResult = metaApiEventEnvelopeSchema.safeParse(parsed);
    if (!envelopeResult.success) {
      metaapiInboundEventsTotal.inc({ event_type: "unknown", status: "rejected_payload" });
      throw errors.invalidInput("body neither verification_challenge nor canonical event envelope");
    }
    const envelope = envelopeResult.data;

    // Resolve subscription — V1 single-sub backend-wide (plan §2034-2042).
    // Multi-sub futuro = keyed por X-Bevox-Subscription header.
    const db = getDb();
    const subRowsRes = await db.execute(
      sql`SELECT subscription_id FROM channel_subscriptions
            WHERE status = 'active'
            LIMIT 1`,
    );
    const subIdRows = subRowsRes.rows as unknown as Array<{ subscription_id: string }>;
    if (subIdRows.length === 0) {
      metaapiInboundEventsTotal.inc({ event_type: envelope.event_type, status: "rejected_hmac" });
      throw errors.unauthenticated("no active subscription");
    }
    const sub = await findSubscriptionById(subIdRows[0]!.subscription_id);
    if (!sub) {
      metaapiInboundEventsTotal.inc({ event_type: envelope.event_type, status: "rejected_hmac" });
      throw errors.unauthenticated("subscription not found");
    }

    // HMAC validation (Stripe-style, t=<unix>,v1=<hex>, ±300s tolerance).
    const sigHeader = (req.headers["x-bevox-signature"] as string | undefined) ?? "";
    const validation = validateBevoxSignature({
      headerValue: sigHeader,
      rawBody,
      signingSecret: sub.signingSecret,
    });
    if (!validation.valid) {
      logger().warn(
        { subscription_id: sub.subscriptionId, reason: validation.reason },
        "metaapi.inbound.hmac_invalid",
      );
      metaapiInboundEventsTotal.inc({ event_type: envelope.event_type, status: "rejected_hmac" });
      throw errors.unauthenticated("Invalid Bevox signature");
    }

    // Resolve tenant → organization (when tenant_id present in envelope).
    let organizationId: string | null = null;
    if (envelope.tenant_id) {
      organizationId = await findOrgByMetaApiTenant(envelope.tenant_id);
      if (!organizationId) {
        metaapiInboundEventsTotal.inc({
          event_type: envelope.event_type,
          status: "rejected_payload",
        });
        throw errors.notFound("tenant not mapped to any organization");
      }

      // A disabled organization takes nothing in. The gateway gets 200 so it
      // does not retry; nothing is stored or queued; the log line carries no
      // content of the event.
      if ((await getOrganizationStatus(organizationId)) === "disabled") {
        logger().info(
          { organization_id: organizationId, event_type: envelope.event_type },
          "metaapi.inbound.organization_disabled_discarded",
        );
        metaapiInboundEventsTotal.inc({
          event_type: envelope.event_type,
          status: "discarded_organization_disabled",
        });
        return reply.status(200).send({ status: "discarded", event_id: envelope.event_id });
      }
    }

    // Kept whole, or not at all; then the work is queued. 200 only after both:
    // on any error the gateway repeats, and the repeat does what is missing.
    const { externalAccountId, externalConversationId } = extractIds(envelope);
    const normalized = normalizeMetaApiEvent(envelope, {
      externalAccountId,
      externalConversationId,
    });
    const kept = await keepInboundEvent({
      normalized,
      organizationId,
      subscriptionId: sub.subscriptionId,
      externalAccountId,
      message: messageOf(envelope, normalized.normalizedPayloadJson.provider),
    });
    if (kept.connectionChanged !== null) void forgetChannelConnection(kept.connectionChanged);
    if (kept.owed !== null) await whenQueued(queueIntake(kept.owed));

    if (!kept.isNew) metaapiInboundEventDedupeHitsTotal.inc();
    const status = kept.isNew ? "accepted" : "replayed";
    metaapiInboundEventsTotal.inc({ event_type: envelope.event_type, status });
    return reply.status(200).send({ status, event_id: envelope.event_id });
  });

  // ----- GET /api/v1/health/metaapi -----
  app.get(
    "/api/v1/health/metaapi",
    {
      preHandler: [app.requireStaff({ roles: ["bevox_admin", "bevox_support", "bevox_observer"] })],
    },
    async (_req, reply) => {
      const checks: Record<string, unknown> = {};

      // (a) JWT mint local OK.
      try {
        await mintJwt(["webhooks:read"]);
        checks.jwt_ok = true;
      } catch (e) {
        checks.jwt_ok = false;
        checks.jwt_error = (e as Error).message;
      }

      // (b) ≥1 subscription active.
      try {
        const res = await getDb().execute(
          sql`SELECT subscription_id, status FROM channel_subscriptions
                WHERE status = 'active'
                LIMIT 1`,
        );
        const rows = res.rows as unknown as Array<{
          subscription_id: string;
          status: string;
        }>;
        if (rows.length > 0) {
          checks.subscription_active = true;
          checks.subscription_id = rows[0]!.subscription_id;
          metaapiSubscriptionStatus.set({ subscription_id: rows[0]!.subscription_id }, 1);
        } else {
          checks.subscription_active = false;
        }
      } catch (e) {
        checks.subscription_active = false;
        checks.subscription_error = errorSummary(e);
      }

      // (c) tenant mapping integrity — toda organization tem 1 row em
      // organization_meta_api_tenant (M4 P1 garante via tenant-bootstrap T14).
      try {
        const gaps = await listOrgsMissingMetaApiTenant();
        checks.tenant_mapping_complete = gaps.length === 0;
        checks.tenant_mapping_gaps = gaps;
      } catch (e) {
        checks.tenant_mapping_complete = false;
        checks.tenant_mapping_error = errorSummary(e);
      }

      const allOk =
        checks.jwt_ok === true &&
        checks.subscription_active === true &&
        checks.tenant_mapping_complete === true;

      return reply.status(allOk ? 200 : 503).send({ ok: allOk, checks });
    },
  );
};

export const metaapiRoutes = plugin;
