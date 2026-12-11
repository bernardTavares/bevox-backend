/**
 * Unit — the arguments of the partners command line
 * (src/modules/partners/cli.ts). Parsing only: nothing here opens a database.
 */
import { describe, expect, it } from "vitest";

import { parsePartnersCommand, PARTNERS_USAGE } from "@/modules/partners/cli.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099a8057";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099a8058";
const PUBLIC_ID = `ptn_${"a1".repeat(10)}`;
const PREFIX = "abc123def456";

function ok(argv: string[]) {
  const parsed = parsePartnersCommand(argv);
  if (!parsed.ok) throw new Error(`expected a command, got usage:\n${parsed.usage}`);
  return parsed.command;
}

function usage(argv: string[]): string {
  const parsed = parsePartnersCommand(argv);
  if (parsed.ok) throw new Error(`expected a usage error, got ${JSON.stringify(parsed.command)}`);
  return parsed.usage;
}

describe("parsePartnersCommand: each subcommand", () => {
  it("create", () => {
    expect(ok(["create", "--name", "Example Partner"])).toEqual({
      kind: "create",
      name: "Example Partner",
    });
  });

  it("issue-key, with and without the optional flags", () => {
    expect(ok(["issue-key", "--partner", PUBLIC_ID])).toEqual({
      kind: "issue-key",
      partner: PUBLIC_ID,
      label: undefined,
      out: undefined,
    });
    expect(
      ok(["issue-key", "--partner", PARTNER_ID, "--label", "production", "--out", "partner.key"]),
    ).toEqual({ kind: "issue-key", partner: PARTNER_ID, label: "production", out: "partner.key" });
  });

  it("revoke-key", () => {
    expect(ok(["revoke-key", "--prefix", PREFIX])).toEqual({ kind: "revoke-key", prefix: PREFIX });
  });

  it("add-origin and remove-origin", () => {
    expect(
      ok(["add-origin", "--partner", PUBLIC_ID, "--origin", "https://app.example.com"]),
    ).toEqual({ kind: "add-origin", partner: PUBLIC_ID, origin: "https://app.example.com" });
    expect(
      ok(["remove-origin", "--partner", PARTNER_ID, "--origin", "http://localhost:3000"]),
    ).toEqual({ kind: "remove-origin", partner: PARTNER_ID, origin: "http://localhost:3000" });
  });

  it("link-org and unlink-org", () => {
    expect(ok(["link-org", "--partner", PUBLIC_ID, "--org", ORG])).toEqual({
      kind: "link-org",
      partner: PUBLIC_ID,
      organizationId: ORG,
    });
    expect(ok(["unlink-org", "--org", ORG])).toEqual({ kind: "unlink-org", organizationId: ORG });
  });

  it("disable, enable and show", () => {
    expect(ok(["disable", "--partner", PUBLIC_ID])).toEqual({
      kind: "disable",
      partner: PUBLIC_ID,
    });
    expect(ok(["enable", "--partner", PARTNER_ID])).toEqual({
      kind: "enable",
      partner: PARTNER_ID,
    });
    expect(ok(["show", "--partner", PUBLIC_ID])).toEqual({ kind: "show", partner: PUBLIC_ID });
  });

  it("accepts --flag=value", () => {
    expect(ok(["show", `--partner=${PUBLIC_ID}`])).toEqual({ kind: "show", partner: PUBLIC_ID });
  });

  it("skips a leading -- separator", () => {
    expect(ok(["--", "show", "--partner", PUBLIC_ID])).toEqual({
      kind: "show",
      partner: PUBLIC_ID,
    });
  });
});

describe("parsePartnersCommand: usage errors", () => {
  it("no subcommand at all", () => {
    expect(usage([])).toContain(PARTNERS_USAGE);
  });

  it("an unknown subcommand", () => {
    expect(usage(["delete", "--partner", PUBLIC_ID])).toMatch(/unknown subcommand/);
  });

  it("an unknown flag", () => {
    expect(usage(["show", "--partner", PUBLIC_ID, "--verbose"])).toMatch(/--verbose/);
    expect(usage(["create", "--name", "Example Partner", "--label", "x"])).toMatch(/--label/);
  });

  it("an extra positional argument", () => {
    expect(usage(["show", "--partner", PUBLIC_ID, "extra"])).toMatch(/unexpected argument/);
  });

  it.each([
    ["create", ["create"]],
    ["create with a blank name", ["create", "--name", "   "]],
    ["issue-key", ["issue-key"]],
    ["revoke-key", ["revoke-key"]],
    ["add-origin without --origin", ["add-origin", "--partner", PUBLIC_ID]],
    ["add-origin without --partner", ["add-origin", "--origin", "https://app.example.com"]],
    ["remove-origin without --origin", ["remove-origin", "--partner", PUBLIC_ID]],
    ["link-org without --org", ["link-org", "--partner", PUBLIC_ID]],
    ["link-org without --partner", ["link-org", "--org", ORG]],
    ["unlink-org", ["unlink-org"]],
    ["disable", ["disable"]],
    ["enable", ["enable"]],
    ["show", ["show"]],
    ["a flag without its value", ["show", "--partner"]],
  ])("a missing required argument: %s", (_label, argv) => {
    expect(usage(argv)).toContain(PARTNERS_USAGE);
  });

  it("an organization id that is not a UUID", () => {
    expect(usage(["link-org", "--partner", PUBLIC_ID, "--org", "not-a-uuid"])).toMatch(/--org/);
    expect(usage(["unlink-org", "--org", "12345"])).toMatch(/--org/);
  });

  it("a partner that is neither an id nor a public id", () => {
    expect(usage(["show", "--partner", "Example Partner"])).toMatch(/--partner/);
    expect(usage(["show", "--partner", "ptn_short"])).toMatch(/--partner/);
  });

  it("a prefix that is not 12 lower-case letters or digits", () => {
    expect(usage(["revoke-key", "--prefix", "abc"])).toMatch(/--prefix/);
    expect(usage(["revoke-key", "--prefix", PREFIX.toUpperCase()])).toMatch(/--prefix/);
    expect(usage(["revoke-key", "--prefix", `bvxp_${PREFIX}`])).toMatch(/--prefix/);
  });

  it("an empty --out or --label", () => {
    expect(usage(["issue-key", "--partner", PUBLIC_ID, "--out", ""])).toMatch(/--out/);
    expect(usage(["issue-key", "--partner", PUBLIC_ID, "--label", ""])).toMatch(/--label/);
  });
});

describe("PARTNERS_USAGE", () => {
  it("names every subcommand", () => {
    for (const sub of [
      "create",
      "issue-key",
      "revoke-key",
      "add-origin",
      "remove-origin",
      "link-org",
      "unlink-org",
      "disable",
      "enable",
      "show",
    ]) {
      expect(PARTNERS_USAGE).toContain(`pnpm partners ${sub}`);
    }
  });
});
