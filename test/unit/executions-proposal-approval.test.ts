/**
 * Unit — which of the AI's proposals wait for a person
 * (src/modules/executions/complete-service.ts).
 *
 * In the mode where the AI answers by itself (`autonomous_supervised`) an
 * answer that is only a reply is sent with no person approving it. Whatever
 * touches the agenda or money waits for a person, in every mode, and so does
 * an action this server does not know. What is held here:
 *
 *  - every action the callback takes has its kind written in this file, and
 *    no action is taken that has none;
 *  - an action of the agenda waits wherever it is among the proposals, first
 *    or after another one; money still wins over the agenda in the type;
 *  - only replies run alone; a name this server does not know never does;
 *  - the decision by mode: the two modes with approval hold everything, as
 *    before, and the third sends a reply and holds the rest.
 *
 * The seams that would run a proposal or send an answer are replaced, so a
 * case can see that nothing ran.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DeliveryResult } from "@/modules/executions/seams.js";
import type * as executionsSeamsTypes from "@/modules/executions/seams.js";

const mocks = vi.hoisted(() => ({
  executeProposals: vi.fn(async () => ({ status: "deferred", results: [] })),
  deliverToChannel: vi.fn<() => Promise<DeliveryResult>>(async () => ({
    status: "sent",
    channel: "whatsapp",
    message_id: "msg-1",
    provider_message_id: "wamid.1",
    attempt_count: 1,
  })),
  findExecutionContext: vi.fn(async () => ({ conversation_id: "conv-1" })),
  handoffConversationToQueue: vi.fn(async () => undefined),
  handoffAiConversationToQueue: vi.fn(async () => true),
  getOrganizationStatus: vi.fn<(id: string) => Promise<string | null>>(async () => "active"),
}));
vi.mock("@/modules/executions/seams.js", async () => {
  const actual = await vi.importActual<typeof executionsSeamsTypes>(
    "@/modules/executions/seams.js",
  );
  return {
    ...actual,
    executeProposals: mocks.executeProposals,
    deliverToChannel: mocks.deliverToChannel,
  };
});
vi.mock("@/integration/harness-callbacks.repository.js", () => ({
  findExecutionContext: mocks.findExecutionContext,
  handoffConversationToQueue: mocks.handoffConversationToQueue,
  handoffAiConversationToQueue: mocks.handoffAiConversationToQueue,
}));
vi.mock("@/modules/organizations/repository.js", () => ({
  getOrganizationStatus: mocks.getOrganizationStatus,
}));

import { ProposalSchema } from "@/integration/harness-callbacks.schema.js";
import {
  inferSuggestionType,
  PROPOSAL_ACTION_KINDS,
  proposalActionKind,
  resolveComplete,
  runsWithoutApproval,
} from "@/modules/executions/complete-service.js";

type Mode = "manual_assisted" | "copilot" | "autonomous_supervised";
const MODES: readonly Mode[] = ["manual_assisted", "copilot", "autonomous_supervised"];

/**
 * Every action the harness may propose, and what it touches, written here
 * and not read from the code: a table that called an action a reply would
 * otherwise be believed.
 */
const KINDS: Record<string, "agenda" | "money" | "reply"> = {
  "create-appointment": "agenda",
  "reschedule-appointment": "agenda",
  "cancel-appointment": "agenda",
  "waitlist-add": "agenda",
  "create-charge": "money",
  "create-refund": "money",
  "send-message": "reply",
};
const AGENDA = Object.keys(KINDS).filter((action) => KINDS[action] === "agenda");
const MONEY = Object.keys(KINDS).filter((action) => KINDS[action] === "money");
const NEEDS_A_PERSON = [...AGENDA, ...MONEY];
/** Names this server does not know, some of them close to one it does. */
const UNKNOWN = [
  "delete-customer",
  "update-appointment",
  "create-appointments",
  "SEND-MESSAGE",
  "send-message ",
  " send-message",
  "send_message",
  "",
  "constructor",
  "toString",
  "__proto__",
  "hasOwnProperty",
];

const p = (action: string) => ({ action });
const proposal = (action: string) => ({ action, params: {}, idempotency_key: `key-${action}` });

function complete(executionMode: Mode, actions: string[], strategy = "react") {
  return resolveComplete({
    organizationId: "org-1",
    executionId: "exec-1",
    executionMode,
    strategy,
    responseText: "A synthetic answer.",
    proposals: actions.map(proposal),
    recordTry: async () => true,
  });
}

/** Whether anything ran or was sent with no person. */
const ranAlone = () =>
  mocks.executeProposals.mock.calls.length > 0 || mocks.deliverToChannel.mock.calls.length > 0;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the actions a proposal may name", () => {
  it("are the seven the callback takes, each with its kind", () => {
    const taken = [...ProposalSchema.shape.action.options].sort();
    expect(taken).toEqual(Object.keys(KINDS).sort());
    expect(PROPOSAL_ACTION_KINDS).toEqual(KINDS);
    expect(Object.isFrozen(PROPOSAL_ACTION_KINDS)).toBe(true);
    for (const [action, kind] of Object.entries(KINDS)) {
      expect(proposalActionKind(action), action).toBe(kind);
    }
  });

  it("the only kind that is a reply is sending a message", () => {
    expect(Object.keys(KINDS).filter((action) => KINDS[action] === "reply")).toEqual([
      "send-message",
    ]);
  });

  it("a name this server does not know has no kind", () => {
    for (const action of UNKNOWN) {
      expect(proposalActionKind(action), JSON.stringify(action)).toBeNull();
    }
  });
});

describe("what may run with no person approving", () => {
  it("no proposal at all, and replies only", () => {
    expect(runsWithoutApproval([])).toBe(true);
    expect(runsWithoutApproval([p("send-message")])).toBe(true);
    expect(runsWithoutApproval([p("send-message"), p("send-message")])).toBe(true);
  });

  it("nothing of the agenda or of money, alone, first or after a reply", () => {
    for (const action of NEEDS_A_PERSON) {
      expect(runsWithoutApproval([p(action)]), action).toBe(false);
      expect(runsWithoutApproval([p(action), p("send-message")]), `${action} first`).toBe(false);
      expect(runsWithoutApproval([p("send-message"), p(action)]), `${action} second`).toBe(false);
      expect(
        runsWithoutApproval([p("send-message"), p("send-message"), p(action)]),
        `${action} last`,
      ).toBe(false);
    }
  });

  it("no action this server does not know, alone, first or after a reply", () => {
    for (const action of UNKNOWN) {
      const name = JSON.stringify(action);
      expect(runsWithoutApproval([p(action)]), name).toBe(false);
      expect(runsWithoutApproval([p(action), p("send-message")]), `${name} first`).toBe(false);
      expect(runsWithoutApproval([p("send-message"), p(action)]), `${name} second`).toBe(false);
    }
  });
});

describe("the type of what the AI proposes", () => {
  it("an action of the agenda makes it a slot wherever it is, first or after another action", () => {
    for (const action of AGENDA) {
      expect(inferSuggestionType("react", [p(action)]), action).toBe("slot");
      expect(inferSuggestionType("react", [p(action), p("send-message")]), `${action} first`).toBe(
        "slot",
      );
      expect(inferSuggestionType("react", [p("send-message"), p(action)]), `${action} second`).toBe(
        "slot",
      );
      expect(
        inferSuggestionType("react", [p("send-message"), p("send-message"), p(action)]),
        `${action} last`,
      ).toBe("slot");
    }
  });

  it("money still wins over the agenda, in both orders", () => {
    for (const agenda of AGENDA) {
      expect(inferSuggestionType("react", [p(agenda), p("create-charge")]), agenda).toBe("charge");
      expect(inferSuggestionType("react", [p("create-charge"), p(agenda)]), agenda).toBe("charge");
      expect(inferSuggestionType("react", [p(agenda), p("create-refund")]), agenda).toBe("refund");
      expect(inferSuggestionType("react", [p("create-refund"), p(agenda)]), agenda).toBe("refund");
    }
  });

  it("a refund wins over a charge and over the agenda, in every order of the three", () => {
    const three = ["create-refund", "create-charge", "create-appointment"];
    const orders = three.flatMap((a) =>
      three
        .filter((b) => b !== a)
        .map((b) => [a, b, three.find((c) => c !== a && c !== b)!] as const),
    );
    expect(orders).toHaveLength(6);
    for (const order of orders) {
      expect(inferSuggestionType("react", order.map(p)), order.join(" ")).toBe("refund");
    }
  });

  it("is a reply for no proposal and for replies, and none when a person was asked for", () => {
    expect(inferSuggestionType("react", [])).toBe("reply");
    expect(inferSuggestionType("direct", [p("send-message")])).toBe("reply");
    expect(inferSuggestionType("request-human", [p("create-appointment")])).toBeNull();
  });
});

describe("the decision, by mode", () => {
  it("with approval (manual_assisted and copilot) everything waits for a person, as before", async () => {
    const cases = [[], ["send-message"], ...NEEDS_A_PERSON.map((action) => [action])];
    for (const mode of ["manual_assisted", "copilot"] as const) {
      for (const actions of cases) {
        const outcome = await complete(mode, actions);
        const name = `${mode} [${actions.join(", ")}]`;
        expect(outcome.finalStatus, name).toBe("waiting_approval");
        expect(outcome.releaseConversationGuard, name).toBe(false);
      }
    }
    expect(ranAlone()).toBe(false);
  });

  it("by itself (autonomous_supervised) a reply is sent with no person", async () => {
    for (const actions of [[], ["send-message"]]) {
      vi.clearAllMocks();
      const outcome = await complete("autonomous_supervised", actions);
      expect(outcome).toMatchObject({ finalStatus: "done", suggestionType: "reply" });
      expect(mocks.deliverToChannel).toHaveBeenCalledTimes(1);
      expect(mocks.executeProposals).toHaveBeenCalledTimes(1);
    }
  });

  it("by itself, an action of the agenda or of money waits for a person, alone or in any position", async () => {
    for (const action of NEEDS_A_PERSON) {
      const type = KINDS[action] === "agenda" ? "slot" : action.replace("create-", "");
      for (const actions of [
        [action],
        // The order in both ways: before a reply, and after one.
        [action, "send-message"],
        ["send-message", action],
        ["send-message", "send-message", action],
      ]) {
        const outcome = await complete("autonomous_supervised", actions);
        const name = `[${actions.join(", ")}]`;
        expect(outcome.finalStatus, name).toBe("waiting_approval");
        expect(outcome.suggestionType, name).toBe(type);
        expect(outcome.resultPayloadExtra, name).toEqual({ suggestion_type: type });
        expect(outcome.releaseConversationGuard, name).toBe(false);
      }
    }
    // Nothing was booked, charged or sent.
    expect(ranAlone()).toBe(false);
  });

  it("by itself, a booking proposed after a reply does not run: the hole of the first position", async () => {
    const outcome = await complete("autonomous_supervised", ["send-message", "create-appointment"]);
    expect(outcome).toEqual({
      finalStatus: "waiting_approval",
      suggestionType: "slot",
      resultPayloadExtra: { suggestion_type: "slot" },
      releaseConversationGuard: false,
    });
    expect(mocks.executeProposals).not.toHaveBeenCalled();
    expect(mocks.deliverToChannel).not.toHaveBeenCalled();
  });

  it("by itself, an action this server does not know waits for a person, alone or in any position", async () => {
    for (const action of UNKNOWN) {
      for (const actions of [[action], [action, "send-message"], ["send-message", action]]) {
        const outcome = await complete("autonomous_supervised", actions);
        const name = JSON.stringify(actions);
        expect(outcome.finalStatus, name).toBe("waiting_approval");
        expect(outcome.releaseConversationGuard, name).toBe(false);
      }
    }
    expect(ranAlone()).toBe(false);
  });

  it("the same proposals decide the same in every mode but for a reply", async () => {
    const decided = async (mode: Mode, actions: string[]) =>
      (await complete(mode, actions)).finalStatus;
    for (const actions of [...NEEDS_A_PERSON.map((action) => ["send-message", action])]) {
      const statuses = new Set<string>();
      for (const mode of MODES) statuses.add(await decided(mode, actions));
      expect([...statuses], actions.join(", ")).toEqual(["waiting_approval"]);
    }
    expect(await decided("manual_assisted", ["send-message"])).toBe("waiting_approval");
    expect(await decided("copilot", ["send-message"])).toBe("waiting_approval");
    expect(await decided("autonomous_supervised", ["send-message"])).toBe("done");
  });
});
