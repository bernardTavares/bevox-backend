/**
 * Unit — the team's route table (src/modules/team/route-table.ts) and its
 * two mounts (routes.ts, staff.routes.ts):
 *
 *  - the nine routes, each once: eight of the module `team` with the
 *    minimum `admin`, and `me`, of no module (`skipModule`), any role, only
 *    for the organization (`organizationOnly`); writes are POST or PATCH,
 *    reads GET; both reads are open to the staff observer;
 *  - what each `handle` does with its params, query and body: parsed with
 *    the module's schemas (a bad one throws the Zod error the error handler
 *    turns into a 400, before the service runs), the service called with the
 *    caller, the answer built by the `to*` builder;
 *  - the staff mount: the roles of each route, the reason taken out of the
 *    body, the staff caller judged by its role; the organization mount: the
 *    caller and the own membership of each kind of actor.
 *
 * The service is replaced here; the real one runs in team-service.test.ts and
 * in the integration tests.
 */
import type { FastifyRequest } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const svc = vi.hoisted(() => ({
  listMembers: vi.fn(),
  getMember: vi.fn(),
  getMe: vi.fn(),
  inviteMember: vi.fn(),
  resendInvitation: vi.fn(),
  cancelInvitation: vi.fn(),
  updateMember: vi.fn(),
  changeMemberStatus: vi.fn(),
}));
vi.mock("@/modules/team/service.js", () => svc);

import type { TeamMemberRow } from "@/modules/team/members.repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import {
  TEAM_MODULE,
  TEAM_ROUTES,
  type TeamRoute,
  type TeamRouteContext,
} from "@/modules/team/route-table.js";
import { organizationTeamCaller } from "@/modules/team/routes.js";
import {
  type TeamMemberCardView,
  toTeamMe,
  toTeamMemberCard,
  toTeamMemberPage,
} from "@/modules/team/schemas.js";
import type { TeamCaller } from "@/modules/team/service.js";
import {
  splitTeamStaffReason,
  staffTeamCaller,
  TEAM_STAFF_MOUNTED,
  teamStaffRolesOf,
} from "@/modules/team/staff.routes.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000b1";
const PERSON = "00000000-0000-7000-8000-0000000000a1";
const PARTNER = "00000000-0000-7000-8000-0000000000d1";
const PARTNER_PERSON = "00000000-0000-7000-8000-0000000000e1";
const STAFF_ID = "00000000-0000-7000-8000-0000000000f1";

const ADMIN_PROFILE = PLATFORM_PROFILES.find((p) => p.key === "admin")!;

const CALLER: TeamCaller = {
  actor: { kind: "member", role: "owner", membershipId: MEMBERSHIP },
  author: { kind: "user", userId: MEMBERSHIP },
  reason: null,
};

function row(over: Partial<TeamMemberRow> = {}): TeamMemberRow {
  return {
    membership_id: MEMBERSHIP,
    person_id: PERSON,
    name: "Test Member",
    email: "member@example.com",
    phone: null,
    login_linked: true,
    role: "admin",
    status: "active",
    business_function: null,
    revision: 3,
    created_at: new Date("2026-01-02T03:04:05.000Z"),
    adjustments: {},
    profile: {
      id: ADMIN_PROFILE.id,
      key: "admin",
      name: ADMIN_PROFILE.name,
      role: "admin",
      modules: ADMIN_PROFILE.modules.map((m) => ({ module: m.module, hidden: [...m.hidden] })),
    },
    invitation_status: null,
    ...over,
  };
}

function card(): TeamMemberCardView {
  return {
    member: row(),
    adjustments: {},
    access: { role: "admin", modules: [{ module: "faq", hidden: ["faq.import"] }] },
    doors: [{ partner_public_id: "pub_example", external_id: "ext-1" }],
    professional: null,
    invitations: [],
  };
}

function route(method: TeamRoute["method"], path: string): TeamRoute {
  const found = TEAM_ROUTES.find((r) => r.method === method && r.path === path);
  if (!found) throw new Error(`no route ${method} ${path}`);
  return found;
}

function ctx(over: Partial<TeamRouteContext> = {}): TeamRouteContext {
  return {
    organizationId: ORG,
    params: { organization_id: ORG },
    query: {},
    body: undefined,
    caller: CALLER,
    self: null,
    ...over,
  };
}

const withMember = (over: Partial<TeamRouteContext> = {}) =>
  ctx({ params: { organization_id: ORG, membership_id: MEMBERSHIP }, ...over });

beforeEach(() => {
  for (const fn of Object.values(svc)) fn.mockReset();
  svc.getMember.mockResolvedValue(card());
  svc.inviteMember.mockResolvedValue(card());
  svc.resendInvitation.mockResolvedValue(card());
  svc.updateMember.mockResolvedValue(card());
  svc.changeMemberStatus.mockResolvedValue(card());
  svc.cancelInvitation.mockResolvedValue(undefined);
  svc.listMembers.mockResolvedValue({ rows: [row()], total: 1 });
  svc.getMe.mockResolvedValue({ member: row(), access: card().access });
});

describe("the team's route table", () => {
  it("has nine routes, each once", () => {
    const keys = TEAM_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(keys).toEqual([
      "GET /members",
      "GET /members/:membership_id",
      "POST /members",
      "POST /members/:membership_id/resend",
      "POST /members/:membership_id/cancel",
      "PATCH /members/:membership_id",
      "POST /members/:membership_id/disable",
      "POST /members/:membership_id/enable",
      "GET /me",
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("asks for admin everywhere but me, which any role reaches", () => {
    for (const r of TEAM_ROUTES) {
      expect(r.minimum, r.path).toBe(r.path === "/me" ? "professional_viewer" : "admin");
    }
  });

  it("writes are POST or PATCH, reads GET; six writes", () => {
    for (const r of TEAM_ROUTES) expect(r.write, r.path).toBe(r.method !== "GET");
    expect(TEAM_ROUTES.filter((r) => r.write)).toHaveLength(6);
  });

  it("only me skips the module and is the organization's only; the module is team", () => {
    expect(TEAM_MODULE).toBe("team");
    expect(TEAM_ROUTES.filter((r) => r.skipModule).map((r) => r.path)).toEqual(["/me"]);
    expect(TEAM_ROUTES.filter((r) => r.organizationOnly).map((r) => r.path)).toEqual(["/me"]);
  });

  it("both reads of the people are open to the staff observer", () => {
    expect(TEAM_ROUTES.filter((r) => r.staffObserverReads).map((r) => r.path)).toEqual([
      "/members",
      "/members/:membership_id",
    ]);
  });
});

describe("each route's handle", () => {
  it("GET /members parses the filters and the page, and answers the page", async () => {
    const res = await route("GET", "/members").handle(
      ctx({ query: { status: "active", q: "Te", page: "2", per_page: "10" } }),
    );
    expect(svc.listMembers).toHaveBeenCalledWith(ORG, { status: "active", q: "Te" }, 2, 10);
    expect(res).toEqual({ status: 200, body: toTeamMemberPage([row()], 2, 10, 1) });
  });

  it("GET /members refuses a status it does not know, before the service", async () => {
    await expect(
      route("GET", "/members").handle(ctx({ query: { status: "gone" } })),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      route("GET", "/members").handle(ctx({ query: { profile_id: "not-a-uuid" } })),
    ).rejects.toBeInstanceOf(ZodError);
    expect(svc.listMembers).not.toHaveBeenCalled();
  });

  it("GET /members/:membership_id answers the card; a bad id is a 400", async () => {
    const res = await route("GET", "/members/:membership_id").handle(withMember());
    expect(svc.getMember).toHaveBeenCalledWith(ORG, MEMBERSHIP);
    expect(res).toEqual({ status: 200, body: toTeamMemberCard(card()) });
    await expect(
      route("GET", "/members/:membership_id").handle(
        ctx({ params: { organization_id: ORG, membership_id: "nope" } }),
      ),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it("POST /members invites with the body and answers 201 with the card", async () => {
    const body = {
      name: " Test Person ",
      email: "person@example.com",
      profile: "reception",
      business_function: "Desk",
      adjustments: { hide: ["faq.import"] },
    };
    const res = await route("POST", "/members").handle(ctx({ body }));
    expect(svc.inviteMember).toHaveBeenCalledWith(ORG, { ...body, name: "Test Person" }, CALLER);
    expect(res.status).toBe(201);
    expect(res.body).toEqual(toTeamMemberCard(card()));
  });

  it("POST /members refuses an unknown field and adjustments the catalog does not know", async () => {
    const base = { name: "Test Person", email: "person@example.com", profile: "admin" };
    await expect(
      route("POST", "/members").handle(ctx({ body: { ...base, extra: 1 } })),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      route("POST", "/members").handle(ctx({ body: { ...base, adjustments: { hide: ["x.y"] } } })),
    ).rejects.toBeInstanceOf(ZodError);
    await expect(
      route("POST", "/members").handle(ctx({ body: { ...base, email: "not-an-email" } })),
    ).rejects.toBeInstanceOf(ZodError);
    expect(svc.inviteMember).not.toHaveBeenCalled();
  });

  it("resend and cancel take no field (the body may be absent)", async () => {
    const resent = await route("POST", "/members/:membership_id/resend").handle(withMember());
    expect(svc.resendInvitation).toHaveBeenCalledWith(ORG, MEMBERSHIP, CALLER);
    expect(resent).toEqual({ status: 200, body: toTeamMemberCard(card()) });

    const cancelled = await route("POST", "/members/:membership_id/cancel").handle(
      withMember({ body: {} }),
    );
    expect(svc.cancelInvitation).toHaveBeenCalledWith(ORG, MEMBERSHIP, CALLER);
    expect(cancelled).toEqual({ status: 200, body: { cancelled: true } });

    await expect(
      route("POST", "/members/:membership_id/cancel").handle(withMember({ body: { x: 1 } })),
    ).rejects.toBeInstanceOf(ZodError);
  });

  it("PATCH takes base_revision and at least one change; null clears the business function", async () => {
    const patch = route("PATCH", "/members/:membership_id");
    await patch.handle(withMember({ body: { base_revision: 3, business_function: null } }));
    expect(svc.updateMember).toHaveBeenCalledWith(
      ORG,
      MEMBERSHIP,
      { base_revision: 3, business_function: null },
      CALLER,
    );
    await expect(patch.handle(withMember({ body: { base_revision: 3 } }))).rejects.toBeInstanceOf(
      ZodError,
    );
    await expect(patch.handle(withMember({ body: { profile: "admin" } }))).rejects.toBeInstanceOf(
      ZodError,
    );
    await expect(
      patch.handle(withMember({ body: { base_revision: 3, adjustments: { role: "boss" } } })),
    ).rejects.toBeInstanceOf(ZodError);
    expect(svc.updateMember).toHaveBeenCalledOnce();
  });

  it("disable and enable take base_revision and say which", async () => {
    for (const action of ["disable", "enable"] as const) {
      const res = await route("POST", `/members/:membership_id/${action}`).handle(
        withMember({ body: { base_revision: 4 } }),
      );
      expect(svc.changeMemberStatus).toHaveBeenLastCalledWith(ORG, MEMBERSHIP, action, 4, CALLER);
      expect(res).toEqual({ status: 200, body: toTeamMemberCard(card()) });
      await expect(
        route("POST", `/members/:membership_id/${action}`).handle(withMember({ body: {} })),
      ).rejects.toBeInstanceOf(ZodError);
    }
  });

  it("GET /me answers the caller's own membership; a caller without one is refused", async () => {
    const self = { membershipId: MEMBERSHIP, partnerRequest: null };
    const res = await route("GET", "/me").handle(ctx({ self }));
    expect(svc.getMe).toHaveBeenCalledWith(ORG, self);
    expect(res).toEqual({
      status: 200,
      body: toTeamMe({ member: row(), access: card().access }),
    });
    await expect(route("GET", "/me").handle(ctx({ self: null }))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
});

describe("the staff mount", () => {
  it("mounts every route but me", () => {
    expect(TEAM_STAFF_MOUNTED.map((r) => `${r.method} ${r.path}`)).not.toContain("GET /me");
    expect(TEAM_STAFF_MOUNTED).toHaveLength(TEAM_ROUTES.length - 1);
  });

  it("opens both reads to the three roles and the writes to admin and support", () => {
    for (const r of TEAM_STAFF_MOUNTED) {
      expect(teamStaffRolesOf(r), r.path).toEqual(
        r.write
          ? ["bevox_admin", "bevox_support"]
          : ["bevox_admin", "bevox_support", "bevox_observer"],
      );
    }
    // A read that asks an organization's admin and is not marked: the two that write.
    expect(teamStaffRolesOf({ write: false, minimum: "admin" })).toEqual([
      "bevox_admin",
      "bevox_support",
    ]);
  });

  it("takes the reason out of the body, trimmed, and refuses a body without one", () => {
    expect(splitTeamStaffReason({ reason: "  asked by the client ", base_revision: 2 })).toEqual({
      reason: "asked by the client",
      body: { base_revision: 2 },
    });
    expect(() => splitTeamStaffReason({ base_revision: 2 })).toThrow(ZodError);
    expect(() => splitTeamStaffReason({ reason: "   " })).toThrow(ZodError);
    expect(() => splitTeamStaffReason(undefined)).toThrow(ZodError);
  });

  it("judges the staff member by its role, with its reason", () => {
    expect(staffTeamCaller({ staff_id: STAFF_ID, role: "bevox_support" }, "why")).toEqual({
      actor: { kind: "staff", staffRole: "bevox_support" },
      author: { kind: "staff", staffId: STAFF_ID, role: "bevox_support" },
      reason: "why",
    });
  });
});

describe("the organization mount's caller", () => {
  const req = (over: Record<string, unknown>) => over as unknown as FastifyRequest;

  it("a login: a member with the guard's role and its membership, and itself", () => {
    const out = organizationTeamCaller(
      req({
        orgActor: {
          kind: "bevox_user",
          organization_id: ORG,
          role: "member",
          actor_id: MEMBERSHIP,
        },
        orgRole: "admin",
      }),
    );
    expect(out).toEqual({
      caller: {
        actor: { kind: "member", role: "admin", membershipId: MEMBERSHIP },
        author: { kind: "user", userId: MEMBERSHIP },
        reason: null,
      },
      self: { membershipId: MEMBERSHIP, partnerRequest: null },
    });
  });

  it("a partner's person: a member by its membership, and what the partner asked for it", () => {
    const out = organizationTeamCaller(
      req({
        orgActor: {
          kind: "partner_person",
          organization_id: ORG,
          role: "admin",
          actor_id: PARTNER_PERSON,
          partner_id: PARTNER,
          modules: ["team"],
        },
        orgRole: "admin",
        partnerPersonAccess: {
          organization_id: ORG,
          access: { membership_id: MEMBERSHIP, status: "active", profile: {}, adjustments: {} },
        },
      }),
    );
    expect(out).toEqual({
      caller: {
        actor: { kind: "member", role: "admin", membershipId: MEMBERSHIP },
        author: { kind: "partner_person", partnerId: PARTNER, personId: PARTNER_PERSON },
        reason: null,
      },
      self: { membershipId: MEMBERSHIP, partnerRequest: { role: "admin", modules: ["team"] } },
    });
  });

  it("the partner key: the partner, and no membership of its own", () => {
    const out = organizationTeamCaller(
      req({
        orgActor: {
          kind: "partner",
          organization_id: ORG,
          role: "",
          actor_id: PARTNER,
          partner_id: PARTNER,
          credential_prefix: "pk_test",
        },
        orgRole: "partner",
      }),
    );
    expect(out).toEqual({
      caller: {
        actor: { kind: "partner" },
        author: { kind: "partner", partnerId: PARTNER, credentialPrefix: "pk_test" },
        reason: null,
      },
      self: null,
    });
  });

  it("without the guards: 401", () => {
    expect(() => organizationTeamCaller(req({}))).toThrow(
      expect.objectContaining({ code: "UNAUTHENTICATED" }),
    );
  });
});
