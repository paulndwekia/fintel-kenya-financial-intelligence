import { describe, expect, it } from "vitest";
import { INGESTION_SCHEDULES } from "./scheduler";
import { resolveLastAttemptedAt } from "./db";

describe("FINTEL scheduled ingestion contract", () => {
  it("defines separate expected frequencies and a valid scheduled callback path", () => {
    expect(INGESTION_SCHEDULES.map((job) => job.sourceName)).toEqual(expect.arrayContaining(["CBK key rates and FX", "CBK Treasury Bills", "CBK Treasury Bonds", "Historical market database"]));
    expect(INGESTION_SCHEDULES.every((job) => job.path.startsWith("/api/scheduled/"))).toBe(true);
    expect(INGESTION_SCHEDULES.every((job) => job.cron.split(" ").length === 6)).toBe(true);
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
