/**
 * Unit test of the global error handler for requests the framework refuses
 * before any handler runs: a body over the route's limit, a body that is not
 * JSON, an empty JSON body, a media type with no parser. Each is the
 * caller's mistake and answers 4xx with `INVALID_INPUT`, never a 500, and
 * never repeats what the caller sent.
 *
 * And of a rate limit a service refuses with: the answer says when to try
 * again in `Retry-After`, from the error's own `retry_after_seconds`.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import errorHandlerPlugin from "@/plugins/error-handler.js";
import { AppError, errors } from "@/shared/errors.js";

let app: FastifyInstance | undefined;

const logLines: string[] = [];

async function build(): Promise<FastifyInstance> {
  logLines.length = 0;
  app = Fastify({
    logger: { level: "trace", stream: { write: (line: string) => void logLines.push(line) } },
  });
  await app.register(errorHandlerPlugin);
  app.post("/echo", { bodyLimit: 64 }, async (req) => ({ got: req.body }));
  app.get("/boom", async () => {
    throw new Error("something broke inside");
  });
  app.get("/odd", async () => {
    // Not from the framework's body parsing: stays an internal error.
    throw Object.assign(new Error("odd"), { statusCode: 404 });
  });
  app.get("/limited/:seconds", async (req) => {
    throw errors.rateLimited(Number((req.params as { seconds: string }).seconds), "example-scope");
  });
  app.get("/limited-by-a-guard", async (_req, reply) => {
    // A guard that refuses sets the header itself, as the rate-limit plugin does.
    void reply.header("retry-after", "42");
    throw errors.rateLimited(7, "example-scope");
  });
  app.get("/limited-without-seconds", async () => {
    throw new AppError({ code: "RATE_LIMITED", message: "Rate limit exceeded" });
  });
  app.get("/conflict-with-seconds", async () => {
    throw errors.conflict("Not a rate limit", { retry_after_seconds: 9 });
  });
  app.get("/ai-off", async () => {
    throw errors.faqAiDisabled();
  });
  await app.ready();
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("error handler: requests refused by the framework", () => {
  it("a body over the route's limit is 413 INVALID_INPUT", async () => {
    const server = await build();
    const res = await server.inject({
      method: "POST",
      url: "/echo",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ text: "x".repeat(200) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe("INVALID_INPUT");
    expect(res.json().error.message).toBe("Request body is too large");
    expect(res.json().error.request_id).toEqual(expect.any(String));
  });

  it("a body that is not JSON is 400 INVALID_INPUT and is not repeated back", async () => {
    const server = await build();
    const res = await server.inject({
      method: "POST",
      url: "/echo",
      headers: { "content-type": "application/json" },
      payload: '{"marker-zzz": ',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("INVALID_INPUT");
    expect(res.json().error.message).toBe("Request body could not be read");
    expect(res.body).not.toContain("marker-zzz");
    expect(res.json().error.details).toBeUndefined();
    // The log names the kind of refusal and never quotes the body.
    const logged = logLines.join("");
    expect(logged).toContain("request failed");
    expect(logged).not.toContain("marker-zzz");
  });

  it("an empty JSON body is 400 INVALID_INPUT", async () => {
    const server = await build();
    const res = await server.inject({
      method: "POST",
      url: "/echo",
      headers: { "content-type": "application/json" },
      payload: "",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("INVALID_INPUT");
  });

  it("a media type with no parser is 415 INVALID_INPUT", async () => {
    const server = await build();
    const res = await server.inject({
      method: "POST",
      url: "/echo",
      headers: { "content-type": "application/x-unknown-thing" },
      payload: "abc",
    });
    expect(res.statusCode).toBe(415);
    expect(res.json().error.code).toBe("INVALID_INPUT");
    expect(res.json().error.message).toBe("Unsupported media type");
  });

  it("an ordinary error is still a 500 INTERNAL with no detail", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("INTERNAL");
    expect(res.body).not.toContain("something broke inside");
  });

  it("an error that only carries a 4xx status is not taken for a refused request", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/odd" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("INTERNAL");
  });
});

describe("error handler: a rate limit says when to try again", () => {
  it("answers 429 RATE_LIMITED with Retry-After, from the error's own seconds", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/limited/17" });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("17");
    expect(res.json().error).toMatchObject({
      code: "RATE_LIMITED",
      details: { retry_after_seconds: 17, scope: "example-scope" },
    });
  });

  it("rounds a fraction up, and never says less than one second", async () => {
    const server = await build();
    expect(
      (await server.inject({ method: "GET", url: "/limited/2.2" })).headers["retry-after"],
    ).toBe("3");
    expect((await server.inject({ method: "GET", url: "/limited/0" })).headers["retry-after"]).toBe(
      "1",
    );
    expect(
      (await server.inject({ method: "GET", url: "/limited/-5" })).headers["retry-after"],
    ).toBe("1");
  });

  it("keeps the header a guard already set", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/limited-by-a-guard" });
    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("42");
  });

  it("sets no header without the seconds, and none on another error", async () => {
    const server = await build();
    const bare = await server.inject({ method: "GET", url: "/limited-without-seconds" });
    expect(bare.statusCode).toBe(429);
    expect(bare.headers["retry-after"]).toBeUndefined();
    const other = await server.inject({ method: "GET", url: "/conflict-with-seconds" });
    expect(other.statusCode).toBe(409);
    expect(other.headers["retry-after"]).toBeUndefined();
  });
});

describe("error handler: the FAQ requests that call a model, turned off", () => {
  it("answers 503 FAQ_AI_DISABLED", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/ai-off" });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("FAQ_AI_DISABLED");
    expect(res.json().error.details).toBeUndefined();
  });
});
