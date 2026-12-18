/**
 * Unit — the activation statements of the invitations repository
 * (src/modules/team/invitations.repository.ts): what each one sends to the
 * database, as text and parameters. The database handle is a recorder; the
 * statements run against a real Postgres in
 * test/integration/team-invitations.test.ts and team-partner-door.test.ts.
 *
 * What matters here:
 *  - a login's acceptance stays as it was: changed by `system` at the
 *    database's clock, the latest `sent` invitation accepted;
 *  - a partner's presentation is changed by the partner at the time given,
 *    and accepts every open invitation (`sent`, `not_sent`, `failed`), only
 *    for an `invited` membership of the organization given.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  acceptInvitedMembership,
  acceptInvitedMembershipByPartner,
} from "@/modules/team/invitations.repository.js";
import type { TeamDbOrTx } from "@/modules/team/repository.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f5000";
const MEMBERSHIP = "01890a5d-ac96-774b-bcce-b302099f5001";
const PARTNER = "01890a5d-ac96-774b-bcce-b302099f5002";
const INVITATION = "01890a5d-ac96-774b-bcce-b302099f5003";
const NOW = new Date("2026-03-01T12:00:00.000Z");

const execute = vi.fn();
const db = {
  execute,
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
};
const handle = db as unknown as TeamDbOrTx;

/** The statement sent, as one line of text and its parameters. */
function sent(call = 0): { sql: string; params: unknown[] } {
  const statement = execute.mock.calls[call]![0] as SQL;
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({
    rows: [{ membership_id: MEMBERSHIP, organization_id: ORG, invitation_id: INVITATION }],
  });
});

describe("acceptInvitedMembershipByPartner", () => {
  it("activates by the partner at the time given and accepts every open invitation", async () => {
    const activated = await acceptInvitedMembershipByPartner(handle, {
      organizationId: ORG,
      membershipId: MEMBERSHIP,
      partnerId: PARTNER,
      at: NOW,
    });

    expect(activated).toEqual({
      membership_id: MEMBERSHIP,
      organization_id: ORG,
      invitation_id: INVITATION,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = sent();
    expect(sql).toContain("WHERE m.status = 'invited' AND m.id = $");
    expect(sql).toContain("AND m.organization_id = $");
    expect(sql).toContain("WHERE mi.status IN ('sent','not_sent','failed')");
    expect(sql).toContain("SET status = 'accepted'");
    expect(sql).not.toContain("now()");
    expect(params).toEqual(
      expect.arrayContaining(["partner", PARTNER, MEMBERSHIP, ORG, NOW.toISOString()]),
    );
  });

  it("null when nothing was invited", async () => {
    execute.mockResolvedValue({ rows: [] });
    await expect(
      acceptInvitedMembershipByPartner(handle, {
        organizationId: ORG,
        membershipId: MEMBERSHIP,
        partnerId: PARTNER,
        at: NOW,
      }),
    ).resolves.toBeNull();
  });
});

describe("acceptInvitedMembership (a login), unchanged", () => {
  it("activates by system at the database's clock and accepts the latest sent invitation", async () => {
    const activated = await acceptInvitedMembership(
      { organizationId: ORG, membershipId: MEMBERSHIP },
      undefined,
      db as never,
    );

    expect(activated).toEqual({
      membership_id: MEMBERSHIP,
      organization_id: ORG,
      invitation_id: INVITATION,
    });
    const { sql, params } = sent();
    expect(sql).toContain("status_changed_at = now()");
    expect(sql).toContain("SELECT DISTINCT ON (mi.membership_id) mi.id");
    expect(sql).toContain("WHERE mi.status = 'sent'");
    expect(params).toEqual(expect.arrayContaining(["system", null]));
    expect(params).not.toContain(PARTNER);
  });
});
