/**
 * The arguments of the partners command line (`pnpm partners`). Parsing only:
 * this file opens no database and reads no file, so it is tested on its own.
 * `scripts/partners.ts` runs the parsed command.
 */

import { parseArgs } from "node:util";

import { PARTNER_KEY_PREFIX_FORMAT, PARTNER_PUBLIC_ID_FORMAT } from "./keys.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PartnersCommand =
  | { kind: "create"; name: string }
  | { kind: "issue-key"; partner: string; label: string | undefined; out: string | undefined }
  | { kind: "revoke-key"; prefix: string }
  | { kind: "add-origin"; partner: string; origin: string }
  | { kind: "remove-origin"; partner: string; origin: string }
  | { kind: "link-org"; partner: string; organizationId: string }
  | { kind: "unlink-org"; organizationId: string }
  | { kind: "disable"; partner: string }
  | { kind: "enable"; partner: string }
  | { kind: "show"; partner: string };

export type ParsedPartnersCommand =
  | { ok: true; command: PartnersCommand }
  | { ok: false; usage: string };

export const PARTNERS_USAGE = [
  "Usage:",
  "  pnpm partners create --name <name>",
  "  pnpm partners issue-key --partner <partner> [--label <text>] [--out <file>]",
  "  pnpm partners revoke-key --prefix <12 characters>",
  "  pnpm partners add-origin --partner <partner> --origin <origin>",
  "  pnpm partners remove-origin --partner <partner> --origin <origin>",
  "  pnpm partners link-org --partner <partner> --org <organization uuid>",
  "  pnpm partners unlink-org --org <organization uuid>",
  "  pnpm partners disable --partner <partner>",
  "  pnpm partners enable --partner <partner>",
  "  pnpm partners show --partner <partner>",
  "",
  "<partner> is the partner's id (a UUID) or its public id (ptn_ and 20 characters).",
  "<origin> is scheme://host[:port], without a path; http only for localhost.",
  "issue-key shows the key once. With --out it writes the key to a new file",
  "(owner-only permission; an existing file is refused) and does not show it.",
  "Exit codes: 0 success, 1 failure, 2 usage error.",
].join("\n");

type Flag = "name" | "partner" | "label" | "out" | "prefix" | "origin" | "org";

/** The flags each subcommand takes, and which of them are required. */
const SUBCOMMANDS: Record<PartnersCommand["kind"], { required: Flag[]; optional: Flag[] }> = {
  create: { required: ["name"], optional: [] },
  "issue-key": { required: ["partner"], optional: ["label", "out"] },
  "revoke-key": { required: ["prefix"], optional: [] },
  "add-origin": { required: ["partner", "origin"], optional: [] },
  "remove-origin": { required: ["partner", "origin"], optional: [] },
  "link-org": { required: ["partner", "org"], optional: [] },
  "unlink-org": { required: ["org"], optional: [] },
  disable: { required: ["partner"], optional: [] },
  enable: { required: ["partner"], optional: [] },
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

/** Parses `argv` (without the node and script paths) into a command or a usage error. */
export function parsePartnersCommand(argv: string[]): ParsedPartnersCommand {
  // `pnpm partners -- <subcommand> ...` passes the separator through.
  const [sub, ...rest] = argv[0] === "--" ? argv.slice(1) : argv;
  if (sub === undefined || sub.startsWith("-")) return fail("a subcommand is required");
  if (!isSubcommand(sub)) return fail(`unknown subcommand: ${sub}`);

  const spec = SUBCOMMANDS[sub];
  const options = Object.fromEntries(
    [...spec.required, ...spec.optional].map((flag) => [flag, { type: "string" as const }]),
  );

  let values: Partial<Record<Flag, string>>;
  try {
    const parsed = parseArgs({ args: rest, options, strict: true, allowPositionals: true });
    if (parsed.positionals.length > 0) {
      return fail(`unexpected argument: ${parsed.positionals[0]}`);
    }
    values = parsed.values as Partial<Record<Flag, string>>;
  } catch (err) {
    return fail((err as Error).message);
  }

  for (const flag of spec.required) {
    if (values[flag] === undefined || values[flag]!.trim() === "") {
      return fail(`${sub}: --${flag} is required`);
    }
  }
  for (const flag of spec.optional) {
    if (values[flag] !== undefined && values[flag]!.trim() === "") {
      return fail(`${sub}: --${flag} cannot be empty`);
    }
  }
  if (values.partner !== undefined && !isPartnerRef(values.partner)) {
    return fail(`${sub}: --partner must be a partner id (UUID) or public id (ptn_...)`);
  }
  if (values.org !== undefined && !UUID.test(values.org)) {
    return fail(`${sub}: --org must be an organization UUID`);
  }
  if (values.prefix !== undefined && !PARTNER_KEY_PREFIX_FORMAT.test(values.prefix)) {
    return fail(`${sub}: --prefix must be the 12 lower-case letters or digits of a key prefix`);
  }

  const partner = values.partner as string;
  const origin = values.origin as string;
  const organizationId = values.org as string;
  switch (sub) {
    case "create":
      return { ok: true, command: { kind: sub, name: values.name as string } };
    case "issue-key":
      return { ok: true, command: { kind: sub, partner, label: values.label, out: values.out } };
    case "revoke-key":
      return { ok: true, command: { kind: sub, prefix: values.prefix as string } };
    case "add-origin":
    case "remove-origin":
      return { ok: true, command: { kind: sub, partner, origin } };
    case "link-org":
      return { ok: true, command: { kind: sub, partner, organizationId } };
    case "unlink-org":
      return { ok: true, command: { kind: sub, organizationId } };
    case "disable":
    case "enable":
    case "show":
      return { ok: true, command: { kind: sub, partner } };
  }
}
