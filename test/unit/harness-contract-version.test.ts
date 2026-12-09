/**
 * The harness contract version this backend knows must be the one of the
 * vendored contract (openapi/vendor/agent-harness-v1.yaml, `info.version`).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { HARNESS_CONTRACT_VERSION } from "@/integration/harness-contract-version.js";

const root = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

/** `info.version` of the vendored YAML, read as text: no YAML parser dependency. */
function vendoredContractVersion(): string | null {
  const lines = readFileSync(resolve(root, "openapi/vendor/agent-harness-v1.yaml"), "utf8").split(
    "\n",
  );
  const info = lines.findIndex((line) => line === "info:");
  if (info === -1) return null;
  for (let i = info + 1; i < lines.length && /^(\s|$)/.test(lines[i]!); i++) {
    const match = /^ {2}version:\s*["']?([^"'\s]+)["']?\s*$/.exec(lines[i]!);
    if (match) return match[1]!;
  }
  return null;
}

describe("harness contract version", () => {
  it("equals info.version of the vendored contract", () => {
    expect(vendoredContractVersion()).not.toBeNull();
    expect(HARNESS_CONTRACT_VERSION).toBe(vendoredContractVersion());
  });
});
