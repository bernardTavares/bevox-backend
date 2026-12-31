/**
 * Unit test — the actions of an answer with what is already true of each
 * (`readAnswerActions`, `src/modules/approvals/actions.ts`).
 *
 * What it holds: an action is told as made when the agenda already holds what
 * its own proposal makes (a booking, the new appointment of a move), or when
 * the appointment a cancel names is cancelled already; never from a guess.
 * The words of each action are the ones `describeAgendaActions` answers.
 *
 * The agenda's reading is replaced: no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ readAgendaAction: vi.fn(), waitlistAddProblem: vi.fn() }));
vi.mock("@/modules/calendar/waitlist/seam-tool.js", () => ({
  waitlistAddProblem: mocks.waitlistAddProblem,
}));
vi.mock("@/modules/calendar/seam-context.js", async () => {
  const actual = await vi.importActual<typeof SeamContext>("@/modules/calendar/seam-context.js");
  return { ...actual, readAgendaAction: mocks.readAgendaAction };
});

import { describeAgendaActions, readAnswerActions } from "@/modules/approvals/actions.js";
import type * as SeamContext from "@/modules/calendar/seam-context.js";

const ORG = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e00";
const CONVERSATION = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4f10";
const APPOINTMENT = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4a01";
const MADE = "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4a02";

const service = {
  id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e01",
  name: "Example Service",
  durationMinutes: 45,
  priceAmount: "90.00",
  currency: "BRL",
};
const professional = { id: "0193b2f0-5c1e-7a31-8d0f-3f6a1c2b4e02", name: "Example Professional" };
const slot = { date: "2030-01-12", startTime: "10:30" };

type Action = SeamContext.AgendaAction;
const understood = (over: Partial<Action>): Action => ({
  type: "book",
  runnable: true,
  problem: null,
  repeatOf: null,
  calendarId: null,
  timezone: "America/Sao_Paulo",
  customer: null,
  service,
  professional,
  slot,
  appointment: null,
  ...over,
});
const appointment = (status: string) => ({
  id: APPOINTMENT,
  status,
  slot: { date: "2030-01-10", startTime: "09:00" },
  service,
  professional,
});

const proposal = (action: string, key: string) => ({
  action,
  params: { customer_name: "Synthetic Name", customer_phone: "+5511900005555" },
  idempotency_key: key,
});

const read = (proposals: Array<ReturnType<typeof proposal>>) =>
  readAnswerActions({ organizationId: ORG, conversationId: CONVERSATION, proposals });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("what is already true of an action", () => {
  it("nothing, for an action not made yet", async () => {
    mocks.readAgendaAction.mockResolvedValueOnce(understood({}));
    const [action] = await read([proposal("create-appointment", "key-book")]);
    expect(action!.made).toBeNull();
    expect(action!.key).toBe("key-book");
    expect(action!.words).toMatchObject({ type: "book", runnable: true, date: "2030-01-12" });
  });

  it("a booking and a move are made when the agenda holds the appointment of their proposal", async () => {
    mocks.readAgendaAction
      .mockResolvedValueOnce(understood({ repeatOf: MADE }))
      .mockResolvedValueOnce(
        understood({ type: "move", repeatOf: MADE, appointment: appointment("cancelled") }),
      );
    const actions = await read([
      proposal("create-appointment", "key-book"),
      proposal("reschedule-appointment", "key-move"),
    ]);
    expect(actions.map((action) => action.made)).toEqual([
      { appointmentId: MADE },
      { appointmentId: MADE },
    ]);
  });

  it("a cancel is made when its appointment is cancelled already, and not while it stands", async () => {
    mocks.readAgendaAction
      .mockResolvedValueOnce(understood({ type: "cancel", appointment: appointment("cancelled") }))
      .mockResolvedValueOnce(understood({ type: "cancel", appointment: appointment("scheduled") }));
    const actions = await read([
      proposal("cancel-appointment", "key-a"),
      proposal("cancel-appointment", "key-b"),
    ]);
    expect(actions.map((action) => action.made)).toEqual([{ appointmentId: null }, null]);
  });

  it("an appointment that is cancelled says nothing of a move that was not made", async () => {
    mocks.readAgendaAction.mockResolvedValueOnce(
      understood({ type: "move", appointment: appointment("cancelled") }),
    );
    expect((await read([proposal("reschedule-appointment", "key-move")]))[0]!.made).toBeNull();
  });

  it("an action that cannot be made is never told as made", async () => {
    mocks.readAgendaAction.mockResolvedValueOnce({
      ...understood({ repeatOf: MADE }),
      runnable: false,
      problem: "appointment_unknown",
    });
    const [action] = await read([proposal("create-appointment", "key-book")]);
    expect(action!.made).toBeNull();
    expect(action!.words).toMatchObject({ runnable: false, problem: "appointment_unknown" });
  });

  it("the waiting list is read by its own seam, and is never told as made", async () => {
    mocks.waitlistAddProblem.mockResolvedValueOnce(null);
    const [action] = await read([proposal("waitlist-add", "key-list")]);
    expect(mocks.readAgendaAction).not.toHaveBeenCalled();
    expect(action).toMatchObject({ made: null, key: "key-list", words: { type: "waitlist" } });
  });

  it("a reply, a charge and a refund are no action of the agenda", async () => {
    expect(
      await read([
        proposal("send-message", "a"),
        proposal("create-charge", "b"),
        proposal("create-refund", "c"),
        proposal("do-something", "d"),
      ]),
    ).toEqual([]);
    expect(mocks.readAgendaAction).not.toHaveBeenCalled();
  });
});

describe("the words of each action", () => {
  it("are the ones the description answers, in the order proposed", async () => {
    const reading = [
      understood({ repeatOf: MADE }),
      understood({ type: "cancel", appointment: appointment("cancelled") }),
    ];
    const proposals = [
      proposal("create-appointment", "key-book"),
      proposal("cancel-appointment", "key-cancel"),
    ];
    mocks.readAgendaAction.mockResolvedValueOnce(reading[0]).mockResolvedValueOnce(reading[1]);
    const actions = await read(proposals);
    mocks.readAgendaAction.mockResolvedValueOnce(reading[0]).mockResolvedValueOnce(reading[1]);
    const described = await describeAgendaActions({
      organizationId: ORG,
      conversationId: CONVERSATION,
      proposals,
    });
    expect(actions.map((action) => action.words)).toEqual(described);
    expect(described.map((action) => action.type)).toEqual(["book", "cancel"]);
  });

  it("carry nothing of the proposal: not its parameters, not its key", async () => {
    mocks.readAgendaAction.mockResolvedValueOnce(understood({ repeatOf: MADE }));
    const [action] = await read([proposal("create-appointment", "key-book")]);
    const words = JSON.stringify(action!.words);
    expect(words).not.toMatch(/Synthetic Name|5511900005555|key-book|customer_|params/);
    expect(Object.keys(action!.words).sort()).toEqual([
      "appointment",
      "date",
      "problem",
      "professional",
      "runnable",
      "service",
      "start_time",
      "type",
    ]);
  });
});
