/**
 * Unit — what a process remembers of its lookups of a login at Clerk
 * (src/modules/team/clerk-lookup-memory.ts):
 *
 *  - a refusal is recalled for its time, with the seconds left, and no
 *    longer; another login is not affected; forgetting it;
 *  - the size is bounded: the expired entries go first, then the oldest;
 *  - the pause is for every login: Clerk's `Retry-After`, at most a minute,
 *    a default when Clerk gives none, never shortened by a later answer;
 *  - the times: about ten seconds for an unverified e-mail.
 */
import { beforeEach, describe, expect, it } from "vitest";

import {
  type ClerkLookupMemory,
  clerkLookupMemory,
  createClerkLookupMemory,
  EMAIL_NOT_VERIFIED_SECONDS,
  FAILED_LOOKUP_SECONDS,
  LOGIN_CONFLICT_SECONDS,
  LOOKUP_MEMORY_MAX_ENTRIES,
  PAUSE_DEFAULT_SECONDS,
  PAUSE_MAX_SECONDS,
} from "@/modules/team/clerk-lookup-memory.js";

const LOGIN = "user_test_lookup";
const OTHER = "user_test_lookup_other";

let at = 0;
let memory: ClerkLookupMemory;
const seconds = (n: number) => {
  at += n * 1000;
};

beforeEach(() => {
  at = 1_000_000;
  memory = createClerkLookupMemory({ now: () => at });
});

describe("a refused or failed lookup, per login", () => {
  it("is recalled with the seconds left, until it expires", () => {
    expect(memory.recall(LOGIN)).toBeNull();
    expect(memory.remember(LOGIN, "email_not_verified", 10)).toBe(10);
    expect(memory.recall(LOGIN)).toEqual({ refusal: "email_not_verified", secondsLeft: 10 });
    seconds(3.5);
    expect(memory.recall(LOGIN)).toEqual({ refusal: "email_not_verified", secondsLeft: 7 });
    seconds(6.4);
    // A fraction of a second left is one second: never zero while it holds.
    expect(memory.recall(LOGIN)).toEqual({ refusal: "email_not_verified", secondsLeft: 1 });
    seconds(0.1);
    expect(memory.recall(LOGIN)).toBeNull();
    // An expired entry is dropped when it is read.
    expect(memory.size()).toBe(0);
  });

  it("is the login's only, and is forgotten when the login gets its person", () => {
    memory.remember(LOGIN, "login_conflict", 30);
    expect(memory.recall(OTHER)).toBeNull();
    memory.forget(LOGIN);
    expect(memory.recall(LOGIN)).toBeNull();
    memory.forget(OTHER);
  });

  it("the last refusal of a login replaces the one before", () => {
    memory.remember(LOGIN, "clerk_unavailable", 10);
    seconds(2);
    memory.remember(LOGIN, "email_not_verified", 10);
    expect(memory.recall(LOGIN)).toEqual({ refusal: "email_not_verified", secondsLeft: 10 });
    expect(memory.size()).toBe(1);
  });

  it("holds for at least a second", () => {
    expect(memory.remember(LOGIN, "clerk_unavailable", 0)).toBe(1);
    expect(memory.recall(LOGIN)).toEqual({ refusal: "clerk_unavailable", secondsLeft: 1 });
  });

  it("the times: a person who has just confirmed the e-mail waits about ten seconds", () => {
    expect(EMAIL_NOT_VERIFIED_SECONDS).toBe(10);
    expect(FAILED_LOOKUP_SECONDS).toBe(10);
    expect(LOGIN_CONFLICT_SECONDS).toBe(30);
  });
});

describe("bounded in size", () => {
  it("at the limit the expired entries go first, then the oldest", () => {
    memory = createClerkLookupMemory({ maxEntries: 3, now: () => at });
    memory.remember("a", "clerk_unavailable", 5);
    seconds(1);
    memory.remember("b", "email_not_verified", 60);
    memory.remember("c", "email_not_verified", 60);
    // `a` has expired: it makes the room.
    seconds(5);
    memory.remember("d", "email_not_verified", 60);
    expect(memory.size()).toBe(3);
    expect(memory.recall("a")).toBeNull();
    expect(memory.recall("b")).not.toBeNull();
    // Nothing has expired: the oldest, `b`, goes.
    memory.remember("e", "email_not_verified", 60);
    expect(memory.size()).toBe(3);
    expect(memory.recall("b")).toBeNull();
    expect(["c", "d", "e"].map((login) => memory.recall(login)?.refusal)).toEqual([
      "email_not_verified",
      "email_not_verified",
      "email_not_verified",
    ]);
  });

  it("a login remembered again becomes the newest, and takes no second place", () => {
    memory = createClerkLookupMemory({ maxEntries: 2, now: () => at });
    memory.remember("a", "email_not_verified", 60);
    memory.remember("b", "email_not_verified", 60);
    memory.remember("a", "email_not_verified", 60);
    expect(memory.size()).toBe(2);
    memory.remember("c", "email_not_verified", 60);
    // `b` was the oldest.
    expect(memory.recall("b")).toBeNull();
    expect(memory.recall("a")).not.toBeNull();
  });

  it("never grows past the limit, whatever is asked of it", () => {
    memory = createClerkLookupMemory({ maxEntries: 50, now: () => at });
    for (let i = 0; i < 5_000; i++) memory.remember(`login_${i}`, "clerk_unavailable", 10);
    expect(memory.size()).toBe(50);
    expect(LOOKUP_MEMORY_MAX_ENTRIES).toBe(10_000);
  });
});

describe("the pause, for every login", () => {
  it("lasts Clerk's Retry-After, and then ends", () => {
    expect(memory.pausedSeconds()).toBe(0);
    expect(memory.pause(30)).toBe(30);
    expect(memory.pausedSeconds()).toBe(30);
    seconds(29.5);
    expect(memory.pausedSeconds()).toBe(1);
    seconds(0.5);
    expect(memory.pausedSeconds()).toBe(0);
  });

  it("is at most a minute, at least a second, and a default without Retry-After", () => {
    expect(PAUSE_MAX_SECONDS).toBe(60);
    expect(memory.pause(3600)).toBe(60);
    memory.clear();
    expect(memory.pause(0)).toBe(1);
    memory.clear();
    expect(memory.pause(null)).toBe(PAUSE_DEFAULT_SECONDS);
    memory.clear();
    expect(memory.pause(Number.NaN)).toBe(PAUSE_DEFAULT_SECONDS);
    memory.clear();
    expect(memory.pause(2.2)).toBe(3);
  });

  it("is never shortened by a later, shorter answer", () => {
    memory.pause(40);
    seconds(10);
    expect(memory.pause(5)).toBe(30);
    expect(memory.pause(50)).toBe(50);
  });

  it("is apart from what is remembered of a login, and clear forgets both", () => {
    memory.pause(30);
    expect(memory.recall(LOGIN)).toBeNull();
    memory.remember(LOGIN, "email_not_verified", 10);
    memory.clear();
    expect(memory.pausedSeconds()).toBe(0);
    expect(memory.recall(LOGIN)).toBeNull();
  });
});

describe("the process's memory", () => {
  it("is one, with the real clock", () => {
    clerkLookupMemory.clear();
    clerkLookupMemory.remember(LOGIN, "email_not_verified", 10);
    expect(clerkLookupMemory.recall(LOGIN)).toMatchObject({ refusal: "email_not_verified" });
    clerkLookupMemory.clear();
    expect(clerkLookupMemory.size()).toBe(0);
  });
});
