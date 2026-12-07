import { describe, expect, it } from "vitest";

import {
  AUDIT_EXPORT_COLUMNS,
  auditEventsToCsv,
  csvCell,
} from "@/modules/staff-ops/audit-export.js";
import type { StaffAuditEvent } from "@/modules/staff-ops/read.schemas.js";

const event: StaffAuditEvent = {
  id: "0193e45a-c5e4-7000-b000-0000000000a9",
  organization_id: "0193e45a-c5e4-7000-b000-000000000a01",
  organization_name: 'Org "Alpha", Ltd',
  entity_type: "execution",
  entity_id: "0193e45a-c5e4-7000-b000-000000000e01",
  action: "replay",
  actor_type: "user",
  actor_id: null,
  reason_text: "=SUM(1)",
  before_json: null,
  after_json: { status: "processing" },
  execution_id: null,
  created_at: "2026-12-07T11:00:00.000Z",
};

describe("audit export csv", () => {
  it("quotes every cell and doubles the quotes inside", () => {
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell(null)).toBe('""');
  });

  it("neutralizes a cell that a spreadsheet would run as a formula", () => {
    for (const start of ["=", "+", "-", "@", "\t", "\r"]) {
      expect(csvCell(`${start}cmd`)).toBe(`"'${start}cmd"`);
    }
    expect(csvCell("plain")).toBe('"plain"');
  });

  it("writes json columns as json text", () => {
    expect(csvCell({ status: "processing" })).toBe('"{""status"":""processing""}"');
  });

  it("writes a header and one line per event, ending each with CRLF", () => {
    const csv = auditEventsToCsv([event]);
    const lines = csv.split("\r\n");
    expect(lines).toHaveLength(3); // header, one event, the empty tail
    expect(lines[0]).toBe(AUDIT_EXPORT_COLUMNS.join(","));
    expect(lines[1]).toContain('"Org ""Alpha"", Ltd"');
    expect(lines[1]).toContain(`"'=SUM(1)"`);
    expect(lines[2]).toBe("");
    expect(auditEventsToCsv([])).toBe(`${AUDIT_EXPORT_COLUMNS.join(",")}\r\n`);
  });
});
