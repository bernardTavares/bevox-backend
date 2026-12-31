/**
 * Unit — the statements of the agenda's reads
 * (src/modules/agenda/repository.ts): what each one sends to the database, as
 * text and parameters. The database handle is a recorder; the statements run
 * against a real Postgres in test/integration/agenda-read-routes.test.ts.
 *
 * What matters here:
 *  - every statement is scoped by the organization, as a parameter, and an
 *    appointment is read only through a calendar, a service and a
 *    professional of that organization; the customer's card only when it is
 *    the organization's and not deleted;
 *  - the reader `own` is tied to its professional by the id and by the link
 *    to its membership, and its statement does not read a customer's phone
 *    nor a cancellation's reason; whatever the database hands back, its rows
 *    carry neither;
 *  - no statement reads a customer's e-mail or notes, nor a professional's
 *    e-mail or phone;
 *  - a customer whose card has no phone is answered the phone of its channel,
 *    by the customers module's own choice of it, read once for the
 *    appointments shown and never by the reader `own`;
 *  - a day is the business's: counted in the time zone given, never in the
 *    session's, on a range of instants a whole day wider on each side;
 *  - the business's time zone is the oldest active calendar's, or the
 *    organization's own, and its today is the instant given, in that zone;
 *  - what the form of a new appointment reads: the active services and the
 *    professionals that receive appointments, by the organization, without a
 *    professional's contact; a service and a customer's card only when they
 *    are the organization's (a deleted card is none); and which slots have
 *    not started, by the instant the database gives a day and a time in the
 *    business's zone. None of it writes.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  type AgendaDbOrTx,
  type AgendaReader,
  type BusinessFrame,
  countAppointmentDays,
  findAppointmentRow,
  findLinkedProfessional,
  hasActiveService,
  hasCustomerCard,
  listActiveServiceRows,
  listAppointmentRows,
  listBookableProfessionalRows,
  listSlotsNotStarted,
  periodListStatement,
  periodSummaryStatement,
  readBusinessFrame,
  slotKey,
} from "@/modules/agenda/repository.js";
import { AppError } from "@/shared/errors.js";

const ORG = "01890a5d-ac96-774b-bcce-b302099f7000";
const CALENDAR = "01890a5d-ac96-774b-bcce-b302099f7001";
const OTHER_CALENDAR = "01890a5d-ac96-774b-bcce-b302099f7002";
const PROFESSIONAL = "01890a5d-ac96-774b-bcce-b302099f7005";
const MEMBERSHIP = "01890a5d-ac96-774b-bcce-b302099f7006";
const APPOINTMENT = "01890a5d-ac96-774b-bcce-b302099f7007";
const ZONE = "America/Sao_Paulo";
const PHONE = "+00 0000 0000";
const REASON = "Synthetic reason";

const FRAME: BusinessFrame = {
  timezone: ZONE,
  today: "2027-01-12",
  calendarIds: [CALENDAR, OTHER_CALENDAR],
};
const PERIOD = { from: "2027-01-11", to: "2027-01-17" };
const WHOLE: AgendaReader = { kind: "organization", professionalId: null };
const FILTERED: AgendaReader = { kind: "organization", professionalId: PROFESSIONAL };
const OWN: AgendaReader = { kind: "own", professionalId: PROFESSIONAL, membershipId: MEMBERSHIP };

const execute = vi.fn();
const db = { execute } as unknown as AgendaDbOrTx;

function render(statement: SQL): { sql: string; params: unknown[] } {
  const query = new PgDialect().sqlToQuery(statement);
  return { sql: query.sql.replace(/\s+/g, " ").trim(), params: query.params };
}

function sent(call = 0): { sql: string; params: unknown[] } {
  return render(execute.mock.calls[call]![0] as SQL);
}

/** The parameters a statement was sent with that are exactly `value`. */
const count = (params: unknown[], value: unknown) => params.filter((p) => p === value).length;

const RAW = {
  id: APPOINTMENT,
  date: "2027-01-12",
  start_time: "21:30",
  end_time: "22:15",
  start_at: "2027-01-13T00:30:00.000Z",
  end_at: "2027-01-13T01:15:00.000Z",
  status: "scheduled",
  source: "manual",
  service_id: "01890a5d-ac96-774b-bcce-b302099f7008",
  service_name: "Example service",
  service_duration_minutes: 45,
  service_price_amount: "90.00",
  service_currency: "BRL",
  professional_id: PROFESSIONAL,
  professional_name: "Example professional",
  customer_id: "01890a5d-ac96-774b-bcce-b302099f7009",
  customer_name: "Example customer",
  customer_phone: PHONE,
  cancellation_reason: REASON,
};

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ rows: [] });
});

describe("the business", () => {
  it("is read by the organization: the oldest active calendar's zone, or its own, and its today", async () => {
    execute.mockResolvedValue({
      rows: [{ timezone: ZONE, today: "2027-01-12", calendar_ids: [CALENDAR] }],
    });
    const now = new Date("2027-01-13T00:30:00.000Z");
    const frame = await readBusinessFrame(db, ORG, now);
    const { sql, params } = sent();
    expect(sql).toContain("FROM organizations o WHERE o.id = $2");
    expect(sql).toContain(
      "COALESCE( (SELECT c.timezone FROM calendars c WHERE c.organization_id = o.id AND c.is_active = true ORDER BY c.created_at ASC, c.id ASC LIMIT 1), o.timezone) AS timezone",
    );
    // Today is the instant given, in the business's zone: never the database's clock.
    expect(sql).toContain(
      "to_char($1::timestamptz AT TIME ZONE b.timezone, 'YYYY-MM-DD') AS today",
    );
    expect(sql).not.toMatch(/now\(\)|CURRENT_DATE|CURRENT_TIMESTAMP/i);
    // Every calendar of the organization, active or not.
    expect(sql).toContain(
      "ARRAY(SELECT c.id::text FROM calendars c WHERE c.organization_id = o.id ORDER BY c.id ASC)",
    );
    expect(params).toEqual(["2027-01-13T00:30:00.000Z", ORG]);
    expect(frame).toEqual({ timezone: ZONE, today: "2027-01-12", calendarIds: [CALENDAR] });
    // A read: nothing is written, no calendar is made.
    expect(sql).not.toMatch(/INSERT|UPDATE|DELETE|FOR UPDATE/);
  });

  it("is a fault when the organization or its calendars cannot be read", async () => {
    const now = new Date("2027-01-13T00:30:00.000Z");
    for (const rows of [
      [],
      [{ timezone: null, today: "2027-01-12", calendar_ids: [] }],
      [{ timezone: ZONE, today: null, calendar_ids: [] }],
      [{ timezone: ZONE, today: "2027-01-12", calendar_ids: "{}" }],
      [{ timezone: ZONE, today: "2027-01-12", calendar_ids: ["not-a-uuid"] }],
      [{ timezone: ZONE, today: "2027-01-12", calendar_ids: [`${CALENDAR}},{`] }],
    ]) {
      execute.mockResolvedValue({ rows });
      await expect(readBusinessFrame(db, ORG, now)).rejects.toMatchObject({ code: "INTERNAL" });
      await expect(readBusinessFrame(db, ORG, now)).rejects.toBeInstanceOf(AppError);
    }
  });
});

describe("the professional a membership is linked to", () => {
  it("is found by the organization and the membership, both as parameters", async () => {
    execute.mockResolvedValue({ rows: [{ id: PROFESSIONAL }] });
    expect(await findLinkedProfessional(db, ORG, MEMBERSHIP)).toBe(PROFESSIONAL);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT id FROM professionals WHERE organization_id = $1 AND membership_id = $2 ORDER BY id ASC LIMIT 1",
    );
    expect(params).toEqual([ORG, MEMBERSHIP]);
    // Active or not: the professional is still the caller's own.
    expect(sql).not.toContain("is_active");
  });

  it("is null when the membership is linked to none", async () => {
    expect(await findLinkedProfessional(db, ORG, MEMBERSHIP)).toBeNull();
  });
});

describe("the list of a period", () => {
  it("is scoped by the organization everywhere: the appointment, its service, its professional, its customer", () => {
    const { sql, params } = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE));
    expect(sql).toContain("FROM appointments a");
    expect(sql).toMatch(/JOIN services s ON s\.id = a\.service_id AND s\.organization_id = \$\d+/);
    expect(sql).toMatch(
      /JOIN professionals p ON p\.id = a\.professional_id AND p\.organization_id = \$\d+/,
    );
    expect(sql).toMatch(
      /LEFT JOIN customers cu ON cu\.id = a\.customer_id AND cu\.organization_id = \$\d+ AND cu\.deleted_at IS NULL/,
    );
    expect(sql).toMatch(
      /WHERE a\.organization_id = \$\d+ AND a\.calendar_id = ANY\(\$\d+::uuid\[\]\)/,
    );
    // The organization: four times for the appointments, once for the channels
    // of their customers; its calendars, as one array.
    expect(count(params, ORG)).toBe(5);
    expect(params).toContain(`{${CALENDAR},${OTHER_CALENDAR}}`);
    // No join is by an id alone.
    const joins = sql.match(/JOIN \w+ \w+ ON .+?(?= JOIN| LEFT JOIN| WHERE)/g) ?? [];
    expect(joins).toHaveLength(3);
    for (const join of joins) expect(join, join).toContain(".organization_id = $");
    // The channels are read by their own organization, never through the customer alone.
    expect(sql).toMatch(/FROM customer_channels WHERE organization_id = \$\d+ AND /);
    expect(sql).toContain("ORDER BY shown.instant ASC, shown.id ASC");
    expect(sql).not.toContain("SELECT *");
    expect(sql).not.toContain("a.*");
  });

  it("counts a day in the business's time zone, on a range of instants a day wider on each side", () => {
    const { sql, params } = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE));
    expect(sql).toMatch(
      /a\.start_at >= \(\(\$\d+::date - 1\)::timestamp AT TIME ZONE 'UTC'\) AND a\.start_at < \(\(\$\d+::date \+ 2\)::timestamp AT TIME ZONE 'UTC'\)/,
    );
    expect(sql).toMatch(
      /\(a\.start_at AT TIME ZONE \$\d+::text\)::date BETWEEN \$\d+::date AND \$\d+::date/,
    );
    expect(sql).toMatch(/to_char\(a\.start_at AT TIME ZONE \$\d+::text, 'YYYY-MM-DD'\) AS date/);
    expect(sql).toMatch(/to_char\(a\.start_at AT TIME ZONE \$\d+::text, 'HH24:MI'\) AS start_time/);
    expect(sql).toMatch(/to_char\(a\.end_at AT TIME ZONE \$\d+::text, 'HH24:MI'\) AS end_time/);
    // The instants leave as UTC text, whatever the session's time zone.
    expect(sql).toContain(
      `to_char(a.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start_at`,
    );
    expect(sql).toContain(
      `to_char(a.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS end_at`,
    );
    // The zone: three times in the columns, once in the day of the period.
    expect(count(params, ZONE)).toBe(4);
    expect(count(params, PERIOD.from)).toBe(2);
    expect(count(params, PERIOD.to)).toBe(2);
    // Nothing is left to the session's zone or the database's clock.
    expect(sql).not.toMatch(/now\(\)|CURRENT_DATE|CURRENT_TIMESTAMP|::timestamptz/i);
    expect(sql).not.toMatch(/a\.(start|end)_at::(date|text|time)/);
  });

  it("leaves the cancelled ones out", () => {
    const { sql } = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE));
    expect(sql).toContain("AND a.status <> 'cancelled'");
  });

  it("for the whole organization reads the customer's phone and the reason, from the card when there is one", () => {
    const { sql, params } = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE));
    expect(sql).toContain(
      "CASE WHEN cu.id IS NULL THEN a.customer_name ELSE cu.full_name END AS customer_name",
    );
    expect(sql).toContain(
      "CASE WHEN cu.id IS NULL THEN a.customer_phone ELSE cu.primary_phone END AS customer_phone",
    );
    expect(sql).toContain("a.cancellation_reason");
    expect(sql).toContain("cu.id AS customer_id");
    // No professional is named, and no membership.
    expect(sql).not.toContain("a.professional_id = $");
    expect(sql).not.toContain("membership_id");
    expect(params).not.toContain(PROFESSIONAL);
  });

  it("a filter names the professional as a parameter, and nothing else changes", () => {
    const whole = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE));
    const filtered = render(periodListStatement(ORG, FRAME, PERIOD, FILTERED));
    expect(filtered.sql).toMatch(/AND a\.professional_id = \$\d+ AND a\.status <> 'cancelled'/);
    expect(count(filtered.params, PROFESSIONAL)).toBe(1);
    expect(filtered.sql).not.toContain("membership_id");
    expect(filtered.sql.replace(/ AND a\.professional_id = \$\d+/, "").replace(/\$\d+/g, "$")).toBe(
      whole.sql.replace(/\$\d+/g, "$"),
    );
  });

  it("the reader `own` is tied to its professional twice: by the id and by the link to its membership", () => {
    const { sql, params } = render(periodListStatement(ORG, FRAME, PERIOD, OWN));
    expect(sql).toMatch(
      /JOIN professionals p ON p\.id = a\.professional_id AND p\.organization_id = \$\d+ AND p\.membership_id = \$\d+/,
    );
    expect(sql).toMatch(/AND a\.professional_id = \$\d+/);
    expect(count(params, PROFESSIONAL)).toBe(1);
    expect(count(params, MEMBERSHIP)).toBe(1);
    expect(count(params, ORG)).toBe(4);
  });

  it("the statement of the reader `own` does not read a phone nor a cancellation's reason", () => {
    const { sql } = render(periodListStatement(ORG, FRAME, PERIOD, OWN));
    expect(sql).toContain("NULL::text AS customer_phone, NULL::text AS cancellation_reason");
    // The only mentions left are the two names the nulls are given.
    expect(sql.match(/phone/g)).toEqual(["phone"]);
    expect(sql.match(/cancellation_reason/g)).toEqual(["cancellation_reason"]);
    expect(sql).not.toContain("primary_phone");
    expect(sql).not.toContain("a.customer_phone");
    expect(sql).not.toContain("a.cancellation_reason");
    // The name is still the customer's.
    expect(sql).toContain(
      "CASE WHEN cu.id IS NULL THEN a.customer_name ELSE cu.full_name END AS customer_name",
    );
  });

  it("no reader's statement reads an e-mail, the team's notes or a professional's contact", () => {
    for (const reader of [WHOLE, FILTERED, OWN]) {
      const { sql } = render(periodListStatement(ORG, FRAME, PERIOD, reader));
      expect(sql, reader.kind).not.toMatch(/email|notes|metadata|preferences|risk_flags/);
      expect(sql, reader.kind).not.toMatch(/p\.(phone|email)/);
    }
  });

  it("an organization with no calendar sends an empty array, which matches nothing", () => {
    const { params } = render(
      periodListStatement(ORG, { ...FRAME, calendarIds: [] }, PERIOD, WHOLE),
    );
    expect(params).toContain("{}");
  });

  it("builds a row field by field; for the reader `own`, never the phone or the reason, whatever came back", async () => {
    execute.mockResolvedValue({ rows: [{ ...RAW, customer_email: "x@example.com", extra: 1 }] });
    const whole = await listAppointmentRows(db, ORG, FRAME, PERIOD, WHOLE);
    expect(whole).toEqual([RAW]);
    const own = await listAppointmentRows(db, ORG, FRAME, PERIOD, OWN);
    expect(own).toEqual([{ ...RAW, customer_phone: null, cancellation_reason: null }]);
    expect(JSON.stringify(own)).not.toContain(PHONE);
    expect(JSON.stringify(own)).not.toContain(REASON);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("a row with no card, no name and no price keeps its nulls", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          ...RAW,
          customer_id: null,
          customer_name: null,
          customer_phone: null,
          cancellation_reason: null,
          service_price_amount: null,
        },
      ],
    });
    const [row] = await listAppointmentRows(db, ORG, FRAME, PERIOD, WHOLE);
    expect(row).toMatchObject({
      customer_id: null,
      customer_name: null,
      customer_phone: null,
      cancellation_reason: null,
      service_price_amount: null,
    });
  });
});

describe("the phone of a customer whose card has none", () => {
  /** The customers module's choice of a channel's phone, narrowed to the customers shown. */
  const channels = (n: number) =>
    `SELECT DISTINCT ON (customer_id) customer_id, phone_number FROM customer_channels WHERE organization_id = $${n} AND btrim(phone_number) <> '' AND customer_id IN (SELECT customer_id FROM shown) ORDER BY customer_id, is_primary DESC, created_at, id`;
  const PHONE_SHOWN =
    "CASE WHEN shown.customer_id IS NULL THEN shown.customer_phone ELSE coalesce(nullif(btrim(shown.customer_phone), ''), channel.phone_number) END AS customer_phone";

  it("in a list, is its channel's: the card's own first, and what was typed only when there is no card", () => {
    const { sql, params } = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE));
    // The appointments are chosen first, as before, and only then are channels read.
    expect(sql.startsWith("WITH shown AS MATERIALIZED (SELECT a.id, ")).toBe(true);
    expect(sql).toContain(
      "CASE WHEN cu.id IS NULL THEN a.customer_phone ELSE cu.primary_phone END AS customer_phone",
    );
    expect(sql).toContain(PHONE_SHOWN);
    const organization = params.lastIndexOf(ORG) + 1;
    expect(sql).toContain(
      `FROM shown LEFT JOIN (${channels(organization)}) channel ON channel.customer_id = shown.customer_id`,
    );
    // Once for the statement, by the channel's own organization.
    expect(sql.match(/customer_channels/g)).toHaveLength(1);
    expect(count(params, ORG)).toBe(5);
  });

  it("a list keeps its order after the channels are read", () => {
    const { sql } = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE));
    expect(sql).toContain("a.start_at AS instant");
    expect(sql.endsWith("ORDER BY shown.instant ASC, shown.id ASC")).toBe(true);
    // The instant that orders the list is not a column of the answer.
    expect(sql).not.toContain('shown."instant"');
    expect(sql).not.toContain("shown.*");
  });

  it("answers every column of the row, named one by one", () => {
    const { sql } = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE));
    const outer = sql.slice(sql.indexOf(") SELECT ") + 2, sql.indexOf(" FROM shown LEFT JOIN"));
    const names = [
      "id",
      "date",
      "start_time",
      "end_time",
      "start_at",
      "end_at",
      "status",
      "source",
      "service_id",
      "service_name",
      "service_duration_minutes",
      "service_price_amount",
      "service_currency",
      "professional_id",
      "professional_name",
      "customer_id",
      "customer_name",
      "cancellation_reason",
    ];
    expect(outer).toBe(
      `SELECT ${names.map((name) => `shown."${name}"`).join(", ")}, ${PHONE_SHOWN}`,
    );
  });

  it("one appointment is read the same way", async () => {
    execute.mockResolvedValue({ rows: [RAW] });
    expect(await findAppointmentRow(db, ORG, APPOINTMENT, FRAME, WHOLE)).toEqual(RAW);
    const { sql, params } = sent();
    expect(sql.startsWith("WITH shown AS MATERIALIZED (SELECT a.id, ")).toBe(true);
    expect(sql).toContain(" LIMIT 1) SELECT ");
    expect(sql).toContain(PHONE_SHOWN);
    const organization = params.lastIndexOf(ORG) + 1;
    expect(sql).toContain(
      `LEFT JOIN (${channels(organization)}) channel ON channel.customer_id = shown.customer_id`,
    );
    expect(count(params, ORG)).toBe(5);
  });

  it("the reader `own` reads no channel: its statement still names no phone at all", async () => {
    const list = render(periodListStatement(ORG, FRAME, PERIOD, OWN));
    execute.mockResolvedValue({ rows: [RAW] });
    await findAppointmentRow(db, ORG, APPOINTMENT, FRAME, OWN);
    for (const { sql, params } of [list, sent()]) {
      expect(sql).not.toMatch(/customer_channels|channel|shown|phone_number|primary_phone/);
      expect(sql.match(/phone/g)).toEqual(["phone"]);
      expect(sql).toContain("NULL::text AS customer_phone");
      expect(count(params, ORG)).toBe(4);
    }
    // A list of its own is ordered as it always was.
    expect(list.sql.endsWith("ORDER BY a.start_at ASC, a.id ASC")).toBe(true);
  });

  it("the count of a period reads no phone and no channel", () => {
    for (const reader of [WHOLE, FILTERED, OWN]) {
      const { sql } = render(periodSummaryStatement(ORG, FRAME, PERIOD, reader));
      expect(sql, reader.kind).not.toMatch(/customer_channels|phone/);
    }
  });
});

describe("the summary of a period", () => {
  it("counts the same appointments the list shows, by business day", async () => {
    execute.mockResolvedValue({ rows: [{ date: "2027-01-12", total: 3, extra: "x" }] });
    const days = await countAppointmentDays(db, ORG, FRAME, PERIOD, WHOLE);
    expect(days).toEqual([{ date: "2027-01-12", total: 3 }]);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /SELECT \(a\.start_at AT TIME ZONE \$\d+::text\)::date AS day, count\(\*\)::int AS total FROM appointments a/,
    );
    expect(sql).toContain("GROUP BY 1) d ORDER BY d.day ASC");
    expect(sql).toContain("to_char(d.day, 'YYYY-MM-DD') AS date");
    // The same source and the same period as the list, to the letter.
    const list = render(periodListStatement(ORG, FRAME, PERIOD, WHOLE)).sql;
    const from = (text: string) =>
      text
        .slice(text.indexOf("FROM appointments a"), text.lastIndexOf("::date") + 6)
        .replace(/ LEFT JOIN customers cu ON .*? AND cu\.deleted_at IS NULL/, "")
        .replace(/\$\d+/g, "$");
    expect(from(sql)).toBe(from(list));
    expect(count(params, ORG)).toBe(3);
    // A count reads nothing of a customer.
    expect(sql).not.toMatch(/customers|phone|cancellation_reason|full_name|customer_name/);
  });

  it("the reader `own` counts only its professional's, tied twice", () => {
    const { sql, params } = render(periodSummaryStatement(ORG, FRAME, PERIOD, OWN));
    expect(sql).toMatch(/AND p\.membership_id = \$\d+/);
    expect(sql).toMatch(/AND a\.professional_id = \$\d+/);
    expect(count(params, PROFESSIONAL)).toBe(1);
    expect(count(params, MEMBERSHIP)).toBe(1);
  });
});

describe("one appointment", () => {
  it("is read by its id inside the organization, through the same joins, cancelled or not", async () => {
    execute.mockResolvedValue({ rows: [RAW] });
    expect(await findAppointmentRow(db, ORG, APPOINTMENT, FRAME, WHOLE)).toEqual(RAW);
    const { sql, params } = sent();
    expect(sql).toMatch(
      /WHERE a\.organization_id = \$\d+ AND a\.calendar_id = ANY\(\$\d+::uuid\[\]\) AND a\.id = \$\d+ LIMIT 1/,
    );
    // Four times for the appointment, once for the channel of its customer.
    expect(count(params, ORG)).toBe(5);
    expect(count(params, APPOINTMENT)).toBe(1);
    // No status is left out, and no period is asked.
    expect(sql).not.toContain("cancelled");
    expect(sql).not.toContain("BETWEEN");
    expect(sql).toMatch(/JOIN services s ON s\.id = a\.service_id AND s\.organization_id = \$\d+/);
    expect(sql).toMatch(/LEFT JOIN customers cu .* AND cu\.deleted_at IS NULL/);
  });

  it("for the reader `own`, only its professional's, tied twice, without the phone or the reason", async () => {
    execute.mockResolvedValue({ rows: [RAW] });
    const row = await findAppointmentRow(db, ORG, APPOINTMENT, FRAME, OWN);
    expect(row).toEqual({ ...RAW, customer_phone: null, cancellation_reason: null });
    const { sql, params } = sent();
    expect(sql).toMatch(/AND p\.membership_id = \$\d+/);
    expect(sql).toMatch(/AND a\.professional_id = \$\d+ AND a\.id = \$\d+ LIMIT 1/);
    expect(count(params, PROFESSIONAL)).toBe(1);
    expect(count(params, MEMBERSHIP)).toBe(1);
    expect(sql).not.toContain("primary_phone");
    expect(sql).not.toContain("a.customer_phone");
    expect(sql).not.toContain("a.cancellation_reason");
  });

  it("is null when the database finds none", async () => {
    expect(await findAppointmentRow(db, ORG, APPOINTMENT, FRAME, WHOLE)).toBeNull();
  });
});

describe("what the form of a new appointment reads", () => {
  const SERVICE = "01890a5d-ac96-774b-bcce-b302099f7008";
  const CUSTOMER = "01890a5d-ac96-774b-bcce-b302099f7009";

  it("the active services of the organization, by name, with the price as its decimal text", async () => {
    execute.mockResolvedValue({
      rows: [
        {
          id: SERVICE,
          name: "Example service",
          duration_minutes: 45,
          price_amount: "90.00",
          currency: "BRL",
          max_concurrent: 2,
        },
        {
          id: CUSTOMER,
          name: "Free one",
          duration_minutes: "30",
          price_amount: null,
          currency: "BRL",
        },
      ],
    });
    const rows = await listActiveServiceRows(db, ORG);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT id, name, duration_minutes, price_amount::text AS price_amount, currency FROM services WHERE organization_id = $1 AND is_active = true ORDER BY lower(name) ASC, name ASC, id ASC",
    );
    expect(params).toEqual([ORG]);
    // Field by field: what the statement did not ask for does not leave.
    expect(rows).toEqual([
      {
        id: SERVICE,
        name: "Example service",
        duration_minutes: 45,
        price_amount: "90.00",
        currency: "BRL",
      },
      { id: CUSTOMER, name: "Free one", duration_minutes: 30, price_amount: null, currency: "BRL" },
    ]);
  });

  it("the professionals that are active and receive appointments, by name, and never their contact", async () => {
    execute.mockResolvedValue({
      rows: [
        { id: PROFESSIONAL, name: "Example professional", email: "x@example.com", phone: PHONE },
      ],
    });
    const rows = await listBookableProfessionalRows(db, ORG);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT id, name FROM professionals WHERE organization_id = $1 AND is_active = true AND is_bookable = true ORDER BY lower(name) ASC, name ASC, id ASC",
    );
    expect(params).toEqual([ORG]);
    expect(sql).not.toMatch(/email|phone|membership/);
    expect(rows).toEqual([{ id: PROFESSIONAL, name: "Example professional" }]);
  });

  it("a service is the organization's to book only when it is active there", async () => {
    execute.mockResolvedValueOnce({ rows: [{ found: 1 }] }).mockResolvedValueOnce({ rows: [] });
    expect(await hasActiveService(db, ORG, SERVICE)).toBe(true);
    expect(await hasActiveService(db, ORG, SERVICE)).toBe(false);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT 1 AS found FROM services WHERE id = $1 AND organization_id = $2 AND is_active = true LIMIT 1",
    );
    expect(params).toEqual([SERVICE, ORG]);
  });

  it("a customer's card is the organization's only when it is there and not deleted", async () => {
    execute.mockResolvedValueOnce({ rows: [{ found: 1 }] }).mockResolvedValueOnce({ rows: [] });
    expect(await hasCustomerCard(db, ORG, CUSTOMER)).toBe(true);
    expect(await hasCustomerCard(db, ORG, CUSTOMER)).toBe(false);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT 1 AS found FROM customers WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1",
    );
    expect(params).toEqual([CUSTOMER, ORG]);
    // Nothing of the customer is read: only whether it is there.
    expect(sql).not.toMatch(/name|phone|email|notes/);
  });

  it("the slots that have not started are asked of the database, by the instant of each in the business's zone", async () => {
    execute.mockResolvedValue({
      rows: [
        { day: "2027-01-12", start_time: "10:30" },
        { day: "2027-01-13", start_time: "09:00" },
      ],
    });
    const now = new Date("2027-01-12T13:10:00.000Z");
    const open = await listSlotsNotStarted(db, ZONE, now, [
      { date: "2027-01-12", start_time: "09:00" },
      { date: "2027-01-12", start_time: "10:30" },
      { date: "2027-01-13", start_time: "09:00" },
    ]);
    const { sql, params } = sent();
    expect(sql).toBe(
      "SELECT s.day, s.start_time FROM unnest($1::text[], $2::text[]) AS s(day, start_time) WHERE ((s.day || ' ' || s.start_time)::timestamp AT TIME ZONE $3::text) > $4::timestamptz",
    );
    expect(params).toEqual([
      "{2027-01-12,2027-01-12,2027-01-13}",
      "{09:00,10:30,09:00}",
      ZONE,
      "2027-01-12T13:10:00.000Z",
    ]);
    // The instant given, never the database's clock; a slot that starts at it has started.
    expect(sql).not.toMatch(/now\(\)|CURRENT_DATE|CURRENT_TIMESTAMP|>=/i);
    expect([...open].sort()).toEqual(["2027-01-12 10:30", "2027-01-13 09:00"]);
    expect(open.has(slotKey({ date: "2027-01-12", start_time: "09:00" }))).toBe(false);
    expect(open.has(slotKey({ date: "2027-01-13", start_time: "09:00" }))).toBe(true);
  });

  it("with no slot, nothing is asked", async () => {
    expect(await listSlotsNotStarted(db, ZONE, new Date(), [])).toEqual(new Set());
    expect(execute).not.toHaveBeenCalled();
  });

  it("none of these statements writes", async () => {
    execute.mockResolvedValue({ rows: [] });
    await listActiveServiceRows(db, ORG);
    await listBookableProfessionalRows(db, ORG);
    await hasActiveService(db, ORG, SERVICE);
    await hasCustomerCard(db, ORG, CUSTOMER);
    await listSlotsNotStarted(db, ZONE, new Date(), [{ date: "2027-01-12", start_time: "09:00" }]);
    expect(execute).toHaveBeenCalledTimes(5);
    for (let call = 0; call < 5; call++) {
      expect(sent(call).sql, String(call)).not.toMatch(/INSERT|UPDATE|DELETE|FOR UPDATE/);
    }
  });
});
