/**
 * Schema-level guard against media-only dispatch (M5-P3c follow-on:
 * `media-only-dispatch-empty-messages`).
 *
 * Historically the wire `DispatchPayload.messages` accepted an empty
 * array. Combined with `buildDispatchMessages` filtering on
 * `content_text IS NOT NULL`, a buffer window holding only media-only
 * inbounds would dispatch with `messages: []` — the harness would
 * invoke the IA with no content. `.min(1)` makes the schema reject such
 * payloads at the wire, complementing the runtime
 * `EmptyDispatchMessagesError` thrown by the repository builder.
 */
import { describe, expect, it, vi } from "vitest";

import {
  DispatchMessageSchema,
  DispatchPayloadSchema,
} from "@/integration/harness-dispatch.schema.js";

vi.mock("@/db/client.js", () => ({
  getDb: vi.fn(),
}));

import { getDb } from "@/db/client.js";

import {
  buildDispatchMessages,
  EmptyDispatchMessagesError,
} from "@/modules/orchestration/repository.js";

const mockGetDb = vi.mocked(getDb);

const ORG = "01956b00-0000-7000-8000-000000000001";
const CONV = "01956b00-0000-7000-8000-000000000002";
const CH = "01956b00-0000-7000-8000-000000000003";
const EXEC = "01956b00-0000-7000-8000-000000000004";
const TOKEN = "a".repeat(64);

function baseValidPayload() {
  return {
    execution_id: EXEC,
    execution_token: TOKEN,
    callback_base_url: "http://backend.local",
    organization_id: ORG,
    execution_mode: "manual_assisted" as const,
    conversation: { id: CONV, channel_account_id: CH },
    messages: [
      {
        role: "user" as const,
        content: "Olá",
        message_id: "01956b00-0000-7000-8000-00000000000a",
      },
    ],
    context: { timezone: "America/Sao_Paulo", locale: "pt-BR" },
    agent_config: { default_model: "openai/gpt-4o-mini", system_prompt: "x" },
    skills: [],
  };
}

describe("DispatchPayloadSchema.messages (.min(1) guard)", () => {
  it("accepts payload with at least one message", () => {
    expect(DispatchPayloadSchema.safeParse(baseValidPayload()).success).toBe(true);
  });

  it("rejects payload with messages: [] (media-only-dispatch guard)", () => {
    const bad = { ...baseValidPayload(), messages: [] };
    const parsed = DispatchPayloadSchema.safeParse(bad);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      // Surface the explicit guard message so future drift is detected.
      const messagesIssue = parsed.error.issues.find(
        (i) => i.path.length === 1 && i.path[0] === "messages",
      );
      expect(messagesIssue?.message).toMatch(/at least one message/i);
    }
  });

  it("DispatchMessageSchema itself still validates a well-formed message", () => {
    expect(DispatchMessageSchema.safeParse({ role: "user", content: "hi" }).success).toBe(true);
  });
});

const CONVERSATION_ID = "01956b00-0000-7000-8000-0000000000c1";

// buildDispatchMessages runs three queries: the text messages, then the
// changes of who held the conversation and the tries at sending a person's
// message (both from the audit trail).
function dbReturning(messageRows: unknown[], ownerEventRows: unknown[] = []) {
  mockGetDb.mockReturnValue({
    execute: vi
      .fn()
      .mockResolvedValueOnce({ rows: messageRows })
      .mockResolvedValueOnce({ rows: ownerEventRows })
      .mockResolvedValue({ rows: [] }),
  } as unknown as ReturnType<typeof getDb>);
}

describe("buildDispatchMessages — media-only guard", () => {
  it("throws EmptyDispatchMessagesError when no text messages exist", async () => {
    // Media-only conversation: the WHERE `content_text IS NOT NULL`
    // clause filters out the image-only inbound at the SQL layer, so
    // the helper sees an empty rowset.
    dbReturning([]);
    await expect(
      buildDispatchMessages("conv-key-media-only", CONVERSATION_ID),
    ).rejects.toBeInstanceOf(EmptyDispatchMessagesError);
  });

  it("includes the conversation key in the error for observability", async () => {
    dbReturning([]);
    try {
      await buildDispatchMessages("conv-key-xyz", CONVERSATION_ID);
      expect.unreachable("expected EmptyDispatchMessagesError");
    } catch (err) {
      expect(err).toBeInstanceOf(EmptyDispatchMessagesError);
      expect((err as EmptyDispatchMessagesError).conversationKey).toBe("conv-key-xyz");
      expect((err as Error).message).toContain("conv-key-xyz");
    }
  });

  it("returns mapped messages when at least one text row exists", async () => {
    dbReturning([
      {
        id: "01956b00-0000-7000-8000-000000000001",
        external_message_id: "wamid.text.1",
        direction: "incoming",
        content_text: "Olá",
      },
    ]);
    const msgs = await buildDispatchMessages("conv-key-with-text", CONVERSATION_ID);
    expect(msgs).toEqual([{ role: "user", content: "Olá", message_id: "wamid.text.1" }]);
  });
});

// Contract (bevox-agent-harness `openapi/agent-harness-v1.yaml`,
// `components.schemas.ConversationMessage`): a message is `{role, content}`
// and the harness accepts extra keys (`messageSchema.passthrough()`).
// `message_id` is NOT part of the contract, so the backend treats it as an
// opaque string. `buildDispatchMessages` fills it with the native channel
// id (`message_records.external_message_id`, e.g. WhatsApp `wamid.…`),
// which is never a UUID.
describe("DispatchMessageSchema.message_id — opaque native channel id", () => {
  const WAMID = "wamid.HBgNNTUxMTk4ODg4Nzc3NxUCABIYFjNFQjBGNDY4QzJBRTE5NkU5RDcwOEEA";

  it("accepts a WhatsApp wamid as message_id", () => {
    expect(
      DispatchMessageSchema.safeParse({ role: "user", content: "Oi", message_id: WAMID }).success,
    ).toBe(true);
  });

  it("the output of buildDispatchMessages validates against DispatchPayloadSchema", async () => {
    dbReturning([
      {
        id: "01956b00-0000-7000-8000-000000000001",
        external_message_id: WAMID,
        direction: "incoming",
        content_text: "Oi, tem horário?",
      },
      {
        id: "01956b00-0001-7000-8000-000000000002",
        external_message_id: "wamid.out.2",
        direction: "outgoing",
        content_text: "Tenho às 14h.",
      },
    ]);
    const messages = await buildDispatchMessages("channel:wa:acc:5511988887777", CONVERSATION_ID);
    const parsed = DispatchPayloadSchema.safeParse({ ...baseValidPayload(), messages });
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    expect(parsed.data?.messages[0]?.message_id).toBe(WAMID);
  });

  it("a conversation event is a system message with no message_id, valid on the wire", async () => {
    // The UUIDv7 of the row says when the backend recorded the message.
    const recordedAtMs = Number.parseInt("01956b000000", 16);
    dbReturning(
      [
        {
          id: "01956b00-0000-7000-8000-000000000001",
          external_message_id: WAMID,
          direction: "incoming",
          content_text: "Quero falar com uma pessoa.",
        },
      ],
      [{ action: "conversation.handoff_request_human", at_ms: recordedAtMs + 3_000 }],
    );
    const messages = await buildDispatchMessages("channel:wa:acc:5511988887777", CONVERSATION_ID);
    expect(messages).toEqual([
      { role: "user", content: "Quero falar com uma pessoa.", message_id: WAMID },
      { role: "system", content: "The AI assistant handed the conversation to the human team." },
    ]);
    const parsed = DispatchPayloadSchema.safeParse({ ...baseValidPayload(), messages });
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });
});

// Dispatch-contract amendment (canon PRD §10.4 + ADR-019 Amendment 1, aceito
// 2026-06-03): the wire payload carries an absolute wall-clock `deadline_ms`
// and, on replay, the lineage root `original_execution_id`.
describe("DispatchPayloadSchema — dispatch-contract amendment 2026-06-03", () => {
  const ROOT = "01956b00-0000-7000-8000-0000000000ff";

  it("preserves deadline_ms (epoch ms) when present", () => {
    const parsed = DispatchPayloadSchema.parse({
      ...baseValidPayload(),
      deadline_ms: 1_900_000_000_000,
    });
    expect(parsed.deadline_ms).toBe(1_900_000_000_000);
  });

  it("treats deadline_ms as optional (absent on parse)", () => {
    expect(DispatchPayloadSchema.parse(baseValidPayload()).deadline_ms).toBeUndefined();
  });

  it("rejects a non-integer deadline_ms", () => {
    expect(
      DispatchPayloadSchema.safeParse({ ...baseValidPayload(), deadline_ms: 12.5 }).success,
    ).toBe(false);
  });

  it("preserves original_execution_id (uuid) on replay payloads", () => {
    const parsed = DispatchPayloadSchema.parse({
      ...baseValidPayload(),
      original_execution_id: ROOT,
    });
    expect(parsed.original_execution_id).toBe(ROOT);
  });

  it("rejects a non-uuid original_execution_id", () => {
    expect(
      DispatchPayloadSchema.safeParse({ ...baseValidPayload(), original_execution_id: "nope" })
        .success,
    ).toBe(false);
  });
});

describe("DispatchPayloadSchema — agent profiles (harness contract 1.1.0)", () => {
  const PROFILES = {
    agents: {
      attendant: {
        system_prompt: "You are the assistant.",
        tools: ["search-faq", "request-human"],
        knowledge: { mode: "auto", intents: ["question"], on_no_match: "handoff" },
      },
    },
    routing: { default: "attendant", complaint: "human" },
  };

  function withAgentConfig(extra: Record<string, unknown>) {
    const base = baseValidPayload();
    return { ...base, agent_config: { ...base.agent_config, ...extra } };
  }

  it("accepts a dispatch with no profiles, and adds none", () => {
    const parsed = DispatchPayloadSchema.parse(baseValidPayload());
    expect(Object.keys(parsed.agent_config).sort()).toEqual(["default_model", "system_prompt"]);
  });

  it("accepts valid profiles and keeps them on the wire", () => {
    const parsed = DispatchPayloadSchema.parse(withAgentConfig(PROFILES));
    expect(parsed.agent_config.agents).toEqual(PROFILES.agents);
    expect(parsed.agent_config.routing).toEqual(PROFILES.routing);
  });

  it("refuses agents without routing, and routing without agents", () => {
    expect(
      DispatchPayloadSchema.safeParse(withAgentConfig({ agents: PROFILES.agents })).success,
    ).toBe(false);
    expect(
      DispatchPayloadSchema.safeParse(withAgentConfig({ routing: PROFILES.routing })).success,
    ).toBe(false);
  });

  it("refuses a routing table that points to a profile that is not in the set", () => {
    const result = DispatchPayloadSchema.safeParse(
      withAgentConfig({ ...PROFILES, routing: { default: "seller" } }),
    );
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(
      'destination must be \\"human\\" or the name of a profile in agents',
    );
  });
});
