/**
 * Unit — the team's route table (src/modules/team/route-table.ts) and its
 * two mounts (routes.ts, staff.routes.ts):
 *
 *  - the sixteen routes, each once: fifteen of the module `team` with the
 *    minimum `admin`, and `me`, of no module (`skipModule`), any role, only
 *    for the organization (`organizationOnly`); writes are POST, PATCH, PUT
 *    or DELETE, reads GET; the four reads of the team (the list, the card,
 *    the profiles, the professionals) are open to the staff observer; the
 *    profiles' routes are marked with the part `team.profiles`, the
 *    professionals' list and the link's with `team.agenda`;
 *  - the professionals' list: the `unlinked` filter, and never a
 *    professional's e-mail or phone in the answer;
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
  linkProfessional: vi.fn(),
  unlinkProfessional: vi.fn(),
  listProfessionals: vi.fn(),
}));
vi.mock("@/modules/team/service.js", () => svc);
const prof = vi.hoisted(() => ({
  listProfiles: vi.fn(),
  createProfile: vi.fn(),
  updateProfile: vi.fn(),
  deleteProfile: vi.fn(),
}));
vi.mock("@/modules/team/profiles.js", () => prof);

import type { TeamMemberRow, TeamProfessionalRow } from "@/modules/team/members.repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import type { AccessProfileListRow } from "@/modules/team/profiles.repository.js";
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
  toTeamProfessionalList,
  toTeamProfile,
  toTeamProfileList,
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
const ORG_PROFILE = "00000000-0000-7000-8000-0000000000e2";
const PROFESSIONAL = "00000000-0000-7000-8000-0000000000e3";
const FREE_PROFESSIONAL = "00000000-0000-7000-8000-0000000000e4";

const PROFESSIONALS: TeamProfessionalRow[] = [
  {
    id: PROFESSIONAL,
    name: "Test Doctor",
    role_type: "provider",
    is_active: true,
    is_bookable: true,
    membership_id: MEMBERSHIP,
  },
  {
    id: FREE_PROFESSIONAL,
    name: "Test Nurse",
    role_type: "provider_operator",
    is_active: false,
    is_bookable: false,
    membership_id: null,
  },
];

function profileRow(over: Partial<AccessProfileListRow> = {}): AccessProfileListRow {
  return {
    id: ORG_PROFILE,
    organization_id: ORG,
    key: null,
    name: "Front desk",
    role: "operator",
    modules: [{ module: "faq", hidden: ["faq.import"] }],
    revision: 2,
    membership_count: 3,
    ...over,
  };
}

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
  svc.linkProfessional.mockResolvedValue(card());
  svc.unlinkProfessional.mockResolvedValue(card());
  svc.listProfessionals.mockResolvedValue(PROFESSIONALS);
  for (const fn of Object.values(prof)) fn.mockReset();
  prof.listProfiles.mockResolvedValue([profileRow()]);
  prof.createProfile.mockResolvedValue(profileRow({ revision: 1, membership_count: 0 }));
  prof.updateProfile.mockResolvedValue(profileRow({ revision: 3 }));
  prof.deleteProfile.mockResolvedValue(undefined);
});

describe("the team's route table", () => {
  it("has sixteen routes, each once", () => {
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
      "GET /profiles",
      "POST /profiles",
      "PATCH /profiles/:profile_id",
      "DELETE /profiles/:profile_id",
      "GET /professionals",
      "PUT /members/:membership_id/professional",
      "DELETE /members/:membership_id/professional",
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("asks for admin everywhere but me, which any role reaches", () => {
    for (const r of TEAM_ROUTES) {
      expect(r.minimum, r.path).toBe(r.path === "/me" ? "professional_viewer" : "admin");
    }
  });

  it("writes are POST, PATCH, PUT or DELETE, reads GET; eleven writes", () => {
    for (const r of TEAM_ROUTES) expect(r.write, r.path).toBe(r.method !== "GET");
    expect(TEAM_ROUTES.filter((r) => r.write)).toHaveLength(11);
  });

  it("marks the profiles' routes team.profiles, the professionals' and the link's team.agenda", () => {
    const parts = TEAM_ROUTES.filter((r) => r.part !== undefined).map(
      (r) => `${r.method} ${r.path} ${r.part}`,
    );
    expect(parts).toEqual([
      "GET /profiles team.profiles",
      "POST /profiles team.profiles",
      "PATCH /profiles/:profile_id team.profiles",
      "DELETE /profiles/:profile_id team.profiles",
      "GET /professionals team.agenda",
      "PUT /members/:membership_id/professional team.agenda",
      "DELETE /members/:membership_id/professional team.agenda",
    ]);
    // A part is only a mark: those routes are of the module, like the others.
    for (const r of TEAM_ROUTES.filter((route) => route.part !== undefined)) {
      expect(r.skipModule, r.path).toBeUndefined();
      expect(r.minimum, r.path).toBe("admin");
    }
  });

  it("only me skips the module and is the organization's only; the module is team", () => {
    expect(TEAM_MODULE).toBe("team");
    expect(TEAM_ROUTES.filter((r) => r.skipModule).map((r) => r.path)).toEqual(["/me"]);
    expect(TEAM_ROUTES.filter((r) => r.organizationOnly).map((r) => r.path)).toEqual(["/me"]);
  });

  it("the reads of the people, the profiles and the professionals are open to the staff observer", () => {
    expect(TEAM_ROUTES.filter((r) => r.staffObserverReads).map((r) => r.path)).toEqual([
      "/members",
      "/members/:membership_id",
      "/profiles",
      "/professionals",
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

describe("the profiles' handles", () => {
  const withProfile = (over: Partial<TeamRouteContext> = {}) =>
    ctx({ params: { organization_id: ORG, profile_id: ORG_PROFILE }, ...over });

  it("GET /profiles answers the list", async () => {
    const res = await route("GET", "/profiles").handle(ctx());
    expect(prof.listProfiles).toHaveBeenCalledWith(ORG);
    expect(res).toEqual({ status: 200, body: toTeamProfileList([profileRow()]) });
    expect((res.body as { profiles: Array<{ platform: boolean }> }).profiles[0]!.platform).toBe(
      false,
    );
  });

  it("POST /profiles creates with the body, trimmed, and answers 201 with the profile", async () => {
    const body = {
      name: " Front desk ",
      role: "operator",
      modules: [{ module: "faq", hidden: [] }],
    };
    const res = await route("POST", "/profiles").handle(ctx({ body }));
    expect(prof.createProfile).toHaveBeenCalledWith(ORG, { ...body, name: "Front desk" }, CALLER);
    expect(res).toEqual({
      status: 201,
      body: toTeamProfile(profileRow({ revision: 1, membership_count: 0 })),
    });
  });

  it("POST /profiles refuses an unknown field, module or part, and a blank name", async () => {
    const base = { name: "Desk", role: "operator", modules: [] };
    for (const body of [
      { ...base, extra: 1 },
      { ...base, modules: [{ module: "billing", hidden: [] }] },
      { ...base, modules: [{ module: "faq", hidden: ["team.agenda"] }] },
      { ...base, name: "   " },
      { ...base, role: "boss" },
      { name: "Desk", role: "operator" },
    ]) {
      await expect(route("POST", "/profiles").handle(ctx({ body }))).rejects.toBeInstanceOf(
        ZodError,
      );
    }
    expect(prof.createProfile).not.toHaveBeenCalled();
  });

  it("PATCH /profiles/:profile_id takes base_revision and at least one field", async () => {
    const patch = route("PATCH", "/profiles/:profile_id");
    const res = await patch.handle(withProfile({ body: { base_revision: 2, role: "admin" } }));
    expect(prof.updateProfile).toHaveBeenCalledWith(
      ORG,
      ORG_PROFILE,
      { base_revision: 2, role: "admin" },
      CALLER,
    );
    expect(res).toEqual({ status: 200, body: toTeamProfile(profileRow({ revision: 3 })) });
    for (const body of [{ base_revision: 2 }, { role: "admin" }, { base_revision: 2, key: "x" }]) {
      await expect(patch.handle(withProfile({ body }))).rejects.toBeInstanceOf(ZodError);
    }
    await expect(
      patch.handle(
        ctx({
          params: { organization_id: ORG, profile_id: "nope" },
          body: { base_revision: 2, name: "X" },
        }),
      ),
    ).rejects.toBeInstanceOf(ZodError);
    expect(prof.updateProfile).toHaveBeenCalledOnce();
  });

  it("DELETE /profiles/:profile_id takes no field and answers { deleted: true }", async () => {
    const del = route("DELETE", "/profiles/:profile_id");
    expect(await del.handle(withProfile())).toEqual({ status: 200, body: { deleted: true } });
    expect(prof.deleteProfile).toHaveBeenCalledWith(ORG, ORG_PROFILE, CALLER);
    await expect(del.handle(withProfile({ body: { base_revision: 1 } }))).rejects.toBeInstanceOf(
      ZodError,
    );
  });
});

describe("the professionals' list", () => {
  it("GET /professionals answers every professional, with its link", async () => {
    const res = await route("GET", "/professionals").handle(ctx());
    expect(svc.listProfessionals).toHaveBeenCalledWith(ORG, {});
    expect(res).toEqual({ status: 200, body: toTeamProfessionalList(PROFESSIONALS) });
    expect(res.body).toEqual({
      professionals: [
        {
          id: PROFESSIONAL,
          name: "Test Doctor",
          role_type: "provider",
          is_active: true,
          is_bookable: true,
          linked_membership_id: MEMBERSHIP,
        },
        {
          id: FREE_PROFESSIONAL,
          name: "Test Nurse",
          role_type: "provider_operator",
          is_active: false,
          is_bookable: false,
          linked_membership_id: null,
        },
      ],
    });
  });

  it("GET /professionals reads unlinked=true and unlinked=false; another value is a 400", async () => {
    const list = route("GET", "/professionals");
    await list.handle(ctx({ query: { unlinked: "true" } }));
    expect(svc.listProfessionals).toHaveBeenLastCalledWith(ORG, { unlinked: true });
    await list.handle(ctx({ query: { unlinked: "false" } }));
    expect(svc.listProfessionals).toHaveBeenLastCalledWith(ORG, { unlinked: false });
    for (const unlinked of ["yes", "1", ""]) {
      await expect(list.handle(ctx({ query: { unlinked } }))).rejects.toBeInstanceOf(ZodError);
    }
    expect(svc.listProfessionals).toHaveBeenCalledTimes(2);
  });

  it("never carries a professional's e-mail or phone, even when the row has them", () => {
    const leaky = PROFESSIONALS.map((p) => ({
      ...p,
      email: "doctor@example.com",
      phone: "+00 0000 0000",
    }));
    const body = toTeamProfessionalList(leaky);
    for (const entry of body.professionals) {
      expect(Object.keys(entry).sort()).toEqual([
        "id",
        "is_active",
        "is_bookable",
        "linked_membership_id",
        "name",
        "role_type",
      ]);
    }
    expect(JSON.stringify(body)).not.toMatch(/example\.com|0000 0000/);
  });
});

describe("the link's handles", () => {
  it("PUT …/professional links the professional and answers the card", async () => {
    const put = route("PUT", "/members/:membership_id/professional");
    const res = await put.handle(withMember({ body: { professional_id: PROFESSIONAL } }));
    expect(svc.linkProfessional).toHaveBeenCalledWith(ORG, MEMBERSHIP, PROFESSIONAL, CALLER);
    expect(res).toEqual({ status: 200, body: toTeamMemberCard(card()) });
    for (const body of [{}, { professional_id: "nope" }, { professional_id: PROFESSIONAL, x: 1 }]) {
      await expect(put.handle(withMember({ body }))).rejects.toBeInstanceOf(ZodError);
    }
    expect(svc.linkProfessional).toHaveBeenCalledOnce();
  });

  it("DELETE …/professional unlinks, takes no field, and answers the card", async () => {
    const del = route("DELETE", "/members/:membership_id/professional");
    const res = await del.handle(withMember());
    expect(svc.unlinkProfessional).toHaveBeenCalledWith(ORG, MEMBERSHIP, CALLER);
    expect(res).toEqual({ status: 200, body: toTeamMemberCard(card()) });
    await expect(
      del.handle(withMember({ body: { professional_id: PROFESSIONAL } })),
    ).rejects.toBeInstanceOf(ZodError);
  });
});

describe("the staff mount", () => {
  it("mounts every route but me", () => {
    expect(TEAM_STAFF_MOUNTED.map((r) => `${r.method} ${r.path}`)).not.toContain("GET /me");
    expect(TEAM_STAFF_MOUNTED).toHaveLength(TEAM_ROUTES.length - 1);
  });

  it("opens the reads to the three roles and the writes to admin and support", () => {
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
    // A delete's body is the reason alone.
    expect(splitTeamStaffReason({ reason: "unused" })).toEqual({ reason: "unused", body: {} });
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
