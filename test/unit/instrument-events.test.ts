/**
 * What really leaves for the error tracker, with the tracker's own library
 * and this backend's configuration of it: a real request to a real server on
 * this machine, and a transport that keeps the envelopes instead of sending
 * them. The values are made at run time, so that the lines of this file an
 * error quotes do not hold them.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import type * as SentryModule from "@sentry/node";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const envelopes = vi.hoisted((): string[] => []);

vi.mock("@sentry/node", async (importOriginal) => {
  const real = await importOriginal<typeof SentryModule>();
  return {
    ...real,
    init: (options: Parameters<typeof real.init>[0]) =>
      real.init({
        ...options,
        dsn: "http://public@127.0.0.1:9/1",
        tracesSampleRate: 1,
        transport: () => ({
          send: (envelope: unknown) => {
            envelopes.push(JSON.stringify(envelope));
            return Promise.resolve({});
          },
          flush: () => Promise.resolve(true),
        }),
      }),
  };
});

const made = (name: string): string => `${name}-${randomUUID()}`;
const values = {
  authorization: made("bearer"),
  partnerKey: made("partner"),
  cookie: made("cookie"),
  signature: made("signature"),
  browser: made("browser"),
  query: made("ticket"),
  body: made("body"),
};
const address = "192.0.2.7";

let server: http.Server;

beforeAll(async () => {
  await import("@/instrument.js");
  const Sentry = await import("@sentry/node");
  server = http.createServer((req, res) => {
    req.on("data", () => undefined);
    req.on("end", () => {
      Sentry.captureException(new Error("made by the test"));
      res.end("ok");
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  await new Promise<void>((done, failed) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        method: "POST",
        path: `/api/v1/things?ticket=${values.query}`,
        headers: {
          authorization: `Bearer ${values.authorization}`,
          "x-partner-key": values.partnerKey,
          cookie: `session=${values.cookie}`,
          "svix-signature": values.signature,
          "user-agent": values.browser,
          "x-forwarded-for": address,
          "x-request-id": "request-id-kept",
          "content-type": "application/json",
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => done());
      },
    );
    request.on("error", failed);
    request.end(JSON.stringify({ password: values.body }));
  });
  await Sentry.flush(3000);
});

afterAll(async () => {
  await new Promise<void>((closed) => server.close(() => closed()));
});

describe("what leaves for the error tracker", () => {
  it("is the error and the trace of the request, each with what helps to find it", () => {
    const all = envelopes.join("\n");
    expect(all).toContain('"type":"event"');
    expect(all).toContain('"type":"transaction"');
    const event = envelopes.find((text) => text.includes('"type":"event"')) ?? "";
    expect(event).toContain("/api/v1/things");
    expect(event).toContain("request-id-kept");
    expect(event).toContain('"method":"POST"');
  });

  it.each(Object.entries(values))("holds nowhere the request's %s", (_name, value) => {
    expect(envelopes.length).toBeGreaterThan(0);
    expect(envelopes.filter((text) => text.includes(value))).toHaveLength(0);
  });

  it("holds nowhere the address the request came from", () => {
    expect(envelopes.filter((text) => text.includes(address))).toHaveLength(0);
  });
});
