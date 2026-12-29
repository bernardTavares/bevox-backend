/**
 * The team command line (`pnpm team`): invite a person to an organization,
 * resend or cancel an invitation, show an organization's team, and delete a
 * person's account. This file parses the arguments and runs the parsed
 * command against the functions it is given (`TeamCliDeps`); it opens no
 * database itself, so it is tested on its own. `scripts/team.ts` gives it the
 * services.
 *
 * The command line is the author `system` (the audit trail records it as the
 * command line). `show` and `delete-account` print a person's e-mail masked
 * (`a***@example.com`), the only places the team shows an e-mail; nothing
 * else printed carries a name or an e-mail, and an e-mail given as an
 * argument is never printed back.
 *
 * `delete-account` is the deletion of a person's account with the operator
 * as its origin (`account-deletion.ts`): the same core as the person's own
 * request, without a confirmation. It cannot be undone, and it disables an
 * organization of the platform whose only active owner the person was. It
 * serves the request for deletion that comes outside the product, and the
 * login deleted at the identity provider whose event never came.
 *
 * Exit codes: 0 success (an invitation Clerk did not take, or that was not
 * sent because Clerk is not configured, is still a success: the membership
 * is invited and `resend` tries again); 1 failure (not found, a state that
 * does not allow it, invalid value); 2 usage error.
 */

import { CLI_DEFAULT_REASON, readCommandFlags } from "@/modules/partners/cli.js";
import type { AccountDeletionResult } from "@/modules/team/account-deletion.js";
import type { TeamListRow } from "@/modules/team/invitations.repository.js";
import type { CancelResult, InvitationResult } from "@/modules/team/invitations.js";
import { isAppError } from "@/shared/errors.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The platform profile a person is invited with when `--profile` is not given. */
export const TEAM_CLI_DEFAULT_PROFILE = "professional";

const PROFILE_KEYS = ["owner", "admin", "reception", "professional"];

export type TeamCommand =
  | {
      kind: "invite";
      organizationId: string;
      email: string;
      name: string;
      profile: string;
      businessFunction: string | undefined;
      reason: string;
    }
  | { kind: "resend"; membershipId: string }
  | { kind: "cancel"; membershipId: string }
  | { kind: "show"; organizationId: string }
  | { kind: "delete-account"; target: AccountDeletionCliTarget };

/** The person whose account the command line deletes: by its id, or by its exact e-mail. */
export type AccountDeletionCliTarget = { personId: string } | { email: string };

export type ParsedTeamCommand = { ok: true; command: TeamCommand } | { ok: false; usage: string };

export const TEAM_USAGE = [
  "Usage:",
  "  pnpm team invite --org <organization uuid> --email <e-mail> --name <name>",
  "      [--profile owner|admin|reception|professional|<profile uuid>] [--function <text>]",
  "      [--reason <text>]",
  "  pnpm team resend --membership <membership uuid>",
  "  pnpm team cancel --membership <membership uuid>",
  "  pnpm team show --org <organization uuid>",
  "  pnpm team delete-account --person <person uuid> | --email <e-mail>",
  "",
  `--profile is a platform profile or a profile of the organization; default ${TEAM_CLI_DEFAULT_PROFILE}.`,
  "--function is what the person does in the organization (1 to 80 characters).",
  "invite for a person already invited there sends the invitation again; for one",
  "already active or disabled there it is refused.",
  "Without CLERK_SECRET_KEY the invitation is recorded as not sent; resend sends it later.",
  "show prints each membership with its status, role, profile and latest invitation;",
  "e-mails are masked.",
  "delete-account deletes the person's account, with exactly one of --person and --email:",
  "its invitations are cancelled, its memberships end, its name, e-mail and phone are",
  "erased, and an organization of the platform whose only active owner it was is",
  "disabled (a partner's organization never is). It cannot be undone, and nothing is",
  "asked before. The login at the identity provider is deleted afterwards, by the server.",
  `Every change is recorded in the organization's audit trail; without --reason the reason is "${CLI_DEFAULT_REASON}".`,
  "Exit codes: 0 success, 1 failure, 2 usage error.",
].join("\n");

type Flag = "org" | "email" | "name" | "profile" | "function" | "reason" | "membership" | "person";

const SUBCOMMANDS: Record<TeamCommand["kind"], { required: Flag[]; optional: Flag[] }> = {
  invite: { required: ["org", "email", "name"], optional: ["profile", "function", "reason"] },
  resend: { required: ["membership"], optional: [] },
  cancel: { required: ["membership"], optional: [] },
  show: { required: ["org"], optional: [] },
  // Exactly one of the two, checked below.
  "delete-account": { required: [], optional: ["person", "email"] },
};

function isSubcommand(value: string): value is TeamCommand["kind"] {
  return Object.prototype.hasOwnProperty.call(SUBCOMMANDS, value);
}

function fail(message: string): ParsedTeamCommand {
  return { ok: false, usage: `${message}\n\n${TEAM_USAGE}` };
}

/** Parses `argv` (without the node and script paths) into a command or a usage error. */
export function parseTeamCommand(argv: string[]): ParsedTeamCommand {
  // `pnpm team -- <subcommand> ...` passes the separator through.
  const [sub, ...rest] = argv[0] === "--" ? argv.slice(1) : argv;
  if (sub === undefined || sub.startsWith("-")) return fail("a subcommand is required");
  if (!isSubcommand(sub)) return fail(`unknown subcommand: ${sub}`);

  const read = readCommandFlags<Flag>(sub, rest, SUBCOMMANDS[sub]);
  if (!read.ok) return fail(read.message);
  const values = read.values;

  if (values.org !== undefined && !UUID.test(values.org)) {
    return fail(`${sub}: --org must be an organization UUID`);
  }
  if (values.membership !== undefined && !UUID.test(values.membership)) {
    return fail(`${sub}: --membership must be a membership UUID`);
  }
  if (values.person !== undefined && !UUID.test(values.person)) {
    return fail(`${sub}: --person must be a person UUID`);
  }
  if (
    values.profile !== undefined &&
    !PROFILE_KEYS.includes(values.profile) &&
    !UUID.test(values.profile)
  ) {
    return fail(
      `${sub}: --profile must be owner, admin, reception, professional or a profile UUID`,
    );
  }
  // The e-mail is never echoed back, even in a usage error.
  if (values.email !== undefined && !/^[^\s@]+@[^\s@]+$/.test(values.email.trim())) {
    return fail(`${sub}: --email must be an e-mail address`);
  }

  switch (sub) {
    case "invite":
      return {
        ok: true,
        command: {
          kind: sub,
          organizationId: values.org as string,
          email: (values.email as string).trim(),
          name: values.name as string,
          profile: values.profile ?? TEAM_CLI_DEFAULT_PROFILE,
          businessFunction: values.function,
          reason: values.reason ?? CLI_DEFAULT_REASON,
        },
      };
    case "resend":
    case "cancel":
      return { ok: true, command: { kind: sub, membershipId: values.membership as string } };
    case "show":
      return { ok: true, command: { kind: sub, organizationId: values.org as string } };
    case "delete-account": {
      if ((values.person === undefined) === (values.email === undefined)) {
        return fail(`${sub}: exactly one of --person and --email is required`);
      }
      const target: AccountDeletionCliTarget =
        values.person !== undefined
          ? { personId: values.person }
          : { email: (values.email as string).trim() };
      return { ok: true, command: { kind: sub, target } };
    }
  }
}

/**
 * An e-mail masked for the screen: the first character of the local part,
 * `***`, and the domain (`a***@example.com`). Anything that is not an
 * address is `***`; no e-mail is `-`.
 */
export function maskEmail(email: string | null): string {
  if (email === null) return "-";
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** What `delete-account` did, and the e-mail the person had before it (shown masked). */
export interface AccountDeletionCliResult {
  /** The person's e-mail as it was before the deletion; null when it had none. */
  email: string | null;
  result: AccountDeletionResult;
}

/** What the command line runs: the team services, with the command line as author. */
export interface TeamCliDeps {
  invite(command: Extract<TeamCommand, { kind: "invite" }>): Promise<InvitationResult>;
  resend(membershipId: string): Promise<InvitationResult>;
  cancel(membershipId: string): Promise<CancelResult>;
  show(organizationId: string): Promise<TeamListRow[]>;
  /** Deletes the account of the person named; no such person is a `NOT_FOUND`. */
  deleteAccount(target: AccountDeletionCliTarget): Promise<AccountDeletionCliResult>;
}

export interface TeamCliOutput {
  out(line: string): void;
  err(line: string): void;
}

const TAG = "[team]";

function invitationLine(result: InvitationResult): string {
  const what = result.resent ? "invitation resent" : "invited";
  const status =
    result.status === "failed" ? `failed (${result.errorCode ?? "unknown"})` : result.status;
  return `${TAG} membership ${result.membershipId} ${what}; invitation ${result.invitationId}: ${status}`;
}

/** Where the login of a deleted account stands at the identity provider, in words. */
function providerLine(state: AccountDeletionResult["state"]): string {
  return `login at the identity provider: ${state === "deleted" ? "gone" : "still to be deleted"}`;
}

/** Prints what a deletion did: ids, counts and the masked e-mail, never a name. */
function printDeletion(deleted: AccountDeletionCliResult, io: TeamCliOutput): number {
  const { result } = deleted;
  if (result.outcome === "no_person" || result.personId === null) {
    io.err(`${TAG} NOT_FOUND: Person not found`);
    return 1;
  }
  if (result.outcome === "already_deleted") {
    io.out(
      `${TAG} person ${result.personId}: the account was already deleted; ${providerLine(result.state)}`,
    );
    return 0;
  }
  io.out(
    `${TAG} person ${result.personId} (${maskEmail(deleted.email)}): account deleted; ${providerLine(result.state)}`,
  );
  io.out(
    `${TAG}   memberships ended: ${result.membershipsEnded}; invitations cancelled: ${result.invitationsCancelled}; invitations kept: ${result.invitationsKept}`,
  );
  for (const organizationId of result.organizationsDisabled) {
    io.out(
      `${TAG}   organization ${organizationId} disabled: its only owner's account was deleted`,
    );
  }
  return 0;
}

async function run(command: TeamCommand, deps: TeamCliDeps, io: TeamCliOutput): Promise<number> {
  switch (command.kind) {
    case "invite": {
      io.out(invitationLine(await deps.invite(command)));
      return 0;
    }
    case "resend": {
      io.out(invitationLine(await deps.resend(command.membershipId)));
      return 0;
    }
    case "cancel": {
      const result = await deps.cancel(command.membershipId);
      io.out(
        `${TAG} membership ${result.membershipId} cancelled; revoked at Clerk: ${result.revoked}`,
      );
      for (const f of result.failed) {
        io.out(`${TAG}   invitation ${f.invitationId} not revoked at Clerk (${f.code})`);
      }
      return 0;
    }
    case "show": {
      const rows = await deps.show(command.organizationId);
      io.out(`organization ${command.organizationId}: ${rows.length} memberships`);
      for (const r of rows) {
        io.out(
          `  ${r.membership_id}  ${r.status}  ${r.role}  profile ${r.profile_key ?? r.profile_name}` +
            `  invitation ${r.invitation_status ?? "-"}  ${maskEmail(r.email)}`,
        );
      }
      return 0;
    }
    case "delete-account":
      return printDeletion(await deps.deleteAccount(command.target), io);
  }
}

/**
 * Parses and runs the command line; returns the exit code. A usage error runs
 * nothing (2). A refusal of the service prints its code and message (1); any
 * other error prints only its kind, never its text (1).
 */
export async function runTeamCli(
  argv: string[],
  deps: () => TeamCliDeps,
  io: TeamCliOutput,
): Promise<number> {
  const parsed = parseTeamCommand(argv);
  if (!parsed.ok) {
    io.err(parsed.usage);
    return 2;
  }
  try {
    return await run(parsed.command, deps(), io);
  } catch (err) {
    if (isAppError(err)) {
      io.err(`${TAG} ${err.code}: ${err.message}`);
      return 1;
    }
    const kind = err instanceof Error ? err.name : "error";
    io.err(`${TAG} failed: ${kind}`);
    return 1;
  }
}
