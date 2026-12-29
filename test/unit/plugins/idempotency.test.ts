import { describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import { errorHandler } from "@/bootstrap/error-handler.js";
import idempotency from "@/plugins/idempotency.js";

/**
 * In-memory Redis stub — only the surface idempotency.ts touches:
 * get / set (with EX). No live Redis required for the unit test.
 */
function makeFakeRedis() {
  const store = new Map<string, string>();
  return {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return "OK";
    }),
  };
}

const ORG_A = "018f0000-0000-7000-8000-0000000000a1";
const ORG_B = "018f0000-0000-7000-8000-0000000000b1";

/** Stands for the scope guard, on a route with no organization in the path. */
const inOrganizationA = async (req: { organizationId?: string }) => {
  req.organizationId = ORG_A;
};

describe("idempotency plugin (ADR-015)", () => {
  it("replays cached response on a second identical POST WITHOUT re-running the handler", async () => {
    const app = Fastify();
    const fakeRedis = makeFakeRedis();
    // App-level decorator override seam honored by the plugin for tests.
    app.decorate("__idempotencyRedis", fakeRedis);
    await app.register(idempotency);

    const handler = vi.fn(async () => ({ value: Math.random() }));
    app.post("/api/v1/m", { preHandler: [inOrganizationA, app.requireIdempotency()] }, handler);

    const headers = { "idempotency-key": "key-abc-123" };

    const first = await app.inject({
      method: "POST",
      url: "/api/v1/m",
      headers,
      payload: { a: 1 },
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json();

    const second = await app.inject({
      method: "POST",
      url: "/api/v1/m",
      headers,
      payload: { a: 1 },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(firstBody);

    // Handler ran exactly once — second request was served from cache.
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("runs the handler when no Idempotency-Key cache hit exists", async () => {
    const app = Fastify();
    const fakeRedis = makeFakeRedis();
    app.decorate("__idempotencyRedis", fakeRedis);
    await app.register(idempotency);

    const handler = vi.fn(async () => ({ ok: true }));
    app.post("/api/v1/m", { preHandler: [inOrganizationA, app.requireIdempotency()] }, handler);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/m",
      headers: { "idempotency-key": "fresh-key" },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    // SET idempotency:{key} ... EX 86400 was issued.
    expect(fakeRedis.set).toHaveBeenCalled();
    const setCall = fakeRedis.set.mock.calls[0];
    // The record's key holds the caller's key and a digest of the request it belongs to.
    expect(setCall?.[0]).toMatch(/^idempotency:[0-9a-f]{64}:fresh-key$/);
    expect(setCall).toContain(86400);
    await app.close();
  });

  // A caller chooses its own key. Two callers who choose the same one must
  // never get each other's answer, nor have their own request skipped.
  describe("a key belongs to one request", () => {
    async function build() {
      const app = Fastify();
      app.decorate("__idempotencyRedis", makeFakeRedis());
      await app.register(idempotency);
      const handler = vi.fn(async (req: { params: unknown; method: string }) => ({
        params: req.params,
        method: req.method,
        value: Math.random(),
      }));
      // Stands for the scope guard, which sets the organization before this one runs.
      const scope = async (req: { params: unknown; organizationId?: string }) => {
        req.organizationId = (req.params as { organization_id: string }).organization_id;
      };
      const guards = { preHandler: [scope, app.requireIdempotency()] };
      app.post("/api/v1/organizations/:organization_id/things", guards, handler);
      app.patch("/api/v1/organizations/:organization_id/things", guards, handler);
      app.post("/api/v1/organizations/:organization_id/others", guards, handler);
      return { app, handler };
    }
    const headers = { "idempotency-key": "same-key-for-everyone" };

    it("is not replayed to another organization", async () => {
      const { app, handler } = await build();
      const a = await app.inject({
        method: "POST",
        url: `/api/v1/organizations/${ORG_A}/things`,
        headers,
        payload: {},
      });
      const b = await app.inject({
        method: "POST",
        url: `/api/v1/organizations/${ORG_B}/things`,
        headers,
        payload: {},
      });
      expect(handler).toHaveBeenCalledTimes(2);
      expect(b.headers["idempotent-replay"]).toBeUndefined();
      expect(b.json().params).toEqual({ organization_id: ORG_B });
      expect(b.json().value).not.toBe(a.json().value);

      // The same organization, the same request: replayed, as always.
      const again = await app.inject({
        method: "POST",
        url: `/api/v1/organizations/${ORG_A}/things`,
        headers,
        payload: {},
      });
      expect(handler).toHaveBeenCalledTimes(2);
      expect(again.headers["idempotent-replay"]).toBe("true");
      expect(again.json()).toEqual(a.json());
      await app.close();
    });

    it("is not replayed to another path or another method of the same organization", async () => {
      const { app, handler } = await build();
      const base = `/api/v1/organizations/${ORG_A}`;
      await app.inject({ method: "POST", url: `${base}/things`, headers, payload: {} });
      const otherPath = await app.inject({
        method: "POST",
        url: `${base}/others`,
        headers,
        payload: {},
      });
      const otherMethod = await app.inject({
        method: "PATCH",
        url: `${base}/things`,
        headers,
        payload: {},
      });
      expect(handler).toHaveBeenCalledTimes(3);
      expect(otherPath.headers["idempotent-replay"]).toBeUndefined();
      expect(otherMethod.headers["idempotent-replay"]).toBeUndefined();
      expect(otherMethod.json().method).toBe("PATCH");
      await app.close();
    });

    it("ignores the query string: the same request with another query is the same request", async () => {
      const { app, handler } = await build();
      const base = `/api/v1/organizations/${ORG_A}/things`;
      await app.inject({ method: "POST", url: base, headers, payload: {} });
      const again = await app.inject({
        method: "POST",
        url: `${base}?retry=1`,
        headers,
        payload: {},
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(again.headers["idempotent-replay"]).toBe("true");
      await app.close();
    });
  });

  // Records live for a day: the ones written before a deploy must still be
  // found after it. These digests are fixed values, never recomputed here.
  describe("the record of a request with an organization", () => {
    const RECORDS = {
      POST: "idempotency:0c362bedbd0dd6096464d32f1b1b8043d32c971b977ffd49b87180b81866cdfd:kept-key",
      PATCH:
        "idempotency:503e3f1a232061f498d60d2bd7c53bf128b881453ce4992cc0daddea735f31c9:kept-key",
    } as const;
    const url = `/api/v1/organizations/${ORG_A}/things`;
    const headers = { "idempotency-key": "kept-key" };

    async function build(person?: { id: string }) {
      const app = Fastify();
      const redis = makeFakeRedis();
      app.decorate("__idempotencyRedis", redis);
      await app.register(idempotency);
      const handler = vi.fn(async () => ({ ok: true }));
      const scope = async (req: { organizationId?: string; loginPerson?: unknown }) => {
        req.organizationId = ORG_A;
        if (person) req.loginPerson = person;
      };
      const guards = { preHandler: [scope, app.requireIdempotency()] };
      app.post("/api/v1/organizations/:organization_id/things", guards, handler);
      app.patch("/api/v1/organizations/:organization_id/things", guards, handler);
      return { app, redis, handler };
    }

    it.each(["POST", "PATCH"] as const)("%s keeps its key", async (method) => {
      const { app, redis } = await build();
      await app.inject({ method, url, headers, payload: {} });
      expect(redis.get.mock.calls).toEqual([[RECORDS[method]]]);
      expect(redis.set.mock.calls[0]?.[0]).toBe(RECORDS[method]);
      await app.close();
    });

    it("keeps its key whatever person the request carries", async () => {
      const { app, redis } = await build({ id: "018f0000-0000-7000-8000-0000000000e1" });
      await app.inject({ method: "POST", url, headers, payload: {} });
      expect(redis.get.mock.calls).toEqual([[RECORDS.POST]]);
      expect(redis.set.mock.calls[0]?.[0]).toBe(RECORDS.POST);
      await app.close();
    });

    it("a record already stored is still replayed", async () => {
      const { app, redis, handler } = await build();
      await redis.set(RECORDS.POST, JSON.stringify({ status: 201, body: { stored: "before" } }));
      const res = await app.inject({ method: "POST", url, headers, payload: {} });
      expect(res.statusCode).toBe(201);
      expect(res.headers["idempotent-replay"]).toBe("true");
      expect(res.json()).toEqual({ stored: "before" });
      expect(handler).not.toHaveBeenCalled();
      await app.close();
    });
  });

  // A login's own routes have no organization: the record is the person's.
  describe("the record of a request without an organization", () => {
    const PERSON_A = "018f0000-0000-7000-8000-0000000000e1";
    const PERSON_B = "018f0000-0000-7000-8000-0000000000e2";

    async function build() {
      const app = Fastify();
      app.setErrorHandler(errorHandler);
      const redis = makeFakeRedis();
      app.decorate("__idempotencyRedis", redis);
      await app.register(idempotency);
      let count = 0;
      const handler = vi.fn(async (req: { loginPerson?: { id: string } }) => ({
        person: req.loginPerson?.id ?? null,
        count: ++count,
      }));
      // Stands for requireLogin(), which sets the person before this one runs.
      const login = async (req: {
        headers: Record<string, unknown>;
        loginPerson?: { id: string };
      }) => {
        const id = req.headers["x-person"];
        if (typeof id === "string") req.loginPerson = { id };
      };
      const guards = { preHandler: [login, app.requireIdempotency()] };
      app.patch("/api/v1/own", guards, handler as never);
      app.post("/api/v1/own", guards, handler as never);
      const call = (person: string | null, method: "PATCH" | "POST" = "PATCH") =>
        app.inject({
          method,
          url: "/api/v1/own",
          headers: {
            "idempotency-key": "same-key-for-everyone",
            ...(person === null ? {} : { "x-person": person }),
          },
          payload: {},
        });
      return { app, redis, handler, call };
    }

    it("two people with the same key never share an answer; each retry gets its own", async () => {
      const { app, redis, handler, call } = await build();
      const a = await call(PERSON_A);
      const b = await call(PERSON_B);
      expect(a.json()).toEqual({ person: PERSON_A, count: 1 });
      expect(b.json()).toEqual({ person: PERSON_B, count: 2 });
      expect(b.headers["idempotent-replay"]).toBeUndefined();

      for (const [person, first] of [
        [PERSON_A, a],
        [PERSON_B, b],
      ] as const) {
        const again = await call(person);
        expect(again.headers["idempotent-replay"]).toBe("true");
        expect(again.json()).toEqual(first.json());
      }
      expect(handler).toHaveBeenCalledTimes(2);

      const keys = redis.set.mock.calls.map((c) => c[0]);
      expect(new Set(keys).size).toBe(2);
      // The person's id is under the digest, never in the clear.
      for (const key of keys) {
        expect(key).toMatch(/^idempotency:[0-9a-f]{64}:same-key-for-everyone$/);
      }
      await app.close();
    });

    it("the same person's key in another method is another request", async () => {
      const { app, handler, call } = await build();
      await call(PERSON_A, "PATCH");
      const other = await call(PERSON_A, "POST");
      expect(other.headers["idempotent-replay"]).toBeUndefined();
      expect(handler).toHaveBeenCalledTimes(2);
      await app.close();
    });

    it("a person whose account was deleted keeps its record: the same key is the same request, before and after", async () => {
      const app = Fastify();
      app.setErrorHandler(errorHandler);
      const redis = makeFakeRedis();
      app.decorate("__idempotencyRedis", redis);
      await app.register(idempotency);
      let count = 0;
      const handler = vi.fn(async () => ({ count: ++count }));
      // Stands for requireLogin() on a route that admits a deleted account:
      // the person, or the deleted person, never both.
      const login = async (req: {
        headers: Record<string, unknown>;
        loginPerson?: { id: string };
        deletedLoginPerson?: { id: string; deletion: "pending" | "deleted" };
      }) => {
        const id = String(req.headers["x-person"]);
        if (req.headers["x-deleted"] === "yes") {
          req.deletedLoginPerson = { id, deletion: "pending" };
        } else {
          req.loginPerson = { id };
        }
      };
      app.post("/api/v1/own", { preHandler: [login, app.requireIdempotency()] }, handler as never);
      const call = (person: string, deleted: boolean, key = "same-key") =>
        app.inject({
          method: "POST",
          url: "/api/v1/own",
          headers: {
            "idempotency-key": key,
            "x-person": person,
            ...(deleted ? { "x-deleted": "yes" } : {}),
          },
          payload: {},
        });

      const first = await call(PERSON_A, false);
      const afterDeletion = await call(PERSON_A, true);
      expect(afterDeletion.headers["idempotent-replay"]).toBe("true");
      expect(afterDeletion.json()).toEqual(first.json());
      expect(handler).toHaveBeenCalledTimes(1);

      // Another deleted person with the same key is another request.
      const other = await call(PERSON_B, true);
      expect(other.headers["idempotent-replay"]).toBeUndefined();
      expect(handler).toHaveBeenCalledTimes(2);
      // And a deleted person's own first request is recorded under its id too.
      const again = await call(PERSON_B, true);
      expect(again.headers["idempotent-replay"]).toBe("true");
      expect(new Set(redis.set.mock.calls.map((c) => c[0])).size).toBe(2);
      await app.close();
    });

    it("neither an organization nor a person: a server fault, no record read or written", async () => {
      const { app, redis, handler, call } = await build();
      const res = await call(null);
      expect(res.statusCode).toBe(500);
      expect(res.json().error.code).toBe("INTERNAL");
      expect(handler).not.toHaveBeenCalled();
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      await app.close();
    });
  });

  it("a record that cannot be stored: the answer goes out, and the log never carries it", async () => {
    const lines: string[] = [];
    const app = Fastify({
      logger: { level: "warn", stream: { write: (line: string) => void lines.push(line) } },
    });
    const redis = makeFakeRedis();
    // The Redis client puts the refused command, with its arguments, on the error.
    redis.set.mockImplementation(async (key: string, value: string) => {
      throw Object.assign(new Error(`OOM command not allowed: ${value}`), {
        name: "ReplyError",
        command: { name: "set", args: [key, value] },
      });
    });
    app.decorate("__idempotencyRedis", redis);
    await app.register(idempotency);
    app.post(
      "/api/v1/m",
      { preHandler: [inOrganizationA, app.requireIdempotency()] },
      async () => ({ name: "Example Person", email: "person@example.com" }),
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/m",
      headers: { "idempotency-key": "unstored-key" },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const log = lines.join("");
    expect(log).toContain("failed to persist idempotency record");
    expect(log).toContain("ReplyError");
    expect(log).not.toContain("person@example.com");
    expect(log).not.toContain("Example Person");
    await app.close();
  });
});
