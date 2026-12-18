/**
 * Ops script — creates organizations and changes their status, the command
 * line's way into the organization's lifecycle
 * (`src/modules/organizations/lifecycle.ts`), and shows one.
 *
 *   pnpm organizations create --name <name> --niche <niche> --timezone <tz> \
 *       --currency <code> --locale <tag> [--partner <partner> [--external-id <id>]] \
 *       [--owner-name <name> --owner-email <e-mail>]
 *   pnpm organizations suspend --org <organization uuid> [--reason <text>]
 *   pnpm organizations show --org <organization uuid>
 *   (the full list: `pnpm organizations` with no arguments)
 *
 * Every change is written with the command line as its author, and the
 * reason given with `--reason` (`command line` without it), in the
 * organization's audit trail. With an owner, that person is invited as the
 * organization's owner once it is created (`pnpm team show --org <uuid>` shows
 * the invitation's status); a repeated creation invites nobody.
 *
 * Exit codes: 0 success; 1 failure (not found, conflict, invalid value,
 * database); 2 usage error. A usage error opens no database connection.
 */

import "dotenv/config";

import { closeDb, getDb } from "@/db/client.js";
import { closeRedis } from "@/lib/redis.js";
import {
  parseOrganizationsCommand,
  type OrganizationsCommand,
} from "@/modules/organizations/cli.js";
import {
  changeOrganizationStatus,
  createOrganization,
  type OrganizationAuthor,
  type OrganizationStatusTarget,
} from "@/modules/organizations/lifecycle.js";
import { readOrganization, type OrganizationRow } from "@/modules/organizations/repository.js";
import { getPartner } from "@/modules/partners/service.js";
import { errors, isAppError } from "@/shared/errors.js";

const TAG = "[organizations]";
const CLI: OrganizationAuthor = { kind: "cli" };

const TARGETS: Record<"suspend" | "disable" | "reactivate", OrganizationStatusTarget> = {
  suspend: "suspended",
  disable: "disabled",
  reactivate: "active",
};

function when(at: Date | null): string {
  return at ? at.toISOString() : "-";
}

async function printOrganization(org: OrganizationRow): Promise<void> {
  console.log(`organization ${org.id}`);
  console.log(`  name: ${org.name}`);
  console.log(`  business name: ${org.business_name}`);
  console.log(`  legal name: ${org.legal_name ?? "-"}`);
  console.log(`  niche: ${org.niche}`);
  console.log(`  timezone: ${org.timezone}`);
  console.log(`  currency: ${org.currency}`);
  console.log(`  locale: ${org.locale}`);
  console.log(`  ai mode: ${org.ai_mode}`);
  console.log(`  onboarding stage: ${org.onboarding_stage}`);
  console.log(`  status: ${org.status}`);
  console.log(
    `    changed by ${org.status_changed_by ?? "-"} at ${when(org.status_changed_at)}` +
      `, reason ${org.status_reason ?? "-"}`,
  );
  if (org.partner_id === null) {
    console.log("  partner: none");
  } else {
    const partner = await getPartner(org.partner_id);
    console.log(`  partner: ${partner.public_id} (${partner.name})`);
    console.log(`  external id: ${org.external_id ?? "-"}`);
  }
}

async function run(command: OrganizationsCommand): Promise<number> {
  switch (command.kind) {
    case "create": {
      const partnerId =
        command.partner === undefined ? undefined : (await getPartner(command.partner)).id;
      const { organization, created } = await createOrganization(
        {
          name: command.name,
          niche: command.niche,
          timezone: command.timezone,
          currency: command.currency,
          locale: command.locale,
          ...(command.businessName !== undefined ? { businessName: command.businessName } : {}),
          ...(command.legalName !== undefined ? { legalName: command.legalName } : {}),
          ...(partnerId !== undefined ? { partnerId } : {}),
          ...(command.externalId !== undefined ? { externalId: command.externalId } : {}),
          ...(command.owner !== undefined ? { owner: command.owner } : {}),
        },
        CLI,
        command.reason,
      );
      console.log(
        created
          ? `${TAG} organization created: ${organization.id}`
          : `${TAG} organization already existed: ${organization.id}`,
      );
      return 0;
    }
    case "suspend":
    case "disable":
    case "reactivate": {
      const org = await changeOrganizationStatus(
        command.organizationId,
        TARGETS[command.kind],
        command.reason,
        CLI,
      );
      console.log(`${TAG} organization ${org.id} is ${org.status}`);
      return 0;
    }
    case "show": {
      const org = await readOrganization(getDb(), command.organizationId);
      if (!org) throw errors.notFound("organization", command.organizationId);
      await printOrganization(org);
      return 0;
    }
  }
}

async function main(): Promise<number> {
  const parsed = parseOrganizationsCommand(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.usage);
    return 2;
  }
  try {
    return await run(parsed.command);
  } catch (err) {
    if (isAppError(err)) {
      console.error(`${TAG} ${err.code}: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

async function close(): Promise<void> {
  await closeDb().catch(() => {});
  await closeRedis().catch(() => {});
}

main()
  .then(async (code) => {
    await close();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(`${TAG} failed:`, err instanceof Error ? err.message : err);
    await close();
    process.exit(1);
  });
