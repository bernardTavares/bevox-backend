/**
 * Unit test — the partner-auth plugin (`app.requirePartner()`).
 *
 * The credential lookup and the `last_used_at` update are injected through
 * the plugin options: no database. Keys are issued at run time by
 * `issuePartnerKey`; no key is written in this file.
 *
 * Every refusal must be the same 401 with the same body, whatever the
 * reason; a malformed key never reaches the lookup; a valid key sets
 * `req.partner`; nothing the plugin logs contains the key or its prefix.
 */
import { Writable } from "node:stream";

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

import { issuePartnerKey, type IssuedKey } from "@/modules/partners/keys.js";
import type { PartnerCredentialLookupRow } from "@/modules/partners/repository.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";
import partnerAuth, { PARTNER_AUTH_REFUSAL } from "@/plugins/partner-auth.js";

const PARTNER_ID = "01890000-0000-7000-8000-0000000000a1";
const PARTNER_PUBLIC_ID = `ptn_${"t".repeat(20)}`;
const CREDENTIAL_ID = "01890000-0000-7000-8000-0000000000c1";

type Lookup = (prefix: string) => Promise<PartnerCredentialLookupRow | null>;
type Touch = (credentialId: string) => Promise<void>;

function rowFor(
  issued: IssuedKey,
  over: Partial<PartnerCredentialLookupRow> = {},
): PartnerCredentialLookupRow {
  return {
    credential_id: CREDENTIAL_ID,
    key_hash: issued.hash,
    revoked_at: null,
    partner_id: PARTNER_ID,
    partner_public_id: PARTNER_PUBLIC_ID,
    partner_status: "active",
    ...over,
  };
}

let app: FastifyInstance | null = null;
let logLines: string[] = [];

afterEach(async () => {
  await app?.close();
  app = null;
  logLines = [];
});

async function build(lookup: Lookup, touch: Touch = async () => {}): Promise<FastifyInstance> {
  const stream = new Writable({
    write(chunk, _enc, cb) {
      logLines.push(String(chunk));
      cb();
    },
  });
  app = Fastify({ logger: { level: "trace", stream } });
  await app.register(errorHandlerPlugin);
  await app.register(partnerAuth, { lookup, touch });
  app.post("/p", { preHandler: [app.requirePartner()] }, async (req) => ({ partner: req.partner }));
  await app.ready();
  return app;
}

function call(a: FastifyInstance, authorization?: string) {
  return a.inject({
    method: "POST",
    url: "/p",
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

const EXPECTED = { code: "UNAUTHENTICATED", message: PARTNER_AUTH_REFUSAL };

describe("requirePartner", () => {
  it("sets req.partner for a valid key and touches the credential", async () => {
    const issued = issuePartnerKey();
    const lookup = vi.fn<Lookup>(async () => rowFor(issued));
    const touch = vi.fn<Touch>(async () => {});
    const a = await build(lookup, touch);

    const res = await call(a, `Bearer ${issued.key}`);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      partner: {
        id: PARTNER_ID,
        public_id: PARTNER_PUBLIC_ID,
        credential_id: CREDENTIAL_ID,
        credential_prefix: issued.prefix,
      },
    });
    expect(lookup).toHaveBeenCalledWith(issued.prefix);
    expect(touch).toHaveBeenCalledWith(CREDENTIAL_ID);
  });

  it("answers the same 401 for every refusal", async () => {
    const issued = issuePartnerKey();
    const other = issuePartnerKey();
    const lookup = vi.fn<Lookup>(async (prefix) => {
      if (prefix === issued.prefix) return rowFor(issued);
      return null;
    });
    const a = await build(lookup);
    const wrongSecret = `bvxp_${issued.prefix}_${other.key.slice(-43)}`;

    const cases: Array<[string, string | undefined]> = [
      ["no header", undefined],
      ["empty header", ""],
      ["not bearer", `Basic ${issued.key}`],
      ["empty bearer", "Bearer "],
      ["malformed key", "Bearer not-a-partner-key"],
      ["unknown prefix", `Bearer ${other.key}`],
      ["wrong secret", `Bearer ${wrongSecret}`],
    ];
    for (const [label, header] of cases) {
      const res = await call(a, header);
      expect(res.statusCode, label).toBe(401);
      expect(refusal(res.body), label).toEqual(EXPECTED);
    }
  });

  it("answers the same 401 for a revoked credential and a disabled partner", async () => {
    const revoked = issuePartnerKey();
    const disabled = issuePartnerKey();
    const lookup = vi.fn<Lookup>(async (prefix) => {
      if (prefix === revoked.prefix) {
        return rowFor(revoked, { revoked_at: new Date("2026-01-01T00:00:00Z") });
      }
      if (prefix === disabled.prefix) return rowFor(disabled, { partner_status: "disabled" });
      return null;
    });
    const touch = vi.fn<Touch>(async () => {});
    const a = await build(lookup, touch);

    for (const key of [revoked.key, disabled.key]) {
      const res = await call(a, `Bearer ${key}`);
      expect(res.statusCode).toBe(401);
      expect(refusal(res.body)).toEqual(EXPECTED);
    }
    expect(touch).not.toHaveBeenCalled();
  });

  it("never looks up a malformed key", async () => {
    const issued = issuePartnerKey();
    const lookup = vi.fn<Lookup>(async () => rowFor(issued));
    const a = await build(lookup);

    for (const header of [
      "Bearer not-a-partner-key",
      `Bearer ${issued.key}x`,
      `Bearer ${issued.key.toUpperCase()}`,
      `Bearer ${issued.key.slice(0, -1)}`,
      `Bearer  ${issued.key}`,
    ]) {
      const res = await call(a, header);
      expect(res.statusCode, header).toBe(401);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it("does not hold the response nor fail when the touch fails, and logs only the credential id", async () => {
    const issued = issuePartnerKey();
    const lookup = vi.fn<Lookup>(async () => rowFor(issued));
    const touch = vi.fn<Touch>(async () => {
      throw new Error("database unavailable");
    });
    const a = await build(lookup, touch);

    const res = await call(a, `Bearer ${issued.key}`);
    expect(res.statusCode, res.body).toBe(200);
    // Let the rejected touch settle.
    await new Promise((resolve) => setImmediate(resolve));

    const warning = logLines.find((line) => line.includes("last_used_at"));
    expect(warning).toBeDefined();
    const entry = JSON.parse(warning!) as Record<string, unknown>;
    expect(entry.level).toBe(40);
    expect(entry.credential_id).toBe(CREDENTIAL_ID);
  });

  it("logs neither the key nor its prefix, whatever the outcome", async () => {
    const valid = issuePartnerKey();
    const unknown = issuePartnerKey();
    const revoked = issuePartnerKey();
    const lookup = vi.fn<Lookup>(async (prefix) => {
      if (prefix === valid.prefix) return rowFor(valid);
      if (prefix === revoked.prefix) return rowFor(revoked, { revoked_at: new Date() });
      return null;
    });
    const a = await build(lookup, async () => {
      throw new Error("database unavailable");
    });

    for (const key of [valid.key, unknown.key, revoked.key]) await call(a, `Bearer ${key}`);
    await new Promise((resolve) => setImmediate(resolve));

    const all = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    for (const issued of [valid, unknown, revoked]) {
      expect(all).not.toContain(issued.prefix);
      expect(all).not.toContain(issued.key.slice(-43));
    }
  });
});
