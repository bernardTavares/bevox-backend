/**
 * The number a message of a conversation goes to, for both areas that show a
 * conversation and say whether a message can go.
 *
 * A message goes to the number the customer wrote from, which is not always
 * the phone somebody typed on the customer's card. So what a screen shows of
 * a customer's phone beside a conversation is the end of that number: a
 * person who reads four digits reads the ones of the number that receives.
 * In this order, the first that is there (a blank one is none):
 *
 *  1. the number of the conversation's own channel
 *     (`conversations.customer_channel_id`), which is the customer's and the
 *     organization's;
 *  2. the number of the customer's primary channel of the same provider as
 *     the conversation's connection: the oldest one with a number;
 *  3. the phone on the customer's card.
 *
 * The delivery of a message reads its number with these same fragments
 * (`findConversationDeliveryContext`), so that the end of the phone a person
 * reads is always the one of the number that receives.
 *
 * How a statement uses it: it joins the conversation's own channel
 * (`ownChannel`) and the primary channels of its customers
 * (`primaryChannelPhones`, read once for a whole page, never once a line),
 * and asks `recipientPhone` for the number. Only its last four digits ever
 * leave the database in a list (`phoneTail`, the customers' own rule).
 *
 * SQL fragments only: nothing is read here, and nothing is logged.
 */
import { sql, type SQL } from "drizzle-orm";

/**
 * The join condition of the conversation's own channel: the channel the
 * conversation names, when it is its customer's and the organization's.
 * `own` is the alias of `customer_channels`, `conversation` the alias of a
 * row with `customer_channel_id` and `customer_id`.
 */
export function ownChannel(own: SQL, conversation: SQL, organizationId: string | SQL): SQL {
  return sql`${own}.id = ${conversation}.customer_channel_id
             AND ${own}.customer_id = ${conversation}.customer_id
             AND ${own}.organization_id = ${organizationId}`;
}

/**
 * The primary channels with a number of the organization's customers: one a
 * customer and provider, the oldest. `which` narrows the customers (an
 * ` AND customer_id IN (...)`), so that only those of a page are kept.
 * Columns: `customer_id`, `provider`, `phone_number`.
 */
export function primaryChannelPhones(organizationId: string | SQL, which: SQL = sql``): SQL {
  return sql`SELECT DISTINCT ON (customer_id, provider) customer_id, provider, phone_number
               FROM customer_channels
              WHERE organization_id = ${organizationId} AND is_primary
                AND btrim(phone_number) <> ''${which}
              ORDER BY customer_id, provider, created_at, id`;
}

/** A number that is there: null for none and for a blank one. */
const filled = (phone: SQL): SQL => sql`nullif(btrim(${phone}), '')`;

/**
 * The number a message of the conversation goes to; null when there is none.
 * `own` is the number of the conversation's own channel, `primary` the one of
 * the customer's primary channel of the connection's provider, `card` the
 * phone on the customer's card.
 */
export function recipientPhone(numbers: { own: SQL; primary: SQL; card: SQL }): SQL {
  return sql`coalesce(${filled(numbers.own)}, ${filled(numbers.primary)}, ${filled(numbers.card)})`;
}
