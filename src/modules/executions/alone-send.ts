/**
 * Which failed tries the server repeats by itself when the AI answers with
 * no person approving. **This is the one place that decides it**: nothing
 * else changes with it.
 *
 *  - `not_sent_only`, the choice, and what a person's press does too: the AI
 *    does not insist when a sending is not confirmed. Only what cannot
 *    deliver a second copy is asked again, under the same name: the gateway's
 *    rate limit, which says that nothing was sent, and a request with this
 *    name still running there. The price: any other failure, short ones
 *    included, leaves the conversation to a person.
 *  - `any`: up to four tries, for every failure that another try may pass. A
 *    short failure of the gateway heals by itself. The price: a gateway that
 *    keeps the key of a message only when its request ends well delivers
 *    again a try that was delivered and not confirmed, up to four times.
 *
 * Either way one completion is delivered by one run of these tries
 * (`completion.ts`). Both are tested, over the same failures, in
 * `test/integration/alone-sends-once.test.ts`.
 */
import type { SendRetry } from "./seams.js";

export const ALONE_SEND_RETRY: SendRetry = "not_sent_only";
