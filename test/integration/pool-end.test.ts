/**
 * `pool.end()` in the integration tests resolves once its connections are
 * closed (`setup/pool-end.ts`), so a file can stop its database right after.
 */
import pg from "pg";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let container: StartedTestContainer | undefined;
let connectionString: string;

beforeAll(async () => {
  container = await new GenericContainer("postgres:17-alpine")
    .withEnvironment({ POSTGRES_USER: "bevox", POSTGRES_PASSWORD: "bevox_test_password" })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  connectionString = `postgres://bevox:bevox_test_password@${container.getHost()}:${container.getMappedPort(5432)}/bevox`;
});

afterAll(async () => {
  await container?.stop();
});

describe("the end of a pool", () => {
  it("waits for every connection to close", async () => {
    const pool = new pg.Pool({ connectionString, max: 4 });
    let closed = 0;
    pool.on("remove", () => (closed += 1));
    await Promise.all(Array.from({ length: 4 }, () => pool.query("SELECT pg_sleep(0.05)")));
    expect(pool.totalCount).toBe(4);

    await pool.end();

    expect(closed).toBe(4);
  });

  it("ends a pool that never connected", async () => {
    await new pg.Pool({ connectionString }).end();
  });
});
