/**
 * Unit test — an instant as a business's clock shows it
 * (`src/shared/business-clock.ts`): the day and the time in the business's
 * time zone, as every answer that carries an instant spells them.
 */
import { describe, expect, it } from "vitest";

import { localDayTime, localDayTimeOrNull } from "@/shared/business-clock.js";

const at = (iso: string) => new Date(iso);

describe("the day and the time of an instant in a time zone", () => {
  it("is the zone's own, on either side of UTC", () => {
    const instant = at("2027-01-05T17:31:00.000Z");
    expect(localDayTime(instant, "America/Sao_Paulo")).toEqual({
      day: "2027-01-05",
      time: "14:31",
    });
    expect(localDayTime(instant, "Asia/Tokyo")).toEqual({ day: "2027-01-06", time: "02:31" });
    expect(localDayTime(instant, "UTC")).toEqual({ day: "2027-01-05", time: "17:31" });
  });

  it("changes the day at the zone's midnight, which is 00:00 and never 24:00", () => {
    expect(localDayTime(at("2027-01-06T02:59:59.999Z"), "America/Sao_Paulo")).toEqual({
      day: "2027-01-05",
      time: "23:59",
    });
    expect(localDayTime(at("2027-01-06T03:00:00.000Z"), "America/Sao_Paulo")).toEqual({
      day: "2027-01-06",
      time: "00:00",
    });
  });

  it("follows a zone's clock changes", () => {
    // New York: UTC-5 in winter, UTC-4 in summer.
    expect(localDayTime(at("2027-01-15T15:00:00.000Z"), "America/New_York").time).toBe("10:00");
    expect(localDayTime(at("2027-07-15T15:00:00.000Z"), "America/New_York").time).toBe("11:00");
  });

  it("pads every part, and drops the seconds", () => {
    expect(localDayTime(at("2027-03-04T05:06:59.000Z"), "UTC")).toEqual({
      day: "2027-03-04",
      time: "05:06",
    });
  });

  it("answers the same for the same instant, asked again", () => {
    const instant = at("2027-01-05T17:31:00.000Z");
    expect(localDayTime(instant, "Asia/Tokyo")).toEqual(localDayTime(instant, "Asia/Tokyo"));
  });

  it("is no day and no time for no instant", () => {
    expect(localDayTimeOrNull(null, "UTC")).toEqual({ day: null, time: null });
    expect(localDayTimeOrNull(at("2027-01-05T17:31:00.000Z"), "UTC")).toEqual({
      day: "2027-01-05",
      time: "17:31",
    });
  });

  it("refuses a zone the runtime does not know", () => {
    expect(() => localDayTime(at("2027-01-05T17:31:00.000Z"), "Not/A_Zone")).toThrow(RangeError);
  });
});
