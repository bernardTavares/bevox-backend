/**
 * Reads ops Módulo 17 (B4) — cross-org, requireStaff (qualquer role:
 * observer+support+admin).
 *
 * The audit export is the only read restricted to bevox_admin.
 */
import type { FastifyInstance, FastifyPluginAsync } from "fastify";

import { errors } from "@/shared/errors.js";
import { STAFF_ROLES } from "@/plugins/staff-auth.js";
import { AUDIT_EXPORT_MAX_ROWS, auditEventsToCsv } from "./audit-export.js";
import { readHarnessHealth } from "./harness-health.js";
import {
  auditExportQuerySchema,
  auditQuerySchema,
  idParam,
  listQuerySchema,
  paginated,
  paginationSchema,
  windowQuerySchema,
} from "./schemas.js";
import * as repo from "./read.repository.js";

const plugin: FastifyPluginAsync = async (app: FastifyInstance) => {
  const guard = { preHandler: [app.requireStaff({ roles: [...STAFF_ROLES] })] };
  const B = "/api/v1/staff";

  app.get(`${B}/dashboard/overview`, guard, async (req, reply) => {
    const q = windowQuerySchema.parse(req.query);
    return reply.send(await repo.dashboardOverview(q.organization_id, q.window));
  });

  app.get(`${B}/executions`, guard, async (req, reply) => {
    const q = listQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    const { data, total } = await repo.listExecutions(q.organization_id, q, page, perPage);
    return reply.send(paginated(data, page, perPage, total));
  });

  app.get(`${B}/executions/:id`, guard, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = listQuerySchema.parse(req.query);
    const row = await repo.getExecution(q.organization_id, id);
    if (!row) throw errors.notFound("Execution", id);
    return reply.send({ execution: row });
  });

  app.get(`${B}/executions/:id/traces`, guard, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = listQuerySchema.parse(req.query);
    return reply.send(await repo.getTraces(q.organization_id, id));
  });

  app.get(`${B}/executions/:id/reasoning`, guard, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = listQuerySchema.parse(req.query);
    const r = await repo.getReasoning(q.organization_id, id);
    if (!r) throw errors.notFound("Execution", id);
    return reply.send(r);
  });

  app.get(`${B}/executions/:id/intents`, guard, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = listQuerySchema.parse(req.query);
    const r = await repo.getIntents(q.organization_id, id);
    if (!r) throw errors.notFound("Execution", id);
    return reply.send(r);
  });

  app.get(`${B}/conversations/:id/executions`, guard, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = listQuerySchema.parse(req.query);
    return reply.send(await repo.listConversationExecutions(q.organization_id, id));
  });

  app.get(`${B}/windows`, guard, async (req, reply) => {
    const q = listQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    const { data, total } = await repo.listWindows(q.organization_id, q, page, perPage);
    return reply.send(paginated(data, page, perPage, total));
  });

  app.get(`${B}/windows/:id`, guard, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = listQuerySchema.parse(req.query);
    const w = await repo.getWindow(q.organization_id, id);
    if (!w) throw errors.notFound("Window", id);
    return reply.send({ window: w });
  });

  app.get(`${B}/dead-letters`, guard, async (req, reply) => {
    const q = listQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    const { data, total } = await repo.listDeadLetters(q.organization_id, q, page, perPage);
    return reply.send(paginated(data, page, perPage, total));
  });

  app.get(`${B}/organization-health`, guard, async (req, reply) => {
    const q = windowQuerySchema.parse(req.query);
    return reply.send(await repo.organizationHealth(q.organization_id, q.window));
  });

  // Is the harness up: its live instances, the dispatch queue and the last
  // completion. No parameters; reads only.
  app.get(`${B}/harness-health`, guard, async (_req, reply) => {
    return reply.send(await readHarnessHealth());
  });

  app.get(`${B}/audit-events`, guard, async (req, reply) => {
    const q = auditQuerySchema.parse(req.query);
    const { page, perPage } = paginationSchema.parse(req.query);
    const { data, total } = await repo.listAuditEvents(q, page, perPage);
    return reply.send(paginated(data, page, perPage, total));
  });

  // Bulk extraction of an audit trail: admin only, one organization at a time.
  const adminOnly = { preHandler: [app.requireStaff({ roles: ["bevox_admin"] })] };

  app.get(`${B}/audit-events/export`, adminOnly, async (req, reply) => {
    const { format, ...filters } = auditExportQuerySchema.parse(req.query);
    const events = await repo.exportAuditEvents(filters, AUDIT_EXPORT_MAX_ROWS + 1);
    if (events.length > AUDIT_EXPORT_MAX_ROWS) {
      throw errors.invalidInput("Too many audit events for one export; narrow the filters", {
        max_rows: AUDIT_EXPORT_MAX_ROWS,
      });
    }
    await repo.recordAuditExport({
      organizationId: filters.organization_id,
      staffId: req.staff!.staff_id,
      format,
      filters,
      rowCount: events.length,
    });
    const day = new Date().toISOString().slice(0, 10);
    void reply
      .header(
        "Content-Disposition",
        `attachment; filename="audit-events-${filters.organization_id}-${day}.${format}"`,
      )
      .header("Cache-Control", "no-store");
    if (format === "json") {
      return reply
        .type("application/json; charset=utf-8")
        .send({ data: events, count: events.length });
    }
    return reply.type("text/csv; charset=utf-8").send(auditEventsToCsv(events));
  });
};

export const staffOpsReadRoutes = plugin;
