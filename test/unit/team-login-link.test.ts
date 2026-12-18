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
 *  - `linkLoginByVerifiedEmail` and `acceptInvitationAtLogin`: the
 *    repository's linking and activation, with one `team.invitation_accepted`
 *    audit event per membership activated, by `system`;
 *  - no log line carries the e-mail.
 *
 * The repository and the audit trail are mocked; the Clerk client, the cache
 * and the person lookup are injected.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ClerkApiError, type ClerkClient, type ClerkUser } from "@/modules/team/clerk-client.js";
import type { LinkResult } from "@/modules/team/invitations.repository.js";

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
  type FirstUseDeps,
  LOGIN_LOOKUP_CACHE_SECONDS,
  linkLoginAtFirstUse,
  linkLoginByVerifiedEmail,
} from "@/modules/team/login-link.js";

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
  return {
    outcome: "linked",
    person_id: PERSON,
    activated: [{ membership_id: MEMBERSHIP, organization_id: ORG, invitation_id: INVITATION }],
    ...over,
  };
}

let getUser: ReturnType<typeof vi.fn<ClerkClient["getUser"]>>;
let hasPerson: ReturnType<typeof vi.fn<FirstUseDeps["hasPerson"]>>;
let link: ReturnType<typeof vi.fn<FirstUseDeps["link"]>>;
let cached: Set<string>;
let remembered: Array<[string, number]>;
let cacheFails: boolean;

function deps(): FirstUseDeps {
  return {
    clerk: {
      getUser,
      createInvitation: vi.fn(),
      revokeInvitation: vi.fn(),
    },
    hasPerson,
    link,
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
    expect(link).toHaveBeenCalledExactlyOnceWith(LOGIN, EMAIL);
    expect(remembered).toEqual([]);
    expect(lines[0]![0]).toEqual({ person_id: PERSON, memberships_activated: 1 });
    expectNoEmailLogged();
  });

  it("linked by another request first (already linked) counts as linked", async () => {
    link.mockResolvedValue(linked({ outcome: "already_linked", activated: [] }));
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
      link.mockResolvedValue(linked({ outcome, activated: [] }));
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
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 99_999));
    await linkLoginAtFirstUse("user_test_other", log, deps());
    getUser.mockRejectedValueOnce(new ClerkApiError("rate_limited", 1));
    await linkLoginAtFirstUse("user_test_third", log, deps());
    expect(remembered.map(([, s]) => s)).toEqual([300, 3600, 60]);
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
  it("links through the repository and audits each membership activated, by system", async () => {
    linkRepoMock.mockImplementation(
      async (_input: unknown, onActivated: (tx: unknown, r: LinkResult) => Promise<void>) => {
        const result = linked();
        await onActivated("tx", result);
        return result;
      },
    );
    const result = await linkLoginByVerifiedEmail(LOGIN, EMAIL);
    expect(result.outcome).toBe("linked");
    expect(linkRepoMock.mock.calls[0]![0]).toEqual({ clerkUserId: LOGIN, email: EMAIL });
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
});

describe("acceptInvitationAtLogin", () => {
  it("activates through the repository and audits it", async () => {
    acceptRepoMock.mockImplementation(
      async (
        _input: unknown,
        onActivated: (tx: unknown, a: LinkResult["activated"][number]) => Promise<void>,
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
    expect(auditMock).toHaveBeenCalledOnce();
    expect(auditMock.mock.calls[0]![1]).toMatchObject({ action: "team.invitation_accepted" });
  });

  it("nothing activated (no open invitation): false, no audit", async () => {
    acceptRepoMock.mockResolvedValue(null);
    expect(await acceptInvitationAtLogin(ORG, MEMBERSHIP, PERSON)).toBe(false);
    expect(auditMock).not.toHaveBeenCalled();
  });
});
