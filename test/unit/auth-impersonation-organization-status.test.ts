/**
 * Starting a staff impersonation: refused with 403 ORGANIZATION_DISABLED for
 * a disabled organization, before anything is recorded; allowed for an
 * active or a suspended one (staff keeps helping a suspended organization).
 * No database: the repository and the token signer are mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "01890000-0000-7000-8000-000000000001";

const mocks = vi.hoisted(() => ({
  getOrganizationStatus: vi.fn<(id: string) => Promise<string | null>>(async () => "active"),
  organizationExists: vi.fn(async () => true),
  insertImpersonation: vi.fn(async () => "imp-1"),
  insertAuditEvent: vi.fn(async () => undefined),
  signStaffAccessToken: vi.fn(async () => "signed-token"),
}));

vi.mock("@/modules/organizations/repository.js", () => ({
  getOrganizationStatus: mocks.getOrganizationStatus,
}));
vi.mock("@/modules/auth/repository.js", () => ({
  organizationExists: mocks.organizationExists,
  insertImpersonation: mocks.insertImpersonation,
  insertAuditEvent: mocks.insertAuditEvent,
}));
vi.mock("@/plugins/staff-auth.js", () => ({
  signStaffAccessToken: mocks.signStaffAccessToken,
}));

import { startImpersonation } from "@/modules/auth/service.js";

function start() {
  return startImpersonation({
    staffId: "staff-1",
    staffRole: "bevox_support",
    organizationId: ORG,
    reason: "support ticket",
    category: "support",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getOrganizationStatus.mockResolvedValue("active");
  mocks.organizationExists.mockResolvedValue(true);
});

describe("startImpersonation — the organization's status", () => {
  it("a disabled organization: 403 ORGANIZATION_DISABLED and nothing recorded", async () => {
    mocks.getOrganizationStatus.mockResolvedValue("disabled");

    await expect(start()).rejects.toMatchObject({
      code: "ORGANIZATION_DISABLED",
      httpStatus: 403,
      details: { organization_id: ORG },
    });
    expect(mocks.insertImpersonation).not.toHaveBeenCalled();
    expect(mocks.insertAuditEvent).not.toHaveBeenCalled();
    expect(mocks.signStaffAccessToken).not.toHaveBeenCalled();
  });

  it.each(["active", "suspended"])("a %s organization: the impersonation starts", async (s) => {
    mocks.getOrganizationStatus.mockResolvedValue(s);

    await expect(start()).resolves.toEqual({
      impersonation_id: "imp-1",
      access_token: "signed-token",
    });
    expect(mocks.insertImpersonation).toHaveBeenCalledTimes(1);
  });

  it("an organization that does not exist is still 404", async () => {
    mocks.organizationExists.mockResolvedValue(false);
    mocks.getOrganizationStatus.mockResolvedValue(null);

    await expect(start()).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mocks.insertImpersonation).not.toHaveBeenCalled();
  });
});
