/**
 * Unit — an organization disabled because the account of its only active
 * owner was deleted:
 *
 *  - `disableOrganizationLeftWithoutOwner`
 *    (src/modules/organizations/lifecycle.ts): the status, the fixed reason,
 *    who is recorded as having changed it (`user` for the person's own
 *    request, `system` otherwise) and the audit event `organization.disabled`
 *    with the membership that left, in the caller's transaction; nothing
 *    when the statement's own guard changes nothing; the cache is not
 *    touched here (the caller drops it after its commit);
 *  - the two statements (src/modules/organizations/repository.ts): the one
 *    that disables repeats the rule (no partner, active or suspended), so a
 *    partner's organization is never disabled whatever the caller decided;
 *    the one that locks takes the rows in the order of their ids, with a lock
 *    that does not hold back a row that points at the organization.
 *
 * The repository is mocked for the first part; for the second the database
 * handle is a recorder.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as OrganizationsRepository from "@/modules/organizations/repository.js";

const m = vi.hoisted(() => ({
  disableOrganizationWithoutOwner: vi.fn(),
  invalidateOrganizationCache: vi.fn(),
  writeAuditEvent: vi.fn(),
  writeOrganizationAudit: vi.fn(),
}));

vi.mock("@/db/client.js", () => ({ getDb: () => ({ transaction: vi.fn() }) }));
vi.mock("@/modules/organizations/audit.js", () => ({
  writeOrganizationAudit: m.writeOrganizationAudit,
}));
vi.mock("@/shared/audit-trail.js", () => ({ writeAuditEvent: m.writeAuditEvent }));
vi.mock("@/modules/team/repository.js", () => ({
  lockLoginPerson: vi.fn(),
  findOrCreateMembership: vi.fn(),
  listMemberships: vi.fn(),
}));
vi.mock("@/modules/team/members.repository.js", () => ({ listLoginMemberships: vi.fn() }));
vi.mock("@/modules/team/invitations.js", () => ({
  recordInvitation: vi.fn(),
  deliverInvitation: vi.fn(),
}));
vi.mock("@/lib/cache.js", () => ({ cacheAside: vi.fn(), cacheInvalidate: vi.fn() }));
vi.mock("@/modules/organizations/repository.js", async (original) => ({
  ...(await original<typeof OrganizationsRepository>()),
  disableOrganizationWithoutOwner: m.disableOrganizationWithoutOwner,
  invalidateOrganizationCache: m.invalidateOrganizationCache,
}));

import { disableOrganizationLeftWithoutOwner } from "@/modules/organizations/lifecycle.js";
import type { OrganizationDbOrTx } from "@/modules/organizations/repository.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const OTHER_ORG = "00000000-0000-7000-8000-0000000000c2";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000b1";

beforeEach(() => {
  for (const mock of Object.values(m)) mock.mockReset();
});

describe("disableOrganizationLeftWithoutOwner", () => {
  it.each([
    ["the person's own request", { kind: "user", userId: MEMBERSHIP }, "user"],
    ["the identity provider's event", { kind: "system" }, "system"],
    ["the command line", { kind: "cli" }, "system"],
  ] as const)(
    "by %s: disabled, with the event by that author",
    async (_name, author, changedBy) => {
      m.disableOrganizationWithoutOwner.mockResolvedValue({ previous_status: "suspended" });

      const disabled = await disableOrganizationLeftWithoutOwner("tx" as never, {
        organizationId: ORG,
        membershipId: MEMBERSHIP,
        author,
      });

      expect(disabled).toBe(true);
      expect(m.disableOrganizationWithoutOwner).toHaveBeenCalledExactlyOnceWith("tx", {
        id: ORG,
        changedBy,
      });
      expect(m.writeAuditEvent).toHaveBeenCalledExactlyOnceWith(
        "tx",
        {
          organizationId: ORG,
          entityType: "organization",
          entityId: ORG,
          action: "organization.disabled",
          reason: "owner_account_deleted",
          before: { status: "suspended" },
          after: { status: "disabled", membership_id: MEMBERSHIP },
        },
        author,
      );
      // The transaction is the caller's: so is dropping the cache, after it.
      expect(m.invalidateOrganizationCache).not.toHaveBeenCalled();
      // Not through the door of a status change, whose rule this does not ask.
      expect(m.writeOrganizationAudit).not.toHaveBeenCalled();
    },
  );

  it("an organization the statement leaves as it is: nothing recorded", async () => {
    m.disableOrganizationWithoutOwner.mockResolvedValue(null);
    expect(
      await disableOrganizationLeftWithoutOwner("tx" as never, {
        organizationId: ORG,
        membershipId: MEMBERSHIP,
        author: { kind: "system" },
      }),
    ).toBe(false);
    expect(m.writeAuditEvent).not.toHaveBeenCalled();
  });
});

describe("the statements", () => {
  const execute = vi.fn();
  const handle = { execute } as unknown as OrganizationDbOrTx;

  function sent(call = 0): { sql: string; params: unknown[] } {
    const query = new PgDialect().sqlToQuery(execute.mock.calls[call]![0] as SQL);
    return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
  }

  /** The repository itself, not the mock the lifecycle is given above. */
  function actualRepository(): Promise<typeof OrganizationsRepository> {
    return vi.importActual<typeof OrganizationsRepository>("@/modules/organizations/repository.js");
  }

  beforeEach(() => {
    execute.mockReset();
    execute.mockResolvedValue({ rows: [] });
  });

  it("disabling repeats the rule: no partner, active or suspended, and says what it was", async () => {
    const repository = await actualRepository();
    execute.mockResolvedValue({ rows: [{ previous_status: "active" }] });

    expect(
      await repository.disableOrganizationWithoutOwner(handle, { id: ORG, changedBy: "user" }),
    ).toEqual({ previous_status: "active" });

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /WHERE id = \$1 AND partner_id IS NULL AND status IN \('active', ?'suspended'\) FOR NO KEY UPDATE/,
    );
    expect(sql).toMatch(/UPDATE organizations o SET status = 'disabled'/);
    expect(sql).toMatch(/status_changed_by = \$2/);
    expect(sql).toContain("status_changed_at = now()");
    expect(sql).toMatch(/status_reason = \$3/);
    expect(sql).not.toMatch(/DELETE/);
    expect(params).toEqual([ORG, "user", "owner_account_deleted"]);
  });

  it("disabling an organization the rule leaves out changes nothing", async () => {
    const repository = await actualRepository();
    expect(
      await repository.disableOrganizationWithoutOwner(handle, { id: ORG, changedBy: "system" }),
    ).toBeNull();
  });

  it("the rows are locked in the order of their ids, without holding back what points at them", async () => {
    const repository = await actualRepository();

    await repository.lockOrganizationRows(handle, [OTHER_ORG, ORG, ORG]);

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /^SELECT id FROM organizations WHERE id IN \(\$1, \$2\) ORDER BY id FOR NO KEY UPDATE$/,
    );
    expect(params).toEqual([ORG, OTHER_ORG]);
  });

  it("no organization to lock asks nothing", async () => {
    const repository = await actualRepository();
    await repository.lockOrganizationRows(handle, []);
    expect(execute).not.toHaveBeenCalled();
  });
});
