/**
 * Unit — the mode a dispatch writes for the harness (`modeForHarness`,
 * src/integration/harness-dispatcher.ts).
 *
 * In `autonomous_supervised` the harness makes the bookings, moves and
 * cancels itself; in the two other modes it proposes them. The dispatch
 * therefore never writes the first. That the execution keeps the business's
 * own mode is held against a database: test/integration/alone-agenda-waits.test.ts.
 */
import { describe, expect, it } from "vitest";

import { ExecutionModeSchema } from "@/integration/harness-dispatch.schema.js";
import { modeForHarness } from "@/integration/harness-dispatcher.js";

describe("the mode a dispatch writes for the harness", () => {
  it("is one in which the harness proposes, for every mode a business may have", () => {
    const written = Object.fromEntries(
      ExecutionModeSchema.options.map((mode) => [mode, modeForHarness(mode)]),
    );
    expect(written).toEqual({
      manual_assisted: "manual_assisted",
      copilot: "copilot",
      autonomous_supervised: "manual_assisted",
    });
  });
});
