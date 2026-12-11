/**
 * Unit — how an author becomes an audit row of an organization's trail
 * (`toOrganizationAuditRow`, src/modules/organizations/audit.ts), and the
 * fields an edit changes (`changedFields`).
 */
import { describe, expect, it } from "vitest";

import { changedFields, toOrganizationAuditRow } from "@/modules/organizations/audit.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099a8000";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099a8001";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099a8002";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099a8003";

const EVENT = {
  organizationId: ORG,
  action: "organization.suspended",
  reason: "Example reason",
  before: { status: "active" },
  after: { status: "suspended" },
};

describe("toOrganizationAuditRow", () => {
  it("a partner: actor_type partner, its id, the key's prefix in the data", () => {
    const row = toOrganizationAuditRow(EVENT, {
      kind: "partner",
      partnerId: PARTNER_ID,
      credentialPrefix: "exampleprefix",
    });
    expect(row).toEqual({
      organization_id: ORG,
      entity_type: "organization",
      entity_id: ORG,
      action: "organization.suspended",
      actor_type: "partner",
      actor_id: PARTNER_ID,
      reason_text: "Example reason",
      before_json: { status: "active" },
      after_json: { status: "suspended", credential_prefix: "exampleprefix" },
    });
  });

  it("a user: actor_type user and the user's id, nothing added to the data", () => {
    const row = toOrganizationAuditRow(EVENT, { kind: "user", userId: USER_ID });
    expect(row.actor_type).toBe("user");
    expect(row.actor_id).toBe(USER_ID);
    expect(row.action).toBe("organization.suspended");
    expect(row.after_json).toEqual({ status: "suspended" });
  });

  it("a user without an id: actor_id null", () => {
    const row = toOrganizationAuditRow(EVENT, { kind: "user", userId: null });
    expect(row.actor_type).toBe("user");
    expect(row.actor_id).toBeNull();
  });

  it("staff: actor_type user, no actor id, the action prefixed and the staff id in the data", () => {
    const row = toOrganizationAuditRow(EVENT, {
      kind: "staff",
      staffId: STAFF_ID,
      role: "bevox_support",
    });
    expect(row.actor_type).toBe("user");
    expect(row.actor_id).toBeNull();
    expect(row.action).toBe("staff.organization.suspended");
    expect(row.after_json).toEqual({ status: "suspended", actor_staff_id: STAFF_ID });
    expect(row.before_json).toEqual({ status: "active" });
  });

  it("the command line: actor_type system, no actor id, via cli in the data", () => {
    const row = toOrganizationAuditRow(EVENT, { kind: "cli" });
    expect(row.actor_type).toBe("system");
    expect(row.actor_id).toBeNull();
    expect(row.action).toBe("organization.suspended");
    expect(row.after_json).toEqual({ status: "suspended", via: "cli" });
  });

  it("no reason and no before: nulls", () => {
    const row = toOrganizationAuditRow(
      { organizationId: ORG, action: "organization.created", after: { name: "Example" } },
      { kind: "cli" },
    );
    expect(row.reason_text).toBeNull();
    expect(row.before_json).toBeNull();
    expect(row.after_json).toEqual({ name: "Example", via: "cli" });
  });

  it("no after: the author's data alone, or null for a user", () => {
    const base = { organizationId: ORG, action: "organization.updated" };
    expect(toOrganizationAuditRow(base, { kind: "cli" }).after_json).toEqual({ via: "cli" });
    expect(toOrganizationAuditRow(base, { kind: "user", userId: null }).after_json).toBeNull();
  });

  it("the author's data wins over a field of the same name", () => {
    const row = toOrganizationAuditRow(
      { ...EVENT, after: { via: "something else" } },
      { kind: "cli" },
    );
    expect(row.after_json).toEqual({ via: "cli" });
  });
});

describe("changedFields", () => {
  const current = { name: "Example Organization", legal_name: null, niche: "clinic" };

  it("keeps only what changed, before and after", () => {
    expect(
      changedFields(current, { name: "Example Renamed", niche: "clinic", legal_name: undefined }),
    ).toEqual({
      before: { name: "Example Organization" },
      after: { name: "Example Renamed" },
      changed: true,
    });
  });

  it("a field set from null", () => {
    expect(changedFields(current, { legal_name: "Example Legal" })).toEqual({
      before: { legal_name: null },
      after: { legal_name: "Example Legal" },
      changed: true,
    });
  });

  it("nothing changed", () => {
    expect(changedFields(current, { name: "Example Organization", legal_name: null })).toEqual({
      before: {},
      after: {},
      changed: false,
    });
  });
});
