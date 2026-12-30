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
 *    login id.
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
  requireApprovalsMinimum,
  requirePerson,
  type ApprovalsCaller,
} from "@/modules/approvals/policy.js";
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
