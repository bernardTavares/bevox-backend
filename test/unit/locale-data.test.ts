/**
 * Unit — time zone, currency and locale checks (src/shared/locale-data.ts),
 * built on Node's own `Intl`.
 */
import { describe, expect, it } from "vitest";

import { isCurrencyCode, isLocaleTag, isTimeZone } from "@/shared/locale-data.js";

describe("isTimeZone", () => {
  it.each(["America/Sao_Paulo", "Europe/London", "UTC"])("accepts %s", (zone) => {
    expect(isTimeZone(zone)).toBe(true);
  });

  it.each(["Mars/Phobos", "", "america/sao_paulo", " UTC"])("refuses %j", (zone) => {
    expect(isTimeZone(zone)).toBe(false);
  });

  it("refuses a value that is not a string", () => {
    expect(isTimeZone(undefined as unknown as string)).toBe(false);
    expect(isTimeZone(42 as unknown as string)).toBe(false);
  });
});

describe("isCurrencyCode", () => {
  it.each(["BRL", "GBP", "USD", "EUR"])("accepts %s", (code) => {
    expect(isCurrencyCode(code)).toBe(true);
  });

  it.each(["XXX1", "brl", "", "BR", "ZZZ"])("refuses %j", (code) => {
    expect(isCurrencyCode(code)).toBe(false);
  });

  it("refuses a value that is not a string", () => {
    expect(isCurrencyCode(null as unknown as string)).toBe(false);
  });
});

describe("isLocaleTag", () => {
  it.each(["pt-BR", "en-GB", "en"])("accepts %s", (tag) => {
    expect(isLocaleTag(tag)).toBe(true);
  });

  it.each(["not a locale", "", "x", "pt_BR"])("refuses %j", (tag) => {
    expect(isLocaleTag(tag)).toBe(false);
  });

  it("refuses a value that is not a string", () => {
    expect(isLocaleTag(undefined as unknown as string)).toBe(false);
  });
});
