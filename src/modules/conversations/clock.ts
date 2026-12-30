/**
 * The clock of an answer, for both areas that show a conversation.
 *
 * It is one for a whole answer: the instant the read began (`now`), from
 * which what waits, what expired and what the channel still takes are judged,
 * and which the answer carries back with the business's today and time zone,
 * for a screen to count from. No read asks the device's clock or the
 * database's.
 */
import { getDb } from "@/db/client.js";
import { readBusinessFrame } from "@/modules/agenda/repository.js";

import type { AnswerClock } from "./schemas.js";

/** The clock of an answer: the instant given, and the business's today and time zone at it. */
export async function clockAt(organizationId: string, now: Date): Promise<AnswerClock> {
  const frame = await readBusinessFrame(getDb(), organizationId, now);
  return { now, today: frame.today, timezone: frame.timezone };
}
