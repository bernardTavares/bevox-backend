/**
 * A LIKE / ILIKE pattern that matches `text` anywhere. `%` and `_` in the
 * text are taken literally, and so is the escape character itself: use the
 * pattern with `ESCAPE '\'`.
 */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** A LIKE / ILIKE pattern that matches the texts that start with `text`, escaped the same way. */
export function prefixPattern(text: string): string {
  return `${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
