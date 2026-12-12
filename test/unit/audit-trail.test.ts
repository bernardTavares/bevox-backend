/**
 * Unit — how an author becomes an `audit_events` row, whatever the entity
 * (`toAuditRow`, src/shared/audit-trail.ts). Pure: no database.
 */
import { describe, expect, it } from "vitest";

import { toAuditRow, type AuditEventInput } from "@/shared/audit-trail.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099a8000";
const STAFF_ID = "01890a5d-ac96-774b-bcce-b302099a8001";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099a8002";
const USER_ID = "01890a5d-ac96-774b-bcce-b302099a8003";
const PERSON_ID = "01890a5d-ac96-774b-bcce-b302099a8004";
const ITEM_ID = "01890a5d-ac96-774b-bcce-b302099a8005";

const EVENT: AuditEventInput = {
  organizationId: ORG,
  entityType: "faq_item",
  entityId: ITEM_ID,
  action: "faq_item.published",
  reason: "Example reason",
  before: { status: "draft" },
  after: { status: "published" },
};

/** The same event with nothing after the change. */
const NO_AFTER: AuditEventInput = {
  organizationId: ORG,
  entityType: "faq_item",
  entityId: ITEM_ID,
  action: "faq_item.archived",
};

describe("toAuditRow", () => {
  it("carries any entity type and id through", () => {
    const row = toAuditRow(EVENT, { kind: "system" });
    expect(row.organization_id).toBe(ORG);
    expect(row.entity_type).toBe("faq_item");
    expect(row.entity_id).toBe(ITEM_ID);
    expect(row.reason_text).toBe("Example reason");
    expect(row.before_json).toEqual({ status: "draft" });
  });

  it("a null entity id stays null", () => {
    const row = toAuditRow(
      { ...EVENT, entityType: "faq_import", entityId: null },
      { kind: "system" },
    );
    expect(row.entity_type).toBe("faq_import");
    expect(row.entity_id).toBeNull();
  });

  it("a partner: actor_type partner, its id, the key's prefix in the data", () => {
    const row = toAuditRow(EVENT, {
      kind: "partner",
      partnerId: PARTNER_ID,
      credentialPrefix: "exampleprefix",
    });
    expect(row).toEqual({
      organization_id: ORG,
      entity_type: "faq_item",
      entity_id: ITEM_ID,
      action: "faq_item.published",
      actor_type: "partner",
      actor_id: PARTNER_ID,
      reason_text: "Example reason",
      before_json: { status: "draft" },
      after_json: { status: "published", credential_prefix: "exampleprefix" },
    });
  });

  it("a partner's person: actor_type partner, the partner's id, the person's id in the data", () => {
    const row = toAuditRow(EVENT, {
      kind: "partner_person",
      partnerId: PARTNER_ID,
      personId: PERSON_ID,
    });
    expect(row.actor_type).toBe("partner");
    expect(row.actor_id).toBe(PARTNER_ID);
    expect(row.action).toBe("faq_item.published");
    expect(row.after_json).toEqual({ status: "published", partner_person_id: PERSON_ID });
  });

  it("a user: actor_type user and the user's id, nothing added to the data", () => {
    const row = toAuditRow(EVENT, { kind: "user", userId: USER_ID });
    expect(row.actor_type).toBe("user");
    expect(row.actor_id).toBe(USER_ID);
    expect(row.action).toBe("faq_item.published");
    expect(row.after_json).toEqual({ status: "published" });
  });

  it("a user without an id: actor_id null", () => {
    const row = toAuditRow(EVENT, { kind: "user", userId: null });
    expect(row.actor_type).toBe("user");
    expect(row.actor_id).toBeNull();
  });

  it("staff: actor_type user, no actor id, the action prefixed and the staff id in the data", () => {
    const row = toAuditRow(EVENT, { kind: "staff", staffId: STAFF_ID, role: "bevox_admin" });
    expect(row.actor_type).toBe("user");
    expect(row.actor_id).toBeNull();
    expect(row.action).toBe("staff.faq_item.published");
    expect(row.after_json).toEqual({ status: "published", actor_staff_id: STAFF_ID });
  });

  it("the command line: actor_type system, no actor id, via cli in the data", () => {
    const row = toAuditRow(EVENT, { kind: "cli" });
    expect(row.actor_type).toBe("system");
    expect(row.actor_id).toBeNull();
    expect(row.action).toBe("faq_item.published");
    expect(row.after_json).toEqual({ status: "published", via: "cli" });
  });

  it("the system: actor_type system, no actor id, nothing added to the data", () => {
    const row = toAuditRow(EVENT, { kind: "system" });
    expect(row.actor_type).toBe("system");
    expect(row.actor_id).toBeNull();
    expect(row.action).toBe("faq_item.published");
    expect(row.after_json).toEqual({ status: "published" });
  });

  it("no after: the author's data alone", () => {
    expect(toAuditRow(NO_AFTER, { kind: "cli" }).after_json).toEqual({ via: "cli" });
    expect(
      toAuditRow(NO_AFTER, { kind: "partner", partnerId: PARTNER_ID, credentialPrefix: "p" })
        .after_json,
    ).toEqual({ credential_prefix: "p" });
    expect(
      toAuditRow(NO_AFTER, { kind: "partner_person", partnerId: PARTNER_ID, personId: PERSON_ID })
        .after_json,
    ).toEqual({ partner_person_id: PERSON_ID });
    expect(
      toAuditRow(NO_AFTER, { kind: "staff", staffId: STAFF_ID, role: "bevox_observer" }).after_json,
    ).toEqual({ actor_staff_id: STAFF_ID });
  });

  it("no after and no author data: after_json null", () => {
    expect(toAuditRow(NO_AFTER, { kind: "user", userId: USER_ID }).after_json).toBeNull();
    expect(toAuditRow(NO_AFTER, { kind: "system" }).after_json).toBeNull();
    expect(toAuditRow({ ...NO_AFTER, after: null }, { kind: "system" }).after_json).toBeNull();
  });

  it("no reason and no before: nulls", () => {
    const row = toAuditRow(NO_AFTER, { kind: "system" });
    expect(row.reason_text).toBeNull();
    expect(row.before_json).toBeNull();
  });

  it("the author's data wins over a field of the same name", () => {
    const row = toAuditRow(
      { ...EVENT, after: { partner_person_id: "something else" } },
      { kind: "partner_person", partnerId: PARTNER_ID, personId: PERSON_ID },
    );
    expect(row.after_json).toEqual({ partner_person_id: PERSON_ID });
  });
});
