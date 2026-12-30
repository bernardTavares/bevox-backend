/**
 * Unit test — who calls the approvals: the rules without a database
 * (`src/modules/approvals/policy.ts`) and the caller the mount builds from
 * what the guards set (`organizationApprovalsCaller`, `routes.ts`).
 *
 * What it holds:
 *
 *  - a partner key is refused with `person_required`, whatever else is true of
 *    the request, and no caller is ever built for one;
 *  - the caller's role is the one the role guard established, and its modules
 *    are the ones of the access the guards kept: a partner's person has only
 *    what is stored AND asked;
 *  - the professional's role reaches no minimum of the module;
 *  - the author is the login's membership or the partner's person, never a
 *    login id;
 *  - what an answer is: its kind, whether it ever waited for a person, and
 *    its state, which the clock decides at its limit;
 *  - whose decision a recorded one is;
 *  - what may be done with an answer now, each refusal with its own reason.
 *
 * No server, no database: the request is a plain object with what the guards
 * leave on one.
 */
import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";

import {
  APPROVALS_MINIMUM,
  APPROVALS_MODULE,
  CONVERSATIONS_MODULE,
  TAKING_IS_BUILT,
  actionsKnown,
  approvalCan,
  approvalExpiresAt,
  approvalKind,
  approvalState,
  decidedBy,
  markedBy,
  requireApprovalsMinimum,
  requirePerson,
  waitedForPerson,
  type ApprovalFacts,
  type ApprovalsCaller,
} from "@/modules/approvals/policy.js";
import { replyWindow } from "@/modules/conversations/reply-window.js";
import { organizationApprovalsCaller } from "@/modules/approvals/routes.js";
import { AppError } from "@/shared/errors.js";

const ORG = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e00";
const MEMBERSHIP = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e01";
const PARTNER = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e02";
const PERSON = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e03";

type Role = "professional_viewer" | "operator" | "admin" | "owner";
const modulesOf = (...names: string[]) => names.map((module) => ({ module, hidden: [] }));

/** A request as the guards leave it for a Bevox login. */
function loginRequest(role: Role, modules: string[], adjustments: unknown = {}): FastifyRequest {
  return {
    orgActor: { kind: "bevox_user", organization_id: ORG, role, actor_id: MEMBERSHIP },
    orgRole: role,
    loginAccess: {
      organization_id: ORG,
      role,
      status: "active",
      profile_role: role,
      profile_modules: modulesOf(...modules),
      adjustments,
    },
  } as unknown as FastifyRequest;
}

/** A request as the guards leave it for a person a partner presents. */
function personRequest(
  stored: { role: Role; modules: string[] },
  asked: { role: Role; modules: string[] },
  established: Role,
): FastifyRequest {
  return {
    orgActor: {
      kind: "partner_person",
      organization_id: ORG,
      role: asked.role,
      actor_id: PERSON,
      partner_id: PARTNER,
      modules: asked.modules,
    },
    orgRole: established,
    partnerPersonAccess: {
      organization_id: ORG,
      access: {
        membership_id: MEMBERSHIP,
        status: "active",
        profile: { role: stored.role, modules: modulesOf(...stored.modules) },
        adjustments: {},
      },
    },
  } as unknown as FastifyRequest;
}

/** A request as the guards leave it for a partner key. */
function keyRequest(): FastifyRequest {
  return {
    orgActor: {
      kind: "partner",
      organization_id: ORG,
      role: "",
      actor_id: PARTNER,
      partner_id: PARTNER,
      credential_prefix: "bvx_test",
    },
    orgRole: "partner",
  } as unknown as FastifyRequest;
}

function refusal(work: () => unknown): { code: string; details: unknown } {
  try {
    work();
  } catch (err) {
    if (err instanceof AppError) return { code: err.code, details: err.details };
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("the module and its minimums", () => {
  it("is the approvals module, read and decided by an operator, money by an admin", () => {
    expect(APPROVALS_MODULE).toBe("approvals");
    expect(CONVERSATIONS_MODULE).toBe("conversations");
    expect(APPROVALS_MINIMUM).toEqual({
      read: "operator",
      decide: "operator",
      decide_money: "admin",
    });
  });
});

describe("a partner key", () => {
  it("is refused as no person, with the fixed reason and nothing else", () => {
    expect(refusal(() => requirePerson(keyRequest().orgActor))).toEqual({
      code: "FORBIDDEN",
      details: { reason: "person_required" },
    });
  });

  it("is never given a caller, even when a handler is reached without the person guard", () => {
    expect(refusal(() => organizationApprovalsCaller(keyRequest()))).toEqual({
      code: "FORBIDDEN",
      details: { reason: "person_required" },
    });
  });

  it("is the only actor the person guard refuses", () => {
    expect(() => requirePerson(loginRequest("operator", []).orgActor)).not.toThrow();
    expect(() =>
      requirePerson(
        personRequest(
          { role: "operator", modules: [] },
          { role: "operator", modules: [] },
          "operator",
        ).orgActor,
      ),
    ).not.toThrow();
    // No actor at all is the actor guard's to refuse, not this one's.
    expect(() => requirePerson(undefined)).not.toThrow();
  });
});

describe("the caller of a Bevox login", () => {
  it("is recorded as its membership, never as a login id", () => {
    const caller = organizationApprovalsCaller(loginRequest("operator", ["approvals"]));
    expect(caller.author).toEqual({ kind: "user", userId: MEMBERSHIP });
  });

  it("reaches the minimums its role reaches", () => {
    const reach = (role: Role) => {
      const caller = organizationApprovalsCaller(loginRequest(role, ["approvals"]));
      return [caller.atLeast("operator"), caller.atLeast("admin")];
    };
    expect(reach("professional_viewer")).toEqual([false, false]);
    expect(reach("operator")).toEqual([true, false]);
    expect(reach("admin")).toEqual([true, true]);
    expect(reach("owner")).toEqual([true, true]);
  });

  it("has the modules of its membership's effective access", () => {
    const both = organizationApprovalsCaller(
      loginRequest("operator", ["approvals", "conversations"]),
    );
    expect([both.hasModule("approvals"), both.hasModule("conversations")]).toEqual([true, true]);

    const one = organizationApprovalsCaller(loginRequest("operator", ["approvals"]));
    expect([one.hasModule("approvals"), one.hasModule("conversations")]).toEqual([true, false]);
  });

  it("loses a module an adjustment removes, and never has one its role does not reach", () => {
    const removed = organizationApprovalsCaller(
      loginRequest("operator", ["approvals", "conversations"], {
        remove_modules: ["conversations"],
      }),
    );
    expect(removed.hasModule("conversations")).toBe(false);

    // The catalog's minimum cuts both modules from the professional's role.
    const professional = organizationApprovalsCaller(
      loginRequest("professional_viewer", ["approvals", "conversations"]),
    );
    expect(professional.hasModule("approvals")).toBe(false);
    expect(professional.hasModule("conversations")).toBe(false);
  });

  it("is a server error, never an access, when the guard kept another organization's access", () => {
    const req = loginRequest("operator", ["approvals", "conversations"]);
    (req as unknown as { loginAccess: { organization_id: string } }).loginAccess.organization_id =
      PARTNER;
    const caller = organizationApprovalsCaller(req);
    expect(refusal(() => caller.hasModule("conversations")).code).toBe("INTERNAL");
  });
});

describe("the caller of a partner's person", () => {
  it("is recorded as the partner's person", () => {
    const caller = organizationApprovalsCaller(
      personRequest(
        { role: "operator", modules: ["approvals"] },
        { role: "operator", modules: ["approvals"] },
        "operator",
      ),
    );
    expect(caller.author).toEqual({
      kind: "partner_person",
      partnerId: PARTNER,
      personId: PERSON,
    });
  });

  it("has a module only when it is stored and the partner asked for it", () => {
    const has = (stored: string[], asked: string[]) =>
      organizationApprovalsCaller(
        personRequest(
          { role: "operator", modules: stored },
          { role: "operator", modules: asked },
          "operator",
        ),
      ).hasModule("conversations");
    expect(has(["approvals", "conversations"], ["approvals", "conversations"])).toBe(true);
    expect(has(["approvals", "conversations"], ["approvals"])).toBe(false);
    expect(has(["approvals"], ["approvals", "conversations"])).toBe(false);
  });

  it("asked as a professional has neither module, whatever is stored", () => {
    const caller = organizationApprovalsCaller(
      personRequest(
        { role: "admin", modules: ["approvals", "conversations"] },
        { role: "professional_viewer", modules: ["approvals", "conversations"] },
        "professional_viewer",
      ),
    );
    expect(caller.atLeast("operator")).toBe(false);
    expect(caller.hasModule("approvals")).toBe(false);
    expect(caller.hasModule("conversations")).toBe(false);
  });
});

describe("the minimum, asked again by the service", () => {
  const callerOf = (role: Role): ApprovalsCaller =>
    organizationApprovalsCaller(loginRequest(role, ["approvals"]));

  it("refuses a caller below it with the role it needs", () => {
    expect(refusal(() => requireApprovalsMinimum(callerOf("professional_viewer"), "read"))).toEqual(
      { code: "FORBIDDEN", details: { required_role: "operator" } },
    );
    expect(refusal(() => requireApprovalsMinimum(callerOf("operator"), "decide_money"))).toEqual({
      code: "FORBIDDEN",
      details: { required_role: "admin" },
    });
  });

  it("lets the others through", () => {
    expect(() => requireApprovalsMinimum(callerOf("operator"), "read")).not.toThrow();
    expect(() => requireApprovalsMinimum(callerOf("operator"), "decide")).not.toThrow();
    expect(() => requireApprovalsMinimum(callerOf("admin"), "decide_money")).not.toThrow();
  });
});

describe("the kind of an answer", () => {
  it("only replies when it proposes nothing, or only says something", () => {
    expect(approvalKind([])).toBe("reply");
    expect(approvalKind(["send-message"])).toBe("reply");
  });

  it("the agenda's, for whatever books, moves, cancels or lists a customer", () => {
    for (const action of [
      "create-appointment",
      "reschedule-appointment",
      "cancel-appointment",
      "waitlist-add",
    ]) {
      expect(approvalKind(["send-message", action])).toBe("agenda");
    }
  });

  it("money's, wherever a charge or a refund is among the actions", () => {
    expect(approvalKind(["create-charge"])).toBe("money");
    expect(approvalKind(["create-appointment", "create-refund"])).toBe("money");
    expect(approvalKind(["create-refund", "cancel-appointment", "send-message"])).toBe("money");
  });

  it("an action this server does not know is never told as a reply, and cannot be run", () => {
    expect(approvalKind(["do-something"])).toBe("agenda");
    expect(approvalKind(["send-message", "do-something"])).toBe("agenda");
    expect(approvalKind(["do-something", "create-refund"])).toBe("money");
    expect(approvalKind(["do-something", "create-appointment"])).toBe("agenda");
    expect(actionsKnown(["do-something", "create-appointment"])).toBe(false);
    expect(actionsKnown(["send-message", "create-appointment", "create-charge"])).toBe(true);
    expect(actionsKnown([])).toBe(true);
  });
});

describe("whether an execution ever waited for a person", () => {
  const unmarked = { ranToTheEnd: true, markedWaiting: false, decided: false };

  it("its status says so while it waits, and after a rejection or an expiry", () => {
    for (const status of ["waiting_approval", "rejected", "expired"]) {
      expect(waitedForPerson({ status, ...unmarked }), status).toBe(true);
      expect(waitedForPerson({ status, ...unmarked, ranToTheEnd: false }), status).toBe(true);
    }
  });

  it("no other status says so by itself: the AI may have finished it alone", () => {
    for (const status of [
      "done",
      "error",
      "dead_letter",
      "timeout",
      "processing",
      "dispatching",
      "completing",
      "pending",
      "waiting_input",
      "",
    ]) {
      expect(waitedForPerson({ status, ...unmarked }), status).toBe(false);
    }
  });

  it("a cancelled one waited when its run had ended, and not when it was cancelled at work", () => {
    expect(waitedForPerson({ status: "cancelled", ...unmarked })).toBe(true);
    expect(waitedForPerson({ status: "cancelled", ...unmarked, ranToTheEnd: false })).toBe(false);
  });

  it("what was recorded when it started to wait, or when a person decided it, says so", () => {
    const of = (status: string, markedWaiting: boolean, decided: boolean) =>
      waitedForPerson({ status, ranToTheEnd: false, markedWaiting, decided });
    expect(of("done", true, false)).toBe(true);
    expect(of("done", false, true)).toBe(true);
    expect(of("error", false, true)).toBe(true);
    expect(of("cancelled", true, false)).toBe(true);
    expect(of("dead_letter", true, false)).toBe(true);
  });
});

describe("the state of an answer", () => {
  const SINCE = new Date("2027-01-05T17:31:20.000Z");
  const EXPIRES = new Date("2027-01-06T17:31:20.000Z");
  const stateOf = (status: string, now: Date, deliveryStatus: string | null = null) =>
    approvalState({ status, deliveryStatus, expiresAt: EXPIRES, now });

  it("expires so many hours after it started to wait", () => {
    expect(approvalExpiresAt(SINCE, 24)).toEqual(EXPIRES);
    expect(approvalExpiresAt(SINCE, 1)).toEqual(new Date("2027-01-05T18:31:20.000Z"));
  });

  it("waits until its limit, and is expired from that instant on, whatever is stored", () => {
    expect(stateOf("waiting_approval", SINCE)).toBe("waiting");
    expect(stateOf("waiting_approval", new Date(EXPIRES.getTime() - 1))).toBe("waiting");
    expect(stateOf("waiting_approval", EXPIRES)).toBe("expired");
    expect(stateOf("waiting_approval", new Date(EXPIRES.getTime() + 1))).toBe("expired");
    expect(stateOf("expired", SINCE)).toBe("expired");
  });

  it("was sent when approved and delivered, and not delivered when the channel refused", () => {
    expect(stateOf("done", SINCE, "sent")).toBe("sent");
    expect(stateOf("done", SINCE)).toBe("sent");
    expect(stateOf("error", SINCE, "failed_rejected")).toBe("not_delivered");
    expect(stateOf("error", SINCE)).toBe("not_delivered");
  });

  it("was not delivered when it was recorded as done although nothing left", () => {
    for (const skipped of [
      "skipped_empty_text",
      "skipped_missing_recipient",
      "skipped_missing_tenant",
      "skipped_organization_disabled",
    ]) {
      expect(stateOf("done", SINCE, skipped), skipped).toBe("not_delivered");
    }
  });

  it("is rejected, or cancelled for whatever else ended it", () => {
    expect(stateOf("rejected", SINCE)).toBe("rejected");
    for (const status of ["cancelled", "dead_letter", "timeout", "processing"]) {
      expect(stateOf(status, SINCE), status).toBe("cancelled");
    }
  });

  it("a decided answer does not expire afterwards", () => {
    const later = new Date(EXPIRES.getTime() + 1);
    expect(stateOf("done", later, "sent")).toBe("sent");
    expect(stateOf("rejected", later)).toBe("rejected");
  });
});

describe("whose decision a recorded one is", () => {
  const login = { kind: "user", userId: MEMBERSHIP } as const;
  const person = { kind: "partner_person", partnerId: PARTNER, personId: PERSON } as const;
  const byLogin = { actor_type: "user", actor_id: MEMBERSHIP, partner_person_id: null };
  const byPerson = { actor_type: "partner", actor_id: PARTNER, partner_person_id: PERSON };

  it("a login's by its membership", () => {
    expect(decidedBy(byLogin, login)).toBe(true);
    expect(decidedBy({ ...byLogin, actor_id: PERSON }, login)).toBe(false);
  });

  it("a partner's person's by the partner and the person", () => {
    expect(decidedBy(byPerson, person)).toBe(true);
    expect(decidedBy({ ...byPerson, partner_person_id: MEMBERSHIP }, person)).toBe(false);
    expect(decidedBy({ ...byPerson, actor_id: ORG }, person)).toBe(false);
  });

  it("never across the two kinds, even with the same id", () => {
    expect(decidedBy({ ...byLogin, actor_type: "partner" }, login)).toBe(false);
    expect(
      decidedBy({ actor_type: "user", actor_id: PARTNER, partner_person_id: PERSON }, person),
    ).toBe(false);
    // The partner's own key recorded it: no person's decision.
    expect(
      decidedBy({ actor_type: "partner", actor_id: PARTNER, partner_person_id: null }, person),
    ).toBe(false);
  });

  it("a decision recorded with no author is nobody's", () => {
    const nobody = { actor_type: "user", actor_id: null, partner_person_id: null };
    expect(decidedBy(nobody, login)).toBe(false);
    expect(decidedBy(nobody, { kind: "user", userId: null })).toBe(false);
    expect(decidedBy({ ...nobody, actor_type: "system" }, login)).toBe(false);
  });
});

describe("whose decision a mark names", () => {
  const login = { kind: "user", userId: MEMBERSHIP } as const;
  const person = { kind: "partner_person", partnerId: PARTNER, personId: PERSON } as const;

  it("a login's by its membership, a partner's person's by its id", () => {
    expect(markedBy({ kind: "user", id: MEMBERSHIP }, login)).toBe(true);
    expect(markedBy({ kind: "partner_person", id: PERSON }, person)).toBe(true);
  });

  it("nobody else's: another id, the other kind with the same id, or no author", () => {
    expect(markedBy({ kind: "user", id: PERSON }, login)).toBe(false);
    expect(markedBy({ kind: "partner_person", id: MEMBERSHIP }, login)).toBe(false);
    expect(markedBy({ kind: "user", id: PERSON }, person)).toBe(false);
    expect(markedBy({ kind: "partner_person", id: PARTNER }, person)).toBe(false);
    expect(markedBy({ kind: "something", id: MEMBERSHIP }, login)).toBe(false);
    expect(markedBy(null, login)).toBe(false);
    expect(markedBy({ kind: "user", id: MEMBERSHIP }, { kind: "user", userId: null })).toBe(false);
  });
});

describe("what may be done with an answer now", () => {
  const WROTE = new Date("2027-01-05T17:31:00.000Z");
  const operator = { atLeast: (minimum: string) => minimum === "operator", hasModule: () => true };
  const admin = { atLeast: () => true, hasModule: () => true };
  const facts = (over: Partial<ApprovalFacts> = {}): ApprovalFacts => ({
    state: "waiting",
    kind: "reply",
    owner: "ai",
    text: "a text",
    hasRecipient: true,
    channelConnected: true,
    window: replyWindow("whatsapp", WROTE),
    now: WROTE,
    actionsRunnable: true,
    sendInDoubt: false,
    caller: operator,
    ...over,
  });
  const allowed = { allowed: true, because: null };
  const no = (because: string) => ({ allowed: false, because });

  it("everything but taking it, for an answer that waits and can go", () => {
    expect(approvalCan(facts())).toEqual({
      approve: allowed,
      edit: allowed,
      run_actions: allowed,
      reject: allowed,
      take: no("not_built"),
    });
  });

  it("nothing at all, while a try at sending it may still be running at the gateway", () => {
    const can = approvalCan(facts({ sendInDoubt: true, takingIsBuilt: true }));
    expect(can).toMatchObject({
      approve: no("being_sent"),
      edit: no("being_sent"),
      reject: no("being_sent"),
      take: no("being_sent"),
    });
    // In the order a decision asks: the role first, and the doubt before the conversation's owner.
    expect(approvalCan(facts({ sendInDoubt: true, kind: "money" })).approve).toEqual(
      no("needs_admin"),
    );
    expect(approvalCan(facts({ sendInDoubt: true, owner: "queue" })).approve).toEqual(
      no("being_sent"),
    );
  });

  it("nothing, once it no longer waits", () => {
    for (const state of ["sent", "rejected", "expired", "not_delivered", "cancelled"] as const) {
      const can = approvalCan(facts({ state, takingIsBuilt: true }));
      for (const permission of Object.values(can)) {
        expect(permission, state).toEqual(no("not_waiting"));
      }
    }
  });

  it("only a rejection, when the conversation is in the team's hands", () => {
    for (const owner of ["queue", "person"] as const) {
      const can = approvalCan(facts({ owner }));
      expect(can.approve).toEqual(no("conversation_with_people"));
      expect(can.edit).toEqual(no("conversation_with_people"));
      expect(can.reject).toEqual(allowed);
    }
  });

  it("no sending when the message cannot go, each with its reason, and still a rejection", () => {
    const closed = new Date(WROTE.getTime() + 24 * 60 * 60 * 1000);
    const cases: Array<[Partial<ApprovalFacts>, string]> = [
      [{ hasRecipient: false }, "no_recipient"],
      [{ channelConnected: false }, "channel_not_connected"],
      [{ now: closed }, "window_closed"],
    ];
    for (const [over, because] of cases) {
      const can = approvalCan(facts(over));
      expect(can.approve, because).toEqual(no(because));
      expect(can.edit, because).toEqual(no(because));
      expect(can.reject, because).toEqual(allowed);
    }
  });

  it("an empty text of the AI stops approving it as it is, never an edit", () => {
    for (const text of [null, "", "   "]) {
      const can = approvalCan(facts({ text }));
      expect(can.approve).toEqual(no("empty_text"));
      expect(can.edit).toEqual(allowed);
    }
    // With no text and no recipient either, the edit says the reason that is its own.
    expect(approvalCan(facts({ text: null, hasRecipient: false })).edit).toEqual(
      no("no_recipient"),
    );
  });

  it("an answer that charges or refunds is sent by an admin, and rejected by an operator", () => {
    const below = approvalCan(facts({ kind: "money" }));
    expect(below.approve).toEqual(no("needs_admin"));
    expect(below.edit).toEqual(no("needs_admin"));
    expect(below.reject).toEqual(allowed);
    const above = approvalCan(facts({ kind: "money", caller: admin }));
    expect(above.approve).toEqual(allowed);
    expect(above.edit).toEqual(allowed);
    // The role comes first: a caller who may not send is not told why nobody could.
    expect(approvalCan(facts({ kind: "money", owner: "queue" })).approve).toEqual(
      no("needs_admin"),
    );
  });

  it("the agenda's and a reply's ask no admin", () => {
    expect(approvalCan(facts({ kind: "agenda" })).approve).toEqual(allowed);
    expect(approvalCan(facts({ kind: "reply" })).approve).toEqual(allowed);
  });

  it("the actions run only when each can be made; the text can still be sent without them", () => {
    const can = approvalCan(facts({ kind: "agenda", actionsRunnable: false }));
    expect(can.run_actions).toEqual(no("action_not_runnable"));
    expect(can.approve).toEqual(allowed);
    expect(can.edit).toEqual(allowed);
  });

  it("nobody is told a conversation can be taken while nothing takes one", () => {
    expect(TAKING_IS_BUILT).toBe(false);
    expect(approvalCan(facts({ caller: admin })).take).toEqual(no("not_built"));
    const without = { atLeast: () => true, hasModule: () => false };
    expect(approvalCan(facts({ caller: without })).take).toEqual(no("module_missing"));
  });

  it("once it is built, taking asks the conversations module of the caller", () => {
    const without = { atLeast: () => true, hasModule: (module: string) => module === "approvals" };
    const asked: string[] = [];
    const recording = {
      atLeast: () => true,
      hasModule: (module: string) => (asked.push(module), true),
    };
    expect(approvalCan(facts({ caller: recording, takingIsBuilt: true })).take).toEqual(allowed);
    expect(asked).toEqual(["conversations"]);
    expect(approvalCan(facts({ caller: without, takingIsBuilt: true })).take).toEqual(
      no("module_missing"),
    );
  });
});
