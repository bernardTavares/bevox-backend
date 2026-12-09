-- Hand-written data migration (created with `drizzle-kit generate --custom`):
-- there is no schema change, only data. Before this release the dispatcher
-- never wrote executions.buffer_window_id, so the staff reads could not find
-- the window of an execution. This fills the column for past executions.
-- Nothing to undo: the values written are true links.
--
-- 1. An execution dispatched by a cutoff is the latest_execution_id of the
--    window that cutoff closed (only the cutoff writes a non-null value there,
--    once per window, with a new execution).
UPDATE "executions" e
   SET "buffer_window_id" = bw."id"
  FROM "buffer_windows" bw
 WHERE bw."latest_execution_id" = e."id"
   AND e."buffer_window_id" IS NULL;
--> statement-breakpoint
-- 2. A staff replay answers the window of the execution it replays;
--    original_execution_id always points at the root of the lineage.
UPDATE "executions" e
   SET "buffer_window_id" = root."buffer_window_id"
  FROM "executions" root
 WHERE e."original_execution_id" = root."id"
   AND e."buffer_window_id" IS NULL
   AND root."buffer_window_id" IS NOT NULL;
