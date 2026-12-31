/**
 * `pool.end()` of node-postgres resolves when it has asked its connections to
 * close, not when they are closed. A file that stops its database right after
 * could still have one open: the server's goodbye then reached a connection
 * nobody listens to, and the run failed with every test passing.
 *
 * Here `pool.end()` also waits for each connection to close.
 */
import pg from "pg";

type End = (this: pg.Pool) => Promise<void>;

const endOf = (Object.getPrototypeOf(pg.Pool.prototype) as { end: End }).end;

const endAndWait: End = async function () {
  let open = this.totalCount;
  const closed =
    open === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          this.on("remove", () => {
            open -= 1;
            if (open === 0) resolve();
          });
        });
  await endOf.call(this);
  await closed;
};

pg.Pool.prototype.end = endAndWait as typeof pg.Pool.prototype.end;
