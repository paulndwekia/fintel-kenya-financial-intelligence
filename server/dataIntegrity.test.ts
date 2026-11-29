import { describe, expect, it } from "vitest";
import {
  classifyObservedDataStatus,
  isFutureObservationDate,
  nairobiCalendarDate,
  fxObservationKey,
  historicalObservationKey,
  isDuplicateKeyError,
  marketObservationKey,
  observationDayKey,
  treasuryBillObservationKey,
  treasuryBondObservationKey,
  yieldCurveObservationKey,
} from "./dataIntegrity";

describe("FINTEL observation natural keys", () => {
  const date = new Date("2026-09-18T00:00:00.000Z");

  it("normalizes observation dates to the observation day", () => {
    expect(observationDayKey(date)).toBe("2026-09-18");
  });

  it("keeps market observations unique by instrument and day", () => {
    expect(marketObservationKey(" usd/kes ", date)).toBe("USD/KES|2026-09-18");
    expect(marketObservationKey("USD/KES", date)).toBe(marketObservationKey(" usd/kes ", date));
  });

  it("keeps FX, bill, historical and curve keys deterministic", () => {
    expect(fxObservationKey("usd/kes", date)).toBe("USD/KES|2026-09-18");
    expect(treasuryBillObservationKey(91, date)).toBe("91|2026-09-18");
    expect(historicalObservationKey("USD/KES", date)).toBe("USD/KES|2026-09-18");
    expect(yieldCurveObservationKey("91D", date)).toBe("91D|2026-09-18");
    expect(treasuryBondObservationKey("FXD1/2026/1", date)).toBe("FXD1/2026/1|2026-09-18");
  });

  it("recognizes database duplicate-key errors without hiding other failures", () => {
    expect(isDuplicateKeyError({ code: "ER_DUP_ENTRY" })).toBe(true);
    expect(isDuplicateKeyError({ errno: 1062 })).toBe(true);
    expect(isDuplicateKeyError(new Error("Duplicate entry 'x' for key 'foo'"))).toBe(true);
    expect(isDuplicateKeyError(new Error("connection refused"))).toBe(false);
  });
});


describe("FINTEL source freshness status", () => {
  const attemptedAt = new Date("2026-11-14T00:00:00.000Z");

  it("keeps a fresh validated observation CURRENT when other parsed rows are rejected", () => {
    // Rejected rows are reported separately by ingestion; they do not alter
    // the age of the latest valid observation.
    expect(classifyObservedDataStatus({
      latestObservation: new Date("2026-11-11T00:00:00.000Z"),
      attemptedAt,
      processedCount: 8,
    })).toBe("CURRENT");
  });

  it("marks an old validated observation STALE", () => {
    expect(classifyObservedDataStatus({
      latestObservation: new Date("2026-10-20T00:00:00.000Z"),
      attemptedAt,
      processedCount: 8,
    })).toBe("STALE");
  });

  it("marks an observation dated implausibly far in the future STALE", () => {
    expect(classifyObservedDataStatus({
      latestObservation: new Date("2026-11-18T00:00:00.000Z"),
      attemptedAt,
      processedCount: 8,
    })).toBe("STALE");
  });

  it("marks a next-Nairobi-day observation STALE even within the 24-hour UTC tolerance", () => {
    const attemptedAt = new Date("2026-11-29T07:00:00.000Z");
    expect(classifyObservedDataStatus({
      latestObservation: new Date("2026-11-30T00:00:00.000Z"),
      attemptedAt,
      processedCount: 3,
    })).toBe("STALE");
    expect(classifyObservedDataStatus({
      latestObservation: new Date("2026-11-29T00:00:00.000Z"),
      attemptedAt,
      processedCount: 3,
    })).toBe("CURRENT");
  });

  it("does not call an empty ingestion run CURRENT", () => {
    expect(classifyObservedDataStatus({
      latestObservation: null,
      attemptedAt,
      processedCount: 0,
    })).toBe("ERROR");
  });
});


describe("Nairobi-date validation for historical observations", () => {
  it("uses the Nairobi calendar day rather than the server UTC day", () => {
    const justAfterMidnightNairobi = new Date("2026-11-27T22:30:00.000Z");
    expect(nairobiCalendarDate(justAfterMidnightNairobi).toISOString()).toBe("2026-11-28T00:00:00.000Z");
    expect(isFutureObservationDate(new Date("2026-11-28T00:00:00.000Z"), justAfterMidnightNairobi)).toBe(false);
  });

  it("flags a genuinely future calendar observation", () => {
    const asOf = new Date("2026-11-27T08:00:00.000Z");
    expect(isFutureObservationDate(new Date("2038-01-22T00:00:00.000Z"), asOf)).toBe(true);
    expect(isFutureObservationDate(new Date("2026-11-27T00:00:00.000Z"), asOf)).toBe(false);
  });

  it("does not classify an absent or invalid date as a future observation", () => {
    expect(isFutureObservationDate(null, new Date("2026-11-27T08:00:00.000Z"))).toBe(false);
    expect(isFutureObservationDate(new Date("invalid"), new Date("2026-11-27T08:00:00.000Z"))).toBe(false);
  });
});
