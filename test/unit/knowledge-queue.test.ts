/**
 * Unit — the two knowledge queues of src/lib/queues.ts the backend produces
 * and the harness consumes: the requests queue (harness contract 1.3.0) and
 * the batch queue of the long requests (1.5.0). The queue library and the
 * Redis connection are replaced by recorders.
 *
 *  - the name of each comes from the environment
 *    (`KNOWLEDGE_REQUESTS_QUEUE_NAME`, `KNOWLEDGE_BATCH_QUEUE_NAME`);
 *  - a job without options of its own gets the ones the contract recommends,
 *    and a reconcile is tried once;
 *  - a request that calls a model for a person who waits has its own options;
 *  - a triage, which carries customer speech, is removed once it is done;
 *  - a request of the batch queue is tried once;
 *  - `knowledgeRequestsQueueReady` and `knowledgeBatchQueueReady` say whether
 *    each queue is connected now;
 *  - `closeQueues` closes each queue that was opened, and its connection.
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
  batchName: "test.knowledge.batch",
}));

vi.mock("bullmq", () => ({
  Queue: class {
    on = vi.fn();
    close = vi.fn(async () => {
      mocks.events.push(`queue.close ${this.name}`);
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
        mocks.events.push(`connection.disconnect ${mocks.connections.indexOf(connection)}`);
      }),
    };
    mocks.connections.push(connection);
    return connection;
  },
}));
vi.mock("@/config/env.js", () => ({
  env: () => ({
    KNOWLEDGE_REQUESTS_QUEUE_NAME: mocks.name,
    KNOWLEDGE_BATCH_QUEUE_NAME: mocks.batchName,
  }),
}));

import {
  __resetQueuesForTests,
  closeQueues,
  getKnowledgeBatchQueue,
  getKnowledgeRequestsQueue,
  KNOWLEDGE_AI_REQUEST_JOB_OPTIONS,
  KNOWLEDGE_AI_TRIAGE_JOB_OPTIONS,
  KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS,
  KNOWLEDGE_RECONCILE_JOB_OPTIONS,
  KNOWLEDGE_REQUEST_JOB_OPTIONS,
  knowledgeBatchQueueReady,
  knowledgeRequestsQueueReady,
} from "@/lib/queues.js";

beforeEach(() => {
  __resetQueuesForTests();
  mocks.queues.length = 0;
  mocks.connections.length = 0;
  mocks.events.length = 0;
  mocks.name = "test.knowledge.requests";
  mocks.batchName = "test.knowledge.batch";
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

  it("a request of the batch queue is tried once, and is kept one hour, done or failed", () => {
    // Each attempt repeats the whole task and pays for it again: no retry,
    // and so no backoff. The job carries what the organization wrote.
    expect(KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS).toEqual({
      attempts: 1,
      removeOnComplete: { age: 3600 },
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

describe("getKnowledgeBatchQueue", () => {
  it("opens one queue, named by the environment, on its own connection", () => {
    const queue = getKnowledgeBatchQueue();

    expect(getKnowledgeBatchQueue()).toBe(queue);
    expect(mocks.queues).toHaveLength(1);
    expect(mocks.connections).toHaveLength(1);
    expect(mocks.queues[0]!.name).toBe("test.knowledge.batch");
    expect(mocks.queues[0]!.opts.connection).toBe(mocks.connections[0]);
    expect(mocks.queues[0]!.opts.defaultJobOptions).toEqual(KNOWLEDGE_BATCH_REQUEST_JOB_OPTIONS);
  });

  it("is another queue than the requests queue, on another connection", () => {
    const requests = getKnowledgeRequestsQueue();
    const batch = getKnowledgeBatchQueue();

    expect(batch).not.toBe(requests);
    expect(mocks.queues.map((queue) => queue.name)).toEqual([
      "test.knowledge.requests",
      "test.knowledge.batch",
    ]);
    expect(mocks.connections).toHaveLength(2);
    expect(mocks.queues[1]!.opts.connection).toBe(mocks.connections[1]);
    expect(mocks.queues[1]!.opts.connection).not.toBe(mocks.queues[0]!.opts.connection);
  });

  it("listens for the queue's errors, so a connection error is not printed", () => {
    getKnowledgeBatchQueue();
    const [event, listener] = mocks.queues[0]!.on.mock.calls[0]! as [string, (e: Error) => void];
    expect(event).toBe("error");
    expect(() => listener(new Error("connect ECONNREFUSED"))).not.toThrow();
  });

  it("takes another name from the environment", () => {
    mocks.batchName = "other.knowledge.batch";
    getKnowledgeBatchQueue();
    expect(mocks.queues[0]!.name).toBe("other.knowledge.batch");
  });
});

describe("knowledgeBatchQueueReady", () => {
  it("is false before the queue was opened, and opens nothing", () => {
    expect(knowledgeBatchQueueReady()).toBe(false);
    expect(mocks.queues).toHaveLength(0);
  });

  it("follows its own connection, not the one of the requests queue", () => {
    getKnowledgeRequestsQueue();
    getKnowledgeBatchQueue();
    mocks.connections[0]!.status = "ready";
    expect(knowledgeRequestsQueueReady()).toBe(true);
    expect(knowledgeBatchQueueReady()).toBe(false);

    mocks.connections[1]!.status = "ready";
    expect(knowledgeBatchQueueReady()).toBe(true);
    mocks.connections[0]!.status = "reconnecting";
    expect(knowledgeRequestsQueueReady()).toBe(false);
    expect(knowledgeBatchQueueReady()).toBe(true);
    mocks.connections[1]!.status = "end";
    expect(knowledgeBatchQueueReady()).toBe(false);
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

    expect(mocks.events).toEqual([
      "queue.close test.knowledge.requests",
      "connection.disconnect 0",
    ]);
    expect(knowledgeRequestsQueueReady()).toBe(false);
    // The next use opens a new one.
    getKnowledgeRequestsQueue();
    expect(mocks.queues).toHaveLength(2);
  });

  it("closes the batch queue, then its connection, and forgets both", async () => {
    getKnowledgeBatchQueue();
    mocks.connections[0]!.status = "ready";

    await closeQueues();

    expect(mocks.events).toEqual(["queue.close test.knowledge.batch", "connection.disconnect 0"]);
    expect(knowledgeBatchQueueReady()).toBe(false);
    // The next use opens a new one.
    getKnowledgeBatchQueue();
    expect(mocks.queues).toHaveLength(2);
  });

  it("closes both knowledge queues when both were opened, each before its connection", async () => {
    getKnowledgeRequestsQueue();
    getKnowledgeBatchQueue();

    await closeQueues();

    expect([...mocks.events].sort()).toEqual([
      "connection.disconnect 0",
      "connection.disconnect 1",
      "queue.close test.knowledge.batch",
      "queue.close test.knowledge.requests",
    ]);
    expect(mocks.events.indexOf("queue.close test.knowledge.requests")).toBeLessThan(
      mocks.events.indexOf("connection.disconnect 0"),
    );
    expect(mocks.events.indexOf("queue.close test.knowledge.batch")).toBeLessThan(
      mocks.events.indexOf("connection.disconnect 1"),
    );
    expect(knowledgeRequestsQueueReady()).toBe(false);
    expect(knowledgeBatchQueueReady()).toBe(false);
  });

  it("does nothing for a queue that was never opened", async () => {
    await closeQueues();
    expect(mocks.events).toEqual([]);
    expect(mocks.queues).toHaveLength(0);
  });
});
