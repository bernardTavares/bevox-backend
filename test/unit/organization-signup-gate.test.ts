/**
 * Unit — the sign-up gate (src/modules/organizations/signup-gate.ts): the
 * question a login's own creation of an organization asks before anything is
 * written. Today it lets every person through, and reads nothing.
 *
 * What a refusal does to the creation is in organization-create-own.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

import { openSignupGate } from "@/modules/organizations/signup-gate.js";

describe("openSignupGate", () => {
  it("lets every person through, with an e-mail or without one, and reads nothing", async () => {
    const execute = vi.fn();
    const tx = { execute } as unknown as Parameters<typeof openSignupGate>[0];
    for (const email of ["person@example.com", null]) {
      const person = {
        id: "00000000-0000-7000-8000-0000000000a1",
        name: "Example Person",
        email,
        language: null,
      };
      expect(await openSignupGate(tx, person)).toBe(true);
    }
    expect(execute).not.toHaveBeenCalled();
  });
});
