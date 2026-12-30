/**
 * Which failed tries the server repeats by itself when the AI answers with
 * no person approving. **This is the one place that decides it**: nothing
 * else changes with it.
 *
 *  - `any`, today's: up to four tries, for every failure that another try may
 *    pass. A short failure of the gateway heals by itself. The price: the
 *    gateway keeps the key of a message only when its request ends well, so
 *    a try that delivered and was not confirmed is delivered again, up to
 *    four times.
 *  - `not_sent_only`, what a person's press does: only the gateway's own rate
 *    limit is tried again, the one failure that says nothing was sent. No
 *    copy comes from insisting. The price: any other failure, short ones
 *    included, leaves the conversation to a person.
 *
 * Either way one completion is delivered by one run of these tries
 * (`completion.ts`). Both choices are tested, over the same failures, in
 * `test/integration/alone-sends-once.test.ts`.
 */
import type { SendRetry } from "./seams.js";

export const ALONE_SEND_RETRY: SendRetry = "any";
