/**
 * Unit test: publishExecutionUpdated, the one helper every status change of
 * an execution goes through. It publishes `execution.updated` on the
 * organization channel, and it is best effort: a publish that Redis refuses
 * is logged at warn level (execution id and status only, never the payload)
 * and never reaches the caller.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  publish: vi.fn<(channel: string, message: string) => Promise<number>>(async () => 1),
  warn: vi.fn(),
}));

vi.mock("@/lib/redis.js", () => ({
  getRedis: () => ({ publish: mocks.publish }),
}));
vi.mock("@/shared/logger.js", () => ({
  logger: () => ({ warn: mocks.warn, error: vi.fn(), info: vi.fn() }),
}));

import { publishExecutionUpdated } from "@/modules/realtime/publish.js";

const ORG = "00000000-0000-7000-8000-00000000000a";
const EXEC = "00000000-0000-7000-8000-00000000000b";

beforeEach(() => {
  mocks.publish.mockReset();
  mocks.publish.mockResolvedValue(1);
  mocks.warn.mockReset();
});

describe("publishExecutionUpdated", () => {
  it("publishes execution.updated with execution_id and status on the organization channel", async () => {
    await publishExecutionUpdated(ORG, EXEC, "processing");

    expect(mocks.publish).toHaveBeenCalledTimes(1);
    const [channel, message] = mocks.publish.mock.calls[0]!;
    expect(channel).toBe(`realtime:${ORG}`);
    const event = JSON.parse(message) as { type: string; data: unknown; ts: string };
    expect(event.type).toBe("execution.updated");
    expect(event.data).toEqual({ execution_id: EXEC, status: "processing" });
    expect(typeof event.ts).toBe("string");
  });

  it("carries the extra fields, without letting them override execution_id or status", async () => {
    await publishExecutionUpdated(ORG, EXEC, "waiting_approval", {
      suggestion_type: "reply",
      status: "something-else",
    });

    const event = JSON.parse(mocks.publish.mock.calls[0]![1]) as { data: unknown };
    expect(event.data).toEqual({
      execution_id: EXEC,
      status: "waiting_approval",
      suggestion_type: "reply",
    });
  });

  it("does not throw when the publish rejects, and logs a warning with the execution id only", async () => {
    mocks.publish.mockRejectedValueOnce(new Error("Connection is closed."));

    await expect(publishExecutionUpdated(ORG, EXEC, "done")).resolves.toBeUndefined();

    expect(mocks.warn).toHaveBeenCalledTimes(1);
    const [fields] = mocks.warn.mock.calls[0]! as [Record<string, unknown>];
    expect(fields).toMatchObject({ execution_id: EXEC, status: "done" });
    expect(JSON.stringify(fields)).not.toContain("execution.updated");
  });

  it("does not throw when the Redis client itself throws", async () => {
    mocks.publish.mockImplementationOnce(() => {
      throw new Error("client not ready");
    });

    await expect(publishExecutionUpdated(ORG, EXEC, "error")).resolves.toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledTimes(1);
  });
});
