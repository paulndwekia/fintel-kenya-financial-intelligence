import { describe, expect, it } from "vitest";
import { INGESTION_SCHEDULES } from "./scheduler";
import { resolveDataSourceOperationalState, resolveLastAttemptedAt } from "./db";

describe("FINTEL scheduled ingestion contract", () => {
  it("defines separate expected frequencies and a valid scheduled callback path", () => {
    expect(INGESTION_SCHEDULES.map((job) => job.sourceName)).toEqual(expect.arrayContaining(["CBK key rates and FX", "CBK Treasury Bills", "CBK Treasury Bonds", "Historical market database"]));
    expect(INGESTION_SCHEDULES.every((job) => job.path.startsWith("/api/scheduled/"))).toBe(true);
    expect(INGESTION_SCHEDULES.every((job) => job.cron.split(" ").length === 6)).toBe(true);
  });
});


  it("preserves persisted source state when only schedule metadata is refreshed", () => {
    const metadataRefresh = {
      status: "DATA REQUIRED",
      recordAttempt: false,
      recordCount: 0,
    };
    const previous = {
      status: "STALE",
      recordCount: 9532,
      recordsRejected: 3,
      recordsInserted: 0,
      duplicates: 10000,
      lastRunDurationMs: 21000,
      progressPercent: "25",
      lastError: "Historical input requires quality review.",
      quality: "VALIDATED",
    };

    expect(resolveDataSourceOperationalState(metadataRefresh, previous)).toEqual({
      status: "STALE",
      recordCount: 9532,
      recordsRejected: 3,
      recordsInserted: 0,
      duplicates: 10000,
      lastRunDurationMs: 21000,
      progressPercent: "25",
      lastError: "Historical input requires quality review.",
      quality: "VALIDATED",
    });
  });

  it("keeps a first-time metadata-only source uninitialized without inventing observations", () => {
    expect(resolveDataSourceOperationalState({
      status: "DATA REQUIRED",
      recordAttempt: false,
      recordCount: 0,
    }, null)).toEqual({
      status: "DATA REQUIRED",
      recordCount: 0,
      recordsRejected: 0,
      recordsInserted: 0,
      duplicates: 0,
      lastRunDurationMs: null,
      progressPercent: "0",
      lastError: null,
      quality: "UNKNOWN",
    });
  });

  it("allows a real ingestion result to replace previously stored source state", () => {
    expect(resolveDataSourceOperationalState({
      status: "CURRENT",
      recordAttempt: true,
      recordCount: 120,
      recordsRejected: 0,
      recordsInserted: 10,
      duplicates: 110,
      progressPercent: 100,
      lastError: null,
    }, {
      status: "STALE",
      recordCount: 9532,
      recordsRejected: 3,
      recordsInserted: 0,
      duplicates: 10000,
      progressPercent: "25",
      lastError: "Previous source quality warning.",
      quality: "VALIDATED",
    })).toEqual({
      status: "CURRENT",
      recordCount: 120,
      recordsRejected: 0,
      recordsInserted: 10,
      duplicates: 110,
      lastRunDurationMs: null,
      progressPercent: "100",
      lastError: null,
      quality: "VALIDATED",
    });
  });

describe("FINTEL source-attempt timestamps", () => {
  it("preserves the previous real attempt when schedule metadata is refreshed", () => {
    const previous = new Date("2026-11-30T09:40:00.000Z");
    const metadataRefresh = new Date("2026-11-30T10:44:00.000Z");

    expect(resolveLastAttemptedAt(metadataRefresh, previous, false)).toEqual(previous);
    expect(resolveLastAttemptedAt(metadataRefresh, null, false)).toBeNull();
  });

  it("records the supplied timestamp for a real ingestion attempt", () => {
    const attemptedAt = new Date("2026-11-30T10:44:00.000Z");
    const previous = new Date("2026-11-30T09:40:00.000Z");

    expect(resolveLastAttemptedAt(attemptedAt, previous)).toEqual(attemptedAt);
  });
});
