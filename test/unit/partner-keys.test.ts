/**
 * Unit — partner keys, public identifiers and origins (src/modules/partners/keys.ts).
 *
 * Every key used here is issued at run time: no file of this repository holds
 * a literal that looks like a partner key.
 */
import { describe, expect, it } from "vitest";

import {
  hashPartnerKey,
  issuePartnerKey,
  newPublicId,
  normalizeOrigin,
  parsePartnerKey,
  sameHash,
} from "@/modules/partners/keys.js";

const KEY_FORMAT = /^bvxp_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/;

/** Builds a string of the key's shape from its parts, at run time. */
function shaped(head: string, prefix: string, secret: string): string {
  return [head, prefix, secret].join("_");
}

describe("issuePartnerKey", () => {
  it("issues a key of the documented format, with its prefix and hash", () => {
    const issued = issuePartnerKey();
    expect(issued.key).toMatch(KEY_FORMAT);
    expect(issued.prefix).toMatch(/^[a-z0-9]{12}$/);
    expect(issued.key.startsWith(`bvxp_${issued.prefix}_`)).toBe(true);
    expect(issued.hash).toBe(hashPartnerKey(issued.key));
  });

  it("never issues the same prefix or secret twice", () => {
    const a = issuePartnerKey();
    const b = issuePartnerKey();
    expect(a.prefix).not.toBe(b.prefix);
    expect(a.key.slice(18)).not.toBe(b.key.slice(18));
    expect(a.hash).not.toBe(b.hash);
  });

  it("issues prefixes from the whole alphabet over many keys", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) for (const c of issuePartnerKey().prefix) seen.add(c);
    expect(seen.size).toBeGreaterThan(30);
    for (const c of seen) expect(c).toMatch(/^[a-z0-9]$/);
  });
});

describe("parsePartnerKey", () => {
  it("accepts an issued key and returns its prefix", () => {
    const issued = issuePartnerKey();
    expect(parsePartnerKey(issued.key)).toEqual({ prefix: issued.prefix });
  });

  it("refuses a key with another leading word", () => {
    const issued = issuePartnerKey();
    expect(parsePartnerKey(issued.key.replace(/^bvxp_/, "bvxs_"))).toBeNull();
    expect(parsePartnerKey(issued.key.slice(5))).toBeNull();
  });

  it("refuses wrong lengths", () => {
    const issued = issuePartnerKey();
    const secret = issued.key.slice(18);
    expect(parsePartnerKey(shaped("bvxp", issued.prefix.slice(1), secret))).toBeNull();
    expect(parsePartnerKey(shaped("bvxp", `${issued.prefix}a`, secret))).toBeNull();
    expect(parsePartnerKey(shaped("bvxp", issued.prefix, secret.slice(1)))).toBeNull();
    expect(parsePartnerKey(shaped("bvxp", issued.prefix, `${secret}a`))).toBeNull();
  });

  it("refuses wrong characters", () => {
    const secret = "a".repeat(43);
    expect(parsePartnerKey(shaped("bvxp", "A".repeat(12), secret))).toBeNull();
    expect(parsePartnerKey(shaped("bvxp", "a".repeat(11) + "-", secret))).toBeNull();
    expect(parsePartnerKey(shaped("bvxp", "a".repeat(12), "a".repeat(42) + "="))).toBeNull();
    expect(parsePartnerKey(shaped("bvxp", "a".repeat(12), "a".repeat(42) + " "))).toBeNull();
    const issued = issuePartnerKey();
    expect(parsePartnerKey(` ${issued.key}`)).toBeNull();
    expect(parsePartnerKey(`${issued.key}\n`)).toBeNull();
  });

  it("refuses empty and non-string input", () => {
    expect(parsePartnerKey("")).toBeNull();
    expect(parsePartnerKey(undefined as unknown as string)).toBeNull();
    expect(parsePartnerKey(null as unknown as string)).toBeNull();
    expect(parsePartnerKey(42 as unknown as string)).toBeNull();
    expect(parsePartnerKey({} as unknown as string)).toBeNull();
  });
});

describe("hashPartnerKey", () => {
  it("is 64 hex characters, stable for one key and different for another", () => {
    const a = issuePartnerKey().key;
    const b = issuePartnerKey().key;
    expect(hashPartnerKey(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPartnerKey(a)).toBe(hashPartnerKey(a));
    expect(hashPartnerKey(a)).not.toBe(hashPartnerKey(b));
  });
});

describe("sameHash", () => {
  it("is true for equal hashes and false for different ones", () => {
    const a = hashPartnerKey(issuePartnerKey().key);
    const b = hashPartnerKey(issuePartnerKey().key);
    expect(sameHash(a, a)).toBe(true);
    expect(sameHash(a, `${a}`)).toBe(true);
    expect(sameHash(a, b)).toBe(false);
  });

  it("is false, without throwing, for different lengths or input that is not hex", () => {
    const a = hashPartnerKey(issuePartnerKey().key);
    expect(() => sameHash(a, a.slice(2))).not.toThrow();
    expect(sameHash(a, a.slice(2))).toBe(false);
    expect(sameHash(a, a.slice(1))).toBe(false);
    expect(sameHash(a, "")).toBe(false);
    expect(sameHash("", "")).toBe(false);
    expect(sameHash(a, "z".repeat(64))).toBe(false);
    expect(sameHash("z".repeat(64), "z".repeat(64))).toBe(false);
    expect(sameHash(a, undefined as unknown as string)).toBe(false);
  });
});

describe("newPublicId", () => {
  it("is ptn_ followed by 20 lower-case letters or digits, and unique", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const id = newPublicId();
      expect(id).toMatch(/^ptn_[a-z0-9]{20}$/);
      ids.add(id);
    }
    expect(ids.size).toBe(100);
  });
});

describe("normalizeOrigin", () => {
  it.each([
    ["https://app.example.com", "https://app.example.com"],
    ["https://app.example.com/", "https://app.example.com"],
    ["HTTPS://App.Example.COM/", "https://app.example.com"],
    ["https://app.example.com:8443", "https://app.example.com:8443"],
    ["https://app.example.com:443", "https://app.example.com"],
    ["http://localhost:3000", "http://localhost:3000"],
    ["http://localhost:80/", "http://localhost"],
    ["http://localhost", "http://localhost"],
    ["http://127.0.0.1:5173", "http://127.0.0.1:5173"],
    ["http://[::1]:8080", "http://[::1]:8080"],
  ])("accepts %s as %s", (input, expected) => {
    expect(normalizeOrigin(input)).toBe(expected);
  });

  it.each([
    ["a path", "https://app.example.com/embed"],
    ["a path and a trailing slash", "https://app.example.com/embed/"],
    ["a double slash", "https://app.example.com//"],
    ["a query", "https://app.example.com?x=1"],
    ["an empty query", "https://app.example.com/?"],
    ["a fragment", "https://app.example.com#top"],
    ["credentials", "https://user:pass@app.example.com"],
    ["a user name", "https://user@app.example.com"],
    ["another scheme", "ftp://app.example.com"],
    ["a javascript scheme", "javascript:alert(1)"],
    ["a file scheme", "file:///etc/hosts"],
    ["a wildcard host", "https://*.example.com"],
    ["a bare wildcard", "*"],
    ["an empty value", ""],
    ["blank", "   "],
    ["no scheme", "app.example.com"],
    ["no host", "https://"],
    ["a port out of range", "https://app.example.com:70000"],
    ["a backslash", "https://app.example.com\\embed"],
    ["http for another host", "http://app.example.com"],
    ["http for a private address", "http://192.168.0.10:3000"],
    ["http for a name ending in localhost", "http://localhost.example.com"],
  ])("refuses %s", (_label, input) => {
    expect(normalizeOrigin(input)).toBeNull();
  });

  it("refuses input that is not a string", () => {
    expect(normalizeOrigin(undefined as unknown as string)).toBeNull();
    expect(normalizeOrigin(null as unknown as string)).toBeNull();
    expect(normalizeOrigin(3000 as unknown as string)).toBeNull();
  });
});
