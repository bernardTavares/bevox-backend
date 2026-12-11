/**
 * Unit — who may take an organization from one status to another
 * (`mayChangeStatus`, src/modules/organizations/lifecycle.ts). Every cell of
 * the table, for every kind of author.
 */
import { describe, expect, it } from "vitest";

import {
  mayChangeStatus,
  type OrganizationAuthor,
  type OrganizationStatusTarget,
} from "@/modules/organizations/lifecycle.js";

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

type ChangedBy = "staff" | "partner" | null;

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
