/**
 * Time zone, currency and locale checks, built on Node's own `Intl` data (no
 * dependency). Each answers false for anything that is not a string.
 */

let timeZones: ReadonlySet<string> | null = null;
let currencies: ReadonlySet<string> | null = null;

/** An IANA time zone name `Intl` knows, exactly as written, or `UTC`. */
export function isTimeZone(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  // `Intl.supportedValuesOf("timeZone")` lists the canonical zones, which do
  // not include `UTC` itself.
  timeZones ??= new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
  return timeZones.has(text);
}

/** Three upper-case letters naming a currency `Intl` knows (ISO 4217). */
export function isCurrencyCode(text: string): boolean {
  if (typeof text !== "string" || !/^[A-Z]{3}$/.test(text)) return false;
  currencies ??= new Set(Intl.supportedValuesOf("currency"));
  return currencies.has(text);
}

/** A well-formed BCP 47 language tag, such as `pt-BR`, `en-GB` or `en`. */
export function isLocaleTag(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  try {
    return Intl.getCanonicalLocales(text).length === 1;
  } catch {
    return false;
  }
}
