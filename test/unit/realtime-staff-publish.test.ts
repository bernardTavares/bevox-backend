/**
 * Unit test: publishStaffRealtime, the publisher of the staff-only events
 * (platform alerts). It publishes `{ type, data, ts }` on `realtime:staff`,
 * never on an organization channel, and it is best effort: a publish that
 * Redis refuses is logged at warn level (type and alert id only) and never
 * reaches the caller.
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

import { STAFF_REALTIME_CHANNEL, publishStaffRealtime } from "@/modules/realtime/publish.js";

const ALERT = "00000000-0000-7000-8000-0000000000a1";
const RULE = "00000000-0000-7000-8000-0000000000b1";
const ORG = "00000000-0000-7000-8000-0000000000c1";

const DATA = {
  alert_id: ALERT,
  rule_id: RULE,
  rule_kind: "error_rate",
  scope: "organization",
  organization_id: ORG,
};

beforeEach(() => {
  mocks.publish.mockReset();
  mocks.publish.mockResolvedValue(1);
  mocks.warn.mockReset();
});

describe("publishStaffRealtime", () => {
  it("publishes the event on the staff channel, not on the organization's", async () => {
    await publishStaffRealtime("alert.opened", DATA);

    expect(STAFF_REALTIME_CHANNEL).toBe("realtime:staff");
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    const [channel, message] = mocks.publish.mock.calls[0]!;
    expect(channel).toBe("realtime:staff");
    expect(channel).not.toBe(`realtime:${ORG}`);
    const event = JSON.parse(message) as { type: string; data: unknown; ts: string };
    expect(Object.keys(event).sort()).toEqual(["data", "ts", "type"]);
    expect(event.type).toBe("alert.opened");
    expect(event.data).toEqual(DATA);
    expect(Number.isNaN(Date.parse(event.ts))).toBe(false);
  });

  it("publishes alert.resolved the same way", async () => {
    await publishStaffRealtime("alert.resolved", DATA);

    const [channel, message] = mocks.publish.mock.calls[0]!;
    expect(channel).toBe("realtime:staff");
    expect((JSON.parse(message) as { type: string }).type).toBe("alert.resolved");
  });

  it("does not reject when the publish rejects, and logs the type and the alert id only", async () => {
    mocks.publish.mockRejectedValueOnce(new Error("Connection is closed."));

    await expect(publishStaffRealtime("alert.opened", DATA)).resolves.toBeUndefined();

    expect(mocks.warn).toHaveBeenCalledTimes(1);
    const [fields] = mocks.warn.mock.calls[0]! as [Record<string, unknown>];
    expect(fields).toMatchObject({ type: "alert.opened", alert_id: ALERT });
    expect(JSON.stringify(fields)).not.toContain(ORG);
    expect(JSON.stringify(fields)).not.toContain(RULE);
  });

  it("does not reject when the Redis client itself throws", async () => {
    mocks.publish.mockImplementationOnce(() => {
      throw new Error("client not ready");
    });

    await expect(publishStaffRealtime("alert.resolved", DATA)).resolves.toBeUndefined();
    expect(mocks.warn).toHaveBeenCalledTimes(1);
  });
});
