/**
 * Unit — the knowledge requests queue of src/lib/queues.ts: the queue the
 * backend produces and the harness consumes (harness contract 1.3.0). The
 * queue library and the Redis connection are replaced by recorders.
 *
 *  - its name comes from `KNOWLEDGE_REQUESTS_QUEUE_NAME`;
 *  - a job without options of its own gets the ones the contract recommends,
 *    and a reconcile is tried once;
 *  - a request that calls a model for a person who waits has its own options;
 *  - a triage, which carries customer speech, is removed once it is done;
 *  - `knowledgeRequestsQueueReady` says whether the queue is connected now;
 *  - `closeQueues` closes it and its connection.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeQueue {
  name: string;
  opts: { connection: FakeConnection; defaultJobOptions?: unknown };
  on: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}
interface FakeConnection {
  status: string;
  disconnect: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  queues: [] as FakeQueue[],
  connections: [] as FakeConnection[],
  events: [] as string[],
  name: "test.knowledge.requests",
}));

vi.mock("bullmq", () => ({
  Queue: class {
    on = vi.fn();
    close = vi.fn(async () => {
      mocks.events.push("queue.close");
    });
    constructor(
      public name: string,
      public opts: FakeQueue["opts"],
    ) {
      mocks.queues.push(this as unknown as FakeQueue);
    }
  },
}));
vi.mock("@/lib/redis.js", () => ({
  createBullMQConnection: () => {
    const connection: FakeConnection = {
      status: "connecting",
      disconnect: vi.fn(() => {
        mocks.events.push("connection.disconnect");
      }),
    };
    mocks.connections.push(connection);
    return connection;
  },
}));
vi.mock("@/config/env.js", () => ({
  env: () => ({ KNOWLEDGE_REQUESTS_QUEUE_NAME: mocks.name }),
}));

import {
  __resetQueuesForTests,
  closeQueues,
  getKnowledgeRequestsQueue,
  KNOWLEDGE_AI_REQUEST_JOB_OPTIONS,
  KNOWLEDGE_AI_TRIAGE_JOB_OPTIONS,
  KNOWLEDGE_RECONCILE_JOB_OPTIONS,
  KNOWLEDGE_REQUEST_JOB_OPTIONS,
  knowledgeRequestsQueueReady,
} from "@/lib/queues.js";

beforeEach(() => {
  __resetQueuesForTests();
  mocks.queues.length = 0;
  mocks.connections.length = 0;
  mocks.events.length = 0;
  mocks.name = "test.knowledge.requests";
});

describe("the job options of a knowledge request", () => {
  it("are the ones the harness contract recommends", () => {
    expect(KNOWLEDGE_REQUEST_JOB_OPTIONS).toEqual({
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 86400 },
    });
  });

  it("a reconcile is tried once, and is otherwise the same", () => {
    expect(KNOWLEDGE_RECONCILE_JOB_OPTIONS).toEqual({
      ...KNOWLEDGE_REQUEST_JOB_OPTIONS,
      attempts: 1,
    });
  });

  it("a request a person waits for is tried twice, soon, and its job is kept one hour", () => {
    // The job carries the organization's text: done or failed, it does not stay a day.
    expect(KNOWLEDGE_AI_REQUEST_JOB_OPTIONS).toEqual({
      attempts: 2,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 3600 },
    });
  });

  it("a triage is tried three times, and its job does not stay in Redis", () => {
    // The job carries customer speech: gone as soon as it is done, and one
    // hour after it failed.
    expect(KNOWLEDGE_AI_TRIAGE_JOB_OPTIONS).toEqual({
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: { age: 3600 },
    });
  });
});

describe("getKnowledgeRequestsQueue", () => {
  it("opens one queue, named by the environment, on its own connection", () => {
    const queue = getKnowledgeRequestsQueue();

    expect(getKnowledgeRequestsQueue()).toBe(queue);
    expect(mocks.queues).toHaveLength(1);
    expect(mocks.connections).toHaveLength(1);
    expect(mocks.queues[0]!.name).toBe("test.knowledge.requests");
    expect(mocks.queues[0]!.opts.connection).toBe(mocks.connections[0]);
    expect(mocks.queues[0]!.opts.defaultJobOptions).toEqual(KNOWLEDGE_REQUEST_JOB_OPTIONS);
  });

  it("listens for the queue's errors, so a connection error is not printed", () => {
    getKnowledgeRequestsQueue();
    const [event, listener] = mocks.queues[0]!.on.mock.calls[0]! as [string, (e: Error) => void];
    expect(event).toBe("error");
    expect(() => listener(new Error("connect ECONNREFUSED"))).not.toThrow();
  });

  it("takes another name from the environment", () => {
    mocks.name = "other.knowledge.requests";
    getKnowledgeRequestsQueue();
    expect(mocks.queues[0]!.name).toBe("other.knowledge.requests");
  });
});

describe("knowledgeRequestsQueueReady", () => {
  it("is false before the queue was opened, and opens nothing", () => {
    expect(knowledgeRequestsQueueReady()).toBe(false);
    expect(mocks.queues).toHaveLength(0);
  });

  it("follows the connection", () => {
    getKnowledgeRequestsQueue();
    expect(knowledgeRequestsQueueReady()).toBe(false);
    mocks.connections[0]!.status = "ready";
    expect(knowledgeRequestsQueueReady()).toBe(true);
    mocks.connections[0]!.status = "reconnecting";
    expect(knowledgeRequestsQueueReady()).toBe(false);
  });
});

describe("closeQueues", () => {
  it("closes the queue, then its connection, and forgets both", async () => {
    getKnowledgeRequestsQueue();
    mocks.connections[0]!.status = "ready";

    await closeQueues();

    expect(mocks.events).toEqual(["queue.close", "connection.disconnect"]);
    expect(knowledgeRequestsQueueReady()).toBe(false);
    // The next use opens a new one.
    getKnowledgeRequestsQueue();
    expect(mocks.queues).toHaveLength(2);
  });

  it("does nothing for a queue that was never opened", async () => {
    await closeQueues();
    expect(mocks.events).toEqual([]);
    expect(mocks.queues).toHaveLength(0);
  });
});
