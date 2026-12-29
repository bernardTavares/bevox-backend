/**
 * Unit — who may take an organization from one status to another
 * (`mayChangeStatus`, src/modules/organizations/lifecycle.ts). Every cell of
 * the table, for every kind of author, and the whole table at once, whoever
 * changed the status last: an organization disabled because its only owner's
 * account was deleted (`user`, `system`) opens no door to anybody.
 *
 * And the rule of that other door (`disabledWhenLastOwnerLeaves`,
 * src/modules/organizations/policy.ts): which organizations the deletion of
 * their last active owner's account disables.
 */
import { describe, expect, it } from "vitest";

import {
  mayChangeStatus,
  type OrganizationAuthor,
  type OrganizationStatusTarget,
} from "@/modules/organizations/lifecycle.js";
import {
  disabledWhenLastOwnerLeaves,
  OWNER_ACCOUNT_DELETED_REASON,
  statusChangedByOf,
} from "@/modules/organizations/policy.js";

const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099a8001";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099a8002";

const AUTHORS = {
  admin: { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" },
  support: { kind: "staff", staffId: STAFF_ID, role: "bevox_support" },
  observer: { kind: "staff", staffId: STAFF_ID, role: "bevox_observer" },
  cli: { kind: "cli" },
  partner: { kind: "partner", partnerId: PARTNER_ID, credentialPrefix: "exampleprefix" },
  user: { kind: "user", userId: null },
} as const satisfies Record<string, OrganizationAuthor>;

type AuthorName = keyof typeof AUTHORS;
const ALL: AuthorName[] = ["admin", "support", "observer", "cli", "partner", "user"];

type ChangedBy = "staff" | "partner" | "user" | "system" | null;

function allowed(
  from: string,
  target: string,
  changedBy: ChangedBy = null,
): Record<AuthorName, boolean> {
  const out = {} as Record<AuthorName, boolean>;
  for (const name of ALL) {
    out[name] = mayChangeStatus(
      { status: from, statusChangedBy: changedBy },
      target as OrganizationStatusTarget,
      AUTHORS[name],
    );
  }
  return out;
}

describe("mayChangeStatus", () => {
  it("active -> suspended: admin, support, cli and partner", () => {
    expect(allowed("active", "suspended")).toEqual({
      admin: true,
      support: true,
      observer: false,
      cli: true,
      partner: true,
      user: false,
    });
  });

  it("suspended -> active, suspended by a partner: the partner may too", () => {
    expect(allowed("suspended", "active", "partner")).toEqual({
      admin: true,
      support: true,
      observer: false,
      cli: true,
      partner: true,
      user: false,
    });
  });

  it("suspended -> active, suspended by staff: the partner may not", () => {
    expect(allowed("suspended", "active", "staff")).toEqual({
      admin: true,
      support: true,
      observer: false,
      cli: true,
      partner: false,
      user: false,
    });
  });

  it("suspended -> active with no recorded author: the partner may not", () => {
    expect(allowed("suspended", "active", null).partner).toBe(false);
  });

  it.each(["active", "suspended"])("%s -> disabled: admin and cli only", (from) => {
    for (const changedBy of [null, "staff", "partner"] as const) {
      expect(allowed(from, "disabled", changedBy)).toEqual({
        admin: true,
        support: false,
        observer: false,
        cli: true,
        partner: false,
        user: false,
      });
    }
  });

  it("disabled -> active: admin and cli only", () => {
    for (const changedBy of [null, "staff", "partner"] as const) {
      expect(allowed("disabled", "active", changedBy)).toEqual({
        admin: true,
        support: false,
        observer: false,
        cli: true,
        partner: false,
        user: false,
      });
    }
  });

  const NOBODY = {
    admin: false,
    support: false,
    observer: false,
    cli: false,
    partner: false,
    user: false,
  };

  it("disabled -> suspended: nobody", () => {
    expect(allowed("disabled", "suspended")).toEqual(NOBODY);
    expect(allowed("disabled", "suspended", "partner")).toEqual(NOBODY);
  });

  it.each(["active", "suspended", "disabled"])("deleted -> %s: nobody", (target) => {
    for (const changedBy of [null, "staff", "partner"] as const) {
      expect(allowed("deleted", target, changedBy)).toEqual(NOBODY);
    }
  });

  it.each(["active", "suspended", "disabled", "deleted"])("%s -> deleted: nobody", (from) => {
    expect(allowed(from, "deleted")).toEqual(NOBODY);
  });

  it.each(["active", "suspended", "disabled"])("%s -> %s (same status): nobody", (status) => {
    expect(allowed(status, status)).toEqual(NOBODY);
  });

  it("an unknown status, either side: nobody", () => {
    expect(allowed("archived", "active")).toEqual(NOBODY);
    expect(allowed("active", "archived")).toEqual(NOBODY);
  });
});

describe("mayChangeStatus, the whole table", () => {
  const STATUSES = ["active", "suspended", "disabled", "deleted"];
  const CHANGED_BY: ChangedBy[] = [null, "staff", "partner", "user", "system"];

  /** Every pair of statuses and every last author, as `from->to by`: who may. */
  function table(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const from of STATUSES) {
      for (const target of STATUSES) {
        for (const changedBy of CHANGED_BY) {
          const may = allowed(from, target, changedBy);
          const names = ALL.filter((name) => may[name]);
          if (names.length > 0) {
            out[`${from}->${target} by ${changedBy ?? "nobody"}`] = names.join(",");
          }
        }
      }
    }
    return out;
  }

  it("is exactly this, and nothing else is allowed to anybody", () => {
    const operators = "admin,support,cli";
    const expected: Record<string, string> = {};
    for (const changedBy of ["nobody", "staff", "partner", "user", "system"]) {
      expected[`active->suspended by ${changedBy}`] = `${operators},partner`;
      expected[`suspended->active by ${changedBy}`] =
        changedBy === "partner" ? `${operators},partner` : operators;
      expected[`active->disabled by ${changedBy}`] = "admin,cli";
      expected[`suspended->disabled by ${changedBy}`] = "admin,cli";
      expected[`disabled->active by ${changedBy}`] = "admin,cli";
    }
    expect(table()).toEqual(expected);
  });

  it("the author `user` may change nothing, whatever the status and its last author", () => {
    for (const from of STATUSES) {
      for (const target of STATUSES) {
        for (const changedBy of CHANGED_BY) {
          expect(allowed(from, target, changedBy).user, `${from}->${target}`).toBe(false);
        }
      }
    }
  });

  it.each(["user", "system"] as const)(
    "an organization disabled for its owner's deleted account (%s): only admin and the command line reopen it",
    (changedBy) => {
      expect(allowed("disabled", "active", changedBy)).toEqual({
        admin: true,
        support: false,
        observer: false,
        cli: true,
        partner: false,
        user: false,
      });
    },
  );

  it("what a status change records as its author did not change", () => {
    expect(statusChangedByOf(AUTHORS.admin)).toBe("staff");
    expect(statusChangedByOf(AUTHORS.cli)).toBe("staff");
    expect(statusChangedByOf(AUTHORS.partner)).toBe("partner");
    // Still nothing: a `user` changes no status through that door.
    expect(statusChangedByOf(AUTHORS.user)).toBeNull();
  });
});

describe("disabledWhenLastOwnerLeaves", () => {
  it.each(["active", "suspended"])("an organization of the platform that is %s: yes", (status) => {
    expect(disabledWhenLastOwnerLeaves({ status, partnerOwned: false })).toBe(true);
  });

  it.each(["disabled", "deleted", "archived", ""])(
    "an organization that is %j is not disabled again",
    (status) => {
      expect(disabledWhenLastOwnerLeaves({ status, partnerOwned: false })).toBe(false);
    },
  );

  it.each(["active", "suspended", "disabled", "deleted"])(
    "a partner's organization (%s): never",
    (status) => {
      expect(disabledWhenLastOwnerLeaves({ status, partnerOwned: true })).toBe(false);
    },
  );

  it("the reason recorded is a fixed code", () => {
    expect(OWNER_ACCOUNT_DELETED_REASON).toBe("owner_account_deleted");
  });
});
