/**
 * Unit — how an organization's AI works, behind the table
 * (src/modules/autonomy/service.ts), rule by rule:
 *
 *  - both functions ask the minimum again, before anything is read, made or
 *    written;
 *  - a read: the profile, made once when the organization has none, and the
 *    channels with a mode of their own; never an audit event;
 *  - a change, in its order: the profile made and locked, a stale revision
 *    (409 with the current one), a change that changes nothing (nothing
 *    written), a change of the mode without a reason (400), then the write of
 *    only the fields that differ, at the revision read;
 *  - the audit events, in the transaction of the write: the mode before and
 *    after with the reason and the caller's own author; the names of the
 *    stored fields, never their values; and no login id anywhere;
 *  - no error carries a reason or a stored value.
 *
 * The database handle, the repository and the audit trail are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AutonomyCaller } from "@/modules/autonomy/policy.js";
import type { AutonomyProfileRow } from "@/modules/autonomy/repository.js";
import type { AuditAuthor } from "@/shared/audit-trail.js";
import { roleAtLeast } from "@/shared/organization-roles.js";

const m = vi.hoisted(() => ({
  findProfile: vi.fn(),
  ensureProfile: vi.fn(),
  lockProfile: vi.fn(),
  writeProfile: vi.fn(),
  listChannelOverrides: vi.fn(),
  writeAuditEvent: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock("@/db/client.js", () => ({
  getDb: () => ({ marker: "db", transaction: m.transaction }),
}));
vi.mock("@/modules/autonomy/repository.js", () => ({
  findProfile: m.findProfile,
  ensureProfile: m.ensureProfile,
  lockProfile: m.lockProfile,
  writeProfile: m.writeProfile,
  listChannelOverrides: m.listChannelOverrides,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));

import { changeAutonomy, getAutonomy } from "@/modules/autonomy/service.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const PROFILE = "00000000-0000-7000-8000-0000000000e3";
const ME = "00000000-0000-7000-8000-0000000000b2";
const PARTNER = "00000000-0000-7000-8000-0000000000d1";
const PARTNER_PERSON = "00000000-0000-7000-8000-0000000000e1";
const CHANNEL = "00000000-0000-7000-8000-0000000000f1";
const REASON = "Synthetic reason Quartz: the owner asked";
const SECRET_VALUE = "synthetic-stored-value-topaz";
const NEVER_IN_AN_ERROR = [REASON, "Quartz", SECRET_VALUE, "topaz"];

type Role = "professional_viewer" | "operator" | "admin" | "owner";

function callerWith(role: Role, author: AuditAuthor = { kind: "user", userId: ME }) {
  const caller: AutonomyCaller = {
    author,
    atLeast: (minimum) => roleAtLeast(role, minimum),
  };
  return caller;
}
const asAdmin = callerWith("admin");

function row(over: Partial<AutonomyProfileRow> = {}): AutonomyProfileRow {
  return {
    id: PROFILE,
    organization_id: ORG,
    current_mode: "copilot",
    allowed_actions_json: null,
    required_approvals_json: null,
    confidence_thresholds_json: null,
    readiness_score: null,
    revision: 4,
    ...over,
  };
}

const OVERRIDES = [{ channel_connection_id: CHANNEL, mode: "manual_assisted" as const }];

/** What happened, in its order. */
let steps: string[];
const record =
  <T>(step: string, answer: T) =>
  async () => {
    steps.push(step);
    return answer;
  };

async function refusal(promise: Promise<unknown>): Promise<{
  code: string;
  message: string;
  httpStatus: number;
  details?: Record<string, unknown>;
}> {
  try {
    await promise;
  } catch (err) {
    const e = err as {
      code: string;
      message: string;
      httpStatus: number;
      details?: Record<string, unknown>;
    };
    const text = JSON.stringify({ ...e, message: e.message });
    for (const personal of NEVER_IN_AN_ERROR) expect(text).not.toContain(personal);
    return e;
  }
  throw new Error("expected a refusal");
}

function expectNothingWritten(): void {
  expect(m.writeProfile).not.toHaveBeenCalled();
  expect(m.writeAuditEvent).not.toHaveBeenCalled();
}

beforeEach(() => {
  steps = [];
  for (const fn of Object.values(m)) fn.mockReset();
  m.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
    steps.push("begin");
    const result = await fn("tx");
    steps.push("commit");
    return result;
  });
  m.findProfile.mockImplementation(record("find", row()));
  m.ensureProfile.mockImplementation(record("ensure", undefined));
  m.lockProfile.mockImplementation(record("lock", row()));
  m.writeProfile.mockImplementation(record("write", row({ revision: 5 })));
  m.listChannelOverrides.mockImplementation(record("channels", OVERRIDES));
  m.writeAuditEvent.mockImplementation(record("event", undefined));
});

describe("the minimum is asked again, before anything is read, made or written", () => {
  it("a caller below admin reads nothing and makes nothing", async () => {
    for (const role of ["professional_viewer", "operator"] as const) {
      const e = await refusal(getAutonomy(ORG, callerWith(role)));
      expect(e).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    }
    expect(steps).toEqual([]);
  });

  it("a caller below admin changes nothing, whatever it sends", async () => {
    for (const role of ["professional_viewer", "operator"] as const) {
      const e = await refusal(
        changeAutonomy(
          ORG,
          { base_revision: 4, current_mode: "autonomous_supervised", reason: REASON },
          callerWith(role),
        ),
      );
      expect(e).toMatchObject({ code: "FORBIDDEN", details: { required_role: "admin" } });
    }
    // Not even a transaction was opened.
    expect(steps).toEqual([]);
  });

  it("an admin and an owner pass", async () => {
    for (const role of ["admin", "owner"] as const) {
      await expect(getAutonomy(ORG, callerWith(role))).resolves.toBeDefined();
    }
  });
});

describe("a read", () => {
  it("answers the profile and the channels with a mode of their own, and writes nothing", async () => {
    expect(await getAutonomy(ORG, asAdmin)).toEqual({
      profile: row(),
      channelOverrides: OVERRIDES,
    });
    expect(steps).toEqual(["find", "channels"]);
    expect(m.findProfile).toHaveBeenCalledWith(expect.objectContaining({ marker: "db" }), ORG);
    expect(m.listChannelOverrides).toHaveBeenCalledWith(
      expect.objectContaining({ marker: "db" }),
      ORG,
    );
    expect(m.ensureProfile).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("makes the profile when the organization has none, and never an audit event", async () => {
    m.findProfile
      .mockImplementationOnce(record("find", null))
      .mockImplementationOnce(
        record("find", row({ current_mode: "manual_assisted", revision: 1 })),
      );
    const view = await getAutonomy(ORG, asAdmin);
    expect(view.profile).toMatchObject({ current_mode: "manual_assisted", revision: 1 });
    expect(steps).toEqual(["find", "ensure", "find", "channels"]);
    expect(m.ensureProfile).toHaveBeenCalledWith(expect.objectContaining({ marker: "db" }), ORG);
    expectNothingWritten();
  });

  it("is a server fault when the profile cannot be made", async () => {
    m.findProfile.mockImplementation(record("find", null));
    const e = await refusal(getAutonomy(ORG, asAdmin));
    expect(e).toMatchObject({ code: "INTERNAL" });
  });
});

describe("a change", () => {
  it("makes and locks the profile, then checks the revision: a stale one is 409 with the current one", async () => {
    const e = await refusal(
      changeAutonomy(
        ORG,
        { base_revision: 3, current_mode: "autonomous_supervised", reason: REASON },
        asAdmin,
      ),
    );
    expect(e).toMatchObject({
      code: "AUTONOMY_VERSION_CONFLICT",
      httpStatus: 409,
      details: { current_revision: 4 },
    });
    expect(steps).toEqual(["begin", "ensure", "lock"]);
    expect(m.ensureProfile).toHaveBeenCalledWith("tx", ORG);
    expect(m.lockProfile).toHaveBeenCalledWith("tx", ORG);
    expectNothingWritten();
  });

  it("a revision ahead of the profile's is the same conflict, and so is a stale one that changes nothing", async () => {
    for (const body of [
      { base_revision: 9, current_mode: "autonomous_supervised" as const, reason: REASON },
      { base_revision: 3, current_mode: "copilot" as const },
    ]) {
      const e = await refusal(changeAutonomy(ORG, body, asAdmin));
      expect(e).toMatchObject({
        code: "AUTONOMY_VERSION_CONFLICT",
        details: { current_revision: 4 },
      });
    }
    expectNothingWritten();
  });

  it("the conflict is told before the missing reason: the caller reads again first", async () => {
    const e = await refusal(
      changeAutonomy(ORG, { base_revision: 3, current_mode: "autonomous_supervised" }, asAdmin),
    );
    expect(e.code).toBe("AUTONOMY_VERSION_CONFLICT");
  });

  it("a change that changes nothing answers the profile as it is and writes nothing", async () => {
    m.lockProfile.mockImplementation(
      record("lock", row({ allowed_actions_json: { a: 1, b: { c: true } } })),
    );
    const view = await changeAutonomy(
      ORG,
      // The stored mode and the stored object, its keys in another order; no reason.
      { base_revision: 4, current_mode: "copilot", allowed_actions_json: { b: { c: true }, a: 1 } },
      asAdmin,
    );
    expect(view).toEqual({
      profile: row({ allowed_actions_json: { a: 1, b: { c: true } } }),
      channelOverrides: OVERRIDES,
    });
    expect(steps).toEqual(["begin", "ensure", "lock", "channels", "commit"]);
    expectNothingWritten();
  });

  it("a change of the mode without a reason is 400, and writes nothing", async () => {
    const e = await refusal(
      changeAutonomy(ORG, { base_revision: 4, current_mode: "autonomous_supervised" }, asAdmin),
    );
    expect(e).toMatchObject({
      code: "INVALID_INPUT",
      httpStatus: 400,
      details: { field: "reason" },
    });
    expect(steps).toEqual(["begin", "ensure", "lock"]);
    expectNothingWritten();
  });

  it("writes the mode at the revision read, and records it with the reason, before the commit", async () => {
    m.writeProfile.mockImplementation(
      record("write", row({ current_mode: "autonomous_supervised", revision: 5 })),
    );
    const view = await changeAutonomy(
      ORG,
      { base_revision: 4, current_mode: "autonomous_supervised", reason: REASON },
      asAdmin,
    );
    expect(view).toEqual({
      profile: row({ current_mode: "autonomous_supervised", revision: 5 }),
      channelOverrides: OVERRIDES,
    });
    expect(steps).toEqual(["begin", "ensure", "lock", "write", "event", "channels", "commit"]);
    expect(m.writeProfile).toHaveBeenCalledExactlyOnceWith("tx", ORG, 4, {
      current_mode: "autonomous_supervised",
    });
    expect(m.writeAuditEvent).toHaveBeenCalledExactlyOnceWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "autonomy_profile",
        entityId: PROFILE,
        action: "autonomy.mode_changed",
        reason: REASON,
        before: { current_mode: "copilot" },
        after: { current_mode: "autonomous_supervised" },
      },
      { kind: "user", userId: ME },
    );
  });

  it("records each kind of caller as its own author, and never a login id", async () => {
    const authors: AuditAuthor[] = [
      { kind: "user", userId: ME },
      { kind: "partner_person", partnerId: PARTNER, personId: PARTNER_PERSON },
      { kind: "partner", partnerId: PARTNER, credentialPrefix: "bvxp_test" },
    ];
    for (const author of authors) {
      m.writeAuditEvent.mockClear();
      await changeAutonomy(
        ORG,
        { base_revision: 4, current_mode: "manual_assisted", reason: REASON },
        callerWith("owner", author),
      );
      expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
      const [, event, by] = m.writeAuditEvent.mock.calls[0]!;
      expect(by).toEqual(author);
      // The event itself names nobody: the author is the audit trail's to write.
      expect(JSON.stringify(event)).not.toMatch(/clerk|actor/i);
      expect(event.after).toEqual({ current_mode: "manual_assisted" });
    }
  });

  it("writes only the stored objects that differ, and records their names, never their values", async () => {
    m.lockProfile.mockImplementation(
      record("lock", row({ required_approvals_json: { "create-refund": "staff" } })),
    );
    await changeAutonomy(
      ORG,
      {
        base_revision: 4,
        allowed_actions_json: { note: SECRET_VALUE },
        // As stored: not written.
        required_approvals_json: { "create-refund": "staff" },
        confidence_thresholds_json: { "create-refund": 1 },
      },
      asAdmin,
    );
    expect(m.writeProfile).toHaveBeenCalledExactlyOnceWith("tx", ORG, 4, {
      allowed_actions_json: { note: SECRET_VALUE },
      confidence_thresholds_json: { "create-refund": 1 },
    });
    expect(m.writeAuditEvent).toHaveBeenCalledExactlyOnceWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "autonomy_profile",
        entityId: PROFILE,
        action: "autonomy.updated",
        reason: null,
        after: { fields: ["allowed_actions_json", "confidence_thresholds_json"] },
      },
      { kind: "user", userId: ME },
    );
    expect(JSON.stringify(m.writeAuditEvent.mock.calls)).not.toContain(SECRET_VALUE);
  });

  it("a change of the mode and of a stored object is one write and two events", async () => {
    await changeAutonomy(
      ORG,
      {
        base_revision: 4,
        current_mode: "manual_assisted",
        reason: REASON,
        allowed_actions_json: { a: true },
      },
      asAdmin,
    );
    expect(steps).toEqual([
      "begin",
      "ensure",
      "lock",
      "write",
      "event",
      "event",
      "channels",
      "commit",
    ]);
    expect(m.writeProfile).toHaveBeenCalledExactlyOnceWith("tx", ORG, 4, {
      current_mode: "manual_assisted",
      allowed_actions_json: { a: true },
    });
    expect(m.writeAuditEvent.mock.calls.map(([, event]) => [event.action, event.reason])).toEqual([
      ["autonomy.mode_changed", REASON],
      ["autonomy.updated", REASON],
    ]);
    expect(m.writeAuditEvent.mock.calls[0]![1].after).toEqual({ current_mode: "manual_assisted" });
    expect(m.writeAuditEvent.mock.calls[1]![1].after).toEqual({ fields: ["allowed_actions_json"] });
  });

  it("a stored object changes without a reason: only the mode asks one", async () => {
    await expect(
      changeAutonomy(ORG, { base_revision: 4, allowed_actions_json: { a: true } }, asAdmin),
    ).resolves.toBeDefined();
    expect(m.writeAuditEvent).toHaveBeenCalledTimes(1);
  });

  it("a write the database did not make is a server fault, and no event is recorded", async () => {
    m.writeProfile.mockImplementation(record("write", null));
    const e = await refusal(
      changeAutonomy(
        ORG,
        { base_revision: 4, current_mode: "autonomous_supervised", reason: REASON },
        asAdmin,
      ),
    );
    expect(e).toMatchObject({ code: "INTERNAL" });
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
    expect(steps).not.toContain("commit");
  });

  it("an event that cannot be recorded stops the change before the commit", async () => {
    m.writeAuditEvent.mockRejectedValue(new Error("audit trail down"));
    await expect(
      changeAutonomy(
        ORG,
        { base_revision: 4, current_mode: "autonomous_supervised", reason: REASON },
        asAdmin,
      ),
    ).rejects.toThrow("audit trail down");
    expect(steps).toEqual(["begin", "ensure", "lock", "write"]);
  });

  it("is a server fault when the profile cannot be made", async () => {
    m.lockProfile.mockImplementation(record("lock", null));
    const e = await refusal(
      changeAutonomy(ORG, { base_revision: 1, current_mode: "copilot", reason: REASON }, asAdmin),
    );
    expect(e).toMatchObject({ code: "INTERNAL" });
    expectNothingWritten();
  });
});
