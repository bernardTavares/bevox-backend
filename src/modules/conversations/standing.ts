/**
 * Where a conversation stands, read once, for whoever needs it: the read of
 * one conversation, which tells a screen what may be done now, and the
 * writes, which are judged by this same reading under the conversation's
 * lock. A screen is never offered what the server then refuses for a reason
 * it knew: between a read and a press only what changed meanwhile can differ.
 *
 * Reads only: nothing here writes, and nothing here logs.
 */
import {
  toMetaApiChannel,
  type MetaApiChannel,
} from "@/modules/channels/metaapi/provider-vocabulary.js";

import { conversationCan, type ConversationCan } from "./policy.js";
import { channelCanSend, replyWindow, type ReplyWindow } from "./reply-window.js";
import { findConversation, type ConversationRow, type ConversationsDbOrTx } from "./repository.js";
import { lastCustomerMessages } from "./thread.js";
import { conversationOwner, type ConversationOwner } from "./waiting.js";

export interface ConversationStanding {
  row: ConversationRow;
  owner: ConversationOwner;
  /** The channel a message would go through; null when the conversation has none any more. */
  channel: MetaApiChannel | null;
  window: ReplyWindow;
  /** What may be done with it at `now`, each with why not. */
  can: ConversationCan;
}

/**
 * Where a conversation of the organization stands at `now`; null for one that
 * does not exist, is another organization's, or whose customer is.
 */
export async function readConversationStanding(
  db: ConversationsDbOrTx,
  organizationId: string,
  id: string,
  now: Date,
): Promise<ConversationStanding | null> {
  const row = await findConversation(db, organizationId, id);
  if (!row) return null;
  const lastOfCustomer = (await lastCustomerMessages(db, organizationId, [id])).get(id);
  const owner = conversationOwner(row.owner);
  const channel = toMetaApiChannel(row.channel_provider);
  const window = replyWindow(channel, lastOfCustomer?.at ?? null);
  return {
    row,
    owner,
    channel,
    window,
    can: conversationCan({
      owner,
      organizationStatus: row.organization_status,
      hasRecipient: row.has_recipient,
      channelConnected: channelCanSend({
        channel,
        connectionStatus: row.channel_status,
        hasGatewayAccount: row.has_gateway_account,
      }),
      window,
      now,
    }),
  };
}
