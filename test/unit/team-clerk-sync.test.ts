/**
 * Unit — what the login's identity provider tells the team through its
 * webhook (`applyClerkUserEvent`, src/modules/team/clerk-sync.ts):
 *
 *  - a created or updated login updates its person's name and its verified
 *    primary e-mail (not the first address, not an unverified one);
 *  - a login with no person is linked to the person of its verified primary
 *    e-mail, with the event's name (the linking function is injected, and
 *    accepts no invitation); an unverified one links nothing; a person is
 *    never created;
 *  - a deleted login is its person's account deleted, by the one core of a
 *    deletion (injected): before the person asked here, the whole deletion
 *    with the provider as its origin; after, only the provider's
 *    confirmation; again, nothing; with no person, nothing;
 *  - an event about the login of a deleted account changes nothing: neither
 *    its name nor its e-mail comes back, and nothing is linked;
 *  - the same e-mail in a new account is not the old person;
 *  - no log line carries a name or an e-mail.
 */
import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyClerkUserEvent,
  clerkUserName,
  clerkUserVerifiedEmail,
  type ClerkSyncDeps,
} from "@/modules/team/clerk-sync.js";
import type { AccountDeletionResult } from "@/modules/team/account-deletion.js";
import type { LinkResult } from "@/modules/team/invitations.repository.js";

const CLERK = "user_test_example";
const NAME_FIRST = "Testfirst";
const NAME_LAST = "Testlast";
const EMAIL = "person@example.com";
const OTHER_EMAIL = "secondary@example.com";
const PERSON_ID = "00000000-0000-7000-8000-0000000000a1";

const updatePerson = vi.fn<ClerkSyncDeps["updatePerson"]>();
const deleteAccount = vi.fn<ClerkSyncDeps["deleteAccount"]>();
const link = vi.fn<ClerkSyncDeps["link"]>();
const deps: ClerkSyncDeps = { updatePerson, deleteAccount, link };
const ORG = "00000000-0000-7000-8000-0000000000c1";

function deletion(over: Partial<AccountDeletionResult> = {}): AccountDeletionResult {
  return {
    outcome: "deleted",
    personId: PERSON_ID,
    state: "deleted",
    origin: "provider",
    membershipsEnded: 2,
    organizationsDisabled: [ORG],
    invitationsCancelled: 1,
    invitationsKept: 0,
    providerConfirmed: true,
    ...over,
  };
}

const lines: unknown[][] = [];
const log = {
  info: (...args: unknown[]) => lines.push(args),
  warn: (...args: unknown[]) => lines.push(args),
  error: (...args: unknown[]) => lines.push(args),
} as unknown as FastifyBaseLogger;

/** A Clerk user whose primary address is the second one, verified unless said. */
function userData(
  over: Record<string, unknown> = {},
  primaryStatus = "verified",
): Record<string, unknown> {
  return {
    id: CLERK,
    first_name: NAME_FIRST,
    last_name: NAME_LAST,
    primary_email_address_id: "idn_primary",
    email_addresses: [
      { id: "idn_other", email_address: OTHER_EMAIL, verification: { status: "verified" } },
      { id: "idn_primary", email_address: EMAIL, verification: { status: primaryStatus } },
    ],
    ...over,
  };
}

function linkResult(over: Partial<LinkResult> = {}): LinkResult {
  return { outcome: "linked", person_id: PERSON_ID, ...over };
}

/** No log line carries the name or the e-mail of the event. */
function expectNoPersonalData(): void {
  const text = JSON.stringify(lines);
  expect(text).not.toContain(NAME_FIRST);
  expect(text).not.toContain(NAME_LAST);
  expect(text).not.toContain(EMAIL);
  expect(text).not.toContain(OTHER_EMAIL);
}

beforeEach(() => {
  updatePerson.mockReset();
  deleteAccount.mockReset();
  link.mockReset();
  lines.length = 0;
});

describe("user.created and user.updated, a login with a person", () => {
  for (const type of ["user.created", "user.updated"]) {
    it(`${type} updates the person's name and verified primary e-mail by its login`, async () => {
      updatePerson.mockResolvedValue("updated");

      const outcome = await applyClerkUserEvent({ type, data: userData() }, log, deps);

      expect(outcome).toBe("updated");
      expect(updatePerson).toHaveBeenCalledWith({
        clerkUserId: CLERK,
        name: `${NAME_FIRST} ${NAME_LAST}`,
        email: EMAIL,
      });
      expect(link).not.toHaveBeenCalled();
      expect(deleteAccount).not.toHaveBeenCalled();
    });
  }

  it("an unverified primary e-mail is not written: the stored one stays", async () => {
    updatePerson.mockResolvedValue("updated");
    await applyClerkUserEvent(
      { type: "user.updated", data: userData({}, "unverified") },
      log,
      deps,
    );
    expect(updatePerson).toHaveBeenCalledWith({
      clerkUserId: CLERK,
      name: `${NAME_FIRST} ${NAME_LAST}`,
      email: null,
    });
  });

  it("an e-mail another person has is reported without the e-mail", async () => {
    updatePerson.mockResolvedValue("email_taken");

    const outcome = await applyClerkUserEvent(
      { type: "user.updated", data: userData() },
      log,
      deps,
    );

    expect(outcome).toBe("email_taken");
    expect(lines[0]![0]).toEqual({ event_type: "user.updated" });
    expect(link).not.toHaveBeenCalled();
    expectNoPersonalData();
  });

  it("an empty name and no e-mail keep what is stored (null)", async () => {
    updatePerson.mockResolvedValue("updated");
    await applyClerkUserEvent(
      {
        type: "user.updated",
        data: { id: CLERK, first_name: " ", last_name: null, email_addresses: [] },
      },
      log,
      deps,
    );
    expect(updatePerson).toHaveBeenCalledWith({ clerkUserId: CLERK, name: null, email: null });
  });
});

describe("user.created and user.updated, a login with no person", () => {
  it("a verified primary e-mail links the login to the person of that e-mail", async () => {
    updatePerson.mockResolvedValue("no_person");
    link.mockResolvedValue(linkResult());

    const outcome = await applyClerkUserEvent(
      { type: "user.created", data: userData() },
      log,
      deps,
    );

    expect(outcome).toBe("linked");
    // With the name of the event: it is the person's own.
    expect(link).toHaveBeenCalledWith(CLERK, EMAIL, `${NAME_FIRST} ${NAME_LAST}`);
    // Linking accepts no invitation: the line counts none.
    expect(lines.at(-1)![0]).toEqual({ event_type: "user.created", person_id: PERSON_ID });
    expectNoPersonalData();
  });

  it("an event without a name links without one: the stored name stays", async () => {
    updatePerson.mockResolvedValue("no_person");
    link.mockResolvedValue(linkResult());
    await applyClerkUserEvent(
      { type: "user.created", data: userData({ first_name: null, last_name: "" }) },
      log,
      deps,
    );
    expect(link).toHaveBeenCalledWith(CLERK, EMAIL, null);
  });

  it("an unverified primary e-mail links nothing", async () => {
    updatePerson.mockResolvedValue("no_person");

    const outcome = await applyClerkUserEvent(
      { type: "user.created", data: userData({}, "unverified") },
      log,
      deps,
    );

    expect(outcome).toBe("not_verified");
    expect(link).not.toHaveBeenCalled();
    expectNoPersonalData();
  });

  it("a verified address that is not the primary one links nothing", async () => {
    updatePerson.mockResolvedValue("no_person");
    const outcome = await applyClerkUserEvent(
      { type: "user.updated", data: userData({ primary_email_address_id: "idn_missing" }) },
      log,
      deps,
    );
    expect(outcome).toBe("not_verified");
    expect(link).not.toHaveBeenCalled();
  });

  it("no person with the e-mail: ignored, and no person is created", async () => {
    updatePerson.mockResolvedValue("no_person");
    link.mockResolvedValue(linkResult({ outcome: "no_person", person_id: null }));

    const outcome = await applyClerkUserEvent(
      { type: "user.created", data: userData() },
      log,
      deps,
    );

    expect(outcome).toBe("no_person");
    expect(lines.at(-1)![0]).toEqual({ event_type: "user.created" });
    expectNoPersonalData();
  });

  it("the person of the e-mail has another login: not linked, logged by outcome only", async () => {
    updatePerson.mockResolvedValue("no_person");
    link.mockResolvedValue(linkResult({ outcome: "person_has_other_login" }));

    const outcome = await applyClerkUserEvent(
      { type: "user.created", data: userData() },
      log,
      deps,
    );

    expect(outcome).toBe("not_linked");
    expect(lines.at(-1)![0]).toEqual({
      event_type: "user.created",
      outcome: "person_has_other_login",
    });
    expectNoPersonalData();
  });

  it("the same e-mail in a new account is not the old person: nothing is linked", async () => {
    deleteAccount.mockResolvedValue(deletion());
    expect(
      await applyClerkUserEvent({ type: "user.deleted", data: { id: CLERK } }, log, deps),
    ).toBe("account_deleted");

    // The new account has another login id, and the deleted person has no
    // e-mail any more: nobody has this one.
    updatePerson.mockResolvedValue("no_person");
    link.mockResolvedValue(linkResult({ outcome: "no_person", person_id: null }));
    const outcome = await applyClerkUserEvent(
      { type: "user.created", data: userData({ id: "user_test_recreated" }) },
      log,
      deps,
    );

    expect(outcome).toBe("no_person");
    expect(link).toHaveBeenCalledWith("user_test_recreated", EMAIL, `${NAME_FIRST} ${NAME_LAST}`);
    expect(lines.at(-1)![0]).toEqual({ event_type: "user.created" });
    expectNoPersonalData();
  });
});

describe("user.created and user.updated, the login of a deleted account", () => {
  for (const type of ["user.created", "user.updated"]) {
    it(`${type} changes nothing and links nothing`, async () => {
      updatePerson.mockResolvedValue("account_deleted");

      const outcome = await applyClerkUserEvent({ type, data: userData() }, log, deps);

      expect(outcome).toBe("ignored_account_deleted");
      expect(link).not.toHaveBeenCalled();
      expect(deleteAccount).not.toHaveBeenCalled();
      expect(lines).toHaveLength(1);
      expect(lines[0]![0]).toEqual({ event_type: type });
      expectNoPersonalData();
    });
  }
});

describe("user.deleted", () => {
  it("before the person asked here: the whole deletion, with the provider as its origin", async () => {
    deleteAccount.mockResolvedValue(deletion());

    const outcome = await applyClerkUserEvent(
      { type: "user.deleted", data: { id: CLERK } },
      log,
      deps,
    );

    expect(outcome).toBe("account_deleted");
    expect(deleteAccount).toHaveBeenCalledExactlyOnceWith(CLERK);
    expect(updatePerson).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalled();
    expect(lines[0]![0]).toEqual({
      event_type: "user.deleted",
      person_id: PERSON_ID,
      memberships_ended: 2,
      organizations_disabled: 1,
      invitations_cancelled: 1,
    });
  });

  it("after the person asked here: the provider's confirmation is recorded, and nothing else", async () => {
    deleteAccount.mockResolvedValue(
      deletion({
        outcome: "already_deleted",
        membershipsEnded: 0,
        organizationsDisabled: [],
        invitationsCancelled: 0,
        providerConfirmed: true,
      }),
    );

    const outcome = await applyClerkUserEvent(
      { type: "user.deleted", data: { id: CLERK } },
      log,
      deps,
    );

    expect(outcome).toBe("deletion_confirmed");
    expect(lines[0]![0]).toEqual({ event_type: "user.deleted", person_id: PERSON_ID });
  });

  it("the same event again, or one for a deletion already confirmed: nothing", async () => {
    deleteAccount.mockResolvedValue(
      deletion({
        outcome: "already_deleted",
        membershipsEnded: 0,
        organizationsDisabled: [],
        invitationsCancelled: 0,
        providerConfirmed: false,
      }),
    );
    expect(
      await applyClerkUserEvent({ type: "user.deleted", data: { id: CLERK } }, log, deps),
    ).toBe("already_deleted");
  });

  it("a deleted login with no person is ignored", async () => {
    deleteAccount.mockResolvedValue(
      deletion({
        outcome: "no_person",
        personId: null,
        state: null,
        membershipsEnded: 0,
        organizationsDisabled: [],
        invitationsCancelled: 0,
        providerConfirmed: false,
      }),
    );
    expect(
      await applyClerkUserEvent({ type: "user.deleted", data: { id: CLERK } }, log, deps),
    ).toBe("no_person");
    expect(lines[0]![0]).toEqual({ event_type: "user.deleted" });
  });

  it("a failed deletion goes through, for the delivery to be tried again", async () => {
    deleteAccount.mockRejectedValue(new Error("database"));
    await expect(
      applyClerkUserEvent({ type: "user.deleted", data: { id: CLERK } }, log, deps),
    ).rejects.toThrow("database");
  });
});

describe("other events", () => {
  it("an event of another type does nothing", async () => {
    expect(
      await applyClerkUserEvent({ type: "session.created", data: userData() }, log, deps),
    ).toBe("ignored_event");
    expect(updatePerson).not.toHaveBeenCalled();
    expect(deleteAccount).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalled();
  });

  it("a user event without an id does nothing", async () => {
    expect(await applyClerkUserEvent({ type: "user.deleted", data: {} }, log, deps)).toBe(
      "ignored_without_id",
    );
    expect(deleteAccount).not.toHaveBeenCalled();
  });
});

describe("clerkUserName and clerkUserVerifiedEmail", () => {
  it("the name is the first and last names, trimmed, at most 200 characters", () => {
    expect(clerkUserName({ first_name: " Ana ", last_name: "" })).toBe("Ana");
    expect(clerkUserName({ first_name: "a".repeat(250) })).toHaveLength(200);
    expect(clerkUserName({})).toBeNull();
  });

  it("the e-mail is the primary address, trimmed, when verified; null otherwise", () => {
    const withPrimary = (address: string, status: string) => ({
      id: CLERK,
      primary_email_address_id: "idn_1",
      email_addresses: [{ id: "idn_1", email_address: address, verification: { status } }],
    });
    expect(clerkUserVerifiedEmail(withPrimary(` ${EMAIL} `, "verified"))).toBe(EMAIL);
    expect(clerkUserVerifiedEmail(withPrimary(EMAIL, "unverified"))).toBeNull();
    expect(clerkUserVerifiedEmail(withPrimary("  ", "verified"))).toBeNull();
    expect(clerkUserVerifiedEmail({ id: CLERK, email_addresses: "x" })).toBeNull();
    expect(
      clerkUserVerifiedEmail({
        id: CLERK,
        email_addresses: [{ id: "idn_1", email_address: EMAIL, verification: null }],
      }),
    ).toBeNull();
  });
});
