/**
 * Partner keys, partner public identifiers and partner origins. Pure: no
 * database, `node:crypto` only.
 *
 * A partner key is `bvxp_`, a public prefix of 12 characters (lower-case
 * letters and digits, which finds the credential row without scanning the
 * table), `_`, and a secret of 43 characters (32 random bytes, base64url
 * without padding). The database keeps the prefix and the SHA-256 of the whole
 * key, never the key; hashes are compared in constant time.
 *
 * An origin is `scheme://host` or `scheme://host:port`, in lower case, without
 * a path, a query, a fragment or credentials. `http` is accepted only for the
 * machine itself (`localhost`, `127.0.0.1`, `[::1]`); every other host must use
 * `https`.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const KEY_HEAD = "bvxp";
const PREFIX_LENGTH = 12;
const SECRET_BYTES = 32;
const PUBLIC_ID_HEAD = "ptn_";
const PUBLIC_ID_LENGTH = 20;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
// The largest multiple of the alphabet's size that fits in a byte: bytes at or
// above it are dropped, so every character is equally likely.
const BYTE_LIMIT = Math.floor(256 / ALPHABET.length) * ALPHABET.length;

const KEY_FORMAT = /^bvxp_([a-z0-9]{12})_[A-Za-z0-9_-]{43}$/;
const HEX = /^[0-9a-f]+$/i;

export const PARTNER_KEY_PREFIX_FORMAT = /^[a-z0-9]{12}$/;
export const PARTNER_PUBLIC_ID_FORMAT = /^ptn_[a-z0-9]{20}$/;

export interface IssuedKey {
  /** The whole key, shown once to whoever issued it. */
  key: string;
  /** The 12 public characters, without `bvxp_`. */
  prefix: string;
  /** SHA-256 of the whole key, in hex. */
  hash: string;
}

/** `length` random characters of the alphabet, without bias. */
function randomChars(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= BYTE_LIMIT) continue;
      out += ALPHABET[byte % ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** Issues a new partner key, with its prefix and hash. */
export function issuePartnerKey(): IssuedKey {
  const prefix = randomChars(PREFIX_LENGTH);
  const secret = randomBytes(SECRET_BYTES).toString("base64url");
  const key = `${KEY_HEAD}_${prefix}_${secret}`;
  return { key, prefix, hash: hashPartnerKey(key) };
}

/** Checks the format of a key (not whether it exists) and returns its prefix. */
export function parsePartnerKey(key: string): { prefix: string } | null {
  if (typeof key !== "string") return null;
  const match = KEY_FORMAT.exec(key);
  return match ? { prefix: match[1]! } : null;
}

/**
 * Whether a bearer value is meant as a partner key: it starts with the key's
 * head (`bvxp_`). Used only to choose the path of a guard that accepts more
 * than one kind of credential; whether the key is well formed and valid is
 * decided on that path. A JWT never starts this way.
 */
export function looksLikePartnerKey(value: string): boolean {
  return typeof value === "string" && value.startsWith(`${KEY_HEAD}_`);
}

/** SHA-256 of the whole key, in hex. */
export function hashPartnerKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/**
 * Compares two hex hashes in constant time. False, without throwing, when
 * either is not hex or their lengths differ.
 */
export function sameHash(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length === 0 || a.length !== b.length || a.length % 2 !== 0) return false;
  if (!HEX.test(a) || !HEX.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/** A new public identifier of a partner: `ptn_` and 20 random characters. */
export function newPublicId(): string {
  return `${PUBLIC_ID_HEAD}${randomChars(PUBLIC_ID_LENGTH)}`;
}

// Scheme, then a host name or an IPv6 address in brackets, an optional port
// and an optional trailing slash. Nothing else: no path, query, fragment,
// credentials or wildcard.
const ORIGIN_FORMAT = /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?\/?$/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Normalizes an origin to `scheme://host[:port]` in lower case (the scheme's
 * default port is dropped), or returns null when it is not an acceptable
 * origin.
 */
export function normalizeOrigin(input: string): string | null {
  if (typeof input !== "string" || !ORIGIN_FORMAT.test(input)) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.hostname === "") return null;
  if (url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname)) return null;
  return url.origin.toLowerCase();
}
