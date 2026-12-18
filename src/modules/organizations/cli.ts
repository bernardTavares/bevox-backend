/**
 * The arguments of the organizations command line (`pnpm organizations`).
 * Parsing only: this file opens no database and reads no file, so it is
 * tested on its own. `scripts/organizations.ts` runs the parsed command.
 *
 * The parser checks the shape of the arguments (required flags, a UUID, a
 * partner reference); the values themselves (a time zone, a currency, a
 * locale) are checked by the service.
 */

import { CLI_DEFAULT_REASON, isPartnerRef, readCommandFlags } from "@/modules/partners/cli.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OrganizationsCommand =
  | {
      kind: "create";
      name: string;
      niche: string;
      timezone: string;
      currency: string;
      locale: string;
      businessName: string | undefined;
      legalName: string | undefined;
      /** The partner that owns it: its id or public id. */
      partner: string | undefined;
      /** The partner's own identifier for it. */
      externalId: string | undefined;
      /** A person to invite as its owner. */
      owner: { name: string; email: string } | undefined;
      reason: string;
    }
  | { kind: "suspend" | "disable" | "reactivate"; organizationId: string; reason: string }
  | { kind: "show"; organizationId: string };

export type ParsedOrganizationsCommand =
  | { ok: true; command: OrganizationsCommand }
  | { ok: false; usage: string };

export const ORGANIZATIONS_USAGE = [
  "Usage:",
  "  pnpm organizations create --name <name> --niche <niche> --timezone <tz> --currency <code>",
  "      --locale <tag> [--business-name <name>] [--legal-name <name>]",
  "      [--partner <partner> [--external-id <id>]] [--owner-name <name> --owner-email <e-mail>]",
  "      [--reason <text>]",
  "  pnpm organizations suspend --org <organization uuid> [--reason <text>]",
  "  pnpm organizations disable --org <organization uuid> [--reason <text>]",
  "  pnpm organizations reactivate --org <organization uuid> [--reason <text>]",
  "  pnpm organizations show --org <organization uuid>",
  "",
  "<partner> is the partner's id (a UUID) or its public id (ptn_ and 20 characters).",
  "--external-id is the partner's own identifier for the organization; it needs --partner.",
  "--owner-name and --owner-email (both or neither) invite that person as the owner",
  "once the organization is created.",
  "create run again with the same partner and external id returns the organization",
  "it already created, and invites nobody.",
  `Every change is recorded in the organization's audit trail; without --reason the reason is "${CLI_DEFAULT_REASON}".`,
  "Exit codes: 0 success, 1 failure, 2 usage error.",
].join("\n");

type Flag =
  | "name"
  | "niche"
  | "timezone"
  | "currency"
  | "locale"
  | "business-name"
  | "legal-name"
  | "partner"
  | "external-id"
  | "owner-name"
  | "owner-email"
  | "reason"
  | "org";

const STATUS_FLAGS = { required: ["org"] as Flag[], optional: ["reason"] as Flag[] };

/** The flags each subcommand takes, and which of them are required. */
const SUBCOMMANDS: Record<OrganizationsCommand["kind"], { required: Flag[]; optional: Flag[] }> = {
  create: {
    required: ["name", "niche", "timezone", "currency", "locale"],
    optional: [
      "business-name",
      "legal-name",
      "partner",
      "external-id",
      "owner-name",
      "owner-email",
      "reason",
    ],
  },
  suspend: STATUS_FLAGS,
  disable: STATUS_FLAGS,
  reactivate: STATUS_FLAGS,
  show: { required: ["org"], optional: [] },
};

function isSubcommand(value: string): value is OrganizationsCommand["kind"] {
  return Object.prototype.hasOwnProperty.call(SUBCOMMANDS, value);
}

function fail(message: string): ParsedOrganizationsCommand {
  return { ok: false, usage: `${message}\n\n${ORGANIZATIONS_USAGE}` };
}

/** Parses `argv` (without the node and script paths) into a command or a usage error. */
export function parseOrganizationsCommand(argv: string[]): ParsedOrganizationsCommand {
  // `pnpm organizations -- <subcommand> ...` passes the separator through.
  const [sub, ...rest] = argv[0] === "--" ? argv.slice(1) : argv;
  if (sub === undefined || sub.startsWith("-")) return fail("a subcommand is required");
  if (!isSubcommand(sub)) return fail(`unknown subcommand: ${sub}`);

  const read = readCommandFlags<Flag>(sub, rest, SUBCOMMANDS[sub]);
  if (!read.ok) return fail(read.message);
  const values = read.values;

  if (values.org !== undefined && !UUID.test(values.org)) {
    return fail(`${sub}: --org must be an organization UUID`);
  }
  if (values.partner !== undefined && !isPartnerRef(values.partner)) {
    return fail(`${sub}: --partner must be a partner id (UUID) or public id (ptn_...)`);
  }
  if (values["external-id"] !== undefined && values.partner === undefined) {
    return fail(`${sub}: --external-id needs --partner`);
  }
  if ((values["owner-name"] === undefined) !== (values["owner-email"] === undefined)) {
    return fail(`${sub}: --owner-name and --owner-email go together`);
  }

  const reason = values.reason ?? CLI_DEFAULT_REASON;
  const organizationId = values.org as string;
  switch (sub) {
    case "create":
      return {
        ok: true,
        command: {
          kind: sub,
          name: values.name as string,
          niche: values.niche as string,
          timezone: values.timezone as string,
          currency: values.currency as string,
          locale: values.locale as string,
          businessName: values["business-name"],
          legalName: values["legal-name"],
          partner: values.partner,
          externalId: values["external-id"],
          owner:
            values["owner-name"] !== undefined && values["owner-email"] !== undefined
              ? { name: values["owner-name"], email: values["owner-email"] }
              : undefined,
          reason,
        },
      };
    case "suspend":
    case "disable":
    case "reactivate":
      return { ok: true, command: { kind: sub, organizationId, reason } };
    case "show":
      return { ok: true, command: { kind: sub, organizationId } };
  }
}
