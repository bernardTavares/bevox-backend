/**
 * Unit — the owner named when an organization is created, in the lifecycle
 * (`createOrganization`) and in each door:
 *
 *  - a creation with an owner records the owner's invitation in the
 *    creation's transaction (platform profile `owner`, the creation's author
 *    and reason) and sends it after the commit; the answer is unchanged;
 *  - without an owner, nothing is invited;
 *  - the partner's repeated creation (same `external_id`) returns the
 *    organization and invites nobody, at the first read and at the insert's
 *    conflict;
 *  - the staff door and the partner door pass the body's `owner` to the
 *    lifecycle, and nothing when there is none.
 *
 * The database handle, the organizations repository, the audit trail and the
 * team's invitations are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  lockPartnerForCreation: vi.fn(),
  findOrganizationByPartnerExternalId: vi.fn(),
  countPartnerOrganizations: vi.fn(),
  insertOrganization: vi.fn(),
  writeOrganizationAudit: vi.fn(),
  recordInvitation: vi.fn(),
  deliverInvitation: vi.fn(),
  readStaffOrganization: vi.fn(),
  readPartnerOrganization: vi.fn(),
  order: [] as string[],
}));

vi.mock("@/db/client.js", () => ({
  getDb: () => ({
    transaction: async (fn: (tx: unknown) => unknown) => {
      const result = await fn("tx");
      m.order.push("commit");
      return result;
    },
  }),
}));
vi.mock("@/modules/organizations/repository.js", () => ({
  lockPartnerForCreation: m.lockPartnerForCreation,
  findOrganizationByPartnerExternalId: m.findOrganizationByPartnerExternalId,
  countPartnerOrganizations: m.countPartnerOrganizations,
  insertOrganization: m.insertOrganization,
  invalidateOrganizationCache: vi.fn(),
  readOrganization: vi.fn(),
  updateOrganizationStatus: vi.fn(),
  getOrganizationStatus: vi.fn(),
  readStaffOrganization: m.readStaffOrganization,
  listStaffOrganizationsPage: vi.fn(),
  readPartnerOrganization: m.readPartnerOrganization,
  listPartnerOrganizationsPage: vi.fn(),
}));
vi.mock("@/modules/organizations/audit.js", () => ({
  writeOrganizationAudit: m.writeOrganizationAudit,
}));
vi.mock("@/modules/organizations/service.js", () => ({ patchOrganization: vi.fn() }));
vi.mock("@/modules/team/invitations.js", () => ({
  recordInvitation: m.recordInvitation,
  deliverInvitation: m.deliverInvitation,
}));

import { createOrganization } from "@/modules/organizations/lifecycle.js";
import { createStaffOrganization } from "@/modules/organizations/staff.js";
import { createOwnOrganization } from "@/modules/partners/organizations.js";

const ORG_ID = "00000000-0000-7000-8000-0000000000c1";
const PARTNER_ID = "00000000-0000-7000-8000-0000000000d1";
const STAFF = {
  kind: "staff",
  staffId: "00000000-0000-7000-8000-0000000000f1",
  role: "bevox_admin",
} as const;
const PARTNER_AUTHOR = {
  kind: "partner",
  partnerId: PARTNER_ID,
  credentialPrefix: "exampleprefix",
} as const;
const OWNER = { name: "Example Owner", email: "owner@example.com" };
const PENDING = { invitationId: "pending" };

const INPUT = {
  name: "Example Organization",
  niche: "clinic",
  timezone: "America/Sao_Paulo",
  currency: "BRL",
  locale: "pt-BR",
};

function row(over: Record<string, unknown> = {}) {
  return { id: ORG_ID, name: "Example Organization", status: "active", ...over };
}

beforeEach(() => {
  for (const fn of Object.values(m)) if (typeof fn === "function") fn.mockReset();
  m.order.length = 0;
  m.lockPartnerForCreation.mockResolvedValue({ id: PARTNER_ID, max_organizations: 10 });
  m.findOrganizationByPartnerExternalId.mockResolvedValue(null);
  m.countPartnerOrganizations.mockResolvedValue(0);
  m.insertOrganization.mockResolvedValue(row());
  m.writeOrganizationAudit.mockResolvedValue(undefined);
  m.recordInvitation.mockImplementation(async () => {
    m.order.push("record");
    return PENDING;
  });
  m.deliverInvitation.mockImplementation(async () => {
    m.order.push("deliver");
    return { status: "sent" };
  });
  m.readStaffOrganization.mockResolvedValue(row());
  m.readPartnerOrganization.mockResolvedValue(row());
});

describe("createOrganization with an owner", () => {
  it("records the owner's invitation in the transaction and sends it after the commit", async () => {
    const result = await createOrganization({ ...INPUT, owner: OWNER }, STAFF, " Onboarding ");

    expect(result).toEqual({ organization: row(), created: true });
    expect(m.recordInvitation).toHaveBeenCalledOnce();
    const [tx, organizationId, author, invite, at, reason] = m.recordInvitation.mock.calls[0]!;
    expect(tx).toBe("tx");
    expect(organizationId).toBe(ORG_ID);
    expect(author).toEqual(STAFF);
    expect(invite).toEqual({ ...OWNER, profileKeyOrId: "owner" });
    expect(at).toBeInstanceOf(Date);
    expect(reason).toBe("Onboarding");
    expect(m.deliverInvitation).toHaveBeenCalledExactlyOnceWith(PENDING, undefined);
    expect(m.order).toEqual(["record", "commit", "deliver"]);
    // The organization's insert does not carry the owner.
    expect(m.insertOrganization.mock.calls[0]![1]).not.toHaveProperty("owner");
  });

  it("without an owner, nobody is invited", async () => {
    await createOrganization(INPUT, STAFF);
    expect(m.recordInvitation).not.toHaveBeenCalled();
    expect(m.deliverInvitation).not.toHaveBeenCalled();
  });

  it("a partner's repeated creation returns the organization and invites nobody", async () => {
    m.findOrganizationByPartnerExternalId.mockResolvedValue(row());
    const result = await createOrganization(
      { ...INPUT, partnerId: PARTNER_ID, externalId: "ext-1", owner: OWNER },
      PARTNER_AUTHOR,
    );
    expect(result).toEqual({ organization: row(), created: false });
    expect(m.insertOrganization).not.toHaveBeenCalled();
    expect(m.recordInvitation).not.toHaveBeenCalled();
    expect(m.deliverInvitation).not.toHaveBeenCalled();
  });

  it("a repeat found at the insert's conflict invites nobody either", async () => {
    m.insertOrganization.mockResolvedValue(null);
    m.findOrganizationByPartnerExternalId.mockResolvedValueOnce(null).mockResolvedValueOnce(row());
    const result = await createOrganization(
      { ...INPUT, partnerId: PARTNER_ID, externalId: "ext-1", owner: OWNER },
      PARTNER_AUTHOR,
    );
    expect(result.created).toBe(false);
    expect(m.recordInvitation).not.toHaveBeenCalled();
  });

  it("an invalid owner is refused before anything is written", async () => {
    await expect(
      createOrganization({ ...INPUT, owner: { name: "Example Owner", email: "nope" } }, STAFF),
    ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { field: "owner" } });
    expect(m.insertOrganization).not.toHaveBeenCalled();
  });
});

describe("the doors pass the owner", () => {
  it("staff: the body's owner, and the answer has no owner", async () => {
    const result = await createStaffOrganization(
      { ...INPUT, owner: OWNER, reason: "New client" },
      STAFF,
    );
    expect(m.recordInvitation.mock.calls[0]![3]).toEqual({ ...OWNER, profileKeyOrId: "owner" });
    expect(m.recordInvitation.mock.calls[0]![5]).toBe("New client");
    expect(JSON.stringify(result)).not.toContain(OWNER.email);
  });

  it("staff without an owner: nobody invited", async () => {
    await createStaffOrganization({ ...INPUT, reason: "New client" }, STAFF);
    expect(m.recordInvitation).not.toHaveBeenCalled();
  });

  it("partner: the body's owner on a creation, nobody on a repeat", async () => {
    const partner = { id: PARTNER_ID, credential_prefix: "exampleprefix" } as Parameters<
      typeof createOwnOrganization
    >[0];
    const created = await createOwnOrganization(partner, {
      ...INPUT,
      external_id: "ext-1",
      owner: OWNER,
    });
    expect(created.created).toBe(true);
    expect(m.recordInvitation.mock.calls[0]![2]).toEqual(PARTNER_AUTHOR);
    expect(m.recordInvitation.mock.calls[0]![3]).toEqual({ ...OWNER, profileKeyOrId: "owner" });

    m.recordInvitation.mockClear();
    m.findOrganizationByPartnerExternalId.mockResolvedValue(row());
    const again = await createOwnOrganization(partner, {
      ...INPUT,
      external_id: "ext-1",
      owner: OWNER,
    });
    expect(again.created).toBe(false);
    expect(m.recordInvitation).not.toHaveBeenCalled();
  });
});
