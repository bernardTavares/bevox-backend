/**
 * Unit — linking a login to its person at first use, and accepting an
 * invitation when its person comes in (src/modules/team/login-link.ts):
 *
 *  - `linkLoginAtFirstUse`: Clerk not configured (nothing asked); a login
 *    that already has a person (Clerk not asked); a verified primary e-mail
 *    links; an unverified one, none, no person of that e-mail, a person with
 *    another login: not linked, and remembered; Clerk failing: not linked,
 *    remembered (longer on a 429 with Retry-After); a remembered lookup does
 *    not ask Clerk again; a cache that fails does not stop it; a database
 *    error goes through;
 *  - `ensureLoginPerson` (the login's own routes): a login with a person
 *    goes on without Clerk; otherwise Clerk is asked, and a lookup that was
 *    refused or failed is remembered per login for a short time (ten
 *    seconds for an unverified e-mail) and answered from memory; Clerk's 429
 *    pauses every login's lookup for its `Retry-After`, at most a minute, on
 *    both doors, and the answer says how long; Clerk not configured or
 *    failing is `clerk_unavailable`; no verified primary e-mail is
 *    `email_not_verified`, nothing written; a person of that e-mail without
 *    a login is linked by the same function as today; no person of that
 *    e-mail: one is created with Clerk's name (or the e-mail's local part,
 *    at most 200 characters); the person of that e-mail with another login
 *    is `login_conflict`; a request that loses a race to another reads the
 *    winner's person;
 *  - `linkLoginByVerifiedEmail`: the repository's linking, with the name the
 *    login has at the identity provider, and no acceptance: linking a login
 *    activates no membership;
 *  - `acceptInvitationAtLogin`: the repository's activation of one
 *    membership, with its `team.invitation_accepted` audit event, by
 *    `system`;
 *  - no log line carries the e-mail.
 *
 * The repository and the audit trail are mocked; the Clerk client, the cache
 * and the person lookup are injected.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ClerkApiError, type ClerkClient, type ClerkUser } from "@/modules/team/clerk-client.js";
import {
  type ClerkLookupMemory,
  createClerkLookupMemory,
} from "@/modules/team/clerk-lookup-memory.js";
import type { ActivatedMembership, LinkResult } from "@/modules/team/invitations.repository.js";

const { linkRepoMock, acceptRepoMock, auditMock } = vi.hoisted(() => ({
  linkRepoMock: vi.fn(),
  acceptRepoMock: vi.fn(),
  auditMock: vi.fn(),
}));

vi.mock("@/modules/team/invitations.repository.js", () => ({
  linkLoginToPersonByEmail: (...args: unknown[]) => linkRepoMock(...args),
  acceptInvitedMembership: (...args: unknown[]) => acceptRepoMock(...args),
}));
vi.mock("@/shared/audit-trail.js", () => ({
  writeAuditEvent: (...args: unknown[]) => auditMock(...args),
}));

import {
  acceptInvitationAtLogin,
  clerkPersonName,
  ensureLoginPerson,
  type FirstUseDeps,
  LOGIN_LOOKUP_CACHE_SECONDS,
  linkLoginAtFirstUse,
  linkLoginByVerifiedEmail,
  type LoginPersonDeps,
  personNameFromClerk,
} from "@/modules/team/login-link.js";
import type { LoginPersonRow } from "@/modules/team/repository.js";

const LOGIN = "user_test_first_use";
const EMAIL = "linked@example.com";
const PERSON = "00000000-0000-7000-8000-0000000000a1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000b1";
const ORG = "00000000-0000-7000-8000-0000000000c1";
const INVITATION = "00000000-0000-7000-8000-0000000000d1";

const lines: unknown[][] = [];
const log = {
  info: (...args: unknown[]) => void lines.push(args),
  warn: (...args: unknown[]) => void lines.push(args),
};

function user(status: string | null = "verified", primary = "idn_1"): ClerkUser {
  return {
    id: LOGIN,
    firstName: null,
    lastName: null,
    primaryEmailAddressId: primary,
    emailAddresses: [{ id: "idn_1", emailAddress: EMAIL, verificationStatus: status }],
  };
}

function linked(over: Partial<LinkResult> = {}): LinkResult {
  return { outcome: "linked", person_id: PERSON, ...over };
}

let getUser: ReturnType<typeof vi.fn<ClerkClient["getUser"]>>;
let hasPerson: ReturnType<typeof vi.fn<FirstUseDeps["hasPerson"]>>;
let link: ReturnType<typeof vi.fn<FirstUseDeps["link"]>>;
let cached: Set<string>;
let remembered: Array<[string, number]>;
let cacheFails: boolean;
/** The process's memory of the lookups, with a clock the cases move. */
let memory: ClerkLookupMemory;
let clock = 0;
const later = (seconds: number) => {
  clock += seconds * 1000;
};

function deps(): FirstUseDeps {
  return {
    clerk: {
      getUser,
      createInvitation: vi.fn(),
      revokeInvitation: vi.fn(),
    },
    hasPerson,
    link,
    memory,
    cache: {
      has: async (key) => {
        if (cacheFails) throw new Error("redis down");
        return cached.has(key);
      },
      remember: async (key, seconds) => {
        if (cacheFails) throw new Error("redis down");
        cached.add(key);
        remembered.push([key, seconds]);
      },
    },
  };
}

beforeEach(() => {
  getUser = vi.fn<ClerkClient["getUser"]>().mockResolvedValue(user());
  hasPerson = vi.fn<FirstUseDeps["hasPerson"]>().mockResolvedValue(false);
  link = vi.fn<FirstUseDeps["link"]>().mockResolvedValue(linked());
  cached = new Set();
  remembered = [];
  cacheFails = false;
  clock = 1_000_000;
  memory = createClerkLookupMemory({ now: () => clock });
  lines.length = 0;
  linkRepoMock.mockReset();
  acceptRepoMock.mockReset();
  auditMock.mockReset();
  auditMock.mockResolvedValue(undefined);
});

function expectNoEmailLogged(): void {
  expect(JSON.stringify(lines)).not.toContain(EMAIL);
}

describe("linkLoginAtFirstUse", () => {
  it("Clerk not configured: nothing is asked and nothing linked", async () => {
    expect(await linkLoginAtFirstUse(LOGIN, log, null)).toBe("not_configured");
    expect(await linkLoginAtFirstUse(LOGIN, log, { ...deps(), clerk: null })).toBe(
      "not_configured",
    );
    expect(getUser).not.toHaveBeenCalled();
    expect(hasPerson).not.toHaveBeenCalled();
  });

  it("a verified primary e-mail links the login to the person of that e-mail", async () => {
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("linked");
    expect(getUser).toHaveBeenCalledExactlyOnceWith(LOGIN);
    // No name at the identity provider: none is given, and the stored one stays.
    expect(link).toHaveBeenCalledExactlyOnceWith(LOGIN, EMAIL, null);
    expect(remembered).toEqual([]);
    expect(lines[0]![0]).toEqual({ person_id: PERSON });
    expectNoEmailLogged();
  });

  it("the person takes the name its own login has at the identity provider", async () => {
    getUser.mockResolvedValue({ ...user(), firstName: " Ana ", lastName: "Example" });
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("linked");
    expect(link).toHaveBeenCalledExactlyOnceWith(LOGIN, EMAIL, "Ana Example");
    expect(JSON.stringify(lines)).not.toContain("Ana");
  });

  it("linked by another request first (already linked) counts as linked", async () => {
    link.mockResolvedValue(linked({ outcome: "already_linked" }));
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("linked");
  });

  it("a login that already has a person: Clerk is not asked", async () => {
    hasPerson.mockResolvedValue(true);
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("has_person");
    expect(getUser).not.toHaveBeenCalled();
  });

  it("an unverified primary e-mail is not linked, and the lookup is remembered", async () => {
    getUser.mockResolvedValue(user("unverified"));
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("not_verified");
    expect(link).not.toHaveBeenCalled();
    expect(remembered).toEqual([[`team:clerk-lookup:${LOGIN}`, LOGIN_LOOKUP_CACHE_SECONDS]]);
    expect(LOGIN_LOOKUP_CACHE_SECONDS).toBe(60);
  });

  it("no primary e-mail: not linked", async () => {
    getUser.mockResolvedValue(user("verified", "idn_missing"));
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("no_email");
    expect(link).not.toHaveBeenCalled();
  });

  for (const outcome of ["no_person", "person_has_other_login", "login_taken"] as const) {
    it(`the repository says ${outcome}: not linked, remembered, logged by outcome only`, async () => {
      link.mockResolvedValue(linked({ outcome }));
      expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("not_linked");
      expect(remembered).toHaveLength(1);
      expect(lines.at(-1)![0]).toEqual({ outcome });
      expectNoEmailLogged();
    });
  }

  it("Clerk failing: not linked, the code logged, remembered for the short time", async () => {
    getUser.mockRejectedValue(new ClerkApiError("http_5xx"));
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("clerk_failed");
    expect(lines.at(-1)![0]).toEqual({ code: "http_5xx" });
    expect(remembered).toEqual([[`team:clerk-lookup:${LOGIN}`, 60]]);
  });

  it("Clerk rate limiting: remembered for its Retry-After, at most an hour", async () => {
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 300));
    await linkLoginAtFirstUse(LOGIN, log, deps());
    // A 429 also pauses the other logins' lookups: each case here starts
    // without the pause the one before left.
    memory.clear();
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 99_999));
    await linkLoginAtFirstUse("user_test_other", log, deps());
    memory.clear();
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 1));
    await linkLoginAtFirstUse("user_test_third", log, deps());
    expect(remembered.map(([, s]) => s)).toEqual([300, 3600, 60]);
  });

  it("Clerk rate limiting pauses every login's lookup in this process, for its Retry-After", async () => {
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 30));
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("clerk_failed");
    expect(memory.pausedSeconds()).toBe(30);
    // Another login is not asked for while the pause lasts, and nothing is
    // remembered of it: it is asked for as soon as the pause ends.
    expect(await linkLoginAtFirstUse("user_test_other", log, deps())).toBe("paused");
    expect(getUser).toHaveBeenCalledOnce();
    expect(remembered.map(([key]) => key)).toEqual([`team:clerk-lookup:${LOGIN}`]);
    later(30);
    getUser.mockResolvedValue(user());
    expect(await linkLoginAtFirstUse("user_test_other", log, deps())).toBe("linked");
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("the pause is at most a minute, whatever Clerk asks", async () => {
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 99_999));
    await linkLoginAtFirstUse(LOGIN, log, deps());
    expect(memory.pausedSeconds()).toBe(60);
  });

  it("a login that has a person is let through during the pause: Clerk is not needed", async () => {
    memory.pause(30);
    hasPerson.mockResolvedValue(true);
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("has_person");
    expect(getUser).not.toHaveBeenCalled();
  });

  it("another failure of Clerk pauses nobody else", async () => {
    getUser.mockRejectedValueOnce(new ClerkApiError("http_5xx"));
    await linkLoginAtFirstUse(LOGIN, log, deps());
    expect(memory.pausedSeconds()).toBe(0);
    getUser.mockResolvedValue(user());
    expect(await linkLoginAtFirstUse("user_test_other", log, deps())).toBe("linked");
  });

  it("a remembered lookup does not ask Clerk again", async () => {
    getUser.mockResolvedValue(user("unverified"));
    const d = deps();
    expect(await linkLoginAtFirstUse(LOGIN, log, d)).toBe("not_verified");
    expect(await linkLoginAtFirstUse(LOGIN, log, d)).toBe("cached");
    expect(getUser).toHaveBeenCalledOnce();
    // Another login is asked.
    await linkLoginAtFirstUse("user_test_other", log, d);
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("a cache that fails does not stop the lookup", async () => {
    cacheFails = true;
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("linked");
    getUser.mockResolvedValue(user("unverified"));
    expect(await linkLoginAtFirstUse(LOGIN, log, deps())).toBe("not_verified");
    expect(lines.some((l) => JSON.stringify(l[0]) === '{"code":"cache_unavailable"}')).toBe(true);
  });

  it("a database error goes through: never a pass", async () => {
    link.mockRejectedValue(new Error("database down"));
    await expect(linkLoginAtFirstUse(LOGIN, log, deps())).rejects.toThrow("database down");
    hasPerson.mockRejectedValue(new Error("database down"));
    await expect(linkLoginAtFirstUse(LOGIN, log, deps())).rejects.toThrow("database down");
  });
});

describe("linkLoginByVerifiedEmail", () => {
  it("links through the repository, with the login's name, and accepts nothing", async () => {
    linkRepoMock.mockResolvedValue(linked());
    const result = await linkLoginByVerifiedEmail(LOGIN, EMAIL, "Ana Example");
    expect(result).toEqual({ outcome: "linked", person_id: PERSON });
    expect(linkRepoMock).toHaveBeenCalledExactlyOnceWith({
      clerkUserId: LOGIN,
      email: EMAIL,
      name: "Ana Example",
    });
    // Linking is not entering an organization: no membership is activated
    // here, so there is no acceptance to record.
    expect(acceptRepoMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("without a name, the repository is given none", async () => {
    linkRepoMock.mockResolvedValue(linked());
    await linkLoginByVerifiedEmail(LOGIN, EMAIL);
    expect(linkRepoMock.mock.calls[0]![0]).toEqual({
      clerkUserId: LOGIN,
      email: EMAIL,
      name: null,
    });
  });
});

describe("acceptInvitationAtLogin", () => {
  it("activates through the repository and audits it", async () => {
    acceptRepoMock.mockImplementation(
      async (
        _input: unknown,
        onActivated: (tx: unknown, a: ActivatedMembership) => Promise<void>,
      ) => {
        const a = { membership_id: MEMBERSHIP, organization_id: ORG, invitation_id: INVITATION };
        await onActivated("tx", a);
        return a;
      },
    );
    expect(await acceptInvitationAtLogin(ORG, MEMBERSHIP, PERSON)).toBe(true);
    expect(acceptRepoMock.mock.calls[0]![0]).toEqual({
      organizationId: ORG,
      membershipId: MEMBERSHIP,
    });
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(
      "tx",
      {
        organizationId: ORG,
        entityType: "membership",
        entityId: MEMBERSHIP,
        action: "team.invitation_accepted",
        before: { status: "invited" },
        after: { status: "active", person_id: PERSON, invitation_id: INVITATION },
      },
      { kind: "system" },
    );
    expect(JSON.stringify(auditMock.mock.calls)).not.toContain(EMAIL);
  });

  it("nothing activated (no open invitation): false, no audit", async () => {
    acceptRepoMock.mockResolvedValue(null);
    expect(await acceptInvitationAtLogin(ORG, MEMBERSHIP, PERSON)).toBe(false);
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("clerkPersonName", () => {
  const named = (firstName: string | null, lastName: string | null): ClerkUser => ({
    ...user(),
    firstName,
    lastName,
  });

  it("is the first and last names, trimmed and joined, at most 200 characters", () => {
    expect(clerkPersonName(named(" Ana ", " Example "))).toBe("Ana Example");
    expect(clerkPersonName(named(null, "Example"))).toBe("Example");
    expect(Array.from(clerkPersonName(named("\u00e9".repeat(250), null))!)).toHaveLength(200);
  });

  it("is null without a name: the e-mail is never used for it", () => {
    expect(clerkPersonName(named(null, null))).toBeNull();
    expect(clerkPersonName(named("  ", " "))).toBeNull();
  });
});

describe("personNameFromClerk", () => {
  const named = (firstName: string | null, lastName: string | null): ClerkUser => ({
    ...user(),
    firstName,
    lastName,
  });

  it("is the first and last names, trimmed and joined", () => {
    expect(personNameFromClerk(named(" Ana ", " Example "), EMAIL)).toBe("Ana Example");
    expect(personNameFromClerk(named("Ana", null), EMAIL)).toBe("Ana");
    expect(personNameFromClerk(named(null, "Example"), EMAIL)).toBe("Example");
  });

  it("without a name, the part of the e-mail before the @", () => {
    expect(personNameFromClerk(named(null, null), EMAIL)).toBe("linked");
    expect(personNameFromClerk(named("  ", " "), "a.b@example.com")).toBe("a.b");
  });

  it("is at most 200 characters, counted as characters", () => {
    const long = "\u00e9".repeat(150);
    const name = personNameFromClerk(named(long, long), EMAIL);
    expect(Array.from(name)).toHaveLength(200);
    expect(personNameFromClerk(named(null, null), `${"x".repeat(250)}@example.com`)).toBe(
      "x".repeat(200),
    );
  });
});

describe("ensureLoginPerson", () => {
  const PERSON_ROW: LoginPersonRow = {
    id: PERSON,
    name: "Example Person",
    email: EMAIL,
    language: null,
  };
  const NEW_ID = "00000000-0000-7000-8000-0000000000e1";

  let findPerson: ReturnType<typeof vi.fn<LoginPersonDeps["findPerson"]>>;
  let linkPerson: ReturnType<typeof vi.fn<LoginPersonDeps["link"]>>;
  let create: ReturnType<typeof vi.fn<LoginPersonDeps["create"]>>;

  function personDeps(over: Partial<LoginPersonDeps> = {}): LoginPersonDeps {
    return {
      clerk: { getUser, createInvitation: vi.fn(), revokeInvitation: vi.fn() },
      findPerson,
      link: linkPerson,
      create,
      newId: () => NEW_ID,
      memory,
      ...over,
    };
  }

  beforeEach(() => {
    findPerson = vi.fn<LoginPersonDeps["findPerson"]>().mockResolvedValue(null);
    linkPerson = vi
      .fn<LoginPersonDeps["link"]>()
      .mockResolvedValue(linked({ outcome: "no_person", person_id: null }));
    create = vi.fn<LoginPersonDeps["create"]>().mockResolvedValue(true);
  });

  it("a login that has a person goes on: Clerk is not asked, nothing is written", async () => {
    findPerson.mockResolvedValue(PERSON_ROW);
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
      ok: true,
      outcome: "existing",
      person: PERSON_ROW,
    });
    expect(getUser).not.toHaveBeenCalled();
    expect(linkPerson).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it.each(["pending", "deleted"] as const)(
    "a login whose person's account was deleted (%s): refused as that, nothing asked, linked or made",
    async (deletion) => {
      findPerson.mockResolvedValue({ id: PERSON, deletion });
      // The login is that person's still, so it is never looked up again and
      // cannot become a new person while the row keeps the login.
      expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
        ok: false,
        refusal: "account_deleted",
        person: { id: PERSON, deletion },
      });
      expect(getUser).not.toHaveBeenCalled();
      expect(linkPerson).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(lines).toEqual([]);
    },
  );

  it("a person deleted while its first login was being settled is refused as that too", async () => {
    getUser.mockResolvedValue(user());
    // Another request had the login first; by the time this one reads the
    // person again, its account was deleted.
    linkPerson.mockResolvedValue(linked({ outcome: "login_taken", person_id: PERSON }));
    findPerson
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: PERSON, deletion: "pending" });
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
      ok: false,
      refusal: "account_deleted",
      person: { id: PERSON, deletion: "pending" },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("no person of that e-mail: one is created with Clerk's name, the e-mail and the login", async () => {
    getUser.mockResolvedValue({ ...user(), firstName: "Ana", lastName: "Example" });
    findPerson.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...PERSON_ROW, id: NEW_ID });
    const result = await ensureLoginPerson(LOGIN, log, personDeps());
    expect(result).toEqual({ ok: true, outcome: "created", person: { ...PERSON_ROW, id: NEW_ID } });
    expect(linkPerson).toHaveBeenCalledExactlyOnceWith(LOGIN, EMAIL, "Ana Example");
    expect(create).toHaveBeenCalledExactlyOnceWith({
      id: NEW_ID,
      name: "Ana Example",
      email: EMAIL,
      clerkUserId: LOGIN,
    });
    // One log line, with the person's id and the outcome only.
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toEqual({ person_id: NEW_ID, outcome: "created" });
    expectNoEmailLogged();
    expect(JSON.stringify(lines)).not.toContain("Ana");
  });

  it("a person of that e-mail without a login is linked, by the same function as the other doors", async () => {
    linkPerson.mockResolvedValue(linked());
    findPerson.mockResolvedValueOnce(null).mockResolvedValueOnce(PERSON_ROW);
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
      ok: true,
      outcome: "linked",
      person: PERSON_ROW,
    });
    expect(create).not.toHaveBeenCalled();
    expect(lines[0]![0]).toEqual({ person_id: PERSON, outcome: "linked" });
    expectNoEmailLogged();
  });

  it("the linked person takes the name of its own login; without one, the stored name stays", async () => {
    linkPerson.mockResolvedValue(linked());
    getUser.mockResolvedValueOnce({ ...user(), firstName: "Ana", lastName: "Example" });
    findPerson.mockResolvedValueOnce(null).mockResolvedValueOnce(PERSON_ROW);
    await ensureLoginPerson(LOGIN, log, personDeps());
    expect(linkPerson).toHaveBeenLastCalledWith(LOGIN, EMAIL, "Ana Example");

    // No name at the identity provider: not the part of the e-mail before
    // the @, which is only for a person made here.
    findPerson.mockResolvedValueOnce(null).mockResolvedValueOnce(PERSON_ROW);
    await ensureLoginPerson(LOGIN, log, personDeps());
    expect(linkPerson).toHaveBeenLastCalledWith(LOGIN, EMAIL, null);
    expect(JSON.stringify(lines)).not.toContain("Ana");
  });

  it("an unverified e-mail is remembered for ten seconds: Clerk is asked once, then again", async () => {
    getUser.mockResolvedValue(user("unverified"));
    const d = personDeps();
    const refused = { ok: false, refusal: "email_not_verified" };
    for (let i = 0; i < 12; i++) {
      expect(await ensureLoginPerson(LOGIN, log, d)).toMatchObject(refused);
    }
    expect(getUser).toHaveBeenCalledOnce();
    // The login is looked for in the database every time: it may have got
    // its person through another door meanwhile.
    expect(findPerson).toHaveBeenCalledTimes(12);
    later(9);
    await ensureLoginPerson(LOGIN, log, d);
    expect(getUser).toHaveBeenCalledOnce();

    // The person confirms the e-mail: ten seconds after the refusal it passes.
    later(1);
    getUser.mockResolvedValue(user());
    linkPerson.mockResolvedValue(linked());
    findPerson.mockResolvedValueOnce(null).mockResolvedValueOnce(PERSON_ROW);
    expect(await ensureLoginPerson(LOGIN, log, d)).toMatchObject({ ok: true, outcome: "linked" });
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(memory.recall(LOGIN)).toBeNull();
  });

  it("what is remembered is one login's: another one is asked for", async () => {
    getUser.mockResolvedValue(user("unverified"));
    const d = personDeps();
    await ensureLoginPerson(LOGIN, log, d);
    await ensureLoginPerson("user_test_other", log, d);
    await ensureLoginPerson("user_test_other", log, d);
    expect(getUser.mock.calls.map(([id]) => id)).toEqual([LOGIN, "user_test_other"]);
  });

  it("a login that got its person meanwhile goes on, whatever is remembered of it", async () => {
    memory.remember(LOGIN, "email_not_verified", 10);
    memory.pause(30);
    findPerson.mockResolvedValue(PERSON_ROW);
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toMatchObject({
      ok: true,
      outcome: "existing",
    });
    expect(getUser).not.toHaveBeenCalled();
  });

  it("a failed lookup is remembered for ten seconds, and the answer says how long", async () => {
    getUser.mockRejectedValue(new ClerkApiError("http_5xx"));
    const d = personDeps();
    expect(await ensureLoginPerson(LOGIN, log, d)).toEqual({
      ok: false,
      refusal: "clerk_unavailable",
      retryAfterSeconds: 10,
    });
    later(4);
    expect(await ensureLoginPerson(LOGIN, log, d)).toEqual({
      ok: false,
      refusal: "clerk_unavailable",
      retryAfterSeconds: 6,
    });
    expect(getUser).toHaveBeenCalledOnce();
    // It pauses nobody else.
    expect(memory.pausedSeconds()).toBe(0);
    later(6);
    await ensureLoginPerson(LOGIN, log, d);
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("the person of that e-mail with another login is remembered for thirty seconds", async () => {
    linkPerson.mockResolvedValue(linked({ outcome: "person_has_other_login" }));
    const d = personDeps();
    for (let i = 0; i < 3; i++) {
      expect(await ensureLoginPerson(LOGIN, log, d)).toMatchObject({ refusal: "login_conflict" });
      later(9);
    }
    expect(getUser).toHaveBeenCalledOnce();
    expect(linkPerson).toHaveBeenCalledOnce();
    later(3);
    await ensureLoginPerson(LOGIN, log, d);
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("Clerk rate limiting: every login waits its Retry-After, and each answer says how long", async () => {
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 30));
    const d = personDeps();
    expect(await ensureLoginPerson(LOGIN, log, d)).toEqual({
      ok: false,
      refusal: "clerk_unavailable",
      retryAfterSeconds: 30,
    });
    // The same login, and any other one: Clerk is not asked.
    later(10);
    for (const login of [LOGIN, "user_test_other", "user_test_third"]) {
      expect(await ensureLoginPerson(login, log, d)).toEqual({
        ok: false,
        refusal: "clerk_unavailable",
        retryAfterSeconds: 20,
      });
    }
    expect(getUser).toHaveBeenCalledOnce();
    // The first use of an organization's route obeys the same pause.
    expect(await linkLoginAtFirstUse("user_test_fourth", log, deps())).toBe("paused");
    expect(getUser).toHaveBeenCalledOnce();

    later(20);
    getUser.mockResolvedValue(user());
    findPerson.mockResolvedValueOnce(null).mockResolvedValueOnce(PERSON_ROW);
    expect(await ensureLoginPerson("user_test_other", log, d)).toMatchObject({ ok: true });
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it("the pause is bounded: at most a minute, and ten seconds when Clerk gives no Retry-After", async () => {
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 3600));
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toMatchObject({
      retryAfterSeconds: 60,
    });
    memory.clear();
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", null));
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toMatchObject({
      retryAfterSeconds: 10,
    });
  });

  it("the pause is not what a login's own refusal waits for: it is told its own", async () => {
    getUser.mockResolvedValueOnce(user("unverified"));
    const d = personDeps();
    await ensureLoginPerson(LOGIN, log, d);
    memory.pause(60);
    // Remembered as unverified: that is what it is answered, not the pause.
    expect(await ensureLoginPerson(LOGIN, log, d)).toEqual({
      ok: false,
      refusal: "email_not_verified",
    });
  });

  it("no log line of a remembered answer, nor of the pause, carries the login or the e-mail", async () => {
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 30));
    const d = personDeps();
    await ensureLoginPerson(LOGIN, log, d);
    await ensureLoginPerson(LOGIN, log, d);
    await ensureLoginPerson("user_test_other", log, d);
    expect(JSON.stringify(lines)).not.toContain(LOGIN);
    expectNoEmailLogged();
    expect(lines.map((l) => l[0])).toEqual([{ code: "rate_limited", paused_seconds: 30 }]);
  });

  it("an unverified or missing primary e-mail: email_not_verified, nothing written", async () => {
    for (const u of [user("unverified"), user(null), user("verified", "idn_missing")]) {
      getUser.mockResolvedValueOnce(u);
      expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
        ok: false,
        refusal: "email_not_verified",
      });
    }
    expect(linkPerson).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expectNoEmailLogged();
  });

  it("a verified e-mail that is not the primary one never counts", async () => {
    const secondary = {
      id: "idn_2",
      emailAddress: "secondary@example.com",
      verificationStatus: "verified",
    };
    const unverifiedPrimary = user("unverified");
    const noPrimary = { ...user(), primaryEmailAddressId: null };
    for (const u of [unverifiedPrimary, noPrimary]) {
      getUser.mockResolvedValueOnce({ ...u, emailAddresses: [...u.emailAddresses, secondary] });
      expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
        ok: false,
        refusal: "email_not_verified",
      });
    }
    expect(linkPerson).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(JSON.stringify(lines)).not.toContain("secondary@example.com");
  });

  it("Clerk not configured: clerk_unavailable, nothing asked, no wait to tell and nothing remembered", async () => {
    expect(await ensureLoginPerson(LOGIN, log, personDeps({ clerk: null }))).toEqual({
      ok: false,
      refusal: "clerk_unavailable",
    });
    expect(lines.at(-1)![0]).toEqual({ code: "not_configured" });
    expect(memory.size()).toBe(0);
  });

  for (const code of ["http_5xx", "rate_limited", "timeout", "http_4xx"] as const) {
    it(`Clerk failing (${code}): clerk_unavailable, the code logged, nothing written`, async () => {
      getUser.mockRejectedValue(new ClerkApiError(code, code === "rate_limited" ? 30 : null));
      expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
        ok: false,
        refusal: "clerk_unavailable",
        retryAfterSeconds: code === "rate_limited" ? 30 : 10,
      });
      expect(lines.at(-1)![0]).toMatchObject({ code });
      expect(linkPerson).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });
  }

  it("the person of that e-mail has another login: login_conflict, nothing written", async () => {
    linkPerson.mockResolvedValue(linked({ outcome: "person_has_other_login" }));
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
      ok: false,
      refusal: "login_conflict",
    });
    expect(create).not.toHaveBeenCalled();
    expect(lines.at(-1)![0]).toEqual({ outcome: "login_conflict" });
  });

  it("another request linked it first (already linked, or the login taken): its person", async () => {
    for (const outcome of ["already_linked", "login_taken"] as const) {
      linkPerson.mockResolvedValueOnce(linked({ outcome }));
      findPerson.mockResolvedValueOnce(null).mockResolvedValueOnce(PERSON_ROW);
      expect(await ensureLoginPerson(LOGIN, log, personDeps()), outcome).toEqual({
        ok: true,
        outcome: "existing",
        person: PERSON_ROW,
      });
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("another request created it first: the insert writes nothing, and the winner's person is read", async () => {
    create.mockResolvedValue(false);
    findPerson.mockResolvedValueOnce(null).mockResolvedValueOnce(PERSON_ROW);
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
      ok: true,
      outcome: "existing",
      person: PERSON_ROW,
    });
    expect(create).toHaveBeenCalledOnce();
  });

  it("an invitation wrote the e-mail meanwhile: the insert writes nothing, and the link is tried again", async () => {
    create.mockResolvedValue(false);
    linkPerson
      .mockResolvedValueOnce(linked({ outcome: "no_person", person_id: null }))
      .mockResolvedValueOnce(linked());
    findPerson
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(PERSON_ROW);
    expect(await ensureLoginPerson(LOGIN, log, personDeps())).toEqual({
      ok: true,
      outcome: "linked",
      person: PERSON_ROW,
    });
    expect(linkPerson).toHaveBeenCalledTimes(2);
  });

  it("nothing settles after the second try: a server error, never a pass", async () => {
    create.mockResolvedValue(false);
    await expect(ensureLoginPerson(LOGIN, log, personDeps())).rejects.toMatchObject({
      code: "INTERNAL",
    });
    expect(linkPerson).toHaveBeenCalledTimes(2);
  });

  it("a database error goes through", async () => {
    findPerson.mockRejectedValue(new Error("database down"));
    await expect(ensureLoginPerson(LOGIN, log, personDeps())).rejects.toThrow("database down");
    findPerson.mockResolvedValue(null);
    linkPerson.mockRejectedValue(new Error("database down"));
    await expect(ensureLoginPerson(LOGIN, log, personDeps())).rejects.toThrow("database down");
  });
});
