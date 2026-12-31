/**
 * Unit — the waiting-list action of an approved answer
 * (src/modules/calendar/waitlist/seam-tool.ts), with its repository and the
 * key store replaced.
 *
 * The parameters of the action are whatever a model wrote. What must hold: an
 * entry is written only in a calendar, for a service and with a professional
 * of the business; it is for the conversation's customer, with the name on
 * the card and the number the conversation was written from, never the
 * customer, the name, the phone or the e-mail the model wrote; anything else
 * writes nothing; the same action again writes nothing more.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  insertWaitlistEntry: vi.fn(),
  serviceAllowsWaitlist: vi.fn(),
  readWaitlistTargets: vi.fn(),
}));
vi.mock("@/lib/redis.js", () => ({ getRedis: () => ({ get: mocks.get, set: mocks.set }) }));
vi.mock("@/modules/calendar/waitlist/repository.js", () => ({
  insertWaitlistEntry: mocks.insertWaitlistEntry,
  serviceAllowsWaitlist: mocks.serviceAllowsWaitlist,
  readWaitlistTargets: mocks.readWaitlistTargets,
}));

import { handleWaitlistAdd, waitlistAddProblem } from "@/modules/calendar/waitlist/seam-tool.js";

const ORG = "0190d1a0-0000-7000-8000-0000000000a1";
const CONVERSATION = "0190d1a0-0000-7000-8000-0000000000a2";
const CALENDAR = "0190d1a0-0000-7000-8000-0000000000c1";
const SERVICE = "0190d1a0-0000-7000-8000-0000000000d1";
const PROFESSIONAL = "0190d1a0-0000-7000-8000-0000000000e1";
const CUSTOMER = "0190d1a0-0000-7000-8000-0000000000f1";
const ANOTHER_CUSTOMER = "0190d1a0-0000-7000-8000-0000000000f2";

const params = (over: Record<string, unknown> = {}) => ({
  calendar_id: CALENDAR,
  service_id: SERVICE,
  professional_id: PROFESSIONAL,
  preferred_date_from: "2027-01-05",
  preferred_time_from: "09:00",
  ...over,
});

const add = (raw: Record<string, unknown> = params()) =>
  handleWaitlistAdd(ORG, raw, "key-1", CONVERSATION);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.get.mockResolvedValue(null);
  mocks.serviceAllowsWaitlist.mockResolvedValue(true);
  mocks.insertWaitlistEntry.mockResolvedValue("entry-1");
  mocks.readWaitlistTargets.mockResolvedValue({
    calendarIsOurs: true,
    professionalIsOurs: true,
    customer: { id: CUSTOMER, name: "Customer Of The Card", phone: "+5500000000011" },
  });
});

describe("the waiting list of an approved answer", () => {
  it("is asked of the business: the calendar, the professional and the conversation", async () => {
    await add();
    expect(mocks.readWaitlistTargets).toHaveBeenCalledWith({
      organizationId: ORG,
      conversationId: CONVERSATION,
      calendarId: CALENDAR,
      professionalId: PROFESSIONAL,
    });
    expect(mocks.serviceAllowsWaitlist).toHaveBeenCalledWith(ORG, SERVICE);
  });

  it("writes the entry for the conversation's customer, never the one a model wrote", async () => {
    const out = await add(
      params({
        customer_id: ANOTHER_CUSTOMER,
        customer_name: "Name Written By The Model",
        customer_phone: "+5500000000000",
        customer_email: "written@example.com",
      }),
    );
    expect(out).toEqual({ status: "success", waitlist_entry_id: "entry-1" });
    expect(mocks.insertWaitlistEntry).toHaveBeenCalledTimes(1);
    expect(mocks.insertWaitlistEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        calendarId: CALENDAR,
        serviceId: SERVICE,
        professionalId: PROFESSIONAL,
        customerId: CUSTOMER,
        customerName: "Customer Of The Card",
        customerPhone: "+5500000000011",
        customerEmail: null,
      }),
    );
    expect(JSON.stringify(mocks.insertWaitlistEntry.mock.calls)).not.toMatch(
      /Written By The Model|\+5500000000000|written@example\.com|00f2/,
    );
  });

  it.each([
    ["a calendar that is not the business's", { calendarIsOurs: false }],
    ["a professional that is not the business's", { professionalIsOurs: false }],
    ["a conversation with no customer of the business", { customer: null }],
  ])("%s writes nothing", async (_name, over) => {
    mocks.readWaitlistTargets.mockResolvedValue({
      calendarIsOurs: true,
      professionalIsOurs: true,
      customer: { id: CUSTOMER, name: "Customer Of The Card", phone: null },
      ...over,
    });
    expect(await add()).toEqual({ status: "error" });
    expect(mocks.insertWaitlistEntry).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it("a service that is not the business's, or that takes no waiting list, writes nothing", async () => {
    mocks.serviceAllowsWaitlist.mockResolvedValue(false);
    expect(await add()).toEqual({ status: "error" });
    expect(mocks.insertWaitlistEntry).not.toHaveBeenCalled();
  });

  it("with no professional named, none is asked for and none is written", async () => {
    await add(params({ professional_id: undefined }));
    expect(mocks.readWaitlistTargets).toHaveBeenCalledWith(
      expect.objectContaining({ professionalId: null }),
    );
    expect(mocks.insertWaitlistEntry).toHaveBeenCalledWith(
      expect.objectContaining({ professionalId: null }),
    );
  });

  it("parameters out of their form write nothing and read nothing", async () => {
    expect(await add(params({ calendar_id: "the main one" }))).toEqual({ status: "error" });
    expect(await add(params({ unknown: 1 }))).toEqual({ status: "error" });
    expect(mocks.readWaitlistTargets).not.toHaveBeenCalled();
    expect(mocks.insertWaitlistEntry).not.toHaveBeenCalled();
  });

  it("the same action again answers the entry it made and writes nothing more", async () => {
    mocks.get.mockResolvedValue("entry-1");
    expect(await add()).toEqual({ status: "success", waitlist_entry_id: "entry-1" });
    expect(mocks.readWaitlistTargets).not.toHaveBeenCalled();
    expect(mocks.insertWaitlistEntry).not.toHaveBeenCalled();
  });
});

describe("whether it can be made, asked before it is", () => {
  const problem = (raw: unknown = params()) => waitlistAddProblem(ORG, raw, "key-1", CONVERSATION);
  const targets = (over: Record<string, unknown>) =>
    mocks.readWaitlistTargets.mockResolvedValue({
      calendarIsOurs: true,
      professionalIsOurs: true,
      customer: { id: CUSTOMER, name: null, phone: null },
      ...over,
    });

  it("says why not, in fixed words, for everything that then writes nothing", async () => {
    expect(await problem()).toBeNull();
    const cases: Array<[() => unknown, string, unknown?]> = [
      [() => targets({ customer: null }), "conversation_unknown"],
      [() => targets({ calendarIsOurs: false }), "not_understood"],
      [() => targets({ professionalIsOurs: false }), "professional_unknown"],
      [() => (targets({}), mocks.serviceAllowsWaitlist.mockResolvedValue(false)), "not_understood"],
    ];
    for (const [arrange, word] of cases) {
      arrange();
      expect(await problem(), word).toBe(word);
      expect(await add(), word).toEqual({ status: "error" });
    }
    expect(await problem({ calendar_id: "the main one" })).toBe("not_understood");
    expect(await problem(null)).toBe("not_understood");
  });

  it("can be made again when it was made before, and asking writes nothing", async () => {
    mocks.get.mockResolvedValue("entry-1");
    targets({ calendarIsOurs: false });
    expect(await problem()).toBeNull();
    expect(mocks.insertWaitlistEntry).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });
});
