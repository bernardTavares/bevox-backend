import { describe, expect, it } from "vitest";

import { cutoffJobId, cutoffReleaseJobId } from "@/modules/orchestration/constants.js";

const WINDOW = "0192f0aa-1111-7000-8000-000000000001";
const EXECUTION = "0192f0aa-2222-7000-8000-000000000002";

describe("cutoff job ids", () => {
  it("never contain ':' (BullMQ rejects such custom ids)", () => {
    expect(cutoffJobId(WINDOW, 1)).not.toContain(":");
    expect(cutoffReleaseJobId(WINDOW, EXECUTION)).not.toContain(":");
  });

  it("differ for each message of the same window", () => {
    expect(cutoffJobId(WINDOW, 1)).not.toBe(cutoffJobId(WINDOW, 2));
  });

  it("the release id never collides with a message id of the window", () => {
    const messageIds = [1, 2, 3, 10, 100].map((n) => cutoffJobId(WINDOW, n));
    expect(messageIds).not.toContain(cutoffReleaseJobId(WINDOW, EXECUTION));
  });

  it("are stable for the same inputs", () => {
    expect(cutoffJobId(WINDOW, 3)).toBe(cutoffJobId(WINDOW, 3));
    expect(cutoffReleaseJobId(WINDOW, EXECUTION)).toBe(cutoffReleaseJobId(WINDOW, EXECUTION));
  });
});
