/**
 * Ops script — manages integration partners: create and rename a partner, set
 * how many organizations it may create, issue and revoke its keys, register
 * its origins, link organizations to it, disable and enable it, and show it.
 *
 *   pnpm partners create --name <name> [--reason <text>]
 *   pnpm partners issue-key --partner <partner> [--label <text>] [--out <file>]
 *   pnpm partners show --partner <partner>
 *   (the full list: `pnpm partners` with no arguments)
 *
 * Every change is recorded in the partner's history with the command line as
 * its author, and the reason given with `--reason` (`command line` without
 * it).
 *
 * `issue-key` shows the key once. With `--out` the key goes to a new file
 * (owner-only permission; an existing file is refused) and is not shown. No
 * other command shows a key or a hash.
 *
 * Exit codes: 0 success; 1 failure (not found, conflict, invalid value,
 * database); 2 usage error. A usage error opens no database connection.
 */

import "dotenv/config";

import { closeSync, openSync, unlinkSync, writeSync } from "node:fs";

import { closeDb } from "@/db/client.js";
import { parsePartnersCommand, type PartnersCommand } from "@/modules/partners/cli.js";
import {
  addOrigin,
  createPartner,
  describePartner,
  issueCredential,
  linkOrganization,
  listPartnerChanges,
  type PartnerChangeAuthor,
  type PartnerChangeView,
  type PartnerDescription,
  removeOrigin,
  renamePartner,
  revokeCredential,
  setPartnerLimit,
  setPartnerStatus,
  unlinkOrganization,
} from "@/modules/partners/service.js";
import { isAppError } from "@/shared/errors.js";

const TAG = "[partners]";
const CLI: PartnerChangeAuthor = { kind: "cli" };
// How many history lines `show` prints.
const SHOW_CHANGES = 10;

function when(at: Date | null): string {
  return at ? at.toISOString() : "-";
}

function printDescription(
  d: PartnerDescription,
  changes: { data: PartnerChangeView[]; total: number },
): void {
  const p = d.partner;
  console.log(`partner ${p.public_id}`);
  console.log(`  id: ${p.id}`);
  console.log(`  name: ${p.name}`);
  console.log(`  status: ${p.status}`);
  console.log(`  organizations: ${d.organization_count} of at most ${p.max_organizations}`);
  console.log(`  created: ${when(p.created_at)}`);
  console.log(`origins (${d.origins.length}):`);
  for (const o of d.origins) console.log(`  ${o.origin}  added ${when(o.created_at)}`);
  console.log(`organizations (${d.organizations.length}):`);
  for (const o of d.organizations) console.log(`  ${o.id}  ${o.name}`);
  console.log(`keys (${d.credentials.length}):`);
  for (const c of d.credentials) {
    const state = c.revoked_at ? `revoked ${when(c.revoked_at)}` : "active";
    console.log(
      `  prefix ${c.prefix}  label ${c.label ?? "-"}  created ${when(c.created_at)}` +
        `  last used ${c.last_used_at ? when(c.last_used_at) : "never"}  ${state}`,
    );
  }
  // The history holds no key, only a key's prefix and label; this prints
  // the action, when and why.
  console.log(`history (latest ${changes.data.length} of ${changes.total}):`);
  for (const c of changes.data) {
    const who = c.actor_type === "staff" ? `staff ${c.actor_staff_id ?? "-"}` : "command line";
    console.log(`  ${when(c.created_at)}  ${c.action}  by ${who}  reason ${c.reason ?? "-"}`);
  }
}

/** Issues a key into a new file, so the key never reaches the screen. */
async function issueKeyToFile(
  partner: string,
  label: string | undefined,
  out: string,
  reason: string,
) {
  let fd: number;
  try {
    // `wx`: create, and fail if the file exists. Mode 600: owner only.
    fd = openSync(out, "wx", 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    console.error(
      code === "EEXIST"
        ? `${TAG} ${out} already exists; a key file is never overwritten`
        : `${TAG} cannot create ${out} (${code})`,
    );
    return 1;
  }

  let issued: Awaited<ReturnType<typeof issueCredential>>;
  try {
    issued = await issueCredential(partner, label, CLI, reason);
  } catch (err) {
    closeSync(fd);
    unlinkSync(out);
    throw err;
  }

  try {
    writeSync(fd, `${issued.key}\n`);
    closeSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "error";
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    unlinkSync(out);
    await revokeCredential(issued.prefix, CLI, "the key could not be written to its file");
    console.error(
      `${TAG} cannot write the key to ${out} (${code}); key ${issued.prefix} was revoked`,
    );
    return 1;
  }
  console.log(`${TAG} key issued: prefix ${issued.prefix}, written to ${out}`);
  return 0;
}

async function run(command: PartnersCommand): Promise<number> {
  switch (command.kind) {
    case "create": {
      const p = await createPartner(command.name, CLI, command.reason);
      console.log(`${TAG} partner created: ${p.public_id} (id ${p.id}), status ${p.status}`);
      return 0;
    }
    case "rename": {
      const p = await renamePartner(command.partner, command.name, CLI, command.reason);
      console.log(`${TAG} partner ${p.public_id} is named ${p.name}`);
      return 0;
    }
    case "set-limit": {
      const p = await setPartnerLimit(command.partner, command.max, CLI, command.reason);
      console.log(`${TAG} partner ${p.public_id} may create ${p.max_organizations} organizations`);
      return 0;
    }
    case "issue-key": {
      if (command.out !== undefined) {
        return issueKeyToFile(command.partner, command.label, command.out, command.reason);
      }
      const issued = await issueCredential(command.partner, command.label, CLI, command.reason);
      console.log(`${TAG} key issued: prefix ${issued.prefix}`);
      console.log(issued.key);
      console.log(`${TAG} this key will not be shown again: store it now`);
      return 0;
    }
    case "revoke-key": {
      const c = await revokeCredential(command.prefix, CLI, command.reason);
      console.log(`${TAG} key ${c.prefix} revoked at ${when(c.revoked_at)}`);
      return 0;
    }
    case "add-origin": {
      const o = await addOrigin(command.partner, command.origin, CLI, command.reason);
      console.log(`${TAG} origin added: ${o.origin}`);
      return 0;
    }
    case "remove-origin": {
      await removeOrigin(command.partner, command.origin, CLI, command.reason);
      console.log(`${TAG} origin removed`);
      return 0;
    }
    case "link-org": {
      const link = await linkOrganization(command.partner, command.organizationId, CLI, {
        externalId: command.externalId,
        reason: command.reason,
      });
      console.log(
        `${TAG} organization ${link.organization_id} linked to ${link.partner_id}` +
          `, external id ${link.external_id ?? "-"}`,
      );
      return 0;
    }
    case "unlink-org": {
      const link = await unlinkOrganization(command.organizationId, CLI, command.reason);
      console.log(`${TAG} organization ${link.organization_id} has no partner`);
      return 0;
    }
    case "disable":
    case "enable": {
      const p = await setPartnerStatus(
        command.partner,
        command.kind === "disable" ? "disabled" : "active",
        CLI,
        command.reason,
      );
      console.log(`${TAG} partner ${p.public_id} is ${p.status}`);
      return 0;
    }
    case "show": {
      const description = await describePartner(command.partner);
      const changes = await listPartnerChanges(description.partner.id, 1, SHOW_CHANGES);
      printDescription(description, changes);
      return 0;
    }
  }
}

async function main(): Promise<number> {
  const parsed = parsePartnersCommand(process.argv.slice(2));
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

main()
  .then(async (code) => {
    await closeDb();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(`${TAG} failed:`, err instanceof Error ? err.message : err);
    await closeDb().catch(() => {});
    process.exit(1);
  });
