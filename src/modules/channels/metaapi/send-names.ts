/**
 * Under which names (`Idempotency-Key`) a message is handed to the gateway
 * when a person chose to send it again.
 *
 * A message has a name of its own, which every repeat a machine makes uses. A
 * choice to send it again has one more, made of the try it goes over
 * (`buildAgainKey`): the first name is of no use any more. A gateway that
 * keeps a name before it sends never sends again under one whose end nobody
 * knows; one that keeps it afterwards records a failed sending under it, and
 * a later one is delivered and answered as a failure, since the two records
 * collide.
 *
 * One case is worth asking first under the name of before: when no word came
 * of how that request ended. The gateway may have ended it well after this
 * server stopped listening, and then it answers what it answered and delivers
 * nothing. After any word of the gateway there is nothing to learn from it.
 *
 * No database, no clock, no log.
 */
import { mayStillRun } from "./send-codes.js";

/** A name of a message: the try a choice went over, or null for its own. */
export type SendName = string | null;

/** A try at a message, as far as its names need. */
export interface NamedTry {
  id: string;
  /** The try this one went over by choice; null for a first sending. */
  again: string | null;
  /**
   * How it ended: the gateway's code, null when it was sent, and the name it
   * was asked under last. Null while it runs, and for one whose request died.
   */
  end: { code: string | null; name: SendName } | null;
}

/** The names under which the gateway may still know how a try ended. */
function stillTelling(tries: readonly NamedTry[], id: string, depth = 0): SendName[] {
  const one = tries.find((candidate) => candidate.id === id);
  if (!one || depth > tries.length) return [];
  if (one.end !== null) {
    return one.end.code === null || mayStillRun(one.end.code) ? [one.end.name] : [];
  }
  // Nobody wrote which of its names it got to.
  return [...(one.again === null ? [] : stillTelling(tries, one.again, depth + 1)), one.again];
}

/** The names to ask under, in order, for a choice to send again over the try `over`. */
export const namesToSendAgain = (tries: readonly NamedTry[], over: string): SendName[] => [
  ...new Set([...stillTelling(tries, over), over]),
];
