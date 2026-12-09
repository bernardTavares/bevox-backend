/**
 * Harness health for the staff: the state rule, and the read assembled from
 * fake sources (heartbeat, dispatch queue, last completion).
 */
import { describe, expect, it, vi } from "vitest";

import { loadEnv } from "@/config/env.js";
import { HEARTBEAT_KEY_PREFIX } from "@/integration/harness-heartbeat.js";
import {
  type HarnessHealthSources,
  harnessStatus,
  readHarnessHealth,
} from "@/modules/staff-ops/harness-health.js";
import { AppError } from "@/shared/errors.js";

describe("harnessStatus", () => {
  const limit = 60;

  it("is down with no live instance, even with an empty queue", () => {
    expect(
      harnessStatus({
        liveInstances: 0,
        oldestWaitingAgeSeconds: null,
        queueWaitDegradedSeconds: limit,
      }),
    ).toBe("down");
  });

  it("is ok with an instance and an empty queue", () => {
    expect(
      harnessStatus({
        liveInstances: 1,
        oldestWaitingAgeSeconds: null,
        queueWaitDegradedSeconds: limit,
      }),
    ).toBe("ok");
  });

  it("is ok when the oldest job has waited exactly the limit", () => {
    expect(
      harnessStatus({
        liveInstances: 1,
        oldestWaitingAgeSeconds: 60,
        queueWaitDegradedSeconds: limit,
      }),
    ).toBe("ok");
  });

  it("is degraded one second above the limit", () => {
    expect(
      harnessStatus({
        liveInstances: 2,
        oldestWaitingAgeSeconds: 61,
        queueWaitDegradedSeconds: limit,
      }),
    ).toBe("degraded");
  });

  it("is down with no instance and a stuck queue", () => {
    expect(
      harnessStatus({
        liveInstances: 0,
        oldestWaitingAgeSeconds: 3600,
        queueWaitDegradedSeconds: limit,
      }),
    ).toBe("down");
  });
});

describe("HARNESS_QUEUE_WAIT_DEGRADED_SECONDS", () => {
  const base = { DATABASE_URL: "postgresql://localhost/db", REDIS_URL: "redis://localhost:6379" };

  it("defaults to 60 seconds", () => {
    expect(loadEnv({ ...base } as NodeJS.ProcessEnv).HARNESS_QUEUE_WAIT_DEGRADED_SECONDS).toBe(60);
  });

  it("accepts 1 to 86400 seconds", () => {
    for (const value of ["1", "86400"]) {
      const cfg = loadEnv({
        ...base,
        HARNESS_QUEUE_WAIT_DEGRADED_SECONDS: value,
      } as NodeJS.ProcessEnv);
      expect(cfg.HARNESS_QUEUE_WAIT_DEGRADED_SECONDS).toBe(Number(value));
    }
  });

  it.each(["0", "86401", "1.5", "soon"])("refuses %s", (value) => {
    expect(() =>
      loadEnv({ ...base, HARNESS_QUEUE_WAIT_DEGRADED_SECONDS: value } as NodeJS.ProcessEnv),
    ).toThrow();
  });
});

// ----- The whole read, from fake sources -----

const NOW = new Date("2026-12-09T14:05:20.000Z");
const INSTANCE = "6f0c1d0e-6f0a-4a3e-9d55-2f1f0f6f7a11";

function heartbeat(contractVersion = "1.2.0") {
  return JSON.stringify({
    instance_id: INSTANCE,
    version: "0.1.0",
    contract_version: contractVersion,
    started_at: "2026-12-09T14:00:00.000Z",
    beat_at: "2026-12-09T14:05:15.000Z",
  });
}

function sources(overrides: Partial<HarnessHealthSources> = {}): HarnessHealthSources {
  return {
    redis: {
      zrevrange: vi.fn(async () => [INSTANCE]),
      mget: vi.fn(async () => [heartbeat()]),
    },
    queue: {
      getJobCounts: vi.fn(async () => ({ waiting: 0, active: 1, delayed: 0, failed: 3 })),
      getWaiting: vi.fn(async () => []),
    },
    lastCompletedAt: vi.fn(async () => new Date("2026-12-09T14:04:58.000Z")),
    queueWaitDegradedSeconds: 60,
    now: () => NOW,
    ...overrides,
  };
}

describe("readHarnessHealth", () => {
  it("answers every field of the format", async () => {
    const s = sources();
    await expect(readHarnessHealth(s)).resolves.toEqual({
      status: "ok",
      checked_at: "2026-12-09T14:05:20.000Z",
      expected_contract_version: "1.2.0",
      queue_wait_degraded_seconds: 60,
      instances: [
        {
          instance_id: INSTANCE,
          version: "0.1.0",
          contract_version: "1.2.0",
          contract_matches: true,
          started_at: "2026-12-09T14:00:00.000Z",
          last_beat_at: "2026-12-09T14:05:15.000Z",
        },
      ],
      queue: { waiting: 0, active: 1, delayed: 0, failed: 3, oldest_waiting_age_seconds: null },
      last_completed_at: "2026-12-09T14:04:58.000Z",
    });
    expect(s.queue.getJobCounts).toHaveBeenCalledWith("waiting", "active", "delayed", "failed");
    expect(s.redis.mget).toHaveBeenCalledWith(`${HEARTBEAT_KEY_PREFIX}${INSTANCE}`);
  });

  it("marks an instance on another contract version", async () => {
    const s = sources({
      redis: {
        zrevrange: vi.fn(async () => [INSTANCE]),
        mget: vi.fn(async () => [heartbeat("1.1.0")]),
      },
    });
    const out = await readHarnessHealth(s);
    expect(out.instances[0]?.contract_matches).toBe(false);
    expect(out.instances[0]?.contract_version).toBe("1.1.0");
    expect(out.expected_contract_version).toBe("1.2.0");
  });

  it("is down with no instance, and last_completed_at is null with no completion", async () => {
    const s = sources({
      redis: { zrevrange: vi.fn(async () => []), mget: vi.fn(async () => []) },
      lastCompletedAt: vi.fn(async () => null),
    });
    const out = await readHarnessHealth(s);
    expect(out.status).toBe("down");
    expect(out.instances).toEqual([]);
    expect(out.last_completed_at).toBeNull();
  });

  it("asks the queue for the job at the head of the wait list, and ages it in whole seconds", async () => {
    const getWaiting = vi.fn(async () => [{ timestamp: NOW.getTime() - 90_500 }]);
    const s = sources({
      queue: {
        getJobCounts: vi.fn(async () => ({ waiting: 2, active: 0, delayed: 0, failed: 0 })),
        getWaiting,
      },
    });
    const out = await readHarnessHealth(s);
    expect(getWaiting).toHaveBeenCalledWith(0, 0);
    expect(out.queue.oldest_waiting_age_seconds).toBe(90);
    expect(out.queue.waiting).toBe(2);
    expect(out.status).toBe("degraded");
  });

  it("never answers a negative age", async () => {
    const s = sources({
      queue: {
        getJobCounts: vi.fn(async () => ({ waiting: 1, active: 0, delayed: 0, failed: 0 })),
        getWaiting: vi.fn(async () => [{ timestamp: NOW.getTime() + 5_000 }]),
      },
    });
    expect((await readHarnessHealth(s)).queue.oldest_waiting_age_seconds).toBe(0);
  });

  it("answers a null age when the waiting job is gone before it is read", async () => {
    const s = sources({
      queue: {
        getJobCounts: vi.fn(async () => ({ waiting: 1, active: 0, delayed: 0, failed: 0 })),
        getWaiting: vi.fn(async () => [undefined]),
      },
    });
    expect((await readHarnessHealth(s)).queue.oldest_waiting_age_seconds).toBeNull();
  });

  it.each([
    [
      "Redis",
      {
        redis: {
          zrevrange: vi.fn(async () => {
            throw new Error("connection refused");
          }),
          mget: vi.fn(),
        },
      },
    ],
    [
      "the queue counts",
      {
        queue: {
          getJobCounts: vi.fn(async () => {
            throw new Error("connection refused");
          }),
          getWaiting: vi.fn(async () => []),
        },
      },
    ],
    [
      "the waiting job",
      {
        queue: {
          getJobCounts: vi.fn(async () => ({ waiting: 1, active: 0, delayed: 0, failed: 0 })),
          getWaiting: vi.fn(async () => {
            throw new Error("connection refused");
          }),
        },
      },
    ],
  ])("answers 503 HARNESS_HEALTH_UNAVAILABLE when %s fails", async (_label, broken) => {
    const err = await readHarnessHealth(sources(broken as Partial<HarnessHealthSources>)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).httpStatus).toBe(503);
    expect((err as AppError).code).toBe("HARNESS_HEALTH_UNAVAILABLE");
  });

  it("answers 503 when Redis does not answer in time", async () => {
    vi.useFakeTimers();
    try {
      const s = sources({
        redis: { zrevrange: vi.fn(() => new Promise<string[]>(() => {})), mget: vi.fn() },
      });
      const pending = readHarnessHealth(s).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      const err = await pending;
      expect((err as AppError).code).toBe("HARNESS_HEALTH_UNAVAILABLE");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not put a heartbeat value in the error", async () => {
    const s = sources({
      redis: {
        zrevrange: vi.fn(async () => [INSTANCE]),
        mget: vi.fn(async () => ["value-that-must-not-leave"]),
      },
      queue: {
        getJobCounts: vi.fn(async () => {
          throw new Error("connection refused");
        }),
        getWaiting: vi.fn(async () => []),
      },
    });
    const err = (await readHarnessHealth(s).catch((e: unknown) => e)) as AppError;
    expect(JSON.stringify({ message: err.message, details: err.details })).not.toContain(
      "value-that-must-not-leave",
    );
  });
});
