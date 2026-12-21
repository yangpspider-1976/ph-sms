import { describe, expect, it } from "vitest";
import {
  dateToPlatformWallTime,
  formatFileSize,
  PLATFORM_TIME_ZONE,
  platformWallTimeToDate,
} from "./format";

/**
 * Reading a typed date and time.
 *
 * The schedule field is labelled Asia/Manila. These hold it to that whatever
 * time zone the code runs in, because the bug this replaced only showed up on
 * a computer that was not on Philippine time.
 */

/** How the platform zone itself writes a moment, as YYYY-MM-DDTHH:mm. */
function inPlatformZone(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: PLATFORM_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

describe("platformWallTimeToDate", () => {
  it("reads the value as Manila time, eight hours ahead of UTC", () => {
    expect(platformWallTimeToDate("2026-10-08T14:00")?.toISOString()).toBe("2026-10-08T06:00:00.000Z");
  });

  it("crosses midnight and the year boundary correctly", () => {
    expect(platformWallTimeToDate("2026-01-01T00:30")?.toISOString()).toBe("2025-12-31T16:30:00.000Z");
  });

  it("keeps seconds when the field supplies them", () => {
    expect(platformWallTimeToDate("2026-10-08T14:00:30")?.toISOString()).toBe("2026-10-08T06:00:30.000Z");
    // Fractions of a second are dropped: a schedule is not that precise.
    expect(platformWallTimeToDate("2026-10-08T14:00:30.250")?.toISOString()).toBe("2026-10-08T06:00:30.000Z");
  });

  it("agrees with the platform time zone all year round", () => {
    // The offset is a constant; this is what would notice if it stopped being one.
    for (const typed of ["2026-01-15T09:05", "2026-04-01T00:00", "2026-07-31T23:59", "2026-12-25T12:30"]) {
      expect(inPlatformZone(platformWallTimeToDate(typed)!), typed).toBe(typed);
    }
  });

  it("refuses anything that is not a complete date and time", () => {
    for (const value of ["", "2026-10-08", "14:00", "tomorrow", "2026-10-08 14:00", "2026-10-08T14"]) {
      expect(platformWallTimeToDate(value), JSON.stringify(value)).toBeNull();
    }
  });

  it("refuses a date that does not exist rather than rolling it forward", () => {
    for (const value of ["2026-02-31T10:00", "2026-13-01T10:00", "2026-10-08T24:00", "2026-10-08T10:60"]) {
      expect(platformWallTimeToDate(value), value).toBeNull();
    }
  });
});

describe("dateToPlatformWallTime", () => {
  it("writes a moment as Manila time, eight hours ahead of UTC", () => {
    expect(dateToPlatformWallTime(new Date("2026-11-13T02:05:09.750Z"))).toBe("2026-11-13T10:05:09");
    expect(dateToPlatformWallTime(new Date("2025-12-31T16:30:00Z"))).toBe("2026-01-01T00:30:00");
  });

  it("reverses platformWallTimeToDate", () => {
    for (const typed of ["2026-01-15T09:05:00", "2026-07-31T23:59:59", "2026-12-25T12:30:00"]) {
      expect(dateToPlatformWallTime(platformWallTimeToDate(typed)!), typed).toBe(typed);
    }
  });
});

describe("formatFileSize", () => {
  it("uses the units the upload limit is stated in", () => {
    const sizes = [512, 1536, 37 * 1024, 1.25 * 1024 * 1024, 4 * 1024 * 1024];
    expect(sizes.map((bytes) => formatFileSize(bytes, "en"))).toEqual([
      "512 B",
      "1.5 KiB",
      "37 KiB",
      "1.3 MiB",
      "4 MiB",
    ]);
  });
});
