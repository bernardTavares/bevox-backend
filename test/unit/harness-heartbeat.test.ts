/**
 * Reading the heartbeat of the harness instances (harness contract 1.2.0):
 * the index says where to look, the key says the instance is alive.
 */
import { describe, expect, it, vi } from "vitest";

import {
  HEARTBEAT_INDEX_KEY,
  HEARTBEAT_KEY_PREFIX,
  type HeartbeatRedis,
  readHarnessInstances,
} from "@/integration/harness-heartbeat.js";

const A = "6f0c1d0e-6f0a-4a3e-9d55-2f1f0f6f7a11";
const B = "6f0c1d0e-6f0a-4a3e-9d55-2f1f0f6f7a22";
const C = "6f0c1d0e-6f0a-4a3e-9d55-2f1f0f6f7a33";

function beat(instanceId: string, startedAt: string, overrides: Record<string, unknown> = {}) {
  return {
    instance_id: instanceId,
    version: "0.1.0",
    contract_version: "1.2.0",
    started_at: startedAt,
    beat_at: "2026-12-09T14:05:15.000Z",
    ...overrides,
  };
}

/** A fake Redis: the index (most recent first) and the keys that exist. */
function fakeRedis(index: string[], values: Record<string, string>) {
  const zrevrange = vi.fn(async (_key: string, start: number, stop: number) =>
    index.slice(start, stop + 1),
  );
  const mget = vi.fn(async (...keys: string[]) => keys.map((key) => values[key] ?? null));
  const redis: HeartbeatRedis = { zrevrange, mget };
  return { redis, zrevrange, mget };
}

describe("readHarnessInstances", () => {
  it("returns an empty list for an empty index and does not call mget", async () => {
    const { redis, zrevrange, mget } = fakeRedis([], {});
    await expect(readHarnessInstances(redis)).resolves.toEqual([]);
    expect(zrevrange).toHaveBeenCalledWith(HEARTBEAT_INDEX_KEY, 0, 99);
    expect(mget).not.toHaveBeenCalled();
  });

  it("returns the instances with a key, ordered by started_at then instance_id", async () => {
    const late = beat(A, "2026-12-09T14:00:00.000Z");
    const early = beat(C, "2026-12-09T13:00:00.000Z");
    const sameStartAsLate = beat(B, "2026-12-09T14:00:00.000Z");
    const { redis, mget } = fakeRedis([A, C, B], {
      [`${HEARTBEAT_KEY_PREFIX}${A}`]: JSON.stringify(late),
      [`${HEARTBEAT_KEY_PREFIX}${B}`]: JSON.stringify(sameStartAsLate),
      [`${HEARTBEAT_KEY_PREFIX}${C}`]: JSON.stringify(early),
    });
    const instances = await readHarnessInstances(redis);
    expect(instances).toEqual([early, late, sameStartAsLate]);
    // One round trip for all the keys.
    expect(mget).toHaveBeenCalledTimes(1);
    expect(mget).toHaveBeenCalledWith(
      `${HEARTBEAT_KEY_PREFIX}${A}`,
      `${HEARTBEAT_KEY_PREFIX}${C}`,
      `${HEARTBEAT_KEY_PREFIX}${B}`,
    );
  });

  it("ignores an id of the index whose key is gone (a stopped instance)", async () => {
    const { redis } = fakeRedis([A, B], {
      [`${HEARTBEAT_KEY_PREFIX}${A}`]: JSON.stringify(beat(A, "2026-12-09T14:00:00.000Z")),
    });
    const instances = await readHarnessInstances(redis);
    expect(instances.map((i) => i.instance_id)).toEqual([A]);
  });

  it.each([
    ["not JSON", "{not json"],
    ["JSON that is not an object", "42"],
    ["a missing field", JSON.stringify({ instance_id: B, version: "0.1.0" })],
    [
      "a version too long",
      JSON.stringify(beat(B, "2026-12-09T14:00:00.000Z", { version: "x".repeat(61) })),
    ],
    ["an empty instance_id", JSON.stringify(beat("", "2026-12-09T14:00:00.000Z"))],
    ["a started_at that is not a date-time", JSON.stringify(beat(B, "yesterday"))],
    [
      "a contract_version too long",
      JSON.stringify(beat(B, "2026-12-09T14:00:00.000Z", { contract_version: "1".repeat(21) })),
    ],
  ])("ignores a value with %s", async (_label, value) => {
    const { redis } = fakeRedis([A, B], {
      [`${HEARTBEAT_KEY_PREFIX}${A}`]: JSON.stringify(beat(A, "2026-12-09T14:00:00.000Z")),
      [`${HEARTBEAT_KEY_PREFIX}${B}`]: value,
    });
    const instances = await readHarnessInstances(redis);
    expect(instances.map((i) => i.instance_id)).toEqual([A]);
  });

  it("drops a field the contract does not declare", async () => {
    const { redis } = fakeRedis([A], {
      [`${HEARTBEAT_KEY_PREFIX}${A}`]: JSON.stringify({
        ...beat(A, "2026-12-09T14:00:00.000Z"),
        extra: "x",
      }),
    });
    const [instance] = await readHarnessInstances(redis);
    expect(instance).not.toHaveProperty("extra");
  });

  it("reads at most 100 ids from the index", async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `instance-${String(i).padStart(3, "0")}`);
    const values = Object.fromEntries(
      ids.map((id) => [
        `${HEARTBEAT_KEY_PREFIX}${id}`,
        JSON.stringify(beat(id, "2026-12-09T14:00:00.000Z")),
      ]),
    );
    const { redis, zrevrange, mget } = fakeRedis(ids, values);
    const instances = await readHarnessInstances(redis);
    expect(zrevrange).toHaveBeenCalledWith(HEARTBEAT_INDEX_KEY, 0, 99);
    expect(mget.mock.calls[0]).toHaveLength(100);
    expect(instances).toHaveLength(100);
  });
});
