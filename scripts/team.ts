/**
 * Ops script — invites people to an organization's team through Clerk,
 * resends and cancels invitations, and shows an organization's team
 * (`src/modules/team/invitations.ts`).
 *
 *   pnpm team invite --org <organization uuid> --email <e-mail> --name <name> \
 *       [--profile owner|admin|reception|professional|<profile uuid>] [--function <text>]
 *   pnpm team resend --membership <membership uuid>
 *   pnpm team cancel --membership <membership uuid>
 *   pnpm team show --org <organization uuid>
 *   (the full list: `pnpm team` with no arguments)
 *
 * The command line is the author `system`; every change is in the
 * organization's audit trail. `show` masks e-mails. Without CLERK_SECRET_KEY
 * an invitation is recorded as not sent.
 *
 * Exit codes: 0 success; 1 failure (not found, a state that does not allow
 * it, invalid value, database); 2 usage error. A usage error opens no
 * database connection.
 */

import "dotenv/config";

import { closeDb, getDb } from "@/db/client.js";
import { closeRedis } from "@/lib/redis.js";
import { runTeamCli, type TeamCliDeps } from "@/modules/team/cli.js";
import {
  listTeamWithInvitations,
  organizationExists,
  organizationOfMembership,
} from "@/modules/team/invitations.repository.js";
import { cancel, invite, type InviteAuthor, resend } from "@/modules/team/invitations.js";
import { errors } from "@/shared/errors.js";

const CLI: InviteAuthor = { kind: "cli" };

async function organizationOf(membershipId: string): Promise<string> {
  const organizationId = await organizationOfMembership(membershipId);
  if (organizationId === null) throw errors.notFound("Membership", membershipId);
  return organizationId;
}

function deps(): TeamCliDeps {
  return {
    invite: (command) =>
      invite(
        command.organizationId,
        CLI,
        {
          name: command.name,
          email: command.email,
          profileKeyOrId: command.profile,
          ...(command.businessFunction !== undefined
            ? { businessFunction: command.businessFunction }
            : {}),
        },
        undefined,
        command.reason,
      ),
    resend: async (membershipId) => resend(await organizationOf(membershipId), membershipId, CLI),
    cancel: async (membershipId) => cancel(await organizationOf(membershipId), membershipId, CLI),
    show: async (organizationId) => {
      if (!(await organizationExists(getDb(), organizationId))) {
        throw errors.notFound("Organization", organizationId);
      }
      return listTeamWithInvitations(organizationId);
    },
  };
}

async function close(): Promise<void> {
  await closeDb().catch(() => {});
  await closeRedis().catch(() => {});
}

runTeamCli(process.argv.slice(2), deps, {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
})
  .then(async (code) => {
    await close();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(`[team] failed: ${err instanceof Error ? err.name : "error"}`);
    await close();
    process.exit(1);
  });
