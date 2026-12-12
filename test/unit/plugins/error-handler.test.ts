/**
 * Unit test of the global error handler for requests the framework refuses
 * before any handler runs: a body over the route's limit, a body that is not
 * JSON, an empty JSON body, a media type with no parser. Each is the
 * caller's mistake and answers 4xx with `INVALID_INPUT`, never a 500, and
 * never repeats what the caller sent.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import errorHandlerPlugin from "@/plugins/error-handler.js";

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
