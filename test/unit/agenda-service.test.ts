/**
 * Unit — the agenda's reads (src/modules/agenda/service.ts), with the
 * repository replaced: what each function asks of it, for a caller that
 * reaches the whole agenda and for one that reaches only its own.
 *
 *  - a caller below the minimum is refused before anything is read;
 *  - the whole agenda: the filter is passed on as it came;
 *  - a restricted caller: the professional is the one its membership is
 *    linked to, whatever the filter says; linked to none, no appointment is
 *    read at all;
 *  - one appointment: the same 404 for one that is not found and for a
 *    restricted caller linked to no professional;
 *  - a list with no period is the week of the business's today, and the
 *    answer always says the period;
 *  - today is asked at the clock's instant; nothing is written.
 *
 * The real repository runs in test/integration/agenda-read-routes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const repo = vi.hoisted(() => ({
  readBusinessFrame: vi.fn(),
  findLinkedProfessional: vi.fn(),
  listAppointmentRows: vi.fn(),
  countAppointmentDays: vi.fn(),
  findAppointmentRow: vi.fn(),
  findRecordedReplacement: vi.fn(),
}));
vi.mock("@/modules/agenda/repository.js", () => repo);

const DB = vi.hoisted(() => ({ handle: "db" }));
vi.mock("@/db/client.js", () => ({ getDb: () => DB }));

import type { AgendaCaller, AgendaReach } from "@/modules/agenda/policy.js";
import {
  listAppointments,
  readAppointment,
  summarizeAppointments,
} from "@/modules/agenda/service.js";
import { AppError } from "@/shared/errors.js";

const ORG = "00000000-0000-7000-8000-0000000000c1";
const MEMBERSHIP = "00000000-0000-7000-8000-0000000000a1";
const PROFESSIONAL = "00000000-0000-7000-8000-0000000000f1";
const OTHER_PROFESSIONAL = "00000000-0000-7000-8000-0000000000f2";
const APPOINTMENT = "00000000-0000-7000-8000-0000000000b1";

const FRAME = { timezone: "America/Sao_Paulo", today: "2027-01-12", calendarIds: [] };
const ROW = { id: APPOINTMENT };

function caller(reach: AgendaReach, reaches = true): AgendaCaller {
  return {
    author: { kind: "user", userId: MEMBERSHIP },
    atLeast: () => reaches,
    reach,
  };
}
const WHOLE = caller({ kind: "organization" });
const OWN = caller({ kind: "own", membershipId: MEMBERSHIP });
const OWN_READER = { kind: "own", professionalId: PROFESSIONAL, membershipId: MEMBERSHIP };

beforeEach(() => {
  for (const fn of Object.values(repo)) fn.mockReset();
  repo.readBusinessFrame.mockResolvedValue(FRAME);
  repo.findLinkedProfessional.mockResolvedValue(PROFESSIONAL);
  repo.listAppointmentRows.mockResolvedValue([ROW]);
  repo.countAppointmentDays.mockResolvedValue([{ date: "2027-01-12", total: 2 }]);
  repo.findAppointmentRow.mockResolvedValue(ROW);
  repo.findRecordedReplacement.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

async function refusal(run: () => Promise<unknown>): Promise<AppError> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    return err as AppError;
  }
  throw new Error("expected a refusal");
}

describe("a caller below the minimum", () => {
  it("is refused before anything is read, on the three reads", async () => {
    const below = caller({ kind: "organization" }, false);
    const calls = [
      () => listAppointments(ORG, {}, below),
      () => summarizeAppointments(ORG, { from: "2027-01-01", to: "2027-01-31" }, below),
      () => readAppointment(ORG, APPOINTMENT, below),
    ];
    for (const run of calls) {
      const err = await refusal(run);
      expect(err).toMatchObject({
        code: "FORBIDDEN",
        details: { required_role: "professional_viewer" },
      });
    }
    for (const fn of Object.values(repo)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("the list of a period", () => {
  it("the whole agenda: the period asked, every professional, and the answer says the period", async () => {
    const view = await listAppointments(ORG, { from: "2027-01-04", to: "2027-01-06" }, WHOLE);
    expect(view).toEqual({
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      from: "2027-01-04",
      to: "2027-01-06",
      linked: true,
      items: [ROW],
    });
    expect(repo.listAppointmentRows).toHaveBeenCalledExactlyOnceWith(
      DB,
      ORG,
      FRAME,
      { from: "2027-01-04", to: "2027-01-06" },
      { kind: "organization", professionalId: null },
    );
    // No membership is looked up for a caller that reaches the whole agenda.
    expect(repo.findLinkedProfessional).not.toHaveBeenCalled();
  });

  it("the whole agenda: a filter is passed on as it came", async () => {
    await listAppointments(
      ORG,
      { from: "2027-01-04", to: "2027-01-06", professional_id: OTHER_PROFESSIONAL },
      WHOLE,
    );
    expect(repo.listAppointmentRows.mock.calls[0]![4]).toEqual({
      kind: "organization",
      professionalId: OTHER_PROFESSIONAL,
    });
  });

  it("with no period, the week of the business's today, Monday to Sunday", async () => {
    // 2027-01-12 is a Tuesday.
    const view = await listAppointments(ORG, {}, WHOLE);
    expect(view).toMatchObject({ today: "2027-01-12", from: "2027-01-11", to: "2027-01-17" });
    expect(repo.listAppointmentRows.mock.calls[0]![3]).toEqual({
      from: "2027-01-11",
      to: "2027-01-17",
    });
  });

  it("asks the business's today at the clock's instant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-13T00:30:00.000Z"));
    await listAppointments(ORG, {}, WHOLE);
    const [db, organizationId, now] = repo.readBusinessFrame.mock.calls[0]!;
    expect(db).toBe(DB);
    expect(organizationId).toBe(ORG);
    expect((now as Date).toISOString()).toBe("2027-01-13T00:30:00.000Z");
  });

  it("a restricted caller: its own professional, whatever the filter says", async () => {
    for (const filter of [undefined, OTHER_PROFESSIONAL, PROFESSIONAL]) {
      repo.listAppointmentRows.mockClear();
      const view = await listAppointments(
        ORG,
        { from: "2027-01-04", to: "2027-01-06", professional_id: filter },
        OWN,
      );
      expect(view.linked).toBe(true);
      expect(repo.listAppointmentRows).toHaveBeenCalledExactlyOnceWith(
        DB,
        ORG,
        FRAME,
        { from: "2027-01-04", to: "2027-01-06" },
        OWN_READER,
      );
    }
    expect(repo.findLinkedProfessional).toHaveBeenCalledWith(DB, ORG, MEMBERSHIP);
  });

  it("a restricted caller linked to no professional: linked false, the period, and nothing read", async () => {
    repo.findLinkedProfessional.mockResolvedValue(null);
    const view = await listAppointments(ORG, { professional_id: OTHER_PROFESSIONAL }, OWN);
    expect(view).toEqual({
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      from: "2027-01-11",
      to: "2027-01-17",
      linked: false,
      items: [],
    });
    expect(repo.listAppointmentRows).not.toHaveBeenCalled();
  });
});

describe("the summary of a period", () => {
  const PERIOD = { from: "2026-12-28", to: "2027-02-07" };

  it("the whole agenda: every professional, or the one the filter names", async () => {
    const view = await summarizeAppointments(ORG, PERIOD, WHOLE);
    expect(view).toEqual({
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      linked: true,
      days: [{ date: "2027-01-12", total: 2 }],
    });
    expect(repo.countAppointmentDays).toHaveBeenCalledExactlyOnceWith(DB, ORG, FRAME, PERIOD, {
      kind: "organization",
      professionalId: null,
    });
    await summarizeAppointments(ORG, { ...PERIOD, professional_id: OTHER_PROFESSIONAL }, WHOLE);
    expect(repo.countAppointmentDays.mock.calls[1]![4]).toEqual({
      kind: "organization",
      professionalId: OTHER_PROFESSIONAL,
    });
  });

  it("a restricted caller: its own professional, whatever the filter says", async () => {
    await summarizeAppointments(ORG, { ...PERIOD, professional_id: OTHER_PROFESSIONAL }, OWN);
    expect(repo.countAppointmentDays).toHaveBeenCalledExactlyOnceWith(
      DB,
      ORG,
      FRAME,
      PERIOD,
      OWN_READER,
    );
  });

  it("a restricted caller linked to no professional: linked false, no day, and nothing counted", async () => {
    repo.findLinkedProfessional.mockResolvedValue(null);
    const view = await summarizeAppointments(ORG, PERIOD, OWN);
    expect(view).toEqual({
      timezone: "America/Sao_Paulo",
      today: "2027-01-12",
      linked: false,
      days: [],
    });
    expect(repo.countAppointmentDays).not.toHaveBeenCalled();
  });
});

describe("one appointment", () => {
  it("the whole agenda: read by its id, with no professional named", async () => {
    expect((await readAppointment(ORG, APPOINTMENT, WHOLE)).appointment).toBe(ROW);
    expect(repo.findAppointmentRow).toHaveBeenCalledExactlyOnceWith(DB, ORG, APPOINTMENT, FRAME, {
      kind: "organization",
      professionalId: null,
    });
  });

  it("a restricted caller: only through its own professional", async () => {
    expect((await readAppointment(ORG, APPOINTMENT, OWN)).appointment).toBe(ROW);
    expect(repo.findAppointmentRow).toHaveBeenCalledExactlyOnceWith(
      DB,
      ORG,
      APPOINTMENT,
      FRAME,
      OWN_READER,
    );
  });

  it("the same 404 when none is found and when a restricted caller is linked to none", async () => {
    repo.findAppointmentRow.mockResolvedValue(null);
    const unknown = await refusal(() => readAppointment(ORG, APPOINTMENT, WHOLE));
    const another = await refusal(() => readAppointment(ORG, APPOINTMENT, OWN));

    repo.findAppointmentRow.mockClear();
    repo.findLinkedProfessional.mockResolvedValue(null);
    const unlinked = await refusal(() => readAppointment(ORG, APPOINTMENT, OWN));
    // Linked to none: not even the appointment is looked for.
    expect(repo.findAppointmentRow).not.toHaveBeenCalled();

    const shape = (err: AppError) => ({
      code: err.code,
      status: err.httpStatus,
      message: err.message,
      details: err.details,
    });
    expect(shape(unknown)).toEqual({
      code: "NOT_FOUND",
      status: 404,
      message: `Appointment "${APPOINTMENT}" not found`,
      details: { resource: "Appointment", id: APPOINTMENT },
    });
    expect(shape(another)).toEqual(shape(unknown));
    expect(shape(unlinked)).toEqual(shape(unknown));
  });
});

describe("where a rescheduled appointment went", () => {
  const REPLACEMENT = "00000000-0000-7000-8000-0000000000b2";
  const CANCELLED = { id: APPOINTMENT, status: "cancelled" };
  const NEW = { id: REPLACEMENT, status: "scheduled" };

  /** The first read is the appointment asked for; the second, the one that replaced it. */
  const found = (replacement: unknown) =>
    repo.findAppointmentRow.mockImplementation(async (_db, _org, id) =>
      id === APPOINTMENT ? CANCELLED : replacement,
    );

  it("an appointment that is not cancelled was replaced by none: nothing is looked for", async () => {
    repo.findAppointmentRow.mockResolvedValue({ id: APPOINTMENT, status: "scheduled" });
    expect((await readAppointment(ORG, APPOINTMENT, WHOLE)).replacedBy).toBeNull();
    expect(repo.findRecordedReplacement).not.toHaveBeenCalled();
    expect(repo.findAppointmentRow).toHaveBeenCalledTimes(1);
  });

  it("a cancelled one with no record names none", async () => {
    found(NEW);
    expect(await readAppointment(ORG, APPOINTMENT, WHOLE)).toEqual({
      appointment: CANCELLED,
      replacedBy: null,
    });
    expect(repo.findRecordedReplacement).toHaveBeenCalledExactlyOnceWith(DB, ORG, APPOINTMENT);
    expect(repo.findAppointmentRow).toHaveBeenCalledTimes(1);
  });

  it("a recorded one is named when the caller may read it, through the caller's own reader", async () => {
    found(NEW);
    repo.findRecordedReplacement.mockResolvedValue(REPLACEMENT);
    expect((await readAppointment(ORG, APPOINTMENT, OWN)).replacedBy).toBe(REPLACEMENT);
    expect(repo.findAppointmentRow).toHaveBeenLastCalledWith(
      DB,
      ORG,
      REPLACEMENT,
      FRAME,
      OWN_READER,
    );
  });

  it("a recorded one the caller may not read, or that is not there, is not named", async () => {
    found(null);
    repo.findRecordedReplacement.mockResolvedValue(REPLACEMENT);
    expect((await readAppointment(ORG, APPOINTMENT, OWN)).replacedBy).toBeNull();
    expect((await readAppointment(ORG, APPOINTMENT, WHOLE)).replacedBy).toBeNull();
  });
});
