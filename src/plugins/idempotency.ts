/**
 * Plugin Fastify — idempotência (ADR-015).
 *
 * Para rotas de mutação (POST/PATCH) que opt-in via
 * `app.requireIdempotency()`:
 *   1. Exige header `Idempotency-Key`.
 *   2. `GET idempotency:{request}:{key}` no Redis.
 *      - hit  → devolve o response cacheado SEM re-rodar o handler.
 *      - miss → roda o handler e então
 *               `SET idempotency:{request}:{key} {status,body} EX 86400`.
 *
 * `{request}` is a digest of the organization, the method and the path: a
 * key belongs to one request. The caller chooses the key, so two callers may
 * choose the same one; without the request in the record's key, the second
 * would get the first one's answer and its own request would not run. On a
 * route without an organization (a login's own routes, `requireLogin()`) the
 * digest also carries the person's id, for the same reason; a person whose
 * account was deleted is that same person here, so a repeat of the request
 * that deleted it still gets its answer. The guard that sets either one runs
 * before this one; a request with neither is a server fault, never a record
 * shared by everyone.
 *
 * Redis vem de `@/lib/redis.ts getRedis()`. Para testes, o plugin honra um
 * override app-level: `app.decorate('__idempotencyRedis', fakeRedis)`.
 */

import { createHash } from "node:crypto";

import fp from "fastify-plugin";
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { getRedis } from "@/lib/redis.js";
import { errors } from "@/shared/errors.js";
import { describeGuard } from "@/shared/route-guards.js";

/** Redis surface this plugin touches. */
interface IdempotencyRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", ttl: number): Promise<unknown>;
}

interface IdempotencyState {
  key: string;
  redisKey: string;
}

interface CachedResponse {
  status: number;
  body: unknown;
}

export const IDEMPOTENCY_TTL_SECONDS = 86400; // 24h (ADR-015)
const MUTATION_METHODS = new Set(["POST", "PATCH"]);
const KEY_PATTERN = /^[A-Za-z0-9._\-:/=+]{1,128}$/;

/**
 * Whose request this is and which one, as the digest reads it: the
 * organization (set by the scope guard), the method and the path without its
 * query string. The live records depend on this text: it never changes.
 * Without an organization, the person of the login (set by the login guard)
 * is a line of its own at the end, which no text with an organization has.
 */
function requestText(req: FastifyRequest): string {
  const path = req.url.split("?")[0] ?? "";
  if (req.organizationId) return `${req.organizationId}\n${req.method}\n${path}`;
  // The person of the login, deleted or not: the id is the same.
  const person = req.loginPerson ?? req.deletedLoginPerson;
  if (person) return `\n${req.method}\n${path}\nperson:${person.id}`;
  throw errors.internal("idempotency: the request has neither an organization nor a person");
}

/** The record's key for this request: the caller's key under the request's digest. */
function recordKey(req: FastifyRequest, key: string): string {
  const request = createHash("sha256").update(requestText(req)).digest("hex");
  return `idempotency:${request}:${key}`;
}

function redisFor(app: FastifyInstance): IdempotencyRedis {
  // Test seam: an injected fake Redis takes precedence over the real one.
  const override = (app as unknown as { __idempotencyRedis?: IdempotencyRedis }).__idempotencyRedis;
  if (override) return override;
  return getRedis() as unknown as IdempotencyRedis;
}

function serializeBody(payload: unknown): unknown | null {
  if (typeof payload === "string") {
    try {
      return JSON.parse(payload);
    } catch {
      return null;
    }
  }
  if (Buffer.isBuffer(payload)) return null;
  if (payload === null || payload === undefined) return null;
  if (typeof payload === "object") return payload;
  return null;
}

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.decorateRequest("idempotencyState", undefined);

  app.decorate("requireIdempotency", (): preHandlerHookHandler => {
    const guard: preHandlerHookHandler = async (req: FastifyRequest, reply: FastifyReply) => {
      if (!MUTATION_METHODS.has(req.method)) return;

      const headerVal = req.headers["idempotency-key"];
      const key = Array.isArray(headerVal) ? headerVal[0] : headerVal;
      if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
        throw errors.invalidInput(
          "Idempotency-Key header is required (1..128 chars from [A-Za-z0-9._\\-:/=+])",
          { header: "Idempotency-Key" },
        );
      }

      const redisKey = recordKey(req, key);
      const redis = redisFor(app);
      const cached = await redis.get(redisKey);

      if (cached !== null) {
        let parsed: CachedResponse | null = null;
        try {
          parsed = JSON.parse(cached) as CachedResponse;
        } catch {
          parsed = null;
        }
        if (parsed) {
          // Replay — return cached response WITHOUT re-running the handler.
          void reply.status(parsed.status).header("idempotent-replay", "true").send(parsed.body);
          return reply;
        }
      }

      // Miss → run handler; capture + persist response in onSend below.
      (req as unknown as { idempotencyState?: IdempotencyState }).idempotencyState = {
        key,
        redisKey,
      };
    };
    return describeGuard(guard, { kind: "idempotency" });
  });

  app.addHook("onSend", async (req, reply, payload) => {
    const state = (req as unknown as { idempotencyState?: IdempotencyState }).idempotencyState;
    if (!state) return payload;
    if (reply.statusCode < 200 || reply.statusCode >= 300) return payload;
    if (reply.getHeader("idempotent-replay")) return payload;

    const body = serializeBody(payload);
    if (body === null) return payload;

    const record: CachedResponse = { status: reply.statusCode, body };
    try {
      await redisFor(app).set(
        state.redisKey,
        JSON.stringify(record),
        "EX",
        IDEMPOTENCY_TTL_SECONDS,
      );
    } catch (err) {
      // The class only: the client's error carries the refused command, whose
      // arguments hold the answer (names and e-mails, on some routes).
      req.log.warn(
        {
          err_name: err instanceof Error ? err.name : "unknown",
          idempotency_key: state.key,
        },
        "failed to persist idempotency record",
      );
    }
    return payload;
  });
};

export default fp(plugin, {
  name: "idempotency",
  fastify: "5.x",
});

export { KEY_PATTERN };
