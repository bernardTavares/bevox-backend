/**
 * Unit — the history of a partner (src/modules/partners/changes.ts): how an
 * author becomes a `partner_changes` row, how it becomes the author of the
 * organization's own trail on a link or an unlink, and what an issued key
 * leaves in the history (its prefix and label, nothing else).
 */
import { describe, expect, it } from "vitest";

import {
  credentialChangeFields,
  type PartnerChangeAuthor,
  toOrganizationAuthor,
  toPartnerChangeRow,
} from "@/modules/partners/changes.js";
import { issuePartnerKey } from "@/modules/partners/keys.js";

const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099a8058";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099a8001";
const ORG = "01890a5d-ac96-774b-bcce-b302099a8057";

const STAFF: PartnerChangeAuthor = { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" };
const CLI: PartnerChangeAuthor = { kind: "cli" };

describe("toPartnerChangeRow", () => {
  it("a staff author: actor_type staff and the staff account's id", () => {
    expect(
      toPartnerChangeRow({
        partnerId: PARTNER_ID,
        action: "renamed",
        author: STAFF,
        reason: "  Example reason  ",
        before: { name: "Example Partner" },
        after: { name: "Example Partner Renamed" },
      }),
    ).toEqual({
      partner_id: PARTNER_ID,
      action: "renamed",
      actor_type: "staff",
      actor_staff_id: STAFF_ID,
      reason: "Example reason",
      before_json: { name: "Example Partner" },
      after_json: { name: "Example Partner Renamed" },
    });
  });

  it("the command line: actor_type cli and no staff account", () => {
    expect(
      toPartnerChangeRow({
        partnerId: PARTNER_ID,
        action: "disabled",
        author: CLI,
        reason: "command line",
        before: { status: "active" },
        after: { status: "disabled" },
      }),
    ).toEqual({
      partner_id: PARTNER_ID,
      action: "disabled",
      actor_type: "cli",
      actor_staff_id: null,
      reason: "command line",
      before_json: { status: "active" },
      after_json: { status: "disabled" },
    });
  });

  it("no reason, a blank reason and no before or after are all null", () => {
    const row = toPartnerChangeRow({ partnerId: PARTNER_ID, action: "created", author: CLI });
    expect(row.reason).toBeNull();
    expect(row.before_json).toBeNull();
    expect(row.after_json).toBeNull();
    expect(
      toPartnerChangeRow({ partnerId: PARTNER_ID, action: "created", author: CLI, reason: "   " })
        .reason,
    ).toBeNull();
  });

  it("refuses a staff author without a staff account id, and an unknown author", () => {
    expect(() =>
      toPartnerChangeRow({
        partnerId: PARTNER_ID,
        action: "created",
        author: { kind: "staff", staffId: "not-a-uuid", role: "bevox_admin" },
      }),
    ).toThrow(/staff/);
    expect(() =>
      toPartnerChangeRow({
        partnerId: PARTNER_ID,
        action: "created",
        author: { kind: "partner" } as unknown as PartnerChangeAuthor,
      }),
    ).toThrow(/author/);
  });

  it("refuses an action outside the list", () => {
    expect(() =>
      toPartnerChangeRow({
        partnerId: PARTNER_ID,
        action: "deleted" as never,
        author: CLI,
      }),
    ).toThrow(/action/);
  });
});

describe("toOrganizationAuthor", () => {
  it("staff becomes the organization's staff author, with its role", () => {
    expect(toOrganizationAuthor(STAFF)).toEqual({
      kind: "staff",
      staffId: STAFF_ID,
      role: "bevox_admin",
    });
  });

  it("the command line becomes the organization's command line author", () => {
    expect(toOrganizationAuthor(CLI)).toEqual({ kind: "cli" });
  });

  it("carries nothing else of the author", () => {
    const loose = { ...STAFF, extra: "ignored" } as PartnerChangeAuthor;
    expect(Object.keys(toOrganizationAuthor(loose)).sort()).toEqual(["kind", "role", "staffId"]);
  });
});

describe("credentialChangeFields", () => {
  it("keeps the prefix and the label of an issued key, and nothing else of it", () => {
    const issued = issuePartnerKey();
    const fields = credentialChangeFields({ ...issued, label: "production" });
    expect(fields).toEqual({ prefix: issued.prefix, label: "production" });

    const row = toPartnerChangeRow({
      partnerId: PARTNER_ID,
      action: "key_issued",
      author: CLI,
      after: fields,
    });
    const text = JSON.stringify(row);
    expect(text).not.toContain(issued.key);
    expect(text).not.toContain(issued.key.slice(18));
    expect(text).not.toContain(issued.hash);
    expect(text).toContain(issued.prefix);
  });

  it("a key without a label records a null label", () => {
    const issued = issuePartnerKey();
    expect(credentialChangeFields({ prefix: issued.prefix, label: null })).toEqual({
      prefix: issued.prefix,
      label: null,
    });
  });
});

describe("an organization link in the history", () => {
  it("records the organization id and the external id only", () => {
    const row = toPartnerChangeRow({
      partnerId: PARTNER_ID,
      action: "organization_linked",
      author: CLI,
      after: { organization_id: ORG, external_id: "example-1" },
    });
    expect(row.after_json).toEqual({ organization_id: ORG, external_id: "example-1" });
  });
});
