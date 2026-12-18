/**
 * Unit — the team command line (src/modules/team/cli.ts): parsing, the usage
 * text, the exit codes (0 success, 1 failure, 2 usage error), what each
 * command prints, and the masked e-mail of `show`. The services are injected;
 * nothing here opens a database.
 */
import { describe, expect, it, vi } from "vitest";

import {
  maskEmail,
  parseTeamCommand,
  runTeamCli,
  TEAM_CLI_DEFAULT_PROFILE,
  TEAM_USAGE,
  type TeamCliDeps,
} from "@/modules/team/cli.js";
import { errors } from "@/shared/errors.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099a8057";
const MEMBERSHIP = "01890a5d-ac96-774b-bcce-b302099a8058";
const PROFILE = "01890a5d-ac96-774b-bcce-b302099a8059";
const INVITATION = "01890a5d-ac96-774b-bcce-b302099a805a";
const EMAIL = "invitee@example.com";

function ok(argv: string[]) {
  const parsed = parseTeamCommand(argv);
  if (!parsed.ok) throw new Error(`expected a command, got usage:\n${parsed.usage}`);
  return parsed.command;
}

function usage(argv: string[]): string {
  const parsed = parseTeamCommand(argv);
  if (parsed.ok) throw new Error(`expected a usage error, got ${JSON.stringify(parsed.command)}`);
  return parsed.usage;
}

function fakeDeps(over: Partial<TeamCliDeps> = {}): TeamCliDeps {
  return {
    invite: vi.fn(async () => ({
      membershipId: MEMBERSHIP,
      personId: ORG,
      invitationId: INVITATION,
      status: "sent" as const,
      errorCode: null,
      resent: false,
    })),
    resend: vi.fn(async () => ({
      membershipId: MEMBERSHIP,
      personId: ORG,
      invitationId: INVITATION,
      status: "failed" as const,
      errorCode: "timeout",
      resent: true,
    })),
    cancel: vi.fn(async () => ({
      membershipId: MEMBERSHIP,
      revoked: 1,
      failed: [{ invitationId: INVITATION, code: "http_5xx" }],
    })),
    show: vi.fn(async () => [
      {
        membership_id: MEMBERSHIP,
        status: "invited",
        role: "owner",
        profile_key: "owner",
        profile_name: "Dono",
        email: EMAIL,
        invitation_status: "sent",
      },
    ]),
    ...over,
  };
}

async function runCli(argv: string[], deps: TeamCliDeps = fakeDeps()) {
  const out: string[] = [];
  const err: string[] = [];
  let built = 0;
  const code = await runTeamCli(
    argv,
    () => {
      built += 1;
      return deps;
    },
    { out: (l) => out.push(l), err: (l) => err.push(l) },
  );
  return { code, out: out.join("\n"), err: err.join("\n"), built };
}

describe("parseTeamCommand", () => {
  it("invite with the required flags: the default profile and reason", () => {
    expect(
      ok(["invite", "--org", ORG, "--email", ` ${EMAIL} `, "--name", "Example Person"]),
    ).toEqual({
      kind: "invite",
      organizationId: ORG,
      email: EMAIL,
      name: "Example Person",
      profile: TEAM_CLI_DEFAULT_PROFILE,
      businessFunction: undefined,
      reason: "command line",
    });
  });

  it("invite with every flag; a profile by key or by id", () => {
    expect(
      ok([
        "invite",
        "--org",
        ORG,
        "--email",
        EMAIL,
        "--name",
        "Example Person",
        "--profile",
        "admin",
        "--function",
        "Front desk",
        "--reason",
        "Example reason",
      ]),
    ).toMatchObject({ profile: "admin", businessFunction: "Front desk", reason: "Example reason" });
    expect(
      ok(["invite", "--org", ORG, "--email", EMAIL, "--name", "X", "--profile", PROFILE]),
    ).toMatchObject({ profile: PROFILE });
  });

  it("resend, cancel and show", () => {
    expect(ok(["resend", "--membership", MEMBERSHIP])).toEqual({
      kind: "resend",
      membershipId: MEMBERSHIP,
    });
    expect(ok(["cancel", "--membership", MEMBERSHIP])).toEqual({
      kind: "cancel",
      membershipId: MEMBERSHIP,
    });
    expect(ok(["--", "show", `--org=${ORG}`])).toEqual({ kind: "show", organizationId: ORG });
  });

  it("usage errors", () => {
    expect(usage([])).toContain("a subcommand is required");
    expect(usage(["promote"])).toContain("unknown subcommand: promote");
    expect(usage(["invite", "--org", ORG, "--name", "X"])).toContain("--email is required");
    expect(usage(["invite", "--org", "nope", "--email", EMAIL, "--name", "X"])).toContain(
      "--org must be an organization UUID",
    );
    expect(usage(["resend", "--membership", "nope"])).toContain(
      "--membership must be a membership UUID",
    );
    expect(
      usage(["invite", "--org", ORG, "--email", EMAIL, "--name", "X", "--profile", "chef"]),
    ).toContain("--profile must be");
    expect(usage(["cancel", "--membership", MEMBERSHIP, "--reason", "x"])).toContain("Usage:");
    expect(usage(["show", "--org", ORG, "--org", ORG])).toContain("given more than once");
  });

  it("a malformed e-mail is a usage error that does not echo it", () => {
    const text = usage(["invite", "--org", ORG, "--email", "not-an-address", "--name", "X"]);
    expect(text).toContain("--email must be an e-mail address");
    expect(text).not.toContain("not-an-address");
  });

  it("the usage text names every subcommand and the exit codes", () => {
    for (const sub of ["invite", "resend", "cancel", "show"]) {
      expect(TEAM_USAGE).toContain(`pnpm team ${sub}`);
    }
    expect(TEAM_USAGE).toContain("Exit codes: 0 success, 1 failure, 2 usage error.");
  });
});

describe("runTeamCli", () => {
  it("a usage error: exit 2, the usage on stderr, nothing run", async () => {
    const r = await runCli(["invite"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Usage:");
    expect(r.built).toBe(0);
  });

  it("invite: exit 0 and the invitation's status, never the e-mail", async () => {
    const deps = fakeDeps();
    const r = await runCli(
      ["invite", "--org", ORG, "--email", EMAIL, "--name", "Example Person", "--profile", "owner"],
      deps,
    );
    expect(r.code).toBe(0);
    expect(r.out).toBe(`[team] membership ${MEMBERSHIP} invited; invitation ${INVITATION}: sent`);
    expect(deps.invite).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, email: EMAIL, profile: "owner" }),
    );
    expect(r.out + r.err).not.toContain(EMAIL);
  });

  it("resend that Clerk did not take is still exit 0, with the code", async () => {
    const r = await runCli(["resend", "--membership", MEMBERSHIP]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("invitation resent");
    expect(r.out).toContain("failed (timeout)");
  });

  it("cancel: exit 0, what Clerk revoked and what it did not", async () => {
    const r = await runCli(["cancel", "--membership", MEMBERSHIP]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`membership ${MEMBERSHIP} cancelled; revoked at Clerk: 1`);
    expect(r.out).toContain(`invitation ${INVITATION} not revoked at Clerk (http_5xx)`);
  });

  it("show: each membership with the e-mail masked", async () => {
    const r = await runCli(["show", "--org", ORG]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`organization ${ORG}: 1 memberships`);
    expect(r.out).toContain(
      `${MEMBERSHIP}  invited  owner  profile owner  invitation sent  i***@example.com`,
    );
    expect(r.out).not.toContain(EMAIL);
  });

  it("a refusal of the service: exit 1 with its code", async () => {
    const r = await runCli(
      ["resend", "--membership", MEMBERSHIP],
      fakeDeps({
        resend: async () => {
          throw errors.teamInvalidState("not_invited", { membership_id: MEMBERSHIP });
        },
      }),
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("[team] TEAM_INVALID_STATE:");
  });

  it("any other error: exit 1 with its kind only, never its text", async () => {
    const r = await runCli(
      ["show", "--org", ORG],
      fakeDeps({
        show: async () => {
          throw new Error(`duplicate key ${EMAIL}`);
        },
      }),
    );
    expect(r.code).toBe(1);
    expect(r.err).toBe("[team] failed: Error");
  });
});

describe("maskEmail", () => {
  it("keeps the first character and the domain", () => {
    expect(maskEmail("ana@example.com")).toBe("a***@example.com");
    expect(maskEmail("a@example.com")).toBe("a***@example.com");
  });

  it("anything that is not an address is masked whole; none is a dash", () => {
    expect(maskEmail("no-at-sign")).toBe("***");
    expect(maskEmail("@example.com")).toBe("***");
    expect(maskEmail("ana@")).toBe("***");
    expect(maskEmail(null)).toBe("-");
  });
});
