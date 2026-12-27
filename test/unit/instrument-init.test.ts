/**
 * Sentry bootstrap (`src/instrument.ts`) — config LGPD-safe.
 *
 * Mocka @sentry/node (boundary de terceiro) para asserir que instrument.ts
 * chama Sentry.init com os defaults travados:
 *   - sendDefaultPii=false  → LGPD: coletar IP/user-agent exige base legal.
 *   - tracesSampleRate=0.1  → 10% (barato; ajustável).
 *   - dsn vindo de process.env.SENTRY_DSN (nunca hardcoded).
 *   - beforeSend: no error's message leaves with an event, only its class
 *     and codes (`scrubErrorEvent`).
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type * as SentryNode from "@sentry/node";

vi.mock("@sentry/node", async (importActual) => {
  const actual = await importActual<typeof SentryNode>();
  return { ...actual, init: vi.fn(() => undefined) };
});

describe("instrument.ts — Sentry.init config", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("chama Sentry.init com dsn do env, sendDefaultPii=false e tracesSampleRate=0.1", async () => {
    const dsn = "https://examplePublicKey@o0.ingest.sentry.io/0";
    vi.stubEnv("SENTRY_DSN", dsn);

    const Sentry = await import("@sentry/node");
    await import("@/instrument.js");

    expect(Sentry.init).toHaveBeenCalledTimes(1);
    expect(Sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({
        dsn,
        sendDefaultPii: false,
        tracesSampleRate: 0.1,
      }),
    );
  });

  test("an event leaves without any error's message: a failed query's carries its parameters", async () => {
    vi.stubEnv("SENTRY_DSN", "https://examplePublicKey@o0.ingest.sentry.io/0");
    const Sentry = await import("@sentry/node");
    await import("@/instrument.js");
    const options = vi.mocked(Sentry.init).mock.calls.at(-1)![0]!;
    expect(options.beforeSend).toBeTypeOf("function");

    const { DrizzleQueryError } = await import("drizzle-orm/errors");
    const error = new DrizzleQueryError(
      "insert into people (name, email) values ($1, $2)",
      ["Secret Example Name", "secret.person@example.com"],
      Object.assign(new Error("duplicate key"), { severity: "ERROR", code: "23505" }),
    );
    const event = {
      type: undefined,
      exception: {
        values: [
          { type: "Error", value: "duplicate key" },
          { type: "Error", value: error.message },
        ],
      },
    };
    const sent = await options.beforeSend!(event, { originalException: error });
    const text = JSON.stringify(sent);
    expect(text).not.toContain("Secret Example Name");
    expect(text).not.toContain("secret.person@example.com");
    expect(text).not.toContain("insert into people");
    expect(text).toContain("DrizzleQueryError");
    expect(text).toContain("23505");
  });
});
