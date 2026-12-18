/**
 * Unit — the arguments of the organizations command line
 * (src/modules/organizations/cli.ts). Parsing only: nothing here opens a
 * database. The parser checks the shape of the arguments; the values (a time
 * zone, a currency) are the service's to check.
 */
import { describe, expect, it } from "vitest";

import { ORGANIZATIONS_USAGE, parseOrganizationsCommand } from "@/modules/organizations/cli.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099a8057";
const PARTNER_ID = "01890a5d-ac96-774b-bcce-b302099a8058";
const PUBLIC_ID = `ptn_${"a1".repeat(10)}`;

const CREATE = [
  "create",
  "--name",
  "Example Organization",
  "--niche",
  "clinic",
  "--timezone",
  "America/Sao_Paulo",
  "--currency",
  "BRL",
  "--locale",
  "pt-BR",
];

function ok(argv: string[]) {
  const parsed = parseOrganizationsCommand(argv);
  if (!parsed.ok) throw new Error(`expected a command, got usage:\n${parsed.usage}`);
  return parsed.command;
}

function usage(argv: string[]): string {
  const parsed = parseOrganizationsCommand(argv);
  if (parsed.ok) throw new Error(`expected a usage error, got ${JSON.stringify(parsed.command)}`);
  return parsed.usage;
}

describe("parseOrganizationsCommand: each subcommand", () => {
  it("create with the required flags only", () => {
    expect(ok(CREATE)).toEqual({
      kind: "create",
      name: "Example Organization",
      niche: "clinic",
      timezone: "America/Sao_Paulo",
      currency: "BRL",
      locale: "pt-BR",
      businessName: undefined,
      legalName: undefined,
      partner: undefined,
      externalId: undefined,
      reason: "command line",
    });
  });

  it("create with every optional flag", () => {
    expect(
      ok([
        ...CREATE,
        "--business-name",
        "Example Business",
        "--legal-name",
        "Example Legal Name",
        "--partner",
        PUBLIC_ID,
        "--external-id",
        "example-1",
        "--reason",
        "Example reason",
      ]),
    ).toEqual({
      kind: "create",
      name: "Example Organization",
      niche: "clinic",
      timezone: "America/Sao_Paulo",
      currency: "BRL",
      locale: "pt-BR",
      businessName: "Example Business",
      legalName: "Example Legal Name",
      partner: PUBLIC_ID,
      externalId: "example-1",
      reason: "Example reason",
    });
    expect(ok([...CREATE, "--partner", PARTNER_ID])).toMatchObject({ partner: PARTNER_ID });
  });

  it("create with an owner to invite", () => {
    expect(
      ok([...CREATE, "--owner-name", "Example Owner", "--owner-email", "owner@example.com"]),
    ).toMatchObject({ owner: { name: "Example Owner", email: "owner@example.com" } });
    expect(ok(CREATE)).toMatchObject({ owner: undefined });
  });

  it("--owner-name and --owner-email go together", () => {
    expect(usage([...CREATE, "--owner-name", "Example Owner"])).toContain(
      "--owner-name and --owner-email go together",
    );
    expect(usage([...CREATE, "--owner-email", "owner@example.com"])).toContain(
      "--owner-name and --owner-email go together",
    );
    expect(usage(["show", "--org", ORG, "--owner-name", "Example Owner"])).toContain("Usage:");
  });

  it.each(["suspend", "disable", "reactivate"] as const)("%s", (kind) => {
    expect(ok([kind, "--org", ORG])).toEqual({
      kind,
      organizationId: ORG,
      reason: "command line",
    });
    expect(ok([kind, "--org", ORG, "--reason", "Example reason"])).toEqual({
      kind,
      organizationId: ORG,
      reason: "Example reason",
    });
  });

  it("show", () => {
    expect(ok(["show", "--org", ORG])).toEqual({ kind: "show", organizationId: ORG });
  });

  it("accepts --flag=value and skips a leading -- separator", () => {
    expect(ok(["--", "show", `--org=${ORG}`])).toEqual({ kind: "show", organizationId: ORG });
  });
});

describe("parseOrganizationsCommand: usage errors", () => {
  it("no subcommand at all", () => {
    expect(usage([])).toContain(ORGANIZATIONS_USAGE);
  });

  it("an unknown subcommand", () => {
    expect(usage(["delete", "--org", ORG])).toMatch(/unknown subcommand/);
  });

  it("an unknown flag", () => {
    expect(usage(["show", "--org", ORG, "--verbose"])).toMatch(/--verbose/);
    expect(usage(["show", "--org", ORG, "--reason", "x"])).toMatch(/--reason/);
    expect(usage(["suspend", "--org", ORG, "--name", "x"])).toMatch(/--name/);
  });

  it("an extra positional argument", () => {
    expect(usage(["show", "--org", ORG, "extra"])).toMatch(/unexpected argument/);
  });

  it.each(["--name", "--niche", "--timezone", "--currency", "--locale"])(
    "create without %s",
    (flag) => {
      const i = CREATE.indexOf(flag);
      const argv = [...CREATE.slice(0, i), ...CREATE.slice(i + 2)];
      expect(usage(argv)).toMatch(new RegExp(`${flag} is required`));
    },
  );

  it.each([
    ["suspend", ["suspend"]],
    ["disable", ["disable"]],
    ["reactivate", ["reactivate"]],
    ["show", ["show"]],
    ["a flag without its value", ["show", "--org"]],
    ["a flag followed by another flag", ["suspend", "--org", "--reason", "x"]],
    ["a blank required value", [...CREATE.slice(0, 2), "   ", ...CREATE.slice(3)]],
  ])("a missing required argument: %s", (_label, argv) => {
    expect(usage(argv)).toContain(ORGANIZATIONS_USAGE);
  });

  it("a repeated flag", () => {
    expect(usage(["show", "--org", ORG, "--org", ORG])).toMatch(/--org.*more than once/);
    expect(usage([...CREATE, "--name", "Another Name"])).toMatch(/--name.*more than once/);
  });

  it("an empty optional flag", () => {
    expect(usage(["suspend", "--org", ORG, "--reason", " "])).toMatch(/--reason/);
    expect(usage([...CREATE, "--legal-name", ""])).toMatch(/--legal-name/);
  });

  it("an organization id that is not a UUID", () => {
    expect(usage(["show", "--org", "not-a-uuid"])).toMatch(/--org/);
    expect(usage(["suspend", "--org", "12345"])).toMatch(/--org/);
  });

  it("a partner that is neither an id nor a public id", () => {
    expect(usage([...CREATE, "--partner", "Example Partner"])).toMatch(/--partner/);
    expect(usage([...CREATE, "--partner", "ptn_short"])).toMatch(/--partner/);
  });

  it("--external-id without --partner", () => {
    expect(usage([...CREATE, "--external-id", "example-1"])).toMatch(/--external-id/);
  });
});

describe("ORGANIZATIONS_USAGE", () => {
  it("names every subcommand", () => {
    for (const sub of ["create", "suspend", "disable", "reactivate", "show"]) {
      expect(ORGANIZATIONS_USAGE).toContain(`pnpm organizations ${sub}`);
    }
  });
});
