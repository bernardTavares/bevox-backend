/**
 * Integration helper — conversations written straight to Postgres for a test:
 * an organization, a customer with its conversation (`seedTalk`), its
 * messages (`say`), another channel of the customer (`seedChannel`), what the
 * audit trail records of the conversation changing hands (`recordChange`), an
 * execution of the AI in it (`seedExecution`), and many conversations at once
 * for a case that counts what a read touches (`seedMany`).
 *
 * `talkSeeds` takes the pool and the id maker of the file that uses it, since
 * a file loads both only after it has started its containers.
 *
 * Every value is synthetic.
 */
import type pg from "pg";

export interface Talk {
  organizationId: string;
  conversationId: string;
  customerId: string;
  /** The key its messages are stored under. */
  key: string;
}

export interface TalkSeed {
  name?: string;
  cardPhone?: string | null;
  /** The number of the conversation's own channel. */
  wroteFrom?: string | null;
  provider?: "wa" | "ig" | null;
  owner?: "ai" | "queue" | "user";
  /** The membership the conversation is in the name of. */
  ownerId?: string | null;
  status?: string;
  /** The stored status of the business's connection. Default `connected`. */
  connection?: string;
  /** Whether the business has an account at the gateway. Default true. */
  tenant?: boolean;
}

export interface MessageSeed {
  media?: Array<Record<string, unknown>>;
  /** When the channel stamped it; null for no stamp. Default: when it was recorded. */
  stampedMsAgo?: number | null;
}

export interface TalkDefaults {
  customerName: string;
  cardPhone: string;
  wroteFrom: string;
  /** The name the channel sent with the customer's messages: not the card's. */
  profileName: string;
}

export function talkSeeds(deps: { pool: () => pg.Pool; newId: () => string }, d: TalkDefaults) {
  const pool = () => deps.pool();
  const newId = () => deps.newId();
  const ago = (ms: number) => new Date(Date.now() - ms);

  /** An id whose time, as the server reads it from a UUIDv7, is `at`. */
  function idAt(at: number): string {
    const time = Math.trunc(at).toString(16).padStart(12, "0");
    const rest = newId().replace(/-/g, "").slice(12);
    const hex = `${time}${rest}`;
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  async function seedOrganization(
    timezone = "America/Sao_Paulo",
    status = "active",
  ): Promise<string> {
    const id = newId();
    await pool().query(
      `INSERT INTO organizations (id, name, business_name, niche, timezone, currency, locale, status)
       VALUES ($1,'Example Organization','Example Organization','clinic',$2,'BRL','pt-BR',$3)`,
      [id, timezone, status],
    );
    await pool().query(`INSERT INTO organization_settings (organization_id) VALUES ($1)`, [id]);
    return id;
  }

  /**
   * A customer that wrote to the business, and its conversation: the card has
   * the name and a phone the team typed, the conversation's own channel the
   * number the messages came from, and the business can send on that channel.
   */
  async function seedTalk(organizationId: string, over: TalkSeed = {}): Promise<Talk> {
    const customerId = newId();
    await pool().query(
      `INSERT INTO customers (id, organization_id, full_name, primary_phone) VALUES ($1,$2,$3,$4)`,
      [
        customerId,
        organizationId,
        over.name ?? d.customerName,
        over.cardPhone === undefined ? d.cardPhone : over.cardPhone,
      ],
    );
    const provider = over.provider === undefined ? "wa" : over.provider;
    const account = `account_${newId()}`;
    let channelConnectionId: string | null = null;
    let customerChannelId: string | null = null;
    if (provider !== null) {
      channelConnectionId = newId();
      await pool().query(
        `INSERT INTO channel_connections (id, organization_id, provider, external_account_id, status)
         VALUES ($1,$2,$3,$4,$5)`,
        [channelConnectionId, organizationId, provider, account, over.connection ?? "connected"],
      );
      customerChannelId = newId();
      await pool().query(
        `INSERT INTO customer_channels
           (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
         VALUES ($1,$2,$3,$4,$5,$6,true)`,
        [
          customerChannelId,
          organizationId,
          customerId,
          provider,
          `contact_${newId()}`,
          over.wroteFrom === undefined ? d.wroteFrom : over.wroteFrom,
        ],
      );
    }
    const conversationId = newId();
    const owner = over.owner ?? "ai";
    await pool().query(
      `INSERT INTO conversations
         (id, organization_id, customer_id, channel_connection_id, customer_channel_id,
          status, current_owner_type, current_owner_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        conversationId,
        organizationId,
        customerId,
        channelConnectionId,
        customerChannelId,
        over.status ?? (owner === "ai" ? "open" : "waiting_human"),
        owner,
        over.ownerId ?? null,
      ],
    );
    const key = `channel:${provider ?? "none"}:${account}:${customerId}`;
    await pool().query(
      `INSERT INTO conversation_pipeline_state
         (id, organization_id, conversation_id, conversation_key, pipeline_status, version)
       VALUES ($1,$2,$3,$4,'buffering','1')`,
      [newId(), organizationId, conversationId, key],
    );
    if (over.tenant !== false) {
      await pool().query(
        `INSERT INTO organization_meta_api_tenant (organization_id, meta_api_tenant_id)
         VALUES ($1,$2) ON CONFLICT (organization_id) DO NOTHING`,
        [organizationId, `tenant_${organizationId}`],
      );
    }
    return { organizationId, conversationId, customerId, key };
  }

  /** Another channel of the conversation's customer: by default a primary one. */
  async function seedChannel(
    talk: Talk,
    channel: { provider: "wa" | "ig"; phone: string | null; primary?: boolean },
  ): Promise<string> {
    const id = newId();
    await pool().query(
      `INSERT INTO customer_channels
         (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        id,
        talk.organizationId,
        talk.customerId,
        channel.provider,
        `contact_${newId()}`,
        channel.phone,
        channel.primary ?? true,
      ],
    );
    return id;
  }

  /** A message of the conversation, recorded `msAgo` ago; returns its id. */
  async function say(
    talk: Talk,
    from: "customer" | "ai" | { membershipId: string },
    text: string | null,
    msAgo: number,
    over: MessageSeed = {},
  ): Promise<string> {
    const recorded = Date.now() - msAgo;
    const id = idAt(recorded);
    const stamped =
      over.stampedMsAgo === null
        ? null
        : new Date(over.stampedMsAgo === undefined ? recorded : Date.now() - over.stampedMsAgo);
    const sender =
      from === "customer"
        ? { wa_id: d.wroteFrom, profile: { name: d.profileName } }
        : from === "ai"
          ? { actor: "ai", execution_id: newId() }
          : { actor: "person", membership_id: from.membershipId };
    await pool().query(
      `INSERT INTO message_records
         (id, conversation_key, external_message_id, direction, content_text, message_created_at,
          sender_snapshot_json, media_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
      [
        id,
        talk.key,
        `external_${id}`,
        from === "customer" ? "incoming" : "outgoing",
        text,
        stamped,
        JSON.stringify(sender),
        over.media ? JSON.stringify(over.media) : null,
      ],
    );
    return id;
  }

  /**
   * What the audit trail records of the conversation changing hands, `msAgo`
   * ago: the action, the reason stored with it and, for an action a person
   * did, what that person typed.
   */
  async function recordChange(
    talk: Talk,
    action: string,
    msAgo: number,
    over: { reason?: string; typed?: string; organizationId?: string } = {},
  ): Promise<void> {
    const byPerson = !action.startsWith("conversation.handoff_");
    await pool().query(
      `INSERT INTO audit_events
         (organization_id, entity_type, entity_id, action, actor_type, actor_id, reason_text,
          after_json, created_at)
       VALUES ($1,'conversation',$2,$3,$4,NULL,$5,$6::jsonb,$7)`,
      [
        over.organizationId ?? talk.organizationId,
        talk.conversationId,
        action,
        byPerson ? "user" : action.endsWith("request_human") ? "ai" : "system",
        over.typed ?? null,
        JSON.stringify(over.reason === undefined ? {} : { reason: over.reason }),
        ago(msAgo),
      ],
    );
  }

  /** An execution of the AI in the conversation; by default an answer that waits for approval. */
  async function seedExecution(
    talk: Talk,
    over: { status?: string; waitingMsAgo?: number; text?: string } = {},
  ): Promise<string> {
    const id = newId();
    const waitingMsAgo = over.waitingMsAgo ?? 10 * 60_000;
    await pool().query(
      `INSERT INTO executions
         (id, organization_id, conversation_id, execution_mode, status,
          execution_token_hash, processing_endpoint_url, processing_timeout_ms,
          result_payload, dispatched_at, completed_at, updated_at)
       VALUES ($1,$2,$3,'manual_assisted',$4,$5,'http://localhost',30000,$6::jsonb,$7,$8,$8)`,
      [
        id,
        talk.organizationId,
        talk.conversationId,
        over.status ?? "waiting_approval",
        `hash-${id}`,
        JSON.stringify({ response_text: over.text ?? "", proposals: [] }),
        ago(waitingMsAgo + 20_000),
        ago(waitingMsAgo),
      ],
    );
    return id;
  }

  /**
   * Many conversations at once, each with its customer, its channel and
   * `messages` messages: for a case that counts what a read touches. Which of
   * a conversation's messages is the newest is not decided here.
   */
  async function seedMany(
    organizationId: string,
    count: number,
    over: { owner?: "ai" | "queue" | "user"; status?: string; messages?: number } = {},
  ): Promise<void> {
    const owner = over.owner ?? "ai";
    const connectionId = newId();
    await pool().query(
      `INSERT INTO channel_connections (id, organization_id, provider, external_account_id, status)
       VALUES ($1,$2,'wa',$3,'connected')`,
      [connectionId, organizationId, `account_${newId()}`],
    );
    await pool().query(
      `WITH made AS (
         SELECT gen_uuid_v7() AS customer_id, gen_uuid_v7() AS conversation_id,
                gen_uuid_v7() AS channel_id, n
           FROM generate_series(1, $2::int) n
       ), cu AS (
         INSERT INTO customers (id, organization_id, full_name, primary_phone)
         SELECT customer_id, $1::uuid, 'Synthetic Customer ' || n, '+55 11 9' || lpad(n::text, 8, '0')
           FROM made
       ), ch AS (
         INSERT INTO customer_channels
           (id, organization_id, customer_id, provider, external_user_id, phone_number, is_primary)
         SELECT channel_id, $1::uuid, customer_id, 'wa', 'many_' || conversation_id,
                '55119' || lpad(n::text, 8, '0'), true
           FROM made
       ), co AS (
         INSERT INTO conversations
           (id, organization_id, customer_id, channel_connection_id, customer_channel_id,
            status, current_owner_type)
         SELECT conversation_id, $1::uuid, customer_id, $3::uuid, channel_id, $4::text, $5::text FROM made
       ), ps AS (
         INSERT INTO conversation_pipeline_state
           (id, organization_id, conversation_id, conversation_key, pipeline_status, version)
         SELECT gen_uuid_v7(), $1::uuid, conversation_id, 'many:' || conversation_id, 'buffering', '1'
           FROM made
       )
       INSERT INTO message_records
         (id, conversation_key, external_message_id, direction, content_text,
          message_created_at, sender_snapshot_json)
       SELECT gen_uuid_v7(), 'many:' || made.conversation_id, 'm' || m,
              CASE WHEN m % 2 = 1 THEN 'incoming' ELSE 'outgoing' END, 'synthetic message',
              now() - interval '2 hours', '{}'::jsonb
         FROM made, generate_series(1, $6::int) m`,
      [
        organizationId,
        count,
        connectionId,
        over.status ?? (owner === "ai" ? "open" : "waiting_human"),
        owner,
        over.messages ?? 6,
      ],
    );
  }

  return {
    ago,
    idAt,
    seedOrganization,
    seedTalk,
    seedChannel,
    say,
    recordChange,
    seedExecution,
    seedMany,
  };
}
