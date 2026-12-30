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

function deliveryRow(
  provider: string | null,
  phones: { wrote_from?: string | null; channel_phone?: string | null; card?: string | null } = {},
) {
  return {
    channel_connection_id: "01956b00-0000-7000-8000-000000000003",
    provider,
    external_account_id: "wa_phone_xyz",
    customer_id: "01956b00-0000-7000-8000-000000000005",
    primary_phone: phones.card === undefined ? "5511988887777" : phones.card,
    wrote_from: phones.wrote_from ?? null,
    channel_phone: phones.channel_phone ?? null,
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

describe("findExecutionDeliveryContext — the number an answer goes to", () => {
  const WROTE_FROM = "5500000000011";
  const PRIMARY_CHANNEL = "5500000000022";
  const CARD = "5500000000033";
  const numberOf = async (phones: Parameters<typeof deliveryRow>[1]) => {
    dbReturning([deliveryRow("wa", phones)]);
    return (await findExecutionDeliveryContext("01956b00-0000-7000-8000-000000000004"))
      ?.customerPhone;
  };

  it("is the number the conversation was written from, whatever the card says", async () => {
    expect(
      await numberOf({ wrote_from: WROTE_FROM, channel_phone: PRIMARY_CHANNEL, card: CARD }),
    ).toBe(WROTE_FROM);
  });

  it("without it, the number of the customer's primary channel of that provider", async () => {
    expect(await numberOf({ channel_phone: PRIMARY_CHANNEL, card: CARD })).toBe(PRIMARY_CHANNEL);
  });

  it("only with neither, the phone typed on the card", async () => {
    expect(await numberOf({ card: CARD })).toBe(CARD);
  });

  it("a blank number counts as none, and with no number at all there is nowhere to send", async () => {
    expect(await numberOf({ wrote_from: "  ", channel_phone: "", card: CARD })).toBe(CARD);
    expect(await numberOf({ wrote_from: " ", card: null })).toBeNull();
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
