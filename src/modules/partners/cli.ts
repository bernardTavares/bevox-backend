/**
 * The arguments of the partners command line (`pnpm partners`). Parsing only:
 * this file opens no database and reads no file, so it is tested on its own.
 * `scripts/partners.ts` runs the parsed command.
 */

import { parseArgs } from "node:util";

import { PARTNER_KEY_PREFIX_FORMAT, PARTNER_PUBLIC_ID_FORMAT } from "./keys.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The reason recorded for a change made from the command line without `--reason`. */
export const CLI_DEFAULT_REASON = "command line";

export type PartnersCommand =
  | { kind: "create"; name: string; reason: string }
  | { kind: "rename"; partner: string; name: string; reason: string }
  | { kind: "set-limit"; partner: string; max: number; reason: string }
  | {
      kind: "issue-key";
      partner: string;
      label: string | undefined;
      out: string | undefined;
      reason: string;
    }
  | { kind: "revoke-key"; prefix: string; reason: string }
  | { kind: "add-origin"; partner: string; origin: string; reason: string }
  | { kind: "remove-origin"; partner: string; origin: string; reason: string }
  | {
      kind: "link-org";
      partner: string;
      organizationId: string;
      externalId: string | undefined;
      reason: string;
    }
  | { kind: "unlink-org"; organizationId: string; reason: string }
  | { kind: "disable"; partner: string; reason: string }
  | { kind: "enable"; partner: string; reason: string }
  | { kind: "show"; partner: string };

export type ParsedPartnersCommand =
  | { ok: true; command: PartnersCommand }
  | { ok: false; usage: string };

export const PARTNERS_USAGE = [
  "Usage:",
  "  pnpm partners create --name <name> [--reason <text>]",
  "  pnpm partners rename --partner <partner> --name <name> [--reason <text>]",
  "  pnpm partners set-limit --partner <partner> --max <n> [--reason <text>]",
  "  pnpm partners issue-key --partner <partner> [--label <text>] [--out <file>] [--reason <text>]",
  "  pnpm partners revoke-key --prefix <12 characters> [--reason <text>]",
  "  pnpm partners add-origin --partner <partner> --origin <origin> [--reason <text>]",
  "  pnpm partners remove-origin --partner <partner> --origin <origin> [--reason <text>]",
  "  pnpm partners link-org --partner <partner> --org <organization uuid> [--external-id <id>] [--reason <text>]",
  "  pnpm partners unlink-org --org <organization uuid> [--reason <text>]",
  "  pnpm partners disable --partner <partner> [--reason <text>]",
  "  pnpm partners enable --partner <partner> [--reason <text>]",
  "  pnpm partners show --partner <partner>",
  "",
  "<partner> is the partner's id (a UUID) or its public id (ptn_ and 20 characters).",
  "<origin> is scheme://host[:port], without a path; http only for localhost.",
  "--max is how many organizations the partner may create with its key (0 to 100000).",
  "--external-id is the partner's own identifier for the organization.",
  `Every change is recorded in the partner's history; without --reason the reason is "${CLI_DEFAULT_REASON}".`,
  "issue-key shows the key once. With --out it writes the key to a new file",
  "(owner-only permission; an existing file is refused) and does not show it.",
  "Exit codes: 0 success, 1 failure, 2 usage error.",
].join("\n");

type Flag =
  | "name"
  | "partner"
  | "label"
  | "out"
  | "prefix"
  | "origin"
  | "org"
  | "max"
  | "external-id"
  | "reason";

/** The flags each subcommand takes, and which of them are required. */
const SUBCOMMANDS: Record<PartnersCommand["kind"], { required: Flag[]; optional: Flag[] }> = {
  create: { required: ["name"], optional: ["reason"] },
  rename: { required: ["partner", "name"], optional: ["reason"] },
  "set-limit": { required: ["partner", "max"], optional: ["reason"] },
  "issue-key": { required: ["partner"], optional: ["label", "out", "reason"] },
  "revoke-key": { required: ["prefix"], optional: ["reason"] },
  "add-origin": { required: ["partner", "origin"], optional: ["reason"] },
  "remove-origin": { required: ["partner", "origin"], optional: ["reason"] },
  "link-org": { required: ["partner", "org"], optional: ["external-id", "reason"] },
  "unlink-org": { required: ["org"], optional: ["reason"] },
  disable: { required: ["partner"], optional: ["reason"] },
  enable: { required: ["partner"], optional: ["reason"] },
  show: { required: ["partner"], optional: [] },
};

function isSubcommand(value: string): value is PartnersCommand["kind"] {
  return Object.prototype.hasOwnProperty.call(SUBCOMMANDS, value);
}

function fail(message: string): ParsedPartnersCommand {
  return { ok: false, usage: `${message}\n\n${PARTNERS_USAGE}` };
}

/** A partner reference: its id (UUID) or its public id. */
export function isPartnerRef(value: string): boolean {
  return UUID.test(value) || PARTNER_PUBLIC_ID_FORMAT.test(value);
}

/**
 * Reads the flags of a subcommand: string flags only, no positional
 * argument, no flag given twice. Returns the values or the message of the
 * usage error. Shared with the organizations command line.
 */
export function readCommandFlags<F extends string>(
  sub: string,
  args: string[],
  spec: { required: readonly F[]; optional: readonly F[] },
): { ok: true; values: Partial<Record<F, string>> } | { ok: false; message: string } {
  const flags = [...spec.required, ...spec.optional];
  const options = Object.fromEntries(flags.map((flag) => [flag, { type: "string" as const }]));

  let values: Partial<Record<F, string>>;
  try {
    const parsed = parseArgs({
      args,
      options,
      strict: true,
      allowPositionals: true,
      tokens: true,
    });
    if (parsed.positionals.length > 0) {
      return { ok: false, message: `unexpected argument: ${parsed.positionals[0]}` };
    }
    const seen = new Set<string>();
    for (const token of parsed.tokens ?? []) {
      if (token.kind !== "option") continue;
      if (seen.has(token.name)) {
        return { ok: false, message: `${sub}: --${token.name} given more than once` };
      }
      seen.add(token.name);
    }
    values = parsed.values as Partial<Record<F, string>>;
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }

  for (const flag of spec.required) {
    if (values[flag] === undefined || values[flag]!.trim() === "") {
      return { ok: false, message: `${sub}: --${flag} is required` };
    }
  }
  for (const flag of spec.optional) {
    if (values[flag] !== undefined && values[flag]!.trim() === "") {
      return { ok: false, message: `${sub}: --${flag} cannot be empty` };
    }
  }
  return { ok: true, values };
}

/** Parses `argv` (without the node and script paths) into a command or a usage error. */
export function parsePartnersCommand(argv: string[]): ParsedPartnersCommand {
  // `pnpm partners -- <subcommand> ...` passes the separator through.
  const [sub, ...rest] = argv[0] === "--" ? argv.slice(1) : argv;
  if (sub === undefined || sub.startsWith("-")) return fail("a subcommand is required");
  if (!isSubcommand(sub)) return fail(`unknown subcommand: ${sub}`);

  const read = readCommandFlags<Flag>(sub, rest, SUBCOMMANDS[sub]);
  if (!read.ok) return fail(read.message);
  const values = read.values;

  if (values.partner !== undefined && !isPartnerRef(values.partner)) {
    return fail(`${sub}: --partner must be a partner id (UUID) or public id (ptn_...)`);
  }
  if (values.org !== undefined && !UUID.test(values.org)) {
    return fail(`${sub}: --org must be an organization UUID`);
  }
  if (values.prefix !== undefined && !PARTNER_KEY_PREFIX_FORMAT.test(values.prefix)) {
    return fail(`${sub}: --prefix must be the 12 lower-case letters or digits of a key prefix`);
  }
  if (values.max !== undefined && !/^\d+$/.test(values.max)) {
    return fail(`${sub}: --max must be a whole number`);
  }

  const partner = values.partner as string;
  const origin = values.origin as string;
  const organizationId = values.org as string;
  const reason = values.reason ?? CLI_DEFAULT_REASON;
  switch (sub) {
    case "create":
      return { ok: true, command: { kind: sub, name: values.name as string, reason } };
    case "rename":
      return { ok: true, command: { kind: sub, partner, name: values.name as string, reason } };
    case "set-limit":
      return { ok: true, command: { kind: sub, partner, max: Number(values.max), reason } };
    case "issue-key":
      return {
        ok: true,
        command: { kind: sub, partner, label: values.label, out: values.out, reason },
      };
    case "revoke-key":
      return { ok: true, command: { kind: sub, prefix: values.prefix as string, reason } };
    case "add-origin":
    case "remove-origin":
      return { ok: true, command: { kind: sub, partner, origin, reason } };
    case "link-org":
      return {
        ok: true,
        command: {
          kind: sub,
          partner,
          organizationId,
          externalId: values["external-id"],
          reason,
        },
      };
    case "unlink-org":
      return { ok: true, command: { kind: sub, organizationId, reason } };
    case "disable":
    case "enable":
      return { ok: true, command: { kind: sub, partner, reason } };
    case "show":
      return { ok: true, command: { kind: sub, partner } };
  }
}
