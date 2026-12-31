import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Module under test:
import { deliverPersonMessage, deliverToChannel } from "@/modules/executions/seams.js";

// Modules we mock:
import * as repo from "@/modules/channels/metaapi/repository.js";
import * as client from "@/modules/channels/metaapi/client.js";
import * as organizations from "@/modules/organizations/repository.js";

const ORG_ID = "0193e45a-c5e4-7000-9000-000000000010";
const EXEC_ID = "0193e45a-c5e4-7000-9000-000000000020";
const CONV_ID = "0193e45a-c5e4-7000-9000-000000000030";
const TENANT_ID = "0193e45a-c5e4-7000-9000-000000000040";

beforeAll(() => {
  process.env.AEAD_MASTER_KEY = "f".repeat(64);
});

beforeEach(() => {
  vi.resetAllMocks();
  // The organization's status is read without a database; active by default.
  vi.spyOn(organizations, "getOrganizationStatus").mockResolvedValue("active");
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mockHappyContext() {
  vi.spyOn(repo, "findMetaApiTenant").mockResolvedValue(TENANT_ID);
  vi.spyOn(repo, "findExecutionDeliveryContext").mockResolvedValue({
    channelConnectionId: "cc1",
    provider: "whatsapp",
    externalAccountId: "wa_phone_xyz",
    customerPhone: "5511999999999",
    customerId: "cust1",
    // null: unit tests não exercitam o branch de outgoing persistence
    // (POC HIGH outgoing-messages-not-persisted); integration test cobre.
    conversationKey: null,
  });
  vi.spyOn(repo, "insertMessageAudit").mockResolvedValue(undefined);
}

describe("deliverToChannel — skipped paths", () => {
  it("skipped_empty_text on empty responseText", async () => {
    mockHappyContext();
    const r = await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "",
      executionId: EXEC_ID,
    });
    expect(r.status).toBe("skipped_empty_text");
  });

  it("skipped_missing_recipient when customerPhone null", async () => {
    vi.spyOn(repo, "findMetaApiTenant").mockResolvedValue(TENANT_ID);
    vi.spyOn(repo, "findExecutionDeliveryContext").mockResolvedValue({
      channelConnectionId: "cc1",
      provider: "whatsapp",
      externalAccountId: "wa_phone_xyz",
      customerPhone: null,
      customerId: "cust1",
      conversationKey: null,
    });
    vi.spyOn(repo, "insertMessageAudit").mockResolvedValue(undefined);
    const r = await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hi",
      executionId: EXEC_ID,
    });
    expect(r.status).toBe("skipped_missing_recipient");
  });

  it("skipped_missing_tenant when findMetaApiTenant null", async () => {
    vi.spyOn(repo, "findMetaApiTenant").mockResolvedValue(null);
    vi.spyOn(repo, "findExecutionDeliveryContext").mockResolvedValue({
      channelConnectionId: "cc1",
      provider: "whatsapp",
      externalAccountId: "wa_phone_xyz",
      customerPhone: "5511999",
      customerId: "cust1",
      conversationKey: null,
    });
    vi.spyOn(repo, "insertMessageAudit").mockResolvedValue(undefined);
    const r = await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hi",
      executionId: EXEC_ID,
    });
    expect(r.status).toBe("skipped_missing_tenant");
    if (r.status !== "skipped_missing_tenant") return;
    expect(r.organization_id).toBe(ORG_ID);
  });
});

describe("deliverToChannel — happy + retry paths", () => {
  it("returns sent on first attempt success", async () => {
    mockHappyContext();
    vi.spyOn(client, "sendMessage").mockResolvedValue({
      status: "sent",
      channel: "whatsapp",
      message_id: "msg1",
      provider_message_id: "wamid.1",
    });
    const r = await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
    });
    expect(r.status).toBe("sent");
    if (r.status !== "sent") return;
    expect(r.message_id).toBe("msg1");
    expect(r.attempt_count).toBe(1);
  });

  it("without being told to insist, what may have arrived is asked for once", async () => {
    for (const code of ["META_UNAVAILABLE", "INTERNAL", "UNKNOWN"] as const) {
      mockHappyContext();
      const send = vi
        .spyOn(client, "sendMessage")
        .mockResolvedValue({ status: "error", code, message: "x" });
      send.mockClear();
      const r = await deliverToChannel({
        organizationId: ORG_ID,
        conversationId: CONV_ID,
        responseText: "hello",
        executionId: EXEC_ID,
      });
      expect(r).toMatchObject({ status: "failed_retryable_exhausted", send_unconfirmed: true });
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it("`any`: retries META_UNAVAILABLE 2x then succeeds on 3rd", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockHappyContext();
    const sendSpy = vi.spyOn(client, "sendMessage");
    sendSpy.mockResolvedValueOnce({ status: "error", code: "META_UNAVAILABLE", message: "down" });
    sendSpy.mockResolvedValueOnce({ status: "error", code: "META_UNAVAILABLE", message: "down" });
    sendSpy.mockResolvedValueOnce({
      status: "sent",
      channel: "whatsapp",
      message_id: "msg2",
      provider_message_id: "wamid.2",
    });
    const promise = deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
      retryOn: "any",
    });
    await vi.runAllTimersAsync();
    const r = await promise;
    expect(r.status).toBe("sent");
    if (r.status !== "sent") return;
    expect(r.attempt_count).toBe(3);
    expect(sendSpy).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("failed_retryable_exhausted after 4 attempts (initial + 3 retries)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockHappyContext();
    const sendSpy = vi.spyOn(client, "sendMessage");
    sendSpy.mockResolvedValue({ status: "error", code: "META_UNAVAILABLE", message: "down" });
    const promise = deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
      retryOn: "any",
    });
    await vi.runAllTimersAsync();
    const r = await promise;
    expect(r.status).toBe("failed_retryable_exhausted");
    if (r.status !== "failed_retryable_exhausted") return;
    expect(r.error_code).toBe("META_UNAVAILABLE");
    expect(r.attempt_count).toBe(4);
    expect(sendSpy).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it("failed_rejected on META_REJECTED (no retries)", async () => {
    mockHappyContext();
    const sendSpy = vi.spyOn(client, "sendMessage");
    sendSpy.mockResolvedValue({ status: "error", code: "META_REJECTED", message: "template" });
    const r = await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
    });
    expect(r.status).toBe("failed_rejected");
    if (r.status !== "failed_rejected") return;
    expect(r.error_code).toBe("META_REJECTED");
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it("failed_rejected on IDEMPOTENCY_CONFLICT (no retries)", async () => {
    mockHappyContext();
    vi.spyOn(client, "sendMessage").mockResolvedValue({
      status: "error",
      code: "IDEMPOTENCY_CONFLICT",
      message: "mismatch",
    });
    const r = await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
    });
    expect(r.status).toBe("failed_rejected");
    if (r.status !== "failed_rejected") return;
    expect(r.error_code).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("failed_rejected on UNAUTHENTICATED/FORBIDDEN/NOT_FOUND/CONFLICT (no retries)", async () => {
    mockHappyContext();
    const sendSpy = vi.spyOn(client, "sendMessage");
    for (const code of ["UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT"] as const) {
      sendSpy.mockResolvedValueOnce({ status: "error", code, message: "x" });
      const r = await deliverToChannel({
        organizationId: ORG_ID,
        conversationId: CONV_ID,
        responseText: "hello",
        executionId: EXEC_ID,
      });
      expect(r.status).toBe("failed_rejected");
      if (r.status !== "failed_rejected") continue;
      expect(r.error_code).toBe(code);
    }
  });

  it("IG plumb: builds payload with channel='instagram' (mocked 500 INTERNAL retries 3x → failed_retryable_exhausted)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(repo, "findMetaApiTenant").mockResolvedValue(TENANT_ID);
    vi.spyOn(repo, "findExecutionDeliveryContext").mockResolvedValue({
      channelConnectionId: "cc1",
      provider: "instagram",
      externalAccountId: "ig_acc_xyz",
      customerPhone: "ig_user_psid_abc",
      customerId: "cust1",
      conversationKey: null,
    });
    vi.spyOn(repo, "insertMessageAudit").mockResolvedValue(undefined);
    const sendSpy = vi.spyOn(client, "sendMessage");
    sendSpy.mockResolvedValue({ status: "error", code: "INTERNAL", message: "IG task #20" });
    const promise = deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
      retryOn: "any",
    });
    await vi.runAllTimersAsync();
    const r = await promise;
    expect(r.status).toBe("failed_retryable_exhausted");
    if (r.status !== "failed_retryable_exhausted") return;
    expect(r.channel).toBe("instagram");
    expect(sendSpy).toHaveBeenCalledTimes(4);
    const callArgs = sendSpy.mock.calls[0]![0];
    expect(callArgs.body.channel).toBe("instagram");
    expect(callArgs.body.to).toBe("ig_user_psid_abc");
    vi.useRealTimers();
  });

  it("calls insertMessageAudit on every outcome", async () => {
    mockHappyContext();
    const auditSpy = vi.spyOn(repo, "insertMessageAudit");
    vi.spyOn(client, "sendMessage").mockResolvedValue({
      status: "sent",
      channel: "whatsapp",
      message_id: "msg",
      provider_message_id: "wamid",
    });
    await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
    });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]![0].action).toBe("metaapi.send.success");
  });
});

describe("deliverToChannel — whether the customer may have a message that failed", () => {
  /** Each code the gateway answers, one a request; the delivery's end and what its record says. */
  async function endOf(...codes: client.MetaApiErrorCode[]) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockHappyContext();
    const audit = vi.spyOn(repo, "insertMessageAudit");
    const send = vi.spyOn(client, "sendMessage");
    for (const code of codes) {
      send.mockResolvedValueOnce({ status: "error", code, message: "x" });
    }
    const promise = deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
      retryOn: "any",
    });
    await vi.runAllTimersAsync();
    const result = await promise;
    vi.useRealTimers();
    expect(send).toHaveBeenCalledTimes(codes.length);
    const said = "send_unconfirmed" in result && result.send_unconfirmed === true;
    // The delivery's own record says the same: it is what is read when the request dies here.
    expect(audit.mock.calls.at(-1)![0].sendUnconfirmed === true).toBe(said);
    return said;
  }

  it.each([
    [["META_REJECTED"], false],
    [["RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED"], false],
    [["RATE_LIMITED", "META_REJECTED"], false],
    [["UNKNOWN", "UNKNOWN", "UNKNOWN", "UNKNOWN"], true],
    [["META_UNAVAILABLE", "INTERNAL", "META_UNAVAILABLE", "INTERNAL"], true],
    // A later end that says that nothing was sent says it of its own try only.
    [["UNKNOWN", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED"], true],
    [["INTERNAL", "META_REJECTED"], true],
    // The gateway holds this message's name: it took it before, with other words.
    [["IDEMPOTENCY_CONFLICT"], true],
    // It says that nobody will ever know, and is not asked again, insisting or not.
    [["SEND_OUTCOME_UNKNOWN"], true],
    [["IDEMPOTENCY_IN_PROGRESS", "SEND_OUTCOME_UNKNOWN"], true],
    // A request with this name is running there: waited for, and never "not sent".
    [Array.from({ length: 4 }, () => "IDEMPOTENCY_IN_PROGRESS"), true],
  ] as Array<[client.MetaApiErrorCode[], boolean]>)("%s: %s", async (codes, unconfirmed) => {
    expect(await endOf(...codes)).toBe(unconfirmed);
  });
});

describe("deliverToChannel — the names a message has at the gateway", () => {
  const OWN = `delivery:${EXEC_ID}`;
  const again = (doubt: string) => `${OWN}:again:${doubt}`;
  const SENT: client.MetaApiSendResult = {
    status: "sent",
    channel: "whatsapp",
    message_id: "msg-1",
    provider_message_id: "wamid.1",
  };
  const error = (code: client.MetaApiErrorCode): client.MetaApiSendResult => ({
    status: "error",
    code,
    message: "x",
  });

  /** Sends "new" and answers what the gateway was asked, in order, and how it ended. */
  async function deliver(
    input: Partial<Parameters<typeof deliverToChannel>[0]>,
    ...answers: client.MetaApiSendResult[]
  ) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockHappyContext();
    vi.spyOn(repo, "findExecutionDeliveryContext").mockResolvedValue({
      channelConnectionId: "cc1",
      provider: "whatsapp",
      externalAccountId: "account",
      customerPhone: "+5500000000011",
      customerId: "cust1",
      conversationKey: "key-1",
    });
    const kept = vi.spyOn(repo, "insertMessageRecord").mockResolvedValue(undefined);
    const audit = vi.spyOn(repo, "insertMessageAudit");
    const send = vi.spyOn(client, "sendMessage");
    for (const answer of answers) send.mockResolvedValueOnce(answer);
    const promise = deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "new",
      executionId: EXEC_ID,
      ...input,
    });
    await vi.runAllTimersAsync();
    const result = await promise;
    vi.useRealTimers();
    // One record of the end, however many names were asked.
    expect(audit).toHaveBeenCalledTimes(1);
    return {
      result,
      asked: send.mock.calls.map(([call]) => [call.idempotencyKey, call.body.content.body]),
      kept: kept.mock.calls.map(([record]) => [record.contentText, record.senderSnapshotJson]),
      unconfirmed: audit.mock.calls[0]![0].sendUnconfirmed === true,
    };
  }

  it("a repeat of the machine's uses the message's own name, always", async () => {
    const { asked } = await deliver({}, error("RATE_LIMITED"), SENT);
    expect(asked).toEqual([
      [OWN, "new"],
      [OWN, "new"],
    ]);
  });

  it("a request still running there is waited for under the same name", async () => {
    const { asked, result } = await deliver({}, error("IDEMPOTENCY_IN_PROGRESS"), SENT);
    expect(asked.map(([key]) => key)).toEqual([OWN, OWN]);
    expect(result.status).toBe("sent");
  });

  it("a choice to send again goes on to its own name only when the one before says it never will", async () => {
    const { asked, result } = await deliver({ names: [null, "doubt-1"] }, SENT);
    expect(asked).toEqual([[OWN, "new"]]);
    expect(result.status).toBe("sent");
  });

  it("a choice over a try the gateway answered goes under its own name at once", async () => {
    const { asked } = await deliver({ names: ["doubt-1"] }, SENT);
    expect(asked).toEqual([[again("doubt-1"), "new"]]);
  });

  it("a choice to send again really goes, once, when the gateway will never send under the first name", async () => {
    const { asked, result, kept } = await deliver(
      { names: [null, "doubt-1", "doubt-2"] },
      error("SEND_OUTCOME_UNKNOWN"),
      error("SEND_OUTCOME_UNKNOWN"),
      SENT,
    );
    expect(asked).toEqual([
      [OWN, "new"],
      [again("doubt-1"), "new"],
      [again("doubt-2"), "new"],
    ]);
    expect(result.status).toBe("sent");
    expect(kept).toEqual([["new", { actor: "ai", execution_id: EXEC_ID }]]);
  });

  it("any other end stops there: no second name is tried after what may have arrived", async () => {
    for (const code of ["UNKNOWN", "META_UNAVAILABLE", "INTERNAL"] as const) {
      const { asked, result, unconfirmed } = await deliver(
        { names: [null, "doubt-1"] },
        error(code),
      );
      expect(asked).toHaveLength(1);
      expect(result).toMatchObject({ error_code: code, send_unconfirmed: true });
      expect(unconfirmed).toBe(true);
      vi.restoreAllMocks();
      vi.spyOn(organizations, "getOrganizationStatus").mockResolvedValue("active");
    }
  });

  it("a choice that surely sent nothing says nothing of its own text", async () => {
    const { result, unconfirmed } = await deliver(
      { names: [null, "doubt-1"] },
      error("SEND_OUTCOME_UNKNOWN"),
      error("META_REJECTED"),
    );
    expect(result).toMatchObject({ status: "failed_rejected", error_code: "META_REJECTED" });
    expect(result).not.toHaveProperty("send_unconfirmed");
    expect(unconfirmed).toBe(false);
  });

  const EARLIER = [
    { tryId: "try-2", text: "edited", writtenBy: "membership-1" },
    { tryId: "try-1", text: "the AI's" },
  ];

  it("held with another text that arrived: that text is what is recorded, by who wrote it", async () => {
    const { asked, result, kept } = await deliver(
      { names: [null, "try-2"], earlier: EARLIER },
      error("IDEMPOTENCY_CONFLICT"),
      SENT,
    );
    expect(asked).toEqual([
      [OWN, "new"],
      [OWN, "edited"],
    ]);
    expect(result).toMatchObject({ status: "sent", earlier_try_id: "try-2" });
    expect(kept).toEqual([
      ["edited", { actor: "person", membership_id: "membership-1", execution_id: EXEC_ID }],
    ]);
  });

  it("held with the text before that one: asked for in turn", async () => {
    const { asked, result, kept } = await deliver(
      { names: [null, "try-2"], earlier: EARLIER },
      error("IDEMPOTENCY_CONFLICT"),
      error("IDEMPOTENCY_CONFLICT"),
      SENT,
    );
    expect(asked.map(([, text]) => text)).toEqual(["new", "edited", "the AI's"]);
    expect(result).toMatchObject({ earlier_try_id: "try-1" });
    expect(kept).toEqual([["the AI's", { actor: "ai", execution_id: EXEC_ID }]]);
  });

  it("held with another text nobody knows the end of: the new one goes under the choice's name", async () => {
    const { asked, result, kept } = await deliver(
      { names: [null, "try-2"], earlier: EARLIER },
      error("IDEMPOTENCY_CONFLICT"),
      error("SEND_OUTCOME_UNKNOWN"),
      SENT,
    );
    expect(asked).toEqual([
      [OWN, "new"],
      [OWN, "edited"],
      [again("try-2"), "new"],
    ]);
    expect(result).not.toHaveProperty("earlier_try_id");
    expect(kept.map(([text]) => text)).toEqual(["new"]);
  });

  it("held with a text that is not known here: the same", async () => {
    const { asked, result } = await deliver(
      { names: [null, "try-2"] },
      error("IDEMPOTENCY_CONFLICT"),
      SENT,
    );
    expect(asked).toEqual([
      [OWN, "new"],
      [again("try-2"), "new"],
    ]);
    expect(result.status).toBe("sent");
  });

  it("asked which text it was and not answered: the new text did not go, and is not in doubt", async () => {
    const { result, unconfirmed } = await deliver(
      { names: [null, "try-2"], earlier: EARLIER },
      error("IDEMPOTENCY_CONFLICT"),
      error("UNKNOWN"),
    );
    expect(result).toMatchObject({ status: "failed_retryable_exhausted", error_code: "UNKNOWN" });
    expect(result).not.toHaveProperty("send_unconfirmed");
    expect(unconfirmed).toBe(false);
  });

  it("a person's name used with other words is refused, and no other name is tried", async () => {
    mockHappyContext();
    vi.spyOn(repo, "findConversationDeliveryContext").mockResolvedValue({
      channelConnectionId: "cc1",
      provider: "whatsapp",
      externalAccountId: "account",
      customerPhone: "+5500000000011",
      customerId: "cust1",
      conversationKey: null,
    });
    const send = vi.spyOn(client, "sendMessage").mockResolvedValue(error("IDEMPOTENCY_CONFLICT"));
    const result = await deliverPersonMessage({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      text: "new",
      tryId: "try-9",
      clientMessageId: "name-1",
      membershipId: "membership-1",
      names: [null, "try-8"],
    });
    expect(result).toMatchObject({ status: "failed_rejected", error_code: "IDEMPOTENCY_CONFLICT" });
    expect(send.mock.calls.map(([call]) => call.idempotencyKey)).toEqual([
      `person:${CONV_ID}:name-1`,
    ]);
  });
});

describe("deliverToChannel — the organization's status", () => {
  it("a disabled organization sends nothing: skipped_organization_disabled, no gateway call", async () => {
    vi.spyOn(organizations, "getOrganizationStatus").mockResolvedValue("disabled");
    mockHappyContext();
    const sendSpy = vi.spyOn(client, "sendMessage");
    const auditSpy = vi.spyOn(repo, "insertMessageAudit").mockResolvedValue(undefined);

    const r = await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
    });

    expect(r).toEqual({ status: "skipped_organization_disabled", organization_id: ORG_ID });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(repo.findExecutionDeliveryContext).not.toHaveBeenCalled();
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "metaapi.send.skipped",
        errorCode: "SKIPPED",
        reason: "organization_disabled",
      }),
    );
  });

  it("a suspended organization still sends (a person or an approved suggestion)", async () => {
    vi.spyOn(organizations, "getOrganizationStatus").mockResolvedValue("suspended");
    mockHappyContext();
    const sendSpy = vi.spyOn(client, "sendMessage").mockResolvedValue({
      status: "sent",
      channel: "whatsapp",
      message_id: "msg-s",
      provider_message_id: "wamid.s",
    });

    const r = await deliverToChannel({
      organizationId: ORG_ID,
      conversationId: CONV_ID,
      responseText: "hello",
      executionId: EXEC_ID,
    });

    expect(r.status).toBe("sent");
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });
});
