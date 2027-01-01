/**
 * Arrival of a gateway event for an organization, by its status. A disabled
 * organization takes nothing in: the gateway gets 200 (so it does not retry)
 * and nothing is stored or queued; one log line says an event was discarded,
 * with the organization id and the event type only. A suspended organization
 * goes on as today (the cutoff decides). The signature is checked first. No
 * database or Redis: every collaborator is mocked; what is kept of an event
 * is in `test/integration/channels-metaapi-inbound-once.test.ts`.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "0193e45a-c5e4-7000-b000-000000000001";
const TENANT = "0193e45a-c5e4-7000-b000-000000000002";
const EVENT = "0193e45a-c5e4-7000-b000-000000000003";
const OWED = { received_event_id: "0193e45a-c5e4-7000-b000-000000000004" };
const CUSTOMER_TEXT = "a private message from the customer";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(async (): Promise<{ rows: unknown[] }> => ({ rows: [] })),
  keepInboundEvent: vi.fn(),
  queueIntake: vi.fn(async () => undefined),
  findSubscriptionById: vi.fn(),
  findOrgByMetaApiTenant: vi.fn(async (): Promise<string | null> => null),
  validateBevoxSignature: vi.fn(() => ({ valid: true })),
  getOrganizationStatus: vi.fn<(id: string) => Promise<string | null>>(async () => "active"),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("@/db/client.js", () => ({ getDb: () => ({ execute: mocks.execute }) }));
vi.mock("@/lib/queues.js", () => ({ whenQueued: (adding: Promise<unknown>) => adding }));
vi.mock("@/modules/orchestration/intake-queue.js", () => ({ queueIntake: mocks.queueIntake }));
vi.mock("@/modules/channels/repository.js", () => ({ forgetChannelConnection: vi.fn() }));
vi.mock("@/modules/channels/metaapi/inbound.repository.js", () => ({
  keepInboundEvent: mocks.keepInboundEvent,
}));
vi.mock("@/modules/channels/metaapi/repository.js", () => ({
  findOrgByMetaApiTenant: mocks.findOrgByMetaApiTenant,
  findSubscriptionById: mocks.findSubscriptionById,
  listOrgsMissingMetaApiTenant: vi.fn(async () => []),
}));
vi.mock("@/modules/channels/metaapi/service.js", () => ({
  handleVerificationChallenge: vi.fn(),
  validateBevoxSignature: mocks.validateBevoxSignature,
}));
vi.mock("@/modules/channels/metaapi/client.js", () => ({ mintJwt: vi.fn() }));
vi.mock("@/modules/organizations/repository.js", () => ({
  getOrganizationStatus: mocks.getOrganizationStatus,
}));
vi.mock("@/shared/logger.js", () => ({
  logger: () => ({ info: mocks.logInfo, warn: mocks.logWarn, error: vi.fn() }),
}));

import { metaapiRoutes } from "@/modules/channels/metaapi/routes.js";
import errorHandlerPlugin from "@/plugins/error-handler.js";

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.execute.mockImplementation(async () => ({ rows: [{ subscription_id: "sub-1" }] }));
  mocks.keepInboundEvent.mockResolvedValue({ isNew: true, owed: OWED, connectionChanged: null });
  mocks.findSubscriptionById.mockResolvedValue({
    subscriptionId: "sub-1",
    signingSecret: "test-signing-secret",
  });
  mocks.validateBevoxSignature.mockReturnValue({ valid: true });
  mocks.findOrgByMetaApiTenant.mockResolvedValue(ORG);
  mocks.getOrganizationStatus.mockResolvedValue("active");

  app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);
  // The health route of the same plugin needs the staff guard; unused here.
  app.decorate("requireStaff", () => async () => undefined);
  await app.register(metaapiRoutes);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

function post(tenantId: string | null = TENANT) {
  return app.inject({
    method: "POST",
    url: "/api/v1/webhooks/metaapi/events",
    headers: { "content-type": "application/json", "x-bevox-signature": "t=1,v1=test" },
    payload: JSON.stringify({
      event_id: EVENT,
      event_type: "message.received",
      tenant_id: tenantId,
      occurred_at: new Date().toISOString(),
      data: {
        messaging_product: "whatsapp",
        metadata: { phone_number_id: "wa_acc_test" },
        messages: [
          {
            id: "wamid.test",
            from: "5511000000000",
            timestamp: "1747746000",
            type: "text",
            text: { body: CUSTOMER_TEXT },
          },
        ],
        contacts: [{ wa_id: "5511000000000", profile: { name: "Test Customer" } }],
      },
    }),
  });
}

describe("POST /api/v1/webhooks/metaapi/events — the organization's status", () => {
  it("a disabled organization: 200, nothing stored or queued, one log line without content", async () => {
    mocks.getOrganizationStatus.mockResolvedValue("disabled");

    const res = await post();

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: "discarded", event_id: EVENT });
    expect(mocks.getOrganizationStatus).toHaveBeenCalledWith(ORG);
    expect(mocks.keepInboundEvent).not.toHaveBeenCalled();
    expect(mocks.queueIntake).not.toHaveBeenCalled();

    expect(mocks.logInfo).toHaveBeenCalledTimes(1);
    const [fields, message] = mocks.logInfo.mock.calls[0] as unknown as [unknown, string];
    expect(fields).toEqual({ organization_id: ORG, event_type: "message.received" });
    expect(message).toBe("metaapi.inbound.organization_disabled_discarded");
    expect(JSON.stringify(mocks.logInfo.mock.calls)).not.toContain(CUSTOMER_TEXT);
    expect(JSON.stringify(mocks.logInfo.mock.calls)).not.toContain("5511000000000");
  });

  it.each(["active", "suspended"])("a %s organization: stored and queued as today", async (s) => {
    mocks.getOrganizationStatus.mockResolvedValue(s);

    const res = await post();

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ status: "accepted", event_id: EVENT });
    expect(mocks.keepInboundEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        organizationId: ORG,
        externalAccountId: "wa_acc_test",
        message: expect.objectContaining({ provider: "wa" }) as unknown,
      }),
    );
    expect(mocks.queueIntake).toHaveBeenCalledExactlyOnceWith(OWED);
  });

  it("the signature is checked first: a bad one is 401 and the status is not read", async () => {
    mocks.validateBevoxSignature.mockReturnValue({ valid: false, reason: "mismatch" } as never);

    const res = await post();

    expect(res.statusCode).toBe(401);
    expect(mocks.getOrganizationStatus).not.toHaveBeenCalled();
  });

  it("a repeat with nothing left to do is replayed, and queues nothing", async () => {
    mocks.keepInboundEvent.mockResolvedValue({ isNew: false, owed: null, connectionChanged: null });

    const res = await post();

    expect(res.json()).toEqual({ status: "replayed", event_id: EVENT });
    expect(mocks.queueIntake).not.toHaveBeenCalled();
  });

  it("the queue does not take the work: an error, so that the gateway repeats", async () => {
    mocks.queueIntake.mockRejectedValueOnce(new Error("synthetic: queue away"));

    expect((await post()).statusCode).toBe(500);
  });

  it("a push without a tenant reads no status", async () => {
    const res = await post(null);

    expect(res.statusCode, res.body).toBe(200);
    expect(mocks.getOrganizationStatus).not.toHaveBeenCalled();
  });
});
