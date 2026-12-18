/**
 * The team command line (`pnpm team`): invite a person to an organization,
 * resend or cancel an invitation, and show an organization's team. This file
 * parses the arguments and runs the parsed command against the functions it
 * is given (`TeamCliDeps`); it opens no database itself, so it is tested on
 * its own. `scripts/team.ts` gives it the services.
 *
 * The command line is the author `system` (the audit trail records it as the
 * command line). `show` prints each person's e-mail masked
 * (`a***@example.com`), the one place the team shows an e-mail; nothing else
 * printed carries a name or an e-mail.
 *
 * Exit codes: 0 success (an invitation Clerk did not take, or that was not
 * sent because Clerk is not configured, is still a success: the membership
 * is invited and `resend` tries again); 1 failure (not found, a state that
 * does not allow it, invalid value); 2 usage error.
 */

import { CLI_DEFAULT_REASON, readCommandFlags } from "@/modules/partners/cli.js";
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
  | { kind: "show"; organizationId: string };

export type ParsedTeamCommand = { ok: true; command: TeamCommand } | { ok: false; usage: string };

export const TEAM_USAGE = [
  "Usage:",
  "  pnpm team invite --org <organization uuid> --email <e-mail> --name <name>",
  "      [--profile owner|admin|reception|professional|<profile uuid>] [--function <text>]",
  "      [--reason <text>]",
  "  pnpm team resend --membership <membership uuid>",
  "  pnpm team cancel --membership <membership uuid>",
  "  pnpm team show --org <organization uuid>",
  "",
  `--profile is a platform profile or a profile of the organization; default ${TEAM_CLI_DEFAULT_PROFILE}.`,
  "--function is what the person does in the organization (1 to 80 characters).",
  "invite for a person already invited there sends the invitation again; for one",
  "already active or disabled there it is refused.",
  "Without CLERK_SECRET_KEY the invitation is recorded as not sent; resend sends it later.",
  "show prints each membership with its status, role, profile and latest invitation;",
  "e-mails are masked.",
  `Every change is recorded in the organization's audit trail; without --reason the reason is "${CLI_DEFAULT_REASON}".`,
  "Exit codes: 0 success, 1 failure, 2 usage error.",
].join("\n");

type Flag = "org" | "email" | "name" | "profile" | "function" | "reason" | "membership";

const SUBCOMMANDS: Record<TeamCommand["kind"], { required: Flag[]; optional: Flag[] }> = {
  invite: { required: ["org", "email", "name"], optional: ["profile", "function", "reason"] },
  resend: { required: ["membership"], optional: [] },
  cancel: { required: ["membership"], optional: [] },
  show: { required: ["org"], optional: [] },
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

/** What the command line runs: the team services, with the command line as author. */
export interface TeamCliDeps {
  invite(command: Extract<TeamCommand, { kind: "invite" }>): Promise<InvitationResult>;
  resend(membershipId: string): Promise<InvitationResult>;
  cancel(membershipId: string): Promise<CancelResult>;
  show(organizationId: string): Promise<TeamListRow[]>;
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
