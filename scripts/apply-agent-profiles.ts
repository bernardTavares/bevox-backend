/**
 * Ops script — writes the agent profiles of one organization.
 *
 *   pnpm agent-profiles:apply --org <organization uuid> --file <profiles.json>
 *   pnpm agent-profiles:apply --org <organization uuid> --file <profiles.json> --dry-run
 *   pnpm agent-profiles:apply --org <organization uuid> --clear
 *
 * The file is a JSON object with `agents` and `routing`, as in `agent_config`
 * of the harness contract 1.1.0. The set is validated before anything is
 * written, and replaces what the organization had. `--dry-run` validates and
 * shows what would change. `--clear` removes the profiles: the organization
 * goes back to the built-in agent.
 */

import "dotenv/config";

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { closeDb } from "@/db/client.js";
import {
  checkAgentProfiles,
  formatAgentProfilesIssue,
  type AgentProfiles,
} from "@/integration/agent-profiles.schema.js";
import {
  applyAgentProfiles,
  clearAgentProfiles,
  inspectAgentProfiles,
  type StoredAgentProfiles,
} from "@/modules/orchestration/agent-profiles.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function summarize(set: AgentProfiles | null): string {
  if (!set) return "  no profiles (built-in agent)";
  const profiles = Object.entries(set.agents).map(
    ([name, profile]) =>
      `  profile ${name}: ${profile.tools.length} tool(s), knowledge ${profile.knowledge?.mode ?? "tool"}`,
  );
  const routing = Object.entries(set.routing).map(([intent, to]) => `  ${intent} -> ${to}`);
  return [...profiles, ...routing].join("\n");
}

function summarizeStored(stored: StoredAgentProfiles): string {
  if (stored.state === "none") return summarize(null);
  if (stored.state === "valid") return summarize(stored.profiles);
  return ["  the stored set is not valid:", ...stored.issues.map((issue) => `    ${issue}`)].join(
    "\n",
  );
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      org: { type: "string" },
      file: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      clear: { type: "boolean", default: false },
    },
  });

  if (!values.org || !UUID.test(values.org)) {
    console.error("[agent-profiles] --org <organization uuid> is required");
    return 2;
  }
  if (values.clear === Boolean(values.file)) {
    console.error("[agent-profiles] give either --file <profiles.json> or --clear");
    return 2;
  }

  const current = await inspectAgentProfiles(values.org);
  console.log(
    `[agent-profiles] organization ${values.org}, stored now:\n${summarizeStored(current)}`,
  );

  if (values.clear) {
    if (values["dry-run"]) {
      console.log("[agent-profiles] dry run: the profiles would be removed");
      return 0;
    }
    await clearAgentProfiles(values.org);
    console.log("[agent-profiles] profiles removed");
    return 0;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(values.file as string, "utf8"));
  } catch (err) {
    console.error(`[agent-profiles] cannot read ${values.file}: ${(err as Error).message}`);
    return 2;
  }
  const input = raw as { agents?: unknown; routing?: unknown };
  const check = checkAgentProfiles({ agents: input.agents, routing: input.routing });
  if (!check.value) {
    console.error("[agent-profiles] the file is not valid:");
    for (const issue of check.issues) console.error(`  ${formatAgentProfilesIssue(issue)}`);
    return 1;
  }

  console.log(`[agent-profiles] the file is valid:\n${summarize(check.value)}`);
  if (values["dry-run"]) {
    console.log("[agent-profiles] dry run: nothing was written");
    return 0;
  }
  await applyAgentProfiles(values.org, check.value);
  console.log("[agent-profiles] profiles written");
  return 0;
}

main()
  .then(async (code) => {
    await closeDb();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error("[agent-profiles] failed:", err instanceof Error ? err.message : err);
    await closeDb().catch(() => {});
    process.exit(1);
  });
