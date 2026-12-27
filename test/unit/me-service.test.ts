/**
 * Unit — "who am I" for a login (src/modules/me/service.ts):
 *
 *  - which memberships a login sees: `active`, `disabled` when the person
 *    was once active there, and `invited` only with an open invitation
 *    (coming in accepts it); the read already leaves deleted organizations
 *    out;
 *  - the access: the effective access of the membership (profile, then its
 *    adjustments), by the team's function, only for an `active` one; null
 *    for the others;
 *  - `can_create_organization`: a person with no membership that counts: an
 *    `active` one, or a `disabled` one that was once active; an invitation
 *    not accepted, open or not, does not count;
 *  - the order is the read's (by organization name), and the read writes
 *    nothing;
 *  - `createOwnOrganization`: asks the organizations module for the
 *    creation, with the login's own person and the four fields, and no way
 *    to give another sign-up gate;
 *  - `changeLanguage`: writes the language of the login's own person, null
 *    included, and answers the person as stored.
 *
 * The module's repository and the creation are mocked: no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LoginMembershipRow } from "@/modules/team/members.repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import type { LoginPersonRow } from "@/modules/team/repository.js";

const { readMock, writeMock, createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  readMock: vi.fn<(personId: string) => Promise<LoginMembershipRow[]>>(),
  writeMock: vi.fn<(personId: string, language: string | null) => Promise<LoginPersonRow | null>>(),
}));

vi.mock("@/modules/me/repository.js", () => ({
  readLoginMemberships: (personId: string) => readMock(personId),
  writeLoginLanguage: (personId: string, language: string | null) => writeMock(personId, language),
}));
vi.mock("@/modules/organizations/lifecycle.js", () => ({
  createOrganizationForLogin: createMock,
}));

import {
  changeLanguage,
  createOwnOrganization,
  getMe,
  isShownToLogin,
} from "@/modules/me/service.js";

const PERSON: LoginPersonRow = {
  id: "00000000-0000-7000-8000-0000000000a1",
  name: "Example Person",
  email: "person@example.com",
  language: "pt-BR",
};

const owner = PLATFORM_PROFILES.find((p) => p.key === "owner")!;
const reception = PLATFORM_PROFILES.find((p) => p.key === "reception")!;

let seq = 0;
function membership(over: Partial<LoginMembershipRow> = {}): LoginMembershipRow {
  seq += 1;
  return {
    membership_id: `00000000-0000-7000-8000-00000000b0${String(seq).padStart(2, "0")}`,
    role: "owner",
    status: "active",
    business_function: null,
    adjustments: {},
    profile: {
      id: owner.id,
      key: owner.key,
      name: owner.name,
      role: owner.role,
      modules: owner.modules.map((m) => ({ module: m.module, hidden: [...m.hidden] })),
    },
    organization_id: `00000000-0000-7000-8000-00000000c0${String(seq).padStart(2, "0")}`,
    organization_name: `Organization ${seq}`,
    organization_status: "active",
    open_invitation: false,
    ever_active: (over.status ?? "active") !== "invited",
    ...over,
  };
}

beforeEach(() => {
  readMock.mockReset();
  writeMock.mockReset();
  createMock.mockReset();
  seq = 0;
});

describe("isShownToLogin", () => {
  it("shows active and disabled memberships, and invited ones only with an open invitation", () => {
    expect(isShownToLogin(membership({ status: "active" }))).toBe(true);
    expect(isShownToLogin(membership({ status: "disabled" }))).toBe(true);
    expect(isShownToLogin(membership({ status: "disabled", ever_active: false }))).toBe(false);
    expect(isShownToLogin(membership({ status: "invited", open_invitation: true }))).toBe(true);
    expect(isShownToLogin(membership({ status: "invited", open_invitation: false }))).toBe(false);
  });
});

describe("getMe", () => {
  it("a person with no membership: no memberships, and may create an organization", async () => {
    readMock.mockResolvedValue([]);
    expect(await getMe(PERSON)).toEqual({
      person: PERSON,
      memberships: [],
      canCreateOrganization: true,
    });
    expect(readMock).toHaveBeenCalledExactlyOnceWith(PERSON.id);
  });

  it("the effective access only for an active membership, by the team's function", async () => {
    const active = membership({
      status: "active",
      adjustments: { remove_modules: ["diagnostic"], hide: ["faq.import"] },
    });
    const disabled = membership({ status: "disabled" });
    const invited = membership({ status: "invited", open_invitation: true });
    readMock.mockResolvedValue([active, disabled, invited]);
    const view = await getMe(PERSON);
    expect(view.canCreateOrganization).toBe(false);
    expect(view.memberships.map((m) => m.membership)).toEqual([active, disabled, invited]);
    expect(view.memberships[0]!.access).toEqual({
      role: "owner",
      modules: [
        { module: "faq", hidden: ["faq.import"] },
        { module: "team", hidden: [] },
      ],
    });
    expect(view.memberships[1]!.access).toBeNull();
    expect(view.memberships[2]!.access).toBeNull();
  });

  it("an adjustment of the role changes the access, as the team's function says", async () => {
    const lowered = membership({
      role: "operator",
      profile: {
        id: reception.id,
        key: reception.key,
        name: reception.name,
        role: reception.role,
        modules: reception.modules.map((m) => ({ module: m.module, hidden: [...m.hidden] })),
      },
      adjustments: { role: "professional_viewer" },
    });
    readMock.mockResolvedValue([lowered]);
    const [only] = (await getMe(PERSON)).memberships;
    // `faq` needs operator: a professional viewer keeps only `diagnostic`.
    expect(only!.access).toEqual({
      role: "professional_viewer",
      modules: [{ module: "diagnostic", hidden: [] }],
    });
  });

  it("an invited membership without an open invitation is not shown, and does not count", async () => {
    readMock.mockResolvedValue([membership({ status: "invited", open_invitation: false })]);
    expect(await getMe(PERSON)).toEqual({
      person: PERSON,
      memberships: [],
      canCreateOrganization: true,
    });
  });

  it("an open invitation is shown as invited, and the person may still create its own", async () => {
    const invited = membership({ status: "invited", open_invitation: true });
    const other = membership({ status: "invited", open_invitation: true });
    readMock.mockResolvedValue([invited, other]);
    const view = await getMe(PERSON);
    expect(view.memberships.map((m) => [m.membership.status, m.access])).toEqual([
      ["invited", null],
      ["invited", null],
    ]);
    expect(view.canCreateOrganization).toBe(true);
  });

  it("a disabled membership counts only when it was once active", async () => {
    // An invitation disabled before it was ever accepted: the person was
    // never there, so it is neither shown nor counted.
    readMock.mockResolvedValue([membership({ status: "disabled", ever_active: false })]);
    expect(await getMe(PERSON)).toEqual({
      person: PERSON,
      memberships: [],
      canCreateOrganization: true,
    });

    // Once active: shown, so the screen without access names the
    // organization, and counted.
    const left = membership({ status: "disabled", ever_active: true });
    readMock.mockResolvedValue([left]);
    const view = await getMe(PERSON);
    expect(view.memberships).toEqual([{ membership: left, access: null }]);
    expect(view.canCreateOrganization).toBe(false);
  });

  it("stored adjustments that cannot be read are a server fault, never an access", async () => {
    readMock.mockResolvedValue([membership({ adjustments: { role: "emperor" } })]);
    await expect(getMe(PERSON)).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("a failed read goes through", async () => {
    readMock.mockRejectedValue(new Error("database down"));
    await expect(getMe(PERSON)).rejects.toThrow("database down");
  });
});

describe("createOwnOrganization", () => {
  const body = {
    name: "Example Organization",
    timezone: "America/Sao_Paulo",
    currency: "BRL",
    locale: "pt-BR",
  };

  it("creates for the login's own person, with the fields given and nothing else", async () => {
    const created = { organization: { id: "org" }, membershipId: "membership" };
    createMock.mockResolvedValue(created);
    expect(await createOwnOrganization(PERSON, body)).toBe(created);
    // No third argument: the sign-up gate is not this module's to choose.
    expect(createMock).toHaveBeenCalledExactlyOnceWith(PERSON.id, body);
  });

  it("a refusal goes through", async () => {
    createMock.mockRejectedValue(new Error("refused"));
    await expect(createOwnOrganization(PERSON, body)).rejects.toThrow("refused");
  });
});

describe("changeLanguage", () => {
  it.each(["en", null])(
    "writes %j on the login's own person and answers it as stored",
    async (l) => {
      const stored = { ...PERSON, name: "Name As Stored", language: l };
      writeMock.mockResolvedValue(stored);
      expect(await changeLanguage(PERSON, l)).toEqual(stored);
      expect(writeMock).toHaveBeenCalledExactlyOnceWith(PERSON.id, l);
      expect(readMock).not.toHaveBeenCalled();
    },
  );

  it("a person that is no longer there is a server fault", async () => {
    writeMock.mockResolvedValue(null);
    await expect(changeLanguage(PERSON, "en")).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("a failed write goes through", async () => {
    writeMock.mockRejectedValue(new Error("database down"));
    await expect(changeLanguage(PERSON, "en")).rejects.toThrow("database down");
  });
});
