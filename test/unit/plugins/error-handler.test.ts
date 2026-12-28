/**
 * Unit test of the global error handler for requests the framework refuses
 * before any handler runs: a body over the route's limit, a body that is not
 * JSON, an empty JSON body, a media type with no parser. Each is the
 * caller's mistake and answers 4xx with `INVALID_INPUT`, never a 500, and
 * never repeats what the caller sent.
 *
 * And of a rate limit a service refuses with: the answer says when to try
 * again in `Retry-After`, from the error's own `retry_after_seconds`.
 *
 * And of what the log says of a failed request: the error's class, its
 * codes, the database's SQLSTATE and names and the frames of its stack,
 * never its message. A query that fails carries the statement and every
 * parameter in its message, so a person's name, e-mail and login id would be
 * in the log otherwise.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { DrizzleQueryError } from "drizzle-orm/errors";
import { z } from "zod";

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
  app.get("/upstream-with-seconds/:seconds", async (req) => {
    throw errors.upstreamUnavailable(undefined, {
      retry_after_seconds: Number((req.params as { seconds: string }).seconds),
    });
  });
  app.get("/upstream-without-seconds", async () => {
    throw errors.upstreamUnavailable();
  });
  app.get("/upstream-by-a-guard", async (_req, reply) => {
    void reply.header("retry-after", "42");
    throw errors.upstreamUnavailable(undefined, { retry_after_seconds: 7 });
  });
  app.get("/ai-off", async () => {
    throw errors.faqAiDisabled();
  });
  app.get("/query-fails", async () => {
    throw failedQuery();
  });
  app.get("/query-fails-wrapped", async () => {
    throw errors.internal("the person could not be stored", failedQuery());
  });
  app.get("/redis-fails", async () => {
    throw Object.assign(new Error(`ERR value is not valid, command SET ${EMAIL}`), {
      name: "ReplyError",
      command: {
        name: "set",
        args: ["cache:person", JSON.stringify({ name: NAME, email: EMAIL })],
      },
    });
  });
  app.get("/refused", async () => {
    throw errors.teamInvalidState("last_owner", { membership_id: MEMBERSHIP });
  });
  app.get("/invalid", async () => {
    z.strictObject({ email: z.email() }).parse({ email: `not ${EMAIL}`, extra: NAME });
  });
  app.get("/thrown-text", async () => {
    // Not an error at all.
    throw `the text ${EMAIL} was thrown` as unknown as Error;
  });
  await app.ready();
  return app;
}

// A person's data, as the parameters of a query that fails.
const NAME = "Secret Example Name";
const EMAIL = "secret.person@example.com";
const LOGIN = "user_test_secret_login";
const PERSON = "00000000-0000-7000-8000-0000000000a1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000b1";
const STATEMENT = "insert into people (id, name, email, clerk_user_id) values ($1, $2, $3, $4)";

/** The error of a failed insert of a person, as the query builder and the driver make it. */
function failedQuery(): Error {
  const database = Object.assign(
    new Error(`duplicate key value violates unique constraint "people_email_lower_uniq"`),
    {
      name: "error",
      severity: "ERROR",
      code: "23505",
      detail: `Key (lower(email))=(${EMAIL}) already exists.`,
      where: `row of ${NAME}`,
      schema: "public",
      table: "people",
      constraint: "people_email_lower_uniq",
      routine: "_bt_check_unique",
    },
  );
  return new DrizzleQueryError(STATEMENT, [PERSON, NAME, EMAIL, LOGIN], database);
}

/** The log line of the failed request, parsed. */
function failureLine(): Record<string, unknown> {
  const line = logLines.find((l) => l.includes("request failed"));
  if (!line) throw new Error("no failure was logged");
  return JSON.parse(line) as Record<string, unknown>;
}

function expectNoPersonalData(text: string): void {
  for (const personal of [NAME, EMAIL, LOGIN, "Secret", "secret.person"]) {
    expect(text).not.toContain(personal);
  }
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

describe("error handler: an upstream that says when to be asked again", () => {
  it("answers 502 UPSTREAM_UNAVAILABLE with Retry-After, from the error's own seconds", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/upstream-with-seconds/17" });
    expect(res.statusCode).toBe(502);
    expect(res.headers["retry-after"]).toBe("17");
    expect(res.json().error).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      details: { retry_after_seconds: 17 },
    });
    expect(
      (await server.inject({ method: "GET", url: "/upstream-with-seconds/2.2" })).headers[
        "retry-after"
      ],
    ).toBe("3");
  });

  it("sets no header without the seconds, and keeps the one a guard already set", async () => {
    const server = await build();
    const bare = await server.inject({ method: "GET", url: "/upstream-without-seconds" });
    expect(bare.statusCode).toBe(502);
    expect(bare.headers["retry-after"]).toBeUndefined();
    const guarded = await server.inject({ method: "GET", url: "/upstream-by-a-guard" });
    expect(guarded.headers["retry-after"]).toBe("42");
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

describe("error handler: what the log says of a failed request", () => {
  it("a query that fails: the class, the SQLSTATE, the names and the frames, and no parameter", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/query-fails" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toMatchObject({ code: "INTERNAL", message: "Internal server error" });
    expectNoPersonalData(res.body);

    // Nothing of the person in any line, and not the statement either.
    const logged = logLines.join("");
    expectNoPersonalData(logged);
    expect(logged).not.toContain("insert into people");
    expect(logged).not.toContain("Failed query");
    expect(logged).not.toContain("already exists");

    // What an operator needs is there.
    const line = failureLine();
    expect(line).toMatchObject({ level: 50, code: "INTERNAL", status: 500 });
    const err = line["err"] as Record<string, unknown>;
    expect(err).toMatchObject({
      type: "DrizzleQueryError",
      sqlstate: "23505",
      constraint: "people_email_lower_uniq",
      table: "people",
      schema: "public",
      routine: "_bt_check_unique",
      cause: { type: "Error", code: "23505", sqlstate: "23505" },
    });
    expect(err["message"]).toBeUndefined();
    expect(err["params"]).toBeUndefined();
    expect(err["query"]).toBeUndefined();
    // The frames of the stack, under the class, without the message.
    const stack = String(err["stack"]);
    expect(stack.split("\n")[0]).toBe("DrizzleQueryError");
    expect(stack).toMatch(/\n\s+at .*error-handler\.test\.ts/);
  });

  it("an AppError that wraps a failed query: its own code and status, and of the cause only class and codes", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/query-fails-wrapped" });
    expect(res.statusCode).toBe(500);
    const logged = logLines.join("");
    expectNoPersonalData(logged);
    expect(logged).not.toContain("Failed query");
    const line = failureLine();
    // The error's own message is the line's text; it was written by this code.
    expect(line["msg"]).toBe("request failed: the person could not be stored");
    expect(line["err"]).toMatchObject({
      type: "AppError",
      code: "INTERNAL",
      status: 500,
      sqlstate: "23505",
      table: "people",
      cause: { type: "DrizzleQueryError", cause: { code: "23505" } },
    });
  });

  it("a refusal: its code, its status and its details, logged as a warning", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/refused" });
    expect(res.statusCode).toBe(409);
    const line = failureLine();
    expect(line).toMatchObject({ level: 40, code: "TEAM_INVALID_STATE", status: 409 });
    expect(line["err"]).toMatchObject({
      type: "AppError",
      code: "TEAM_INVALID_STATE",
      status: 409,
      details: { reason: "last_owner", membership_id: MEMBERSHIP },
    });
    expect(String((line["err"] as { stack: string }).stack)).toMatch(/^AppError\n\s+at /);
  });

  it("a cache client's error: its class, and neither the command nor its arguments", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/redis-fails" });
    expect(res.statusCode).toBe(500);
    expectNoPersonalData(logLines.join(""));
    expect(logLines.join("")).not.toContain("cache:person");
    expect(failureLine()["err"]).toMatchObject({ type: "ReplyError" });
  });

  it("a body that does not validate: the issues go to the caller, and the log has the class only", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/invalid" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("INVALID_INPUT");
    expectNoPersonalData(logLines.join(""));
    expect(failureLine()["err"]).toMatchObject({ type: "ZodError" });
  });

  it("a value thrown that is no error: its kind, never its text", async () => {
    const server = await build();
    const res = await server.inject({ method: "GET", url: "/thrown-text" });
    expect(res.statusCode).toBe(500);
    expectNoPersonalData(logLines.join(""));
    expect(failureLine()["err"]).toEqual({ type: "string" });
  });

  it("an ordinary error keeps its class and its frames, and loses its message", async () => {
    const server = await build();
    await server.inject({ method: "GET", url: "/boom" });
    expect(logLines.join("")).not.toContain("something broke inside");
    const err = failureLine()["err"] as Record<string, unknown>;
    expect(err["type"]).toBe("Error");
    expect(String(err["stack"])).toMatch(/^Error\n\s+at /);
  });
});
