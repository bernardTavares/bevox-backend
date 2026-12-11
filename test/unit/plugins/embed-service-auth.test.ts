/**
 * Unit test — the embed-service-auth plugin (`app.requireEmbedService()`).
 *
 * The secret is injected through the plugin options, so no environment is
 * read. Secrets are obviously fake. Every refusal must be the same 401 with
 * the same body, and nothing the plugin logs contains the secret or what the
 * caller sent.
 */
import { Writable } from "node:stream";

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import embedServiceAuth, { EMBED_SERVICE_REFUSAL } from "@/plugins/embed-service-auth.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";

const SECRET = "test-embed-service-secret-not-real-0000";

let app: FastifyInstance | null = null;
let logLines: string[] = [];

afterEach(async () => {
  await app?.close();
  app = null;
  logLines = [];
});

async function build(secret: string | undefined): Promise<FastifyInstance> {
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(String(chunk));
      cb();
    },
  });
  app = Fastify({ logger: { level: "trace", stream } });
  await app.register(errorHandlerPlugin);
  await app.register(embedServiceAuth, { secret: () => secret });
  app.post("/s", { preHandler: [app.requireEmbedService()] }, async () => ({ ok: true }));
  await app.ready();
  return app;
}

function call(a: FastifyInstance, authorization?: string) {
  return a.inject({
    method: "POST",
    url: "/s",
    headers: authorization === undefined ? {} : { authorization },
    payload: {},
  });
}

/** The refusal body without its request id, which differs per request. */
function refusal(body: string): unknown {
  const parsed = JSON.parse(body) as { error: Record<string, unknown> };
  const { request_id: _ignored, ...rest } = parsed.error;
  return rest;
}

const EXPECTED = { code: "UNAUTHENTICATED", message: EMBED_SERVICE_REFUSAL };

describe("requireEmbedService", () => {
  it("lets the right secret through", async () => {
    const a = await build(SECRET);
    const res = await call(a, `Bearer ${SECRET}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it("answers the same 401 for every refusal", async () => {
    const a = await build(SECRET);
    const cases: Array<[string, string | undefined]> = [
      ["no header", undefined],
      ["empty header", ""],
      ["not bearer", `Basic ${SECRET}`],
      ["lower-case scheme", `bearer ${SECRET}`],
      ["empty bearer", "Bearer "],
      ["two spaces", `Bearer  ${SECRET}`],
      ["trailing text", `Bearer ${SECRET} extra`],
      ["wrong secret", "Bearer test-wrong-service-secret-not-real-000"],
      ["one character more", `Bearer ${SECRET}x`],
      ["one character less", `Bearer ${SECRET.slice(0, -1)}`],
      ["a prefix of the secret", `Bearer ${SECRET.slice(0, 8)}`],
    ];
    for (const [label, header] of cases) {
      const res = await call(a, header);
      expect(res.statusCode, label).toBe(401);
      expect(refusal(res.body), label).toEqual(EXPECTED);
    }
  });

  it("refuses every call when no secret is configured", async () => {
    const a = await build(undefined);
    for (const header of [undefined, "Bearer ", `Bearer ${SECRET}`, "Bearer undefined"]) {
      const res = await call(a, header);
      expect(res.statusCode, String(header)).toBe(401);
      expect(refusal(res.body)).toEqual(EXPECTED);
    }
  });

  it("reads the secret on each request", async () => {
    let current: string | undefined = SECRET;
    const stream = new Writable({ write: (_c, _e, cb) => cb() });
    app = Fastify({ logger: { level: "silent", stream } });
    await app.register(errorHandlerPlugin);
    await app.register(embedServiceAuth, { secret: () => current });
    app.get("/s", { preHandler: [app.requireEmbedService()] }, async () => ({ ok: true }));
    await app.ready();

    const get = (header: string) =>
      app!.inject({ method: "GET", url: "/s", headers: { authorization: header } });
    expect((await get(`Bearer ${SECRET}`)).statusCode).toBe(200);
    current = "test-rotated-service-secret-not-real-0";
    expect((await get(`Bearer ${SECRET}`)).statusCode).toBe(401);
    expect((await get(`Bearer ${current}`)).statusCode).toBe(200);
  });

  it("logs neither the secret nor what the caller sent", async () => {
    const a = await build(SECRET);
    const wrong = "test-wrong-service-secret-not-real-000";
    await call(a, `Bearer ${SECRET}`);
    await call(a, `Bearer ${wrong}`);
    const logged = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(wrong);
  });
});
