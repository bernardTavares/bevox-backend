/**
 * Unit — two readers that read the team instead of `users`, with the same
 * answers:
 *  - the organization's user list (`listUsers`, behind
 *    `GET /api/v1/organizations/:organization_id/users`): one entry per
 *    membership, the oldest first, `id` the membership's id, `name` and
 *    `email` the person's, `role` and `status` the membership's;
 *  - the payments bridge (`getMembershipIdByClerkId`): the login's membership
 *    id in the organization, or null.
 * The team repository is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listMemberships: vi.fn(),
  findMembershipByClerkUser: vi.fn(),
}));

vi.mock("@/db/client.js", () => ({ getDb: () => ({}) }));
vi.mock("@/lib/cache.js", () => ({
  cacheInvalidate: vi.fn(async () => undefined),
  cacheAside: vi.fn(),
}));
vi.mock("@/modules/team/repository.js", () => ({
  listMemberships: mocks.listMemberships,
  findMembershipByClerkUser: mocks.findMembershipByClerkUser,
}));

const { listUsers } = await import("@/modules/organizations/repository.js");
const { fetchUsers } = await import("@/modules/organizations/service.js");
const { getMembershipIdByClerkId } = await import("@/modules/payments/repository.js");

const ORG = "01890a5d-ac96-774b-bcce-b302099f5000";
const FIRST = "01890a5d-ac96-774b-bcce-b302099f5001";
const SECOND = "01890a5d-ac96-774b-bcce-b302099f5002";

function membership(over: Record<string, unknown>): Record<string, unknown> {
  return {
    membership_id: FIRST,
    person_id: "01890a5d-ac96-774b-bcce-b302099f50ff",
    organization_id: ORG,
    role: "owner",
    status: "active",
    profile_id: "01890a5d-ac96-774b-bcce-b302099f50fe",
    adjustments: {},
    name: "Test Owner",
    email: "owner@example.com",
    ...over,
  };
}

beforeEach(() => {
  mocks.listMemberships.mockReset();
  mocks.findMembershipByClerkUser.mockReset();
});

describe("listUsers", () => {
  it("answers one entry per membership, in the order read, with the membership's id", async () => {
    mocks.listMemberships.mockResolvedValue([
      membership({}),
      membership({
        membership_id: SECOND,
        role: "operator",
        status: "disabled",
        name: "Test Operator",
        email: null,
      }),
    ]);

    expect(await listUsers(ORG)).toEqual([
      {
        id: FIRST,
        name: "Test Owner",
        email: "owner@example.com",
        role: "owner",
        status: "active",
      },
      { id: SECOND, name: "Test Operator", email: null, role: "operator", status: "disabled" },
    ]);
    expect(mocks.listMemberships).toHaveBeenCalledWith(ORG);
  });

  it("the route's answer keeps its shape: { items }", async () => {
    mocks.listMemberships.mockResolvedValue([]);
    expect(await fetchUsers(ORG)).toEqual({ items: [] });
  });
});

describe("getMembershipIdByClerkId", () => {
  it("is the login's membership id in the organization", async () => {
    mocks.findMembershipByClerkUser.mockResolvedValue(membership({}));
    expect(await getMembershipIdByClerkId(ORG, "user_test_example")).toBe(FIRST);
    expect(mocks.findMembershipByClerkUser).toHaveBeenCalledWith(ORG, "user_test_example");
  });

  it("is null without a membership there", async () => {
    mocks.findMembershipByClerkUser.mockResolvedValue(null);
    expect(await getMembershipIdByClerkId(ORG, "user_test_example")).toBeNull();
  });
});
