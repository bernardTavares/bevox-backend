/**
 * Which organization statuses embedded access accepts, asking for a grant
 * and redeeming it: an active and a suspended organization (people keep
 * working while the AI is quiet); never a disabled or a deleted one.
 */
import { describe, expect, it } from "vitest";

import { organizationOpenToEmbed } from "@/modules/embed/grants.js";

describe("organizationOpenToEmbed", () => {
  it.each(["active", "suspended"])("accepts an organization that is %s", (status) => {
    expect(organizationOpenToEmbed(status)).toBe(true);
  });

  it.each(["disabled", "deleted", "", "ACTIVE", "unknown"])("refuses the status %j", (status) => {
    expect(organizationOpenToEmbed(status)).toBe(false);
  });
});
