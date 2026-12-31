/**
 * Channel provider vocabulary at the meta-api boundary.
 *
 * Inbound persists the short vocabulary: normalize.ts writes "wa" | "ig" into
 * conversation_key ("channel:{provider}:…", UNIQUE), channel_connections.provider
 * and customer_channels.provider. The meta-api send body (POST /v1/messages)
 * speaks "whatsapp" | "instagram". Before the fix the outbound lookup only
 * recognised the long form, so every real (inbound-created) channel resolved
 * to provider=null and every reply was dropped as skipped_missing_recipient.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/db/client.js", () => ({
  getDb: vi.fn(),
}));

import { getDb } from "@/db/client.js";
import { findExecutionDeliveryContext } from "@/modules/channels/metaapi/repository.js";

const mockGetDb = vi.mocked(getDb);

function deliveryRow(provider: string | null, recipient: string | null = "5511988887777") {
  return {
    channel_connection_id: "01956b00-0000-7000-8000-000000000003",
    provider,
    external_account_id: "wa_phone_xyz",
    customer_id: "01956b00-0000-7000-8000-000000000005",
    recipient,
    conversation_key: `channel:${provider}:wa_phone_xyz:5511988887777`,
  };
}

function dbReturning(rows: unknown[]) {
  mockGetDb.mockReturnValue({
    execute: vi.fn().mockResolvedValue({ rows }),
  } as unknown as ReturnType<typeof getDb>);
}

describe("findExecutionDeliveryContext — stored provider → meta-api channel", () => {
  it.each([
    ["wa", "whatsapp"],
    ["ig", "instagram"],
  ])("maps the inbound-stored provider %s to channel %s", async (stored, channel) => {
    dbReturning([deliveryRow(stored)]);
    const ctx = await findExecutionDeliveryContext("01956b00-0000-7000-8000-000000000004");
    expect(ctx?.provider).toBe(channel);
  });

  it("keeps an unknown provider as null (delivery is skipped, not guessed)", async () => {
    dbReturning([deliveryRow("unknown")]);
    const ctx = await findExecutionDeliveryContext("01956b00-0000-7000-8000-000000000004");
    expect(ctx?.provider).toBeNull();
  });
});

/**
 * Which number it is (the one written from, the primary channel's, the
 * card's) is the statement's, by the fragments of
 * `src/modules/conversations/recipient.ts`: its cases are asked of a database
 * in test/integration/approvals-joined.test.ts.
 */
describe("findExecutionDeliveryContext — the number an answer goes to", () => {
  it("is the one the statement chose, and none when it found none", async () => {
    for (const recipient of ["5500000000011", null]) {
      dbReturning([deliveryRow("wa", recipient)]);
      const ctx = await findExecutionDeliveryContext("01956b00-0000-7000-8000-000000000004");
      expect(ctx?.customerPhone).toBe(recipient);
    }
  });

  it("is read on the transaction given, when there is one", async () => {
    mockGetDb.mockClear();
    const tx = { execute: vi.fn().mockResolvedValue({ rows: [deliveryRow("wa")] }) };
    const ctx = await findExecutionDeliveryContext(
      "01956b00-0000-7000-8000-000000000004",
      tx as unknown as ReturnType<typeof getDb>,
    );
    expect(ctx?.customerPhone).toBe("5511988887777");
    expect(tx.execute).toHaveBeenCalledTimes(1);
    expect(mockGetDb).not.toHaveBeenCalled();
  });
});

describe("toMetaApiChannel — single boundary mapping", () => {
  it.each([
    ["wa", "whatsapp"],
    ["ig", "instagram"],
    ["whatsapp", "whatsapp"],
    ["instagram", "instagram"],
  ])("%s → %s", async (stored, channel) => {
    const { toMetaApiChannel } = await import("@/modules/channels/metaapi/provider-vocabulary.js");
    expect(toMetaApiChannel(stored)).toBe(channel);
  });

  it.each([["unknown"], [""], [null], [undefined], ["WA"]])("%s → null", async (stored) => {
    const { toMetaApiChannel } = await import("@/modules/channels/metaapi/provider-vocabulary.js");
    expect(toMetaApiChannel(stored)).toBeNull();
  });
});
