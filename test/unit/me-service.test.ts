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
 *    included, and answers the person as stored; a person whose account was
 *    deleted after the guard let the request in is answered as the guard
 *    answers it (401), never as a server fault;
 *  - the proof of a recent sign-in (`requireRecentProof`): the age of the
 *    first factor the verified token told, within one window; no age, or one
 *    past the window, is 403 `reverification_required` with the window;
 *  - `previewDeletion`: what the deletion of the account would do, from the
 *    team's plan: one entry per active membership in an organization that is
 *    active or suspended, with its effect, and the invitations that would be
 *    cancelled; for an account already deleted, only where its deletion
 *    stands;
 *  - `requestDeletion`: nothing begins while the identity provider cannot be
 *    asked to delete the login (502); then the team's deletion, whose
 *    refusal goes through; then the login at the provider, whose failure
 *    leaves `pending`; an account already deleted is answered where it
 *    stands, and its login is tried again.
 *
 * The module's repository, the creation and what a deletion asks are mocked:
 * no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AccountDeletionPlan,
  AccountDeletionResult,
} from "@/modules/team/account-deletion.js";
import type { LoginMembershipRow } from "@/modules/team/members.repository.js";
import { PLATFORM_PROFILES } from "@/modules/team/platform-profiles.js";
import type { LoginPersonRow } from "@/modules/team/repository.js";
import { errors } from "@/shared/errors.js";

const { readMock, writeMock, createMock, planMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  readMock: vi.fn<(personId: string) => Promise<LoginMembershipRow[]>>(),
  writeMock: vi.fn<(personId: string, language: string | null) => Promise<LoginPersonRow | null>>(),
  planMock: vi.fn<(personId: string) => Promise<AccountDeletionPlan>>(),
}));

vi.mock("@/modules/me/repository.js", () => ({
  readLoginMemberships: (personId: string) => readMock(personId),
  writeLoginLanguage: (personId: string, language: string | null) => writeMock(personId, language),
  readDeletionPlan: (personId: string) => planMock(personId),
}));
vi.mock("@/modules/organizations/lifecycle.js", () => ({
  createOrganizationForLogin: createMock,
}));

import {
  changeLanguage,
  createOwnOrganization,
  type DeletionRequestDeps,
  getMe,
  hasRecentProof,
  isShownToLogin,
  type LoginSubject,
  previewDeletion,
  requestDeletion,
  requireRecentProof,
  REVERIFICATION_MAX_AGE_MINUTES,
  REVERIFICATION_REQUIRED,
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
  planMock.mockReset();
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
        { module: "agenda", hidden: [] },
        { module: "approvals", hidden: [] },
        { module: "autonomy", hidden: [] },
        { module: "conversations", hidden: [] },
        { module: "customers", hidden: [] },
        { module: "faq", hidden: ["faq.import"] },
        { module: "professionals", hidden: [] },
        { module: "services", hidden: [] },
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
    // `faq`, the services, the professionals and the customers need operator:
    // a professional viewer keeps only the agenda and `diagnostic`.
    expect(only!.access).toEqual({
      role: "professional_viewer",
      modules: [
        { module: "agenda", hidden: [] },
        { module: "diagnostic", hidden: [] },
      ],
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

  it("a person deleted after the guard let the request in: 401, as the guard answers it, never a server fault", async () => {
    // The write found no person that is not deleted: nothing was written.
    writeMock.mockResolvedValue(null);
    const refusal = await changeLanguage(PERSON, "en").catch((err: unknown) => err);
    expect(refusal).toMatchObject({ code: "UNAUTHENTICATED", httpStatus: 401 });
    expect((refusal as { details?: unknown }).details).toBeUndefined();
    expect(JSON.stringify(refusal)).not.toContain(PERSON.id);
  });

  it("a failed write goes through", async () => {
    writeMock.mockRejectedValue(new Error("database down"));
    await expect(changeLanguage(PERSON, "en")).rejects.toThrow("database down");
  });
});

// ---------------------------------------------------------------------------
// The deletion of the login's own account
// ---------------------------------------------------------------------------

const LOGIN = "user_test_leaving";
const LIVE: LoginSubject = { personId: PERSON.id, clerkUserId: LOGIN, deletion: null };

describe("the proof of a recent sign-in", () => {
  it("the window is ten minutes, and it is one constant", () => {
    expect(REVERIFICATION_MAX_AGE_MINUTES).toBe(10);
    expect(REVERIFICATION_REQUIRED).toBe("reverification_required");
  });

  it.each([0, 1, 9, 10])("a first factor verified %i minutes ago is a proof", (age) => {
    expect(hasRecentProof(age)).toBe(true);
    expect(() => requireRecentProof({ first_factor_age_minutes: age })).not.toThrow();
  });

  it.each([11, 12, 60, 100_000])("%i minutes ago is too old", (age) => {
    expect(hasRecentProof(age)).toBe(false);
  });

  it.each([undefined, -1, -10, 2.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "no age, or one that is not a whole number of minutes (%s), is no proof",
    (age) => {
      expect(hasRecentProof(age)).toBe(false);
    },
  );

  it("the window is exact: its last minute passes and the next one does not", () => {
    expect(hasRecentProof(REVERIFICATION_MAX_AGE_MINUTES)).toBe(true);
    expect(hasRecentProof(REVERIFICATION_MAX_AGE_MINUTES + 1)).toBe(false);
  });

  it("without a proof: 403 with the reason and the window, for the screen to act on", () => {
    for (const auth of [
      undefined,
      {},
      { first_factor_age_minutes: 11 },
      { first_factor_age_minutes: -1 },
    ]) {
      let refusal: unknown;
      try {
        requireRecentProof(auth);
      } catch (err) {
        refusal = err;
      }
      expect(refusal, JSON.stringify(auth)).toMatchObject({
        code: "FORBIDDEN",
        httpStatus: 403,
        details: {
          reason: "reverification_required",
          max_age_minutes: REVERIFICATION_MAX_AGE_MINUTES,
        },
      });
      // Nothing else: neither the age the token told nor the login.
      expect(Object.keys((refusal as { details: object }).details).sort()).toEqual([
        "max_age_minutes",
        "reason",
      ]);
    }
  });
});

const ORG_A = "00000000-0000-7000-8000-0000000000c1";
const ORG_B = "00000000-0000-7000-8000-0000000000c2";
const ORG_C = "00000000-0000-7000-8000-0000000000c3";
const ORG_D = "00000000-0000-7000-8000-0000000000c4";

function planned(
  organizationId: string,
  over: Partial<AccountDeletionPlan["memberships"][number]> & { status?: string } = {},
): AccountDeletionPlan["memberships"][number] {
  const { status, ...rest } = over;
  return {
    membership_id: organizationId.replace("c", "b"),
    organization: {
      id: organizationId,
      name: `Organization ${organizationId.slice(-2)}`,
      status: status ?? "active",
    },
    effect: "membership_ends",
    other_active_members: 0,
    ...rest,
  };
}

function plan(over: Partial<AccountDeletionPlan> = {}): AccountDeletionPlan {
  return {
    memberships: [],
    invitations: [],
    keptInvitations: [],
    disabledOrganizationIds: [],
    ...over,
  };
}

describe("previewDeletion", () => {
  it("a person in no organization: nothing but its own account", async () => {
    planMock.mockResolvedValue(plan());
    expect(await previewDeletion(LIVE)).toEqual({
      state: "none",
      organizations: [],
      pendingInvitations: 0,
    });
    expect(planMock).toHaveBeenCalledExactlyOnceWith(PERSON.id);
  });

  it("each active membership with its effect, in the order read, and the invitations that are cancelled", async () => {
    const a = planned(ORG_A, { effect: "organization_disabled", other_active_members: 2 });
    const b = planned(ORG_B, { status: "suspended", effect: "organization_disabled" });
    const c = planned(ORG_C, { other_active_members: 5 });
    planMock.mockResolvedValue(
      plan({
        memberships: [a, b, c],
        disabledOrganizationIds: [ORG_A, ORG_B],
        invitations: [
          {
            membership_id: "i1",
            organization_id: ORG_D,
            organization_status: "active",
            open: true,
          },
          {
            membership_id: "i2",
            organization_id: ORG_D,
            organization_status: "disabled",
            open: true,
          },
          // Not shown to the person as pending: not counted, though cancelled too.
          {
            membership_id: "i3",
            organization_id: ORG_D,
            organization_status: "active",
            open: false,
          },
          {
            membership_id: "i4",
            organization_id: ORG_D,
            organization_status: "deleted",
            open: true,
          },
        ],
        keptInvitations: [{ membership_id: "i5", organization_id: ORG_D }],
      }),
    );

    const view = await previewDeletion(LIVE);

    expect(view.state).toBe("none");
    expect(view.organizations).toEqual([a, b, c]);
    expect(view.pendingInvitations).toBe(2);
  });

  it("an organization already disabled, or deleted, is not listed: nothing happens to it that the person is told", async () => {
    const kept = planned(ORG_A);
    planMock.mockResolvedValue(
      plan({
        memberships: [
          planned(ORG_B, { status: "disabled" }),
          kept,
          planned(ORG_C, { status: "deleted" }),
        ],
      }),
    );
    expect((await previewDeletion(LIVE)).organizations).toEqual([kept]);
  });

  it.each(["pending", "deleted"] as const)(
    "an account already deleted (%s): where it stands, and the plan is not read",
    async (deletion) => {
      expect(await previewDeletion({ ...LIVE, deletion })).toEqual({
        state: deletion,
        organizations: [],
        pendingInvitations: 0,
      });
      expect(planMock).not.toHaveBeenCalled();
    },
  );

  it("a failed read goes through", async () => {
    planMock.mockRejectedValue(new Error("database down"));
    await expect(previewDeletion(LIVE)).rejects.toThrow("database down");
  });
});

describe("requestDeletion", () => {
  const steps: string[] = [];
  let deleteAccount: ReturnType<typeof vi.fn<DeletionRequestDeps["deleteAccount"]>>;
  let finishAtProvider: ReturnType<typeof vi.fn<DeletionRequestDeps["finishAtProvider"]>>;

  function result(over: Partial<AccountDeletionResult> = {}): AccountDeletionResult {
    return {
      outcome: "deleted",
      personId: PERSON.id,
      state: "pending",
      origin: "self",
      membershipsEnded: 1,
      organizationsDisabled: [],
      invitationsCancelled: 0,
      invitationsKept: 0,
      providerConfirmed: false,
      ...over,
    };
  }

  function deps(over: Partial<DeletionRequestDeps> = {}): DeletionRequestDeps {
    return {
      clerk: { deleteUser: vi.fn() },
      pausedSeconds: () => 0,
      deleteAccount,
      finishAtProvider,
      ...over,
    };
  }

  beforeEach(() => {
    steps.length = 0;
    deleteAccount = vi.fn<DeletionRequestDeps["deleteAccount"]>(async () => {
      steps.push("delete");
      return result();
    });
    finishAtProvider = vi.fn<DeletionRequestDeps["finishAtProvider"]>(async () => {
      steps.push("provider");
      return "deleted";
    });
  });

  it("the account is deleted here, then its login at the provider: deleted", async () => {
    expect(await requestDeletion(LIVE, [ORG_A, ORG_B], deps())).toEqual({ state: "deleted" });

    expect(deleteAccount).toHaveBeenCalledExactlyOnceWith({
      origin: "self",
      personId: PERSON.id,
      confirmedOrganizationIds: [ORG_A, ORG_B],
    });
    expect(finishAtProvider).toHaveBeenCalledExactlyOnceWith({
      personId: PERSON.id,
      clerkUserId: LOGIN,
    });
    expect(steps).toEqual(["delete", "provider"]);
  });

  it("the provider does not delete the login now: pending, and the deletion here stands", async () => {
    finishAtProvider.mockResolvedValue("pending");
    expect(await requestDeletion(LIVE, [], deps())).toEqual({ state: "pending" });
    expect(deleteAccount).toHaveBeenCalledOnce();
  });

  it("the provider is not configured: 502, and nothing begins", async () => {
    const refusal = await requestDeletion(LIVE, [], deps({ clerk: null })).catch(
      (err: unknown) => err,
    );
    expect(refusal).toMatchObject({ code: "UPSTREAM_UNAVAILABLE", httpStatus: 502 });
    expect((refusal as { details?: unknown }).details).toBeUndefined();
    expect(deleteAccount).not.toHaveBeenCalled();
    expect(finishAtProvider).not.toHaveBeenCalled();
  });

  it("the provider asked to wait: 502 with the seconds left, and nothing begins", async () => {
    const refusal = await requestDeletion(LIVE, [], deps({ pausedSeconds: () => 17 })).catch(
      (err: unknown) => err,
    );
    expect(refusal).toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      httpStatus: 502,
      details: { retry_after_seconds: 17 },
    });
    expect(deleteAccount).not.toHaveBeenCalled();
    expect(finishAtProvider).not.toHaveBeenCalled();
  });

  it("what was confirmed is not the plan: the team's 409 goes through, and the provider is not asked", async () => {
    deleteAccount.mockRejectedValue(
      errors.conflict("changed", { reason: "deletion_plan_changed" }),
    );
    await expect(requestDeletion(LIVE, [ORG_A], deps())).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "deletion_plan_changed" },
    });
    expect(finishAtProvider).not.toHaveBeenCalled();
  });

  it("a failure of the deletion goes through, and the provider is not asked", async () => {
    deleteAccount.mockRejectedValue(new Error("database down"));
    await expect(requestDeletion(LIVE, [], deps())).rejects.toThrow("database down");
    expect(finishAtProvider).not.toHaveBeenCalled();
  });

  it("the provider had nothing left to delete: deleted, without asking it", async () => {
    deleteAccount.mockResolvedValue(result({ state: "deleted", providerConfirmed: true }));
    expect(await requestDeletion(LIVE, [], deps())).toEqual({ state: "deleted" });
    expect(finishAtProvider).not.toHaveBeenCalled();
  });

  it("deleted by another request meanwhile: answered where it stands, and its login is tried", async () => {
    deleteAccount.mockResolvedValue(result({ outcome: "already_deleted", membershipsEnded: 0 }));
    finishAtProvider.mockResolvedValue("pending");
    expect(await requestDeletion(LIVE, [ORG_A], deps())).toEqual({ state: "pending" });
    expect(finishAtProvider).toHaveBeenCalledOnce();
  });

  it("an account already deleted, still pending: no 502 whatever the provider's state; answered where it stands", async () => {
    deleteAccount.mockResolvedValue(result({ outcome: "already_deleted", membershipsEnded: 0 }));
    finishAtProvider.mockResolvedValue("pending");
    const subject: LoginSubject = { ...LIVE, deletion: "pending" };

    for (const over of [{ clerk: null }, { pausedSeconds: () => 30 }, {}]) {
      expect(await requestDeletion(subject, [], deps(over))).toEqual({ state: "pending" });
    }
    // The deletion itself decides, under its lock, that nothing is written again.
    expect(deleteAccount).toHaveBeenCalledTimes(3);
    expect(finishAtProvider).toHaveBeenCalledTimes(3);
  });

  it("an account already deleted and confirmed: deleted, and the provider is not asked", async () => {
    deleteAccount.mockResolvedValue(
      result({ outcome: "already_deleted", state: "deleted", membershipsEnded: 0 }),
    );
    expect(
      await requestDeletion({ ...LIVE, deletion: "deleted" }, [], deps({ clerk: null })),
    ).toEqual({ state: "deleted" });
    expect(finishAtProvider).not.toHaveBeenCalled();
  });

  it("no such person any more: 401, as a login that is signed out", async () => {
    deleteAccount.mockResolvedValue(
      result({ outcome: "no_person", personId: null, state: null, membershipsEnded: 0 }),
    );
    await expect(requestDeletion(LIVE, [], deps())).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
      httpStatus: 401,
    });
    expect(finishAtProvider).not.toHaveBeenCalled();
  });
});
