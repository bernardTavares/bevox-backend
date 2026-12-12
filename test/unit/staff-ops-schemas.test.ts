import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import {
  paginationSchema,
  actionBodySchema,
  AUDIT_ACTOR_TYPES,
  auditQuerySchema,
  auditExportQuerySchema,
  listQuerySchema,
  windowQuerySchema,
} from "@/modules/staff-ops/schemas.js";
import { auditActorTypeEnum } from "@db/schema/_shared.js";

describe("staff-ops schemas", () => {
  it("paginationSchema clampa page≥1 perPage 1..100 default 1/20", () => {
    expect(paginationSchema.parse({})).toEqual({ page: 1, perPage: 20 });
    expect(paginationSchema.parse({ page: "0", per_page: "999" })).toEqual({
      page: 1,
      perPage: 100,
    });
    expect(paginationSchema.parse({ page: "3", per_page: "10" })).toEqual({ page: 3, perPage: 10 });
    expect(paginationSchema.parse({ page: "abc" }).page).toBe(1);
    expect(paginationSchema.parse({ page: "2.7" }).page).toBe(2);
    expect(paginationSchema.parse({ per_page: "-5" }).perPage).toBe(1);
  });
  it("actionBodySchema exige reason não-vazio", () => {
    expect(actionBodySchema.safeParse({}).success).toBe(false);
    expect(actionBodySchema.safeParse({ reason: " " }).success).toBe(false);
    expect(actionBodySchema.safeParse({ reason: "ok" }).success).toBe(true);
  });
  const ORG = "0193e45a-c5e4-7000-b000-000000000a01";

  it("auditQuerySchema accepts optional filters and rejects a malformed one", () => {
    expect(auditQuerySchema.safeParse({}).success).toBe(true);
    expect(auditQuerySchema.safeParse({ organization_id: ORG, action: "replay" }).success).toBe(
      true,
    );
    expect(auditQuerySchema.safeParse({ organization_id: "o" }).success).toBe(false);
    expect(auditQuerySchema.safeParse({ actor_type: "robot" }).success).toBe(false);
    expect(auditQuerySchema.safeParse({ date_from: "yesterday" }).success).toBe(false);
    expect(auditQuerySchema.safeParse({ date_from: "2026-12-07T10:00:00Z" }).success).toBe(true);
    expect(auditQuerySchema.safeParse({ date_from: "2026-12-07T07:00:00-03:00" }).success).toBe(
      true,
    );
  });

  it("the audit filter accepts every author the audit trail can record, and the contract says the same", () => {
    // The trail's own list. A new author added there must be a filter too.
    for (const actor of auditActorTypeEnum.enumValues) {
      expect([actor, auditQuerySchema.safeParse({ actor_type: actor }).success]).toEqual([
        actor,
        true,
      ]);
    }
    expect(auditActorTypeEnum.enumValues).toContain("partner");
    // The filter's list is the trail's list: neither has an author the other lacks.
    expect([...AUDIT_ACTOR_TYPES].sort()).toEqual([...auditActorTypeEnum.enumValues].sort());

    const yaml = readFileSync(
      fileURLToPath(new URL("../../openapi/bevox-backend-v1.yaml", import.meta.url)),
      "utf8",
    );
    const filters = [
      ...yaml.matchAll(/- name: actor_type\n(?:.*\n){1,5}?\s+enum: \[([^\]]*)\]/g),
    ].map((match) => (match[1] ?? "").split(",").map((value) => value.trim()));
    // The list and the export.
    expect(filters).toHaveLength(2);
    for (const values of filters) {
      expect([...values].sort()).toEqual([...auditActorTypeEnum.enumValues].sort());
    }
  });

  it("listQuerySchema validates the organization and the dates", () => {
    expect(listQuerySchema.safeParse({}).success).toBe(true);
    expect(listQuerySchema.safeParse({ organization_id: ORG, status: "done" }).success).toBe(true);
    expect(listQuerySchema.safeParse({ organization_id: "not-a-uuid" }).success).toBe(false);
    expect(listQuerySchema.safeParse({ date_to: "07/12/2026" }).success).toBe(false);
  });

  it("windowQuerySchema defaults to 24h and accepts 7d only", () => {
    expect(windowQuerySchema.parse({})).toEqual({ window: "24h" });
    expect(windowQuerySchema.parse({ window: "7d", organization_id: ORG })).toEqual({
      window: "7d",
      organization_id: ORG,
    });
    expect(windowQuerySchema.safeParse({ window: "1y" }).success).toBe(false);
  });

  it("auditExportQuerySchema requires the organization and defaults to csv", () => {
    expect(auditExportQuerySchema.safeParse({}).success).toBe(false);
    expect(auditExportQuerySchema.parse({ organization_id: ORG })).toEqual({
      organization_id: ORG,
      format: "csv",
    });
    expect(auditExportQuerySchema.safeParse({ organization_id: ORG, format: "xml" }).success).toBe(
      false,
    );
  });
});
