/**
 * Claude Code PostToolUse hooks (.claude/hooks/PostToolUse-*.sh), issue #35.
 *
 * Claude Code passes the hook input as JSON on stdin (the edited path is in
 * tool_input.file_path, absolute) and only shows a hook's output to the agent
 * when it comes back as hookSpecificOutput.additionalContext on stdout.
 * Each test copies the hooks into a throwaway git repo, so REPO_ROOT points there.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const HOOKS_SRC = resolve(__dirname, "../../.claude/hooks");

let repo: string;

function file(rel: string, content = "export {};\n"): string {
  const abs = join(repo, rel);
  mkdirSync(resolve(abs, ".."), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function runHook(hook: "routes" | "schema" | "tenancy", filePath: string | null) {
  const input =
    filePath === null
      ? ""
      : JSON.stringify({
          hook_event_name: "PostToolUse",
          tool_name: "Edit",
          tool_input: { file_path: filePath },
        });
  const env = { ...process.env };
  delete env.CLAUDE_TOOL_FILE_PATH;
  const res = spawnSync("bash", [join(repo, ".claude/hooks", `PostToolUse-${hook}.sh`)], {
    input,
    cwd: repo,
    env,
    encoding: "utf8",
  });
  const out = res.stdout.trim();
  const context: string | null = out
    ? (
        JSON.parse(out) as {
          hookSpecificOutput: { hookEventName: string; additionalContext: string };
        }
      ).hookSpecificOutput.additionalContext
    : null;
  return { status: res.status, out, context };
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "claude-hooks-"));
  execFileSync("git", ["init", "-q", repo]);
  cpSync(HOOKS_SRC, join(repo, ".claude/hooks"), { recursive: true });
  mkdirSync(join(repo, "db/migrations"), { recursive: true });
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("PostToolUse-routes.sh", () => {
  it("warns the agent when a route is edited in a module without schemas.ts", () => {
    const r = runHook("routes", file("src/modules/widgets/routes.ts"));
    expect(r.status).toBe(0);
    expect(JSON.parse(r.out).hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(r.context).toContain("schemas.ts");
  });

  it("stays silent when the module has its schemas.ts and there is no openapi/", () => {
    file("src/modules/widgets/schemas.ts");
    const r = runHook("routes", file("src/modules/widgets/routes.ts"));
    expect(r.status).toBe(0);
    expect(r.out).toBe("");
  });

  it("ignores files that are not module routes", () => {
    const r = runHook("routes", file("src/lib/util.ts"));
    expect(r.status).toBe(0);
    expect(r.out).toBe("");
  });
});

describe("PostToolUse-schema.sh", () => {
  it("warns the agent when db/schema changes with no new migration", () => {
    const r = runHook("schema", file("db/schema/widgets.ts"));
    expect(r.status).toBe(0);
    expect(r.context).toContain("migration");
  });

  it("stays silent when a new migration exists", () => {
    file("db/migrations/0001_widgets.sql", "select 1;\n");
    const r = runHook("schema", file("db/schema/widgets.ts"));
    expect(r.status).toBe(0);
    expect(r.out).toBe("");
  });
});

describe("PostToolUse-tenancy.sh", () => {
  it("warns the agent when a retired tenant term appears outside the bridge files", () => {
    const r = runHook(
      "tenancy",
      file("src/modules/widgets/service.ts", "const workspace_id = 1;\n"),
    );
    expect(r.status).toBe(0);
    expect(r.context).toContain("workspace_id");
  });

  it("allows the term in a bridge file", () => {
    const r = runHook(
      "tenancy",
      file("src/integration/resolve-organization-id.ts", "const workspace_id = 1;\n"),
    );
    expect(r.status).toBe(0);
    expect(r.out).toBe("");
  });
});

describe("hook input", () => {
  it("accepts a path relative to the repo root", () => {
    file("src/modules/widgets/routes.ts");
    const r = runHook("routes", "src/modules/widgets/routes.ts");
    expect(r.context).toContain("schemas.ts");
  });

  it("ignores files outside the repo", () => {
    const r = runHook("tenancy", join(tmpdir(), "elsewhere", "src", "x.ts"));
    expect(r.status).toBe(0);
    expect(r.out).toBe("");
  });

  it("exits 0 with no output on empty stdin", () => {
    const r = runHook("routes", null);
    expect(r.status).toBe(0);
    expect(r.out).toBe("");
  });
});
