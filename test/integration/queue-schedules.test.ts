/**
 * The cron schedules of the worker process, against a real Redis.
 *
 * BullMQ 5 kept a repeatable job under a key made from its name and pattern.
 * BullMQ 6 still runs what it finds under such a key, next to the scheduler
 * the worker declares at start, so an upgraded deployment would run every
 * sweep twice. The old key is written here as BullMQ 5.76.9 wrote it.
 */
import { createHash } from "node:crypto";

import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { scheduleCron } from "@/queue/schedule.js";

const QUEUE = "test.scan";
const JOB = "scan";
/** BullMQ 5 named a repeatable job with an md5 in hex. */
const legacyId = createHash("md5").update(JOB).digest("hex");

let container: StartedTestContainer;
let redis: Redis;
let queue: Queue;

const connect = () =>
  new Redis(container.getMappedPort(6379), container.getHost(), { maxRetriesPerRequest: null });

/** What `queue.add(JOB, {}, { repeat: { pattern } })` left in Redis with BullMQ 5. */
async function seedLegacyRepeatable(pattern: string, next: number): Promise<void> {
  const base = `bull:${QUEUE}`;
  const jobId = `repeat:${legacyId}:${next}`;
  await redis.zadd(`${base}:repeat`, next, legacyId);
  await redis.hset(`${base}:repeat:${legacyId}`, { name: JOB, pattern });
  await redis.hset(`${base}:${jobId}`, {
    name: JOB,
    data: "{}",
    delay: "1000",
    priority: "0",
    timestamp: String(next - 1000),
    rjk: legacyId,
    opts: JSON.stringify({
      prevMillis: next,
      timestamp: next - 1000,
      jobId,
      repeat: { pattern, count: 1 },
      delay: 1000,
      attempts: 0,
    }),
  });
  await redis.zadd(`${base}:delayed`, String(BigInt(next) * 4096n), jobId);
}

beforeAll(async () => {
  container = await new GenericContainer("redis:7-alpine")
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
    .start();
  redis = connect();
}, 120_000);

afterAll(async () => {
  await queue?.close();
  redis?.disconnect();
  await container?.stop();
});

beforeEach(async () => {
  await queue?.close();
  await redis.flushall();
  queue = new Queue(QUEUE, { connection: connect() });
});

describe("scheduleCron", () => {
  it("keeps one schedule, whatever the number of starts", async () => {
    await scheduleCron(queue, JOB, "*/2 * * * *");
    await scheduleCron(queue, JOB, "*/2 * * * *");

    const schedulers = await queue.getJobSchedulers();
    expect(schedulers.map((s) => [s.key, s.name, s.pattern])).toEqual([[JOB, JOB, "*/2 * * * *"]]);
    expect(await queue.getDelayedCount()).toBe(1);
  });

  it("replaces the schedule when the pattern changes", async () => {
    await scheduleCron(queue, JOB, "*/2 * * * *");
    await scheduleCron(queue, JOB, "*/5 * * * *");

    const schedulers = await queue.getJobSchedulers();
    expect(schedulers.map((s) => s.pattern)).toEqual(["*/5 * * * *"]);
    expect(await queue.getDelayedCount()).toBe(1);
  });

  it("removes the repeatable job BullMQ 5 left, with its next run", async () => {
    await seedLegacyRepeatable("*/2 * * * *", Date.now() + 60_000);

    await scheduleCron(queue, JOB, "*/2 * * * *");

    expect(await redis.zrange(`bull:${QUEUE}:repeat`, 0, -1)).toEqual([JOB]);
    expect(await queue.getDelayedCount()).toBe(1);
  });

  it("runs the sweep once a turn after the upgrade", async () => {
    const next = Math.ceil(Date.now() / 1000) * 1000 + 1000;
    await seedLegacyRepeatable("* * * * * *", next);
    await scheduleCron(queue, JOB, "* * * * * *");

    const ran: string[] = [];
    const worker = new Worker(
      QUEUE,
      async (job) => {
        ran.push(job.id ?? "");
      },
      { connection: connect() },
    );
    await expect.poll(() => ran.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
    await worker.close();

    expect(ran.filter((id) => !id.startsWith(`repeat:${JOB}:`))).toEqual([]);
  });

  it("leaves the other jobs of the queue alone", async () => {
    await queue.add("webhook", { connectionId: "example" }, { delay: 60_000, jobId: "one-off" });

    await scheduleCron(queue, JOB, "*/2 * * * *");

    expect(await queue.getJob("one-off")).toBeDefined();
    expect(await queue.getDelayedCount()).toBe(2);
  });
});
