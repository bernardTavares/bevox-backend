/**
 * Unit — invitations to an organization's team
 * (src/modules/team/invitations.ts): invite, resend and cancel, each branch.
 *
 *  - invite: a new person or the person of the e-mail; the profile by
 *    platform key or by a profile id of the organization (unknown: 404); an
 *    `invited` membership with the profile's role; an `active` or `disabled`
 *    one refused (`already_member`); an `invited` one resent; the row, the
 *    audit event (ids only) and then Clerk, with only the membership id in
 *    the metadata and the redirect;
 *  - the return address: the configured one with the organization's id, in
 *    each of its forms; an invitation, a resend and the owner at creation
 *    each carry the id of their own organization, and no log line has it;
 *  - Clerk not configured: the row stays `not_sent`, the call succeeds;
 *  - Clerk failing: the row `failed` with the code, the call succeeds;
 *  - resend: the previous invitation revoked at Clerk (a failure there is
 *    recorded and the resend goes on), a new row; `not_invited` otherwise;
 *  - cancel: rows revoked, the membership deleted, Clerk revokes;
 *    `not_invited`, `in_use`, not found; and its two halves on their own, for
 *    a caller that cancels inside its own transaction (an account's
 *    deletion): what is written there, and what is revoked at Clerk after;
 *  - no name or e-mail in a log line, an error or an audit event;
 *  - the pause Clerk's 429 puts on the lookups of logins does not hold an
 *    invitation, and an invitation's own 429 starts no pause.
 *
 * The database handle, the repositories and the audit trail are mocked; the
 * Clerk client is injected.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ClerkApiError, type ClerkClient } from "@/modules/team/clerk-client.js";
import { clerkLookupMemory } from "@/modules/team/clerk-lookup-memory.js";
import type { LockedMembership } from "@/modules/team/invitations.repository.js";

const repo = vi.hoisted(() => ({
  organizationExists: vi.fn(),
  resolveInviteProfile: vi.fn(),
  lockPersonMembership: vi.fn(),
  lockMembership: vi.fn(),
  insertInvitedMembership: vi.fn(),
  insertInvitation: vi.fn(),
  latestSentInvitation: vi.fn(),
  updateInvitation: vi.fn(),
  revokeOpenInvitations: vi.fn(),
  membershipHasPartnerPerson: vi.fn(),
  deleteMembership: vi.fn(),
  findOrCreatePersonByEmail: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

vi.mock("@/db/client.js", () => ({
  getDb: () => ({ transaction: async (fn: (tx: unknown) => unknown) => fn("tx") }),
}));
vi.mock("@/modules/team/invitations.repository.js", () => ({
  organizationExists: repo.organizationExists,
  resolveInviteProfile: repo.resolveInviteProfile,
  lockPersonMembership: repo.lockPersonMembership,
  lockMembership: repo.lockMembership,
  insertInvitedMembership: repo.insertInvitedMembership,
  insertInvitation: repo.insertInvitation,
  latestSentInvitation: repo.latestSentInvitation,
  updateInvitation: repo.updateInvitation,
  revokeOpenInvitations: repo.revokeOpenInvitations,
  membershipHasPartnerPerson: repo.membershipHasPartnerPerson,
  deleteMembership: repo.deleteMembership,
}));
vi.mock("@/modules/team/repository.js", () => ({
  findOrCreatePersonByEmail: repo.findOrCreatePersonByEmail,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: repo.writeAuditEvent }));

import {
  cancel,
  deliverInvitation,
  type InvitationDeps,
  invitationReturnUrl,
  invite,
  recordCancellation,
  recordInvitation,
  resend,
  revokeCancelledAtClerk,
  teamAuthorRef,
} from "@/modules/team/invitations.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const OTHER_ORG = "00000000-0000-7000-8000-0000000000c2";
const PERSON = "00000000-0000-7000-8000-0000000000a1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000b1";
const ORG_PROFILE = "00000000-0000-7000-8000-0000000000e1";
const STAFF_ID = "00000000-0000-7000-8000-0000000000f1";
const NAME = "Invited Testperson";
const EMAIL = "invited@example.com";
const REDIRECT = "https://console.example.com/sign-up";
const STAFF = { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" } as const;
const CLI = { kind: "cli" } as const;
/** The modules of the platform's owner and admin profiles. */
const FULL_MODULES = [
  { module: "diagnostic", hidden: [] },
  { module: "faq", hidden: [] },
  { module: "team", hidden: [] },
];

const lines: unknown[][] = [];
let createInvitation: ReturnType<typeof vi.fn<ClerkClient["createInvitation"]>>;
let revokeInvitation: ReturnType<typeof vi.fn<ClerkClient["revokeInvitation"]>>;

function deps(clerk: "configured" | "absent" = "configured"): InvitationDeps {
  return {
    clerk: clerk === "absent" ? null : { createInvitation, revokeInvitation, getUser: vi.fn() },
    redirectUrl: REDIRECT,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    log: {
      info: ((...args: unknown[]) => void lines.push(args)) as never,
      warn: ((...args: unknown[]) => void lines.push(args)) as never,
    },
  };
}

function locked(over: Partial<LockedMembership> = {}): LockedMembership {
  return { id: MEMBERSHIP, person_id: PERSON, status: "invited", email: EMAIL, ...over };
}

/** No name or e-mail anywhere a log, an audit event or a row update could carry it. */
function expectNoPersonalData(): void {
  const text = JSON.stringify([
    lines,
    repo.writeAuditEvent.mock.calls,
    repo.updateInvitation.mock.calls,
    repo.insertInvitation.mock.calls,
  ]);
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(NAME);
}

async function refusal(promise: Promise<unknown>): Promise<{
  code: string;
  message: string;
  details?: Record<string, unknown>;
}> {
  try {
    await promise;
  } catch (err) {
    const e = err as { code: string; message: string; details?: Record<string, unknown> };
    expect(JSON.stringify({ ...e, message: e.message })).not.toContain(EMAIL);
    return e;
  }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  for (const fn of Object.values(repo)) fn.mockReset();
  repo.organizationExists.mockResolvedValue(true);
  repo.resolveInviteProfile.mockImplementation(async (_db, _org, key: string) =>
    key === "admin"
      ? { id: "01a28651-b950-7b9f-952b-4428731dd7e8", role: "admin", modules: FULL_MODULES }
      : key === "owner"
        ? { id: "01a28651-b94f-7f5c-84ca-60fcfddfad8b", role: "owner", modules: FULL_MODULES }
        : key === ORG_PROFILE
          ? { id: ORG_PROFILE, role: "operator", modules: [{ module: "faq", hidden: [] }] }
          : null,
  );
  repo.findOrCreatePersonByEmail.mockResolvedValue(PERSON);
  repo.lockPersonMembership.mockResolvedValue(null);
  repo.latestSentInvitation.mockResolvedValue(null);
  repo.membershipHasPartnerPerson.mockResolvedValue(false);
  repo.revokeOpenInvitations.mockResolvedValue([]);
  createInvitation = vi.fn<ClerkClient["createInvitation"]>().mockResolvedValue({
    id: "inv_test_new",
    status: "pending",
  });
  revokeInvitation = vi.fn<ClerkClient["revokeInvitation"]>().mockResolvedValue(undefined);
  lines.length = 0;
});

describe("invite", () => {
  it("a new person: an invited membership with the profile's role, the row, the audit, then Clerk", async () => {
    const result = await invite(
      ORG,
      STAFF,
      { name: ` ${NAME} `, email: ` ${EMAIL} `, profileKeyOrId: "admin", businessFunction: "Desk" },
      deps(),
      "Onboarding",
    );

    expect(result).toMatchObject({
      personId: PERSON,
      status: "sent",
      errorCode: null,
      resent: false,
    });
    expect(repo.findOrCreatePersonByEmail.mock.calls[0]![1]).toMatchObject({
      name: NAME,
      email: EMAIL,
    });
    const membership = repo.insertInvitedMembership.mock.calls[0]![1];
    expect(membership).toMatchObject({
      personId: PERSON,
      organizationId: ORG,
      profileId: "01a28651-b950-7b9f-952b-4428731dd7e8",
      role: "admin",
      businessFunction: "Desk",
      author: { type: "staff", id: STAFF_ID },
    });
    expect(result.membershipId).toBe(membership.id);
    expect(repo.insertInvitation.mock.calls[0]![1]).toMatchObject({
      id: result.invitationId,
      membershipId: membership.id,
      organizationId: ORG,
      status: "not_sent",
      author: { type: "staff", id: STAFF_ID },
    });
    expect(repo.writeAuditEvent.mock.calls[0]![1]).toEqual({
      organizationId: ORG,
      entityType: "membership",
      entityId: membership.id,
      action: "team.member_invited",
      reason: "Onboarding",
      after: {
        person_id: PERSON,
        profile_id: "01a28651-b950-7b9f-952b-4428731dd7e8",
        role: "admin",
        status: "invited",
        invitation_id: result.invitationId,
      },
    });
    expect(repo.writeAuditEvent.mock.calls[0]![2]).toEqual(STAFF);
    expect(createInvitation).toHaveBeenCalledExactlyOnceWith({
      emailAddress: EMAIL,
      membershipId: membership.id,
      redirectUrl: `${REDIRECT}?organization_id=${ORG}`,
    });
    expect(repo.updateInvitation).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      result.invitationId,
      { status: "sent", clerkInvitationId: "inv_test_new" },
    );
    expectNoPersonalData();
  });

  it("a profile of the organization by id: its role", async () => {
    await invite(ORG, CLI, { name: NAME, email: EMAIL, profileKeyOrId: ORG_PROFILE }, deps());
    expect(repo.insertInvitedMembership.mock.calls[0]![1]).toMatchObject({
      profileId: ORG_PROFILE,
      role: "operator",
      businessFunction: null,
      author: { type: "system", id: null },
    });
  });

  it("a profile of the organization is held (FOR SHARE) for a new membership, and its role is the one held", async () => {
    repo.resolveInviteProfile.mockImplementation(async (_db, _org, key: string, lock?: string) =>
      key === ORG_PROFILE
        ? { id: ORG_PROFILE, role: lock === "share" ? "admin" : "operator", modules: [] }
        : null,
    );
    await invite(ORG, CLI, { name: NAME, email: EMAIL, profileKeyOrId: ORG_PROFILE }, deps());
    expect(repo.resolveInviteProfile).toHaveBeenLastCalledWith("tx", ORG, ORG_PROFILE, "share");
    expect(repo.insertInvitedMembership.mock.calls[0]![1]).toMatchObject({ role: "admin" });
    expect(repo.writeAuditEvent.mock.calls[0]![1].after).toMatchObject({ role: "admin" });
  });

  it("a platform profile is not held: it never changes", async () => {
    await invite(ORG, CLI, { name: NAME, email: EMAIL, profileKeyOrId: "admin" }, deps());
    expect(repo.resolveInviteProfile).toHaveBeenCalledTimes(1);
  });

  it("an unknown profile (another organization's, or no such key): not found, nothing written", async () => {
    const err = await refusal(
      invite(ORG, CLI, { name: NAME, email: EMAIL, profileKeyOrId: "chef" }, deps()),
    );
    expect(err.code).toBe("NOT_FOUND");
    expect(repo.insertInvitedMembership).not.toHaveBeenCalled();
    expect(createInvitation).not.toHaveBeenCalled();
  });

  it("an unknown organization: not found", async () => {
    repo.organizationExists.mockResolvedValue(false);
    const err = await refusal(
      invite(ORG, CLI, { name: NAME, email: EMAIL, profileKeyOrId: "admin" }, deps()),
    );
    expect(err.code).toBe("NOT_FOUND");
  });

  it("an invalid e-mail or name: INVALID_INPUT naming the field, never the value", async () => {
    const bad = await refusal(
      invite(ORG, CLI, { name: NAME, email: "not-an-address", profileKeyOrId: "admin" }, deps()),
    );
    expect(bad).toMatchObject({ code: "INVALID_INPUT", details: { field: "email" } });
    expect(bad.message).not.toContain("not-an-address");
    const noName = await refusal(
      invite(ORG, CLI, { name: " ", email: EMAIL, profileKeyOrId: "admin" }, deps()),
    );
    expect(noName).toMatchObject({ code: "INVALID_INPUT", details: { field: "name" } });
    expect(repo.organizationExists).not.toHaveBeenCalled();
  });

  for (const status of ["active", "disabled"] as const) {
    it(`a person already ${status} there: 409 TEAM_INVALID_STATE already_member`, async () => {
      repo.lockPersonMembership.mockResolvedValue(locked({ status }));
      const err = await refusal(
        invite(ORG, CLI, { name: NAME, email: EMAIL, profileKeyOrId: "admin" }, deps()),
      );
      expect(err).toMatchObject({
        code: "TEAM_INVALID_STATE",
        details: { reason: "already_member", membership_id: MEMBERSHIP },
      });
      expect(repo.insertInvitation).not.toHaveBeenCalled();
      expect(createInvitation).not.toHaveBeenCalled();
    });
  }

  it("a person already invited there: a resend, no new membership", async () => {
    repo.lockPersonMembership.mockResolvedValue(locked());
    repo.latestSentInvitation.mockResolvedValue({
      id: "row-previous",
      clerk_invitation_id: "inv_test_old",
    });
    const result = await invite(
      ORG,
      CLI,
      { name: NAME, email: EMAIL, profileKeyOrId: "admin" },
      deps(),
    );
    expect(result).toMatchObject({ membershipId: MEMBERSHIP, resent: true, status: "sent" });
    expect(repo.insertInvitedMembership).not.toHaveBeenCalled();
    expect(revokeInvitation).toHaveBeenCalledExactlyOnceWith("inv_test_old");
    expect(repo.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      action: "team.invitation_resent",
    });
  });

  it("Clerk not configured: the row stays not_sent and the invitation succeeds", async () => {
    const result = await invite(
      ORG,
      CLI,
      { name: NAME, email: EMAIL, profileKeyOrId: "admin" },
      deps("absent"),
    );
    expect(result).toMatchObject({ status: "not_sent", errorCode: null });
    expect(repo.insertInvitation.mock.calls[0]![1]).toMatchObject({ status: "not_sent" });
    expect(repo.updateInvitation).not.toHaveBeenCalled();
    expectNoPersonalData();
  });

  for (const code of ["timeout", "http_5xx", "rate_limited", "network", "http_4xx"] as const) {
    it(`Clerk failing (${code}): the row is failed with the code, the invitation succeeds`, async () => {
      createInvitation.mockRejectedValue(new ClerkApiError(code));
      const result = await invite(
        ORG,
        CLI,
        { name: NAME, email: EMAIL, profileKeyOrId: "admin" },
        deps(),
      );
      expect(result).toMatchObject({ status: "failed", errorCode: code });
      expect(repo.updateInvitation).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        result.invitationId,
        { status: "failed", errorCode: code },
      );
      expect(lines.at(-1)![0]).toMatchObject({ code, membership_id: result.membershipId });
      expectNoPersonalData();
    });
  }
});

describe("invitationReturnUrl", () => {
  const cases: Array<[string, string, string]> = [
    [
      "no query: the parameter is added",
      "https://console.example.com/invite",
      `https://console.example.com/invite?organization_id=${ORG}`,
    ],
    [
      "another query: it stays",
      "https://console.example.com/invite?lang=pt-BR&from=email",
      `https://console.example.com/invite?lang=pt-BR&from=email&organization_id=${ORG}`,
    ],
    [
      "an organization_id already there: replaced",
      `https://console.example.com/invite?organization_id=${OTHER_ORG}&lang=en`,
      `https://console.example.com/invite?organization_id=${ORG}&lang=en`,
    ],
    [
      "organization_id there twice: exactly one is left",
      `https://console.example.com/invite?organization_id=${OTHER_ORG}&lang=en&organization_id=x`,
      `https://console.example.com/invite?organization_id=${ORG}&lang=en`,
    ],
    [
      "a fragment: it stays, after the query",
      "https://console.example.com/invite#start",
      `https://console.example.com/invite?organization_id=${ORG}#start`,
    ],
    [
      "no path: the root",
      "https://console.example.com",
      `https://console.example.com/?organization_id=${ORG}`,
    ],
    [
      "http and a port: they stay",
      "http://127.0.0.1:13999/invite",
      `http://127.0.0.1:13999/invite?organization_id=${ORG}`,
    ],
  ];
  for (const [name, configured, expected] of cases) {
    it(name, () => {
      expect(invitationReturnUrl(configured, ORG)).toBe(expected);
    });
  }

  it("not configured: no address", () => {
    expect(invitationReturnUrl(undefined, ORG)).toBeUndefined();
  });
});

describe("the return address of each invitation", () => {
  const INPUT = { name: NAME, email: EMAIL, profileKeyOrId: "admin" };
  const sentAddresses = () => createInvitation.mock.calls.map(([input]) => input.redirectUrl);

  it("invitations of two organizations carry each its own id", async () => {
    await invite(ORG, CLI, INPUT, deps());
    await invite(OTHER_ORG, CLI, INPUT, deps());
    expect(sentAddresses()).toEqual([
      `${REDIRECT}?organization_id=${ORG}`,
      `${REDIRECT}?organization_id=${OTHER_ORG}`,
    ]);
  });

  it("a resend carries the organization's id", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    await resend(OTHER_ORG, MEMBERSHIP, CLI, deps());
    expect(sentAddresses()).toEqual([`${REDIRECT}?organization_id=${OTHER_ORG}`]);
  });

  it("the owner recorded at creation carries the new organization's id", async () => {
    const pending = await recordInvitation(
      "tx" as unknown as Parameters<typeof recordInvitation>[0],
      OTHER_ORG,
      STAFF,
      { ...INPUT, profileKeyOrId: "owner" },
      new Date("2026-01-02T03:04:05.000Z"),
    );
    await deliverInvitation(pending, deps());
    expect(sentAddresses()).toEqual([`${REDIRECT}?organization_id=${OTHER_ORG}`]);
  });

  it("not configured: no address is sent", async () => {
    await invite(ORG, CLI, INPUT, { ...deps(), redirectUrl: undefined });
    expect(createInvitation).toHaveBeenCalledOnce();
    expect(createInvitation.mock.calls[0]![0]).not.toHaveProperty("redirectUrl");
  });

  it("no log line has the address: sent, failed, previous one not revoked, Clerk absent", async () => {
    await invite(ORG, CLI, INPUT, deps());
    createInvitation.mockRejectedValue(new ClerkApiError("http_4xx"));
    revokeInvitation.mockRejectedValue(new ClerkApiError("timeout"));
    repo.lockMembership.mockResolvedValue(locked());
    repo.latestSentInvitation.mockResolvedValue({
      id: "row-previous",
      clerk_invitation_id: "inv_test_old",
    });
    await resend(ORG, MEMBERSHIP, CLI, deps());
    await invite(ORG, CLI, INPUT, deps("absent"));

    expect(lines).toHaveLength(4);
    const text = JSON.stringify(lines);
    expect(text).toContain(ORG);
    expect(text).not.toContain("console.example.com");
    expect(text).not.toContain("organization_id=");
    expectNoPersonalData();
  });
});

describe("recordInvitation (the owner at creation)", () => {
  it("records in the caller's transaction and sends nothing", async () => {
    const pending = await recordInvitation(
      "tx-of-creation" as unknown as Parameters<typeof recordInvitation>[0],
      ORG,
      STAFF,
      { name: NAME, email: EMAIL, profileKeyOrId: "owner" },
      new Date("2026-01-02T03:04:05.000Z"),
      "New client",
    );
    expect(pending).toMatchObject({ organizationId: ORG, email: EMAIL, resent: false });
    expect(repo.insertInvitedMembership.mock.calls[0]![0]).toBe("tx-of-creation");
    expect(repo.insertInvitedMembership.mock.calls[0]![1]).toMatchObject({ role: "owner" });
    expect(repo.writeAuditEvent.mock.calls[0]![1]).toMatchObject({ reason: "New client" });
    expect(createInvitation).not.toHaveBeenCalled();
  });
});

describe("resend", () => {
  it("revokes the previous invitation at Clerk and sends a new one, on a new row", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    repo.latestSentInvitation.mockResolvedValue({
      id: "row-previous",
      clerk_invitation_id: "inv_test_old",
    });

    const result = await resend(ORG, MEMBERSHIP, CLI, deps());

    expect(result).toMatchObject({ membershipId: MEMBERSHIP, status: "sent", resent: true });
    expect(revokeInvitation).toHaveBeenCalledExactlyOnceWith("inv_test_old");
    expect(repo.updateInvitation).toHaveBeenCalledWith(expect.anything(), "row-previous", {
      status: "revoked",
    });
    expect(repo.insertInvitation.mock.calls[0]![1]).toMatchObject({
      id: result.invitationId,
      membershipId: MEMBERSHIP,
      status: "not_sent",
    });
    expect(createInvitation).toHaveBeenCalledOnce();
    expect(repo.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      action: "team.invitation_resent",
      entityId: MEMBERSHIP,
      after: { person_id: PERSON, invitation_id: result.invitationId },
    });
  });

  it("a failure to revoke is recorded on the previous row and the resend goes on", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    repo.latestSentInvitation.mockResolvedValue({
      id: "row-previous",
      clerk_invitation_id: "inv_test_old",
    });
    revokeInvitation.mockRejectedValue(new ClerkApiError("http_4xx"));

    const result = await resend(ORG, MEMBERSHIP, CLI, deps());

    expect(result.status).toBe("sent");
    expect(repo.updateInvitation).toHaveBeenCalledWith(expect.anything(), "row-previous", {
      status: "sent",
      errorCode: "http_4xx",
    });
    expect(createInvitation).toHaveBeenCalledOnce();
  });

  it("no previous invitation Clerk took: nothing to revoke", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    await resend(ORG, MEMBERSHIP, CLI, deps());
    expect(revokeInvitation).not.toHaveBeenCalled();
    expect(createInvitation).toHaveBeenCalledOnce();
  });

  for (const status of ["active", "disabled"] as const) {
    it(`a membership that is ${status}: 409 not_invited`, async () => {
      repo.lockMembership.mockResolvedValue(locked({ status }));
      const err = await refusal(resend(ORG, MEMBERSHIP, CLI, deps()));
      expect(err).toMatchObject({ code: "TEAM_INVALID_STATE", details: { reason: "not_invited" } });
      expect(createInvitation).not.toHaveBeenCalled();
    });
  }

  it("an unknown membership, or another organization's: not found", async () => {
    repo.lockMembership.mockResolvedValue(null);
    expect((await refusal(resend(ORG, MEMBERSHIP, CLI, deps()))).code).toBe("NOT_FOUND");
  });

  it("a person without an e-mail: 409 no_email", async () => {
    repo.lockMembership.mockResolvedValue(locked({ email: null }));
    expect((await refusal(resend(ORG, MEMBERSHIP, CLI, deps()))).details).toMatchObject({
      reason: "no_email",
    });
  });
});

describe("cancel", () => {
  it("revokes the rows, deletes the membership, audits, then revokes at Clerk", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    repo.revokeOpenInvitations.mockResolvedValue([
      { id: "row-1", clerk_invitation_id: "inv_test_1" },
    ]);

    const result = await cancel(ORG, MEMBERSHIP, STAFF, deps());

    expect(result).toEqual({ membershipId: MEMBERSHIP, revoked: 1, failed: [] });
    expect(repo.revokeOpenInvitations).toHaveBeenCalledWith("tx", MEMBERSHIP);
    expect(repo.deleteMembership).toHaveBeenCalledWith("tx", ORG, MEMBERSHIP);
    expect(repo.writeAuditEvent.mock.calls[0]![1]).toEqual({
      organizationId: ORG,
      entityType: "membership",
      entityId: MEMBERSHIP,
      action: "team.invitation_cancelled",
      before: { person_id: PERSON, status: "invited" },
    });
    expect(revokeInvitation).toHaveBeenCalledExactlyOnceWith("inv_test_1");
    expectNoPersonalData();
  });

  it("Clerk failing to revoke: recorded on the row, the cancel stands", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    repo.revokeOpenInvitations.mockResolvedValue([
      { id: "row-1", clerk_invitation_id: "inv_test_1" },
    ]);
    revokeInvitation.mockRejectedValue(new ClerkApiError("timeout"));

    const result = await cancel(ORG, MEMBERSHIP, STAFF, deps());

    expect(result.failed).toEqual([{ invitationId: "row-1", code: "timeout" }]);
    expect(repo.updateInvitation).toHaveBeenCalledWith(expect.anything(), "row-1", {
      status: "revoked",
      errorCode: "timeout",
    });
    expect(repo.deleteMembership).toHaveBeenCalled();
  });

  it("Clerk not configured: the cancel is local only", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    repo.revokeOpenInvitations.mockResolvedValue([
      { id: "row-1", clerk_invitation_id: "inv_test_1" },
    ]);
    const result = await cancel(ORG, MEMBERSHIP, STAFF, deps("absent"));
    expect(result.revoked).toBe(0);
    expect(repo.deleteMembership).toHaveBeenCalled();
  });

  for (const status of ["active", "disabled"] as const) {
    it(`a membership that is ${status}: 409 not_invited, nothing deleted`, async () => {
      repo.lockMembership.mockResolvedValue(locked({ status }));
      const err = await refusal(cancel(ORG, MEMBERSHIP, STAFF, deps()));
      expect(err.details).toMatchObject({ reason: "not_invited" });
      expect(repo.deleteMembership).not.toHaveBeenCalled();
    });
  }

  it("a membership a partner's person points at: 409 in_use", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    repo.membershipHasPartnerPerson.mockResolvedValue(true);
    expect((await refusal(cancel(ORG, MEMBERSHIP, STAFF, deps()))).details).toMatchObject({
      reason: "in_use",
    });
    expect(repo.deleteMembership).not.toHaveBeenCalled();
  });

  it("an unknown membership: not found", async () => {
    repo.lockMembership.mockResolvedValue(null);
    expect((await refusal(cancel(ORG, MEMBERSHIP, STAFF, deps()))).code).toBe("NOT_FOUND");
  });
});

describe("a cancellation inside a caller's transaction", () => {
  const USER = { kind: "user", userId: MEMBERSHIP } as const;

  it("recordCancellation writes in the transaction given, with the reason, and calls nothing outside", async () => {
    repo.revokeOpenInvitations.mockResolvedValue([
      { id: "row-1", clerk_invitation_id: "inv_test_1" },
    ]);

    const cancelled = await recordCancellation(
      "other-tx" as never,
      ORG,
      { id: MEMBERSHIP, person_id: PERSON },
      USER,
      "account_deleted",
    );

    expect(cancelled).toEqual({
      organizationId: ORG,
      membershipId: MEMBERSHIP,
      rows: [{ id: "row-1", clerk_invitation_id: "inv_test_1" }],
    });
    expect(repo.membershipHasPartnerPerson).toHaveBeenCalledWith("other-tx", MEMBERSHIP);
    expect(repo.revokeOpenInvitations).toHaveBeenCalledWith("other-tx", MEMBERSHIP);
    expect(repo.deleteMembership).toHaveBeenCalledWith("other-tx", ORG, MEMBERSHIP);
    expect(repo.writeAuditEvent).toHaveBeenCalledExactlyOnceWith(
      "other-tx",
      {
        organizationId: ORG,
        entityType: "membership",
        entityId: MEMBERSHIP,
        action: "team.invitation_cancelled",
        reason: "account_deleted",
        before: { person_id: PERSON, status: "invited" },
      },
      USER,
    );
    // The membership is not locked again: the caller holds it.
    expect(repo.lockMembership).not.toHaveBeenCalled();
    expect(revokeInvitation).not.toHaveBeenCalled();
    expectNoPersonalData();
  });

  it("a membership a partner's person points at: null, and nothing is written", async () => {
    repo.membershipHasPartnerPerson.mockResolvedValue(true);
    expect(
      await recordCancellation(
        "other-tx" as never,
        ORG,
        { id: MEMBERSHIP, person_id: PERSON },
        USER,
        null,
      ),
    ).toBeNull();
    expect(repo.revokeOpenInvitations).not.toHaveBeenCalled();
    expect(repo.deleteMembership).not.toHaveBeenCalled();
    expect(repo.writeAuditEvent).not.toHaveBeenCalled();
  });

  it("revokeCancelledAtClerk revokes each row; a failure is recorded on its row and does not throw", async () => {
    revokeInvitation
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ClerkApiError("http_5xx"));

    const result = await revokeCancelledAtClerk(
      {
        organizationId: ORG,
        membershipId: MEMBERSHIP,
        rows: [
          { id: "row-1", clerk_invitation_id: "inv_test_1" },
          { id: "row-2", clerk_invitation_id: "inv_test_2" },
        ],
      },
      deps(),
    );

    expect(result).toEqual({
      membershipId: MEMBERSHIP,
      revoked: 1,
      failed: [{ invitationId: "row-2", code: "http_5xx" }],
    });
    expect(repo.updateInvitation).toHaveBeenCalledExactlyOnceWith(expect.anything(), "row-2", {
      status: "revoked",
      errorCode: "http_5xx",
    });
    expect(lines).toHaveLength(1);
    expectNoPersonalData();
  });

  it("revokeCancelledAtClerk without Clerk asks nothing", async () => {
    const result = await revokeCancelledAtClerk(
      {
        organizationId: ORG,
        membershipId: MEMBERSHIP,
        rows: [{ id: "row-1", clerk_invitation_id: "inv_test_1" }],
      },
      deps("absent"),
    );
    expect(result).toEqual({ membershipId: MEMBERSHIP, revoked: 0, failed: [] });
    expect(repo.updateInvitation).not.toHaveBeenCalled();
  });
});

describe("the caller's checks, the adjustments and the reason", () => {
  it("a new invitation: the check runs before anything is written, with the role the adjustments give", async () => {
    const authorize = vi.fn(async () => undefined);
    await invite(
      ORG,
      STAFF,
      {
        name: NAME,
        email: EMAIL,
        profileKeyOrId: "admin",
        adjustments: { role: "owner", hide: ["faq.import"] },
      },
      deps(),
      null,
      authorize,
    );
    expect(authorize).toHaveBeenCalledExactlyOnceWith("tx", null, "owner");
    expect(repo.insertInvitedMembership.mock.calls[0]![1]).toMatchObject({
      role: "owner",
      adjustments: { role: "owner", hide: ["faq.import"] },
    });
  });

  it("a refusal of the check writes nothing and sends nothing", async () => {
    const refusal = new Error("refused");
    await expect(
      invite(
        ORG,
        STAFF,
        { name: NAME, email: EMAIL, profileKeyOrId: "owner" },
        deps(),
        null,
        async () => {
          throw refusal;
        },
      ),
    ).rejects.toBe(refusal);
    expect(repo.insertInvitedMembership).not.toHaveBeenCalled();
    expect(repo.insertInvitation).not.toHaveBeenCalled();
    expect(repo.writeAuditEvent).not.toHaveBeenCalled();
    expect(createInvitation).not.toHaveBeenCalled();
  });

  it("an invitation again: the check gets the membership there", async () => {
    repo.lockPersonMembership.mockResolvedValue(locked());
    const authorize = vi.fn(async () => undefined);
    await invite(
      ORG,
      STAFF,
      { name: NAME, email: EMAIL, profileKeyOrId: "admin" },
      deps(),
      null,
      authorize,
    );
    expect(authorize).toHaveBeenCalledExactlyOnceWith("tx", locked(), "admin");
  });

  it("adjustments the catalog does not know: INVALID_INPUT naming the field, nothing written", async () => {
    await expect(
      invite(
        ORG,
        STAFF,
        { name: NAME, email: EMAIL, profileKeyOrId: "admin", adjustments: { hide: ["x.y"] } },
        deps(),
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "adjustments" } });
    expect(repo.insertInvitedMembership).not.toHaveBeenCalled();
  });

  it("resend: the check gets the locked membership, the reason goes to the audit event", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    const authorize = vi.fn(async () => undefined);
    await resend(ORG, MEMBERSHIP, STAFF, deps(), { reason: "Asked again", authorize });
    expect(authorize).toHaveBeenCalledExactlyOnceWith("tx", locked());
    expect(repo.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      action: "team.invitation_resent",
      reason: "Asked again",
    });
  });

  it("cancel: a refusal of the check deletes nothing; the reason goes to the audit event", async () => {
    repo.lockMembership.mockResolvedValue(locked());
    const refusal = new Error("refused");
    await expect(
      cancel(ORG, MEMBERSHIP, STAFF, deps(), {
        authorize: async () => {
          throw refusal;
        },
      }),
    ).rejects.toBe(refusal);
    expect(repo.deleteMembership).not.toHaveBeenCalled();
    expect(repo.revokeOpenInvitations).not.toHaveBeenCalled();

    await cancel(ORG, MEMBERSHIP, STAFF, deps(), { reason: "Wrong person" });
    expect(repo.writeAuditEvent.mock.calls[0]![1]).toMatchObject({
      action: "team.invitation_cancelled",
      reason: "Wrong person",
    });
  });

  it("cancel and resend of a membership that is not invited: not_invited before the check", async () => {
    repo.lockMembership.mockResolvedValue(locked({ status: "active" }));
    const authorize = vi.fn(async () => undefined);
    await expect(cancel(ORG, MEMBERSHIP, STAFF, deps(), { authorize })).rejects.toMatchObject({
      details: { reason: "not_invited" },
    });
    await expect(resend(ORG, MEMBERSHIP, STAFF, deps(), { authorize })).rejects.toMatchObject({
      details: { reason: "not_invited" },
    });
    expect(authorize).not.toHaveBeenCalled();
  });
});

describe("an owner always has the team module", () => {
  const OWNER_NO_TEAM = "00000000-0000-7000-8000-0000000000e2";
  const nothingWritten = () => {
    expect(repo.insertInvitedMembership).not.toHaveBeenCalled();
    expect(repo.insertInvitation).not.toHaveBeenCalled();
    expect(repo.writeAuditEvent).not.toHaveBeenCalled();
    expect(createInvitation).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    const known = repo.resolveInviteProfile.getMockImplementation()!;
    repo.resolveInviteProfile.mockImplementation(async (db, org, key: string, lock) =>
      key === OWNER_NO_TEAM
        ? { id: OWNER_NO_TEAM, role: "owner", modules: [{ module: "faq", hidden: [] }] }
        : known(db, org, key, lock),
    );
  });

  it("owner_needs_team: no invitation as an owner whose adjustments take the module out", async () => {
    for (const author of [STAFF, CLI]) {
      const e = await refusal(
        invite(
          ORG,
          author,
          {
            name: NAME,
            email: EMAIL,
            profileKeyOrId: "owner",
            adjustments: { remove_modules: ["team"] },
          },
          deps(),
        ),
      );
      expect(e, author.kind).toMatchObject({
        code: "TEAM_INVALID_STATE",
        details: { reason: "owner_needs_team" },
      });
    }
    nothingWritten();
  });

  it("nor with a profile of the organization that is an owner's without the module", async () => {
    const e = await refusal(
      invite(ORG, CLI, { name: NAME, email: EMAIL, profileKeyOrId: OWNER_NO_TEAM }, deps()),
    );
    expect(e.details?.["reason"]).toBe("owner_needs_team");
    // The profile is judged as it is held, not as it was first read.
    expect(repo.resolveInviteProfile).toHaveBeenLastCalledWith("tx", ORG, OWNER_NO_TEAM, "share");
    nothingWritten();
  });

  it("nor the role owner by adjustment over a profile without the module", async () => {
    const e = await refusal(
      invite(
        ORG,
        STAFF,
        { name: NAME, email: EMAIL, profileKeyOrId: ORG_PROFILE, adjustments: { role: "owner" } },
        deps(),
      ),
    );
    expect(e.details?.["reason"]).toBe("owner_needs_team");
    nothingWritten();
  });

  it("the caller's check comes first", async () => {
    const refused = new Error("refused");
    await expect(
      invite(
        ORG,
        STAFF,
        { name: NAME, email: EMAIL, profileKeyOrId: OWNER_NO_TEAM },
        deps(),
        null,
        async () => {
          throw refused;
        },
      ),
    ).rejects.toBe(refused);
  });

  it("an owner with the module is invited: the profile's, or added by the adjustments", async () => {
    await invite(
      ORG,
      STAFF,
      {
        name: NAME,
        email: EMAIL,
        profileKeyOrId: "owner",
        adjustments: { hide: ["team.profiles"] },
      },
      deps(),
    );
    await invite(
      ORG,
      STAFF,
      {
        name: NAME,
        email: EMAIL,
        profileKeyOrId: OWNER_NO_TEAM,
        adjustments: { add_modules: ["team"] },
      },
      deps(),
    );
    expect(repo.insertInvitedMembership).toHaveBeenCalledTimes(2);
  });

  it("the owner at creation is the same recording, in the caller's transaction", async () => {
    const e = await refusal(
      recordInvitation(
        "creation-tx" as never,
        ORG,
        CLI,
        {
          name: NAME,
          email: EMAIL,
          profileKeyOrId: "owner",
          adjustments: { remove_modules: ["team"] },
        },
        new Date("2026-01-02T03:04:05.000Z"),
      ),
    );
    expect(e.details?.["reason"]).toBe("owner_needs_team");
    nothingWritten();
  });

  it("a resend does not touch the access: an invited owner already in that state is not blocked", async () => {
    repo.lockPersonMembership.mockResolvedValue(locked());
    await invite(
      ORG,
      STAFF,
      {
        name: NAME,
        email: EMAIL,
        profileKeyOrId: "owner",
        adjustments: { remove_modules: ["team"] },
      },
      deps(),
    );
    repo.lockMembership.mockResolvedValue(locked());
    await resend(ORG, MEMBERSHIP, STAFF, deps());
    expect(repo.insertInvitation).toHaveBeenCalledTimes(2);
    expect(repo.insertInvitedMembership).not.toHaveBeenCalled();
  });
});

describe("the pause of the lookups at Clerk does not hold invitations", () => {
  it("an invitation is sent while every login's lookup waits, and its own 429 pauses nobody", async () => {
    clerkLookupMemory.clear();
    try {
      // Clerk told the lookups to wait a minute.
      clerkLookupMemory.pause(60);
      const sent = await invite(
        ORG,
        STAFF,
        { name: NAME, email: EMAIL, profileKeyOrId: "admin" },
        deps(),
      );
      expect(sent.status).toBe("sent");
      expect(createInvitation).toHaveBeenCalledOnce();

      // And an invitation Clerk refuses for its rate starts no pause.
      clerkLookupMemory.clear();
      createInvitation.mockRejectedValueOnce(new ClerkApiError("rate_limited", 120));
      const refused = await invite(
        ORG,
        STAFF,
        { name: NAME, email: EMAIL, profileKeyOrId: "admin" },
        deps(),
      );
      expect(refused).toMatchObject({ status: "failed", errorCode: "rate_limited" });
      expect(clerkLookupMemory.pausedSeconds()).toBe(0);
    } finally {
      clerkLookupMemory.clear();
    }
  });
});

describe("teamAuthorRef", () => {
  it("stores each author as the FAQ does; the command line is system", () => {
    expect(teamAuthorRef(STAFF)).toEqual({ type: "staff", id: STAFF_ID });
    expect(teamAuthorRef(CLI)).toEqual({ type: "system", id: null });
    expect(teamAuthorRef({ kind: "system" })).toEqual({ type: "system", id: null });
    expect(teamAuthorRef({ kind: "user", userId: MEMBERSHIP })).toEqual({
      type: "user",
      id: MEMBERSHIP,
    });
    expect(
      teamAuthorRef({ kind: "partner", partnerId: ORG, credentialPrefix: "exampleprefix" }),
    ).toEqual({ type: "partner", id: ORG });
    expect(teamAuthorRef({ kind: "partner_person", partnerId: ORG, personId: PERSON })).toEqual({
      type: "partner_person",
      id: PERSON,
    });
  });
});
