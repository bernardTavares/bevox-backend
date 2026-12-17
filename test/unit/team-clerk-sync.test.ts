/**
 * Unit — what the login's identity provider tells the team through its
 * webhook (`applyClerkUserEvent`, src/modules/team/clerk-sync.ts): a created
 * or updated login updates its person's name and e-mail and creates nothing;
 * a deleted login disables the person's memberships and deletes nothing; a
 * login with no person is ignored. The repository is injected; no log line
 * carries a name or an e-mail.
 */
import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyClerkUserEvent,
  clerkUserEmail,
  clerkUserName,
  type ClerkSyncDeps,
} from "@/modules/team/clerk-sync.js";

const CLERK = "user_test_example";
const NAME_FIRST = "Testfirst";
const NAME_LAST = "Testlast";
const EMAIL = "person@example.com";

const updatePerson = vi.fn<ClerkSyncDeps["updatePerson"]>();
const disablePerson = vi.fn<ClerkSyncDeps["disablePerson"]>();
const deps: ClerkSyncDeps = { updatePerson, disablePerson };

const lines: unknown[][] = [];
const log = {
  info: (...args: unknown[]) => lines.push(args),
  warn: (...args: unknown[]) => lines.push(args),
  error: (...args: unknown[]) => lines.push(args),
} as unknown as FastifyBaseLogger;

function userData(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CLERK,
    first_name: NAME_FIRST,
    last_name: NAME_LAST,
    email_addresses: [{ email_address: EMAIL }],
    ...over,
  };
}

/** No log line carries the name or the e-mail of the event. */
function expectNoPersonalData(): void {
  const text = JSON.stringify(lines);
  expect(text).not.toContain(NAME_FIRST);
  expect(text).not.toContain(NAME_LAST);
  expect(text).not.toContain(EMAIL);
}

beforeEach(() => {
  updatePerson.mockReset();
  disablePerson.mockReset();
  lines.length = 0;
});

describe("user.created and user.updated", () => {
  for (const type of ["user.created", "user.updated"]) {
    it(`${type} updates the person's name and e-mail by its login`, async () => {
      updatePerson.mockResolvedValue("updated");

      const outcome = await applyClerkUserEvent({ type, data: userData() }, log, deps);

      expect(outcome).toBe("updated");
      expect(updatePerson).toHaveBeenCalledWith({
        clerkUserId: CLERK,
        name: `${NAME_FIRST} ${NAME_LAST}`,
        email: EMAIL,
      });
      expect(disablePerson).not.toHaveBeenCalled();
    });
  }

  it("a login with no person is ignored and logged with the event type only", async () => {
    updatePerson.mockResolvedValue("no_person");

    const outcome = await applyClerkUserEvent(
      { type: "user.created", data: userData() },
      log,
      deps,
    );

    expect(outcome).toBe("no_person");
    expect(lines).toHaveLength(1);
    expect(lines[0]![0]).toEqual({ event_type: "user.created" });
    expectNoPersonalData();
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

describe("user.deleted", () => {
  it("disables the person's memberships and deletes nothing", async () => {
    disablePerson.mockResolvedValue({ person: true, disabled: 2 });

    const outcome = await applyClerkUserEvent(
      { type: "user.deleted", data: { id: CLERK } },
      log,
      deps,
    );

    expect(outcome).toBe("disabled");
    expect(disablePerson).toHaveBeenCalledWith(CLERK);
    expect(updatePerson).not.toHaveBeenCalled();
    expect(lines[0]![0]).toEqual({ event_type: "user.deleted", memberships_disabled: 2 });
  });

  it("a deleted login with no person is ignored", async () => {
    disablePerson.mockResolvedValue({ person: false, disabled: 0 });
    expect(
      await applyClerkUserEvent({ type: "user.deleted", data: { id: CLERK } }, log, deps),
    ).toBe("no_person");
  });
});

describe("other events", () => {
  it("an event of another type does nothing", async () => {
    expect(
      await applyClerkUserEvent({ type: "session.created", data: userData() }, log, deps),
    ).toBe("ignored_event");
    expect(updatePerson).not.toHaveBeenCalled();
    expect(disablePerson).not.toHaveBeenCalled();
  });

  it("a user event without an id does nothing", async () => {
    expect(await applyClerkUserEvent({ type: "user.deleted", data: {} }, log, deps)).toBe(
      "ignored_without_id",
    );
    expect(disablePerson).not.toHaveBeenCalled();
  });
});

describe("clerkUserName and clerkUserEmail", () => {
  it("the name is the first and last names, trimmed, at most 200 characters", () => {
    expect(clerkUserName({ first_name: " Ana ", last_name: "" })).toBe("Ana");
    expect(clerkUserName({ first_name: "a".repeat(250) })).toHaveLength(200);
    expect(clerkUserName({})).toBeNull();
  });

  it("the e-mail is the first address, trimmed, or null", () => {
    expect(clerkUserEmail({ email_addresses: [{ email_address: ` ${EMAIL} ` }] })).toBe(EMAIL);
    expect(clerkUserEmail({ email_addresses: [{ email_address: "  " }] })).toBeNull();
    expect(clerkUserEmail({ email_addresses: "x" })).toBeNull();
  });
});
