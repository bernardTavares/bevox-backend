/**
 * Unit — the arguments of the partners command line
 * (src/modules/partners/cli.ts). Parsing only: nothing here opens a database.
 */
import { describe, expect, it } from "vitest";

import {
  CLI_DEFAULT_REASON,
  parsePartnersCommand,
  PARTNERS_USAGE,
} from "@/modules/partners/cli.js";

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
      reason: CLI_DEFAULT_REASON,
    });
  });

  it("rename", () => {
    expect(ok(["rename", "--partner", PUBLIC_ID, "--name", "Example Partner Renamed"])).toEqual({
      kind: "rename",
      partner: PUBLIC_ID,
      name: "Example Partner Renamed",
      reason: CLI_DEFAULT_REASON,
    });
  });

  it("set-limit, with the ceiling as a number", () => {
    expect(ok(["set-limit", "--partner", PARTNER_ID, "--max", "120"])).toEqual({
      kind: "set-limit",
      partner: PARTNER_ID,
      max: 120,
      reason: CLI_DEFAULT_REASON,
    });
    expect(ok(["set-limit", "--partner", PARTNER_ID, "--max", "0"])).toMatchObject({ max: 0 });
  });

  it("issue-key, with and without the optional flags", () => {
    expect(ok(["issue-key", "--partner", PUBLIC_ID])).toEqual({
      kind: "issue-key",
      partner: PUBLIC_ID,
      label: undefined,
      out: undefined,
      reason: CLI_DEFAULT_REASON,
    });
    expect(
      ok(["issue-key", "--partner", PARTNER_ID, "--label", "production", "--out", "partner.key"]),
    ).toEqual({
      kind: "issue-key",
      partner: PARTNER_ID,
      label: "production",
      out: "partner.key",
      reason: CLI_DEFAULT_REASON,
    });
  });

  it("revoke-key", () => {
    expect(ok(["revoke-key", "--prefix", PREFIX])).toEqual({
      kind: "revoke-key",
      prefix: PREFIX,
      reason: CLI_DEFAULT_REASON,
    });
  });

  it("add-origin and remove-origin", () => {
    expect(
      ok(["add-origin", "--partner", PUBLIC_ID, "--origin", "https://app.example.com"]),
    ).toEqual({
      kind: "add-origin",
      partner: PUBLIC_ID,
      origin: "https://app.example.com",
      reason: CLI_DEFAULT_REASON,
    });
    expect(
      ok(["remove-origin", "--partner", PARTNER_ID, "--origin", "http://localhost:3000"]),
    ).toEqual({
      kind: "remove-origin",
      partner: PARTNER_ID,
      origin: "http://localhost:3000",
      reason: CLI_DEFAULT_REASON,
    });
  });

  it("link-org, with and without --external-id, and unlink-org", () => {
    expect(ok(["link-org", "--partner", PUBLIC_ID, "--org", ORG])).toEqual({
      kind: "link-org",
      partner: PUBLIC_ID,
      organizationId: ORG,
      externalId: undefined,
      reason: CLI_DEFAULT_REASON,
    });
    expect(
      ok(["link-org", "--partner", PUBLIC_ID, "--org", ORG, "--external-id", "example-1"]),
    ).toEqual({
      kind: "link-org",
      partner: PUBLIC_ID,
      organizationId: ORG,
      externalId: "example-1",
      reason: CLI_DEFAULT_REASON,
    });
    expect(ok(["unlink-org", "--org", ORG])).toEqual({
      kind: "unlink-org",
      organizationId: ORG,
      reason: CLI_DEFAULT_REASON,
    });
  });

  it("disable, enable and show", () => {
    expect(ok(["disable", "--partner", PUBLIC_ID])).toEqual({
      kind: "disable",
      partner: PUBLIC_ID,
      reason: CLI_DEFAULT_REASON,
    });
    expect(ok(["enable", "--partner", PARTNER_ID])).toEqual({
      kind: "enable",
      partner: PARTNER_ID,
      reason: CLI_DEFAULT_REASON,
    });
    expect(ok(["show", "--partner", PUBLIC_ID])).toEqual({ kind: "show", partner: PUBLIC_ID });
  });

  it("--reason is optional on every command that changes something, and recorded when given", () => {
    expect(CLI_DEFAULT_REASON).toBe("command line");
    const changing: string[][] = [
      ["create", "--name", "Example Partner"],
      ["rename", "--partner", PUBLIC_ID, "--name", "Example Partner"],
      ["set-limit", "--partner", PUBLIC_ID, "--max", "10"],
      ["issue-key", "--partner", PUBLIC_ID],
      ["revoke-key", "--prefix", PREFIX],
      ["add-origin", "--partner", PUBLIC_ID, "--origin", "https://app.example.com"],
      ["remove-origin", "--partner", PUBLIC_ID, "--origin", "https://app.example.com"],
      ["link-org", "--partner", PUBLIC_ID, "--org", ORG],
      ["unlink-org", "--org", ORG],
      ["disable", "--partner", PUBLIC_ID],
      ["enable", "--partner", PUBLIC_ID],
    ];
    for (const argv of changing) {
      expect(ok(argv)).toMatchObject({ reason: "command line" });
      expect(ok([...argv, "--reason", "Example reason"])).toMatchObject({
        reason: "Example reason",
      });
    }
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
    ["rename without --name", ["rename", "--partner", PUBLIC_ID]],
    ["rename without --partner", ["rename", "--name", "Example Partner"]],
    ["set-limit without --max", ["set-limit", "--partner", PUBLIC_ID]],
    ["set-limit without --partner", ["set-limit", "--max", "10"]],
    ["a flag without its value", ["show", "--partner"]],
    ["a flag followed by another flag", ["rename", "--partner", "--name", "Example Partner"]],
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

  it("a repeated flag", () => {
    expect(usage(["show", "--partner", PUBLIC_ID, "--partner", PARTNER_ID])).toMatch(
      /--partner.*more than once/,
    );
    expect(
      usage(["disable", "--partner", PUBLIC_ID, "--reason", "one", "--reason", "two"]),
    ).toMatch(/--reason/);
  });

  it("a ceiling that is not a whole number", () => {
    for (const max of ["-1", "1.5", "ten", "1e3", " 10"]) {
      expect(usage(["set-limit", "--partner", PUBLIC_ID, "--max", max])).toMatch(/--max/);
    }
  });

  it("--reason, --external-id on a command that does not take them", () => {
    expect(usage(["show", "--partner", PUBLIC_ID, "--reason", "x"])).toMatch(/--reason/);
    expect(usage(["unlink-org", "--org", ORG, "--external-id", "example-1"])).toMatch(
      /--external-id/,
    );
  });

  it("an empty --reason or --external-id", () => {
    expect(usage(["disable", "--partner", PUBLIC_ID, "--reason", "  "])).toMatch(/--reason/);
    expect(usage(["link-org", "--partner", PUBLIC_ID, "--org", ORG, "--external-id", ""])).toMatch(
      /--external-id/,
    );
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
      "rename",
      "set-limit",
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
