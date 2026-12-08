import { and, asc, desc, eq, gt, isNotNull, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { InsertUser, auditLogs, dataSources, fxRates, historicalPrices, ingestionRuns, instruments, marketData, portfolios, portfolioPositions, researchDocuments, researchMessages, researchSessions, riskResults, treasuryBills, treasuryBonds, users, yieldCurve } from "../drizzle/schema";
import { ENV } from "./_core/env";
import { normalizePostgresConnectionString } from "./dbConnection";
import type { CbkBatch } from "./ingestion/cbk";
import { assessBondBatchFreshness, type BondObservation, type HistoricalObservation } from "./ingestion/phase2";
import { classifyObservedDataStatus, isDuplicateKeyError, isFutureObservationDate, nairobiCalendarDate } from "./dataIntegrity";

let _db: ReturnType<typeof drizzle> | null = null;
let _pool: Pool | null = null;

export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _pool = new Pool({
        connectionString: normalizePostgresConnectionString(process.env.DATABASE_URL),
        max: 8,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
        keepAlive: true,
      });
      _pool.on("error", (error) => {
        console.error("[Database] Idle PostgreSQL pool error:", (error as NodeJS.ErrnoException).code ?? "UNKNOWN");
      });
      _db = drizzle(_pool);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("User openId is required for upsert");
  const db = await getDb();
  if (!db) return;
  const values: InsertUser = { openId: user.openId };
  const updateSet: Record<string, unknown> = {};
  const textFields = ["name", "email", "loginMethod"] as const;
  for (const field of textFields) {
    if (user[field] !== undefined) { values[field] = user[field] ?? null; updateSet[field] = values[field]; }
  }
  if (user.lastSignedIn !== undefined) { values.lastSignedIn = user.lastSignedIn; updateSet.lastSignedIn = user.lastSignedIn; }
  if (user.role !== undefined) { values.role = user.role; updateSet.role = user.role; }
  else if (user.openId === ENV.ownerOpenId) { values.role = "admin"; updateSet.role = "admin"; }
  if (!values.lastSignedIn) values.lastSignedIn = new Date();
  if (!Object.keys(updateSet).length) updateSet.lastSignedIn = new Date();
  await db.insert(users).values(values).onConflictDoUpdate({ target: users.openId, set: updateSet as any });
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result[0];
}

export function resolveLastAttemptedAt(
  attemptedAt: Date,
  previousAttempt: Date | null | undefined,
  recordAttempt = true,
): Date | null {
  return recordAttempt ? attemptedAt : previousAttempt ?? null;
}

export function resolveDataSourceOperationalState(
  input: {
    status: string;
    recordAttempt?: boolean;
    recordCount: number;
    recordsRejected?: number;
    recordsInserted?: number;
    duplicates?: number;
    lastRunDurationMs?: number;
    progressPercent?: number;
    lastError?: string | null;
    quality?: string;
  },
  previous?: {
    status?: string | null;
    recordCount?: number | null;
    recordsRejected?: number | null;
    recordsInserted?: number | null;
    duplicates?: number | null;
    lastRunDurationMs?: number | null;
    progressPercent?: string | number | null;
    lastError?: string | null;
    quality?: string | null;
  } | null,
) {
  // Scheduler bootstrapping updates connector metadata only. It must not erase
  // the operational state written by the last real ingestion run.
  const metadataOnly = input.recordAttempt === false && Boolean(previous);
  const preserveValidated = input.status === "DATA REQUIRED"
    && Boolean(previous?.recordCount)
    && previous?.status === "CURRENT";
  const preserveExistingState = metadataOnly || preserveValidated;
  const effectiveStatus = metadataOnly
    ? previous?.status ?? input.status
    : preserveValidated ? "CURRENT" : input.status;

  return {
    status: effectiveStatus,
    recordCount: preserveExistingState ? previous?.recordCount ?? input.recordCount : input.recordCount,
    recordsRejected: input.recordsRejected ?? (preserveExistingState ? previous?.recordsRejected ?? 0 : 0),
    recordsInserted: input.recordsInserted ?? previous?.recordsInserted ?? 0,
    duplicates: input.duplicates ?? previous?.duplicates ?? 0,
    lastRunDurationMs: input.lastRunDurationMs ?? previous?.lastRunDurationMs ?? null,
    progressPercent: String(input.progressPercent ?? (preserveExistingState ? previous?.progressPercent ?? 0 : 0)),
    lastError: input.lastError ?? (preserveExistingState ? previous?.lastError ?? null : null),
    quality: input.quality ?? (
      metadataOnly
        ? previous?.quality ?? "UNKNOWN"
        : ["CURRENT", "LIVE"].includes(effectiveStatus) ? "VALIDATED" : "UNKNOWN"
    ),
  };
}

export async function upsertDataSource(input: { name: string; sourceType: string; endpoint: string; status: "READY" | "LIVE" | "CURRENT" | "STALE" | "BACKFILLING" | "DATA REQUIRED" | "ERROR"; attemptedAt: Date; recordAttempt?: boolean; successfulAt?: Date | null; recordCount: number; recordsRejected?: number; recordsInserted?: number; duplicates?: number; lastRunDurationMs?: number; nextScheduledAt?: Date | null; latestObservation?: Date | null; expectedFrequency?: string; progressPercent?: number; scheduleCronTaskUid?: string | null; scheduleEnabled?: boolean; lastError?: string | null; quality?: string }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const existing = await db.select().from(dataSources).where(eq(dataSources.name, input.name)).limit(1);
  const operationalState = resolveDataSourceOperationalState(input, existing[0]);
  const values = { name: input.name, sourceType: input.sourceType, endpoint: input.endpoint, status: operationalState.status as any, expectedFrequency: input.expectedFrequency ?? existing[0]?.expectedFrequency ?? null, latestObservation: input.latestObservation ?? existing[0]?.latestObservation ?? null, lastUpdated: input.successfulAt ?? existing[0]?.lastUpdated ?? null, lastAttemptedAt: resolveLastAttemptedAt(input.attemptedAt, existing[0]?.lastAttemptedAt, input.recordAttempt !== false), lastSuccessfulUpdate: input.successfulAt ?? existing[0]?.lastSuccessfulUpdate ?? null, nextScheduledAt: input.nextScheduledAt ?? existing[0]?.nextScheduledAt ?? null, recordCount: operationalState.recordCount, recordsRejected: operationalState.recordsRejected, recordsInserted: operationalState.recordsInserted, duplicates: operationalState.duplicates, lastRunDurationMs: operationalState.lastRunDurationMs, progressPercent: operationalState.progressPercent, scheduleCronTaskUid: input.scheduleCronTaskUid ?? existing[0]?.scheduleCronTaskUid ?? null, scheduleEnabled: input.scheduleEnabled ?? existing[0]?.scheduleEnabled ?? false, lastError: operationalState.lastError, quality: operationalState.quality };
  if (existing[0]) {
    await db.update(dataSources).set(values).where(eq(dataSources.id, existing[0].id));
    return existing[0].id;
  }
  const [created] = await db.insert(dataSources).values(values).returning({ id: dataSources.id });
  return created?.id ?? 0;
}

async function hasMarketDuplicate(db: NonNullable<Awaited<ReturnType<typeof getDb>>>, instrument: string, observationDate: Date) {
  const rows = await db.select({ id: marketData.id }).from(marketData).where(and(eq(marketData.instrument, instrument), eq(marketData.observationDate, observationDate))).limit(1);
  return Boolean(rows[0]);
}

async function hasFxDuplicate(db: NonNullable<Awaited<ReturnType<typeof getDb>>>, pair: string, observationDate: Date) {
  const rows = await db.select({ id: fxRates.id }).from(fxRates).where(and(eq(fxRates.pair, pair), eq(fxRates.observationDate, observationDate))).limit(1);
  return Boolean(rows[0]);
}

async function hasBillDuplicate(db: NonNullable<Awaited<ReturnType<typeof getDb>>>, tenorDays: number, issueDate: Date) {
  const rows = await db.select({ id: treasuryBills.id }).from(treasuryBills).where(and(eq(treasuryBills.tenorDays, tenorDays), eq(treasuryBills.issueDate, issueDate))).limit(1);
  return Boolean(rows[0]);
}

export async function persistCbkBatch(batch: CbkBatch) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const retrievalTimestamp = batch.retrievedAt;
  const startedAtMs = Date.now();
  const sourceIds = new Map<string, number>();
  const counters = new Map<string, { inserted: number; duplicates: number; rejected: number }>();
  const bump = (sourceName: string, field: "inserted" | "duplicates" | "rejected") => {
    const values = counters.get(sourceName) ?? { inserted: 0, duplicates: 0, rejected: 0 };
    values[field] += 1;
    counters.set(sourceName, values);
  };
  const counterFor = (sourceName: string) => counters.get(sourceName) ?? { inserted: 0, duplicates: 0, rejected: 0 };
  const sourceRows = (name: string) => name === "CBK key rates and FX" ? [...batch.marketRates, ...batch.fxRates] : name === "CBK Treasury Bills" ? batch.treasuryBills : name === "CBK yield curve observations" ? batch.yieldCurve : [];
  const sourceFrequency = (name: string) => name === "CBK key rates and FX" ? "DAILY" : name === "CBK Treasury Bills" || name === "CBK yield curve observations" ? "AUCTION" : "AS_PUBLISHED";
  const rowObservationDate = (row: unknown) => {
    const value = row as { observationDate?: Date; issueDate?: Date; auctionDate?: Date };
    return value.observationDate ?? value.issueDate ?? value.auctionDate ?? null;
  };
  const rowIsFuture = (row: unknown) => {
    const observationDate = rowObservationDate(row);
    return Boolean(observationDate && isFutureObservationDate(observationDate, retrievalTimestamp));
  };
  const validSourceRows = (name: string) => sourceRows(name).filter((row) => row.validationStatus === "VALID" && !rowIsFuture(row));
  const sourceRejected = (name: string) => sourceRows(name).filter((row) => row.validationStatus !== "VALID" || rowIsFuture(row)).length;
  const sourceLatest = (name: string) => validSourceRows(name).map(rowObservationDate).filter((value): value is Date => Boolean(value)).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const effectiveSourceStatus = (name: string, status: string) => status === "CURRENT" && validSourceRows(name).length === 0 ? "DATA REQUIRED" : status;

  // Register attempted sources before persistence so even failed/partial source runs remain visible.
  for (const source of batch.sources) {
    const rawRows = sourceRows(source.name);
    const usableRows = validSourceRows(source.name);
    const status = effectiveSourceStatus(source.name, source.status);
    if (status === "DATA REQUIRED" && rawRows.length === 0) continue;
    const futureRejected = rawRows.filter(rowIsFuture).length;
    const lastError = source.lastError ?? (futureRejected > 0
      ? `${futureRejected} next-Nairobi-day observation(s) were quarantined; the latest published observations remain in use.`
      : null);
    sourceIds.set(source.name, await upsertDataSource({ name: source.name, sourceType: source.sourceType, endpoint: source.endpoint, status: status as any, attemptedAt: retrievalTimestamp, successfulAt: status === "CURRENT" ? retrievalTimestamp : null, recordCount: usableRows.length, recordsRejected: sourceRejected(source.name), latestObservation: sourceLatest(source.name), expectedFrequency: sourceFrequency(source.name), lastError }));
  }

  let inserted = 0;
  let duplicates = 0;
  let rejected = 0;
  const cbkSourceId = sourceIds.get("CBK key rates and FX") || null;

  for (const row of batch.marketRates) {
    if (row.validationStatus !== "VALID" || isFutureObservationDate(row.observationDate, retrievalTimestamp)) { rejected++; bump("CBK key rates and FX", "rejected"); continue; }
    if (await hasMarketDuplicate(db, row.instrument, row.observationDate)) { duplicates++; bump("CBK key rates and FX", "duplicates"); continue; }
    try {
      await db.insert(marketData).values({ instrument: row.instrument, assetClass: "MONEY_MARKET", value: String(row.value), unit: row.unit, sourceId: cbkSourceId, asOf: row.observationDate, quality: "VALIDATED", observationDate: row.observationDate, publicationTimestamp: row.publicationTimestamp, retrievalTimestamp, frequency: row.frequency, currency: row.currency, sourceUrl: row.sourceUrl, ingestionStatus: "CURRENT", rawValue: row.rawValue } as any);
      inserted++; bump("CBK key rates and FX", "inserted");
    } catch (error) {
      if (isDuplicateKeyError(error)) { duplicates++; bump("CBK key rates and FX", "duplicates"); continue; }
      throw error;
    }
  }

  for (const row of batch.fxRates) {
    if (row.validationStatus !== "VALID" || isFutureObservationDate(row.observationDate, retrievalTimestamp)) { rejected++; bump("CBK key rates and FX", "rejected"); continue; }
    if (await hasFxDuplicate(db, row.pair, row.observationDate)) { duplicates++; bump("CBK key rates and FX", "duplicates"); continue; }
    try {
      await db.insert(fxRates).values({ pair: row.pair, rate: String(row.value), asOf: row.observationDate, sourceId: cbkSourceId, quality: "VALIDATED", observationDate: row.observationDate, publicationTimestamp: row.publicationTimestamp, retrievalTimestamp, frequency: row.frequency, currency: row.currency, sourceUrl: row.sourceUrl, ingestionStatus: "CURRENT", rawValue: row.rawValue } as any);
      inserted++; bump("CBK key rates and FX", "inserted");
    } catch (error) {
      if (isDuplicateKeyError(error)) { duplicates++; bump("CBK key rates and FX", "duplicates"); continue; }
      throw error;
    }
  }

  const billsSourceId = sourceIds.get("CBK Treasury Bills") || null;
  for (const row of batch.treasuryBills) {
    if (row.validationStatus !== "VALID" || isFutureObservationDate(row.issueDate, retrievalTimestamp)) { rejected++; bump("CBK Treasury Bills", "rejected"); continue; }
    if (await hasBillDuplicate(db, row.tenorDays, row.issueDate)) { duplicates++; bump("CBK Treasury Bills", "duplicates"); continue; }
    try {
      await db.insert(treasuryBills).values({ tenorDays: row.tenorDays, auctionDate: null, issueDate: row.issueDate, weightedAverageRate: String(row.weightedAverageRate), sourceId: billsSourceId, quality: "VALIDATED", observationDate: row.issueDate, publicationTimestamp: retrievalTimestamp, retrievalTimestamp, frequency: "AUCTION", currency: "KES", sourceUrl: row.sourceUrl, ingestionStatus: "CURRENT", rawValue: row.rawValue } as any);
      inserted++; bump("CBK Treasury Bills", "inserted");
    } catch (error) {
      if (isDuplicateKeyError(error)) { duplicates++; bump("CBK Treasury Bills", "duplicates"); continue; }
      throw error;
    }
  }

  const curveSourceId = sourceIds.get("CBK yield curve observations") || billsSourceId;
  for (const row of batch.yieldCurve) {
    if (row.validationStatus !== "VALID" || isFutureObservationDate(row.observationDate, retrievalTimestamp)) { rejected++; bump("CBK yield curve observations", "rejected"); continue; }
    const existing = await db.select({ id: yieldCurve.id, sourceUrl: yieldCurve.sourceUrl }).from(yieldCurve).where(and(eq(yieldCurve.tenor, row.tenor), eq(yieldCurve.curveDate, row.observationDate))).limit(1);
    if (existing[0]) {
      // Replace a legacy same-date point if it came from the old “Bills on Offer” parser.
      if (!(existing[0].sourceUrl ?? "").includes("treasury-bills-average-rates")) {
        await db.update(yieldCurve).set({ maturityYears: String(row.maturityYears), yieldRate: String(row.yieldRate), sourceId: curveSourceId, quality: "OBSERVED", observationDate: row.observationDate, publicationTimestamp: retrievalTimestamp, retrievalTimestamp, frequency: "AUCTION", currency: "KES", sourceUrl: row.sourceUrl, ingestionStatus: "CURRENT", rawValue: row.rawValue } as any).where(eq(yieldCurve.id, existing[0].id));
        inserted++; bump("CBK yield curve observations", "inserted");
      } else { duplicates++; bump("CBK yield curve observations", "duplicates"); }
      continue;
    }
    try {
      await db.insert(yieldCurve).values({ tenor: row.tenor, maturityYears: String(row.maturityYears), yieldRate: String(row.yieldRate), curveDate: row.observationDate, sourceId: curveSourceId, quality: "OBSERVED", observationDate: row.observationDate, publicationTimestamp: retrievalTimestamp, retrievalTimestamp, frequency: "AUCTION", currency: "KES", sourceUrl: row.sourceUrl, ingestionStatus: "CURRENT", rawValue: row.rawValue } as any);
      inserted++; bump("CBK yield curve observations", "inserted");
    } catch (error) {
      if (isDuplicateKeyError(error)) { duplicates++; bump("CBK yield curve observations", "duplicates"); continue; }
      throw error;
    }
  }

  const completedAt = new Date();
  const durationMs = completedAt.getTime() - startedAtMs;
  for (const source of batch.sources) {
    const rows = sourceRows(source.name);
    const usableRows = validSourceRows(source.name);
    const status = effectiveSourceStatus(source.name, source.status);
    if (status === "DATA REQUIRED" && rows.length === 0) continue;
    const counts = counterFor(source.name);
    const sourceId = sourceIds.get(source.name) ?? 0;
    const futureRejected = rows.filter(rowIsFuture).length;
    const lastError = source.lastError ?? (counts.rejected > 0
      ? `${counts.rejected} observation(s) were rejected or quarantined; future-dated values are excluded and validated observations are retained.`
      : status === "ERROR" ? "Expected observations missing or source parser validation failed." : null);
    await upsertDataSource({ name: source.name, sourceType: source.sourceType, endpoint: source.endpoint, status: status as any, attemptedAt: retrievalTimestamp, successfulAt: status === "CURRENT" ? retrievalTimestamp : null, recordCount: usableRows.length, recordsRejected: counts.rejected, recordsInserted: counts.inserted, duplicates: counts.duplicates, lastRunDurationMs: durationMs, latestObservation: sourceLatest(source.name), expectedFrequency: sourceFrequency(source.name), lastError });
    if (sourceId) {
      const runStatus = status === "CURRENT" ? "CURRENT" : status === "STALE" ? "STALE" : "ERROR";
      const dates = usableRows.map(rowObservationDate).filter((value): value is Date => Boolean(value));
      dates.sort((a, b) => a.getTime() - b.getTime());
      await recordIngestionRun({ sourceId, status: runStatus, attemptedAt: retrievalTimestamp, completedAt, observationStart: dates[0] ?? null, observationEnd: dates[dates.length - 1] ?? null, recordsImported: counts.inserted, recordsRejected: counts.rejected, duplicates: counts.duplicates, error: counts.rejected > 0 ? lastError : status === "ERROR" || status === "DATA REQUIRED" ? lastError ?? "Expected observations missing or source parser validation failed." : null, metadata: { endpoint: source.endpoint, rowsParsed: rows.length, validRows: usableRows.length, futureDatedRejected: futureRejected, durationMs } });
    }
  }
  return { inserted, duplicates, rejected, retrievedAt: retrievalTimestamp.toISOString(), durationMs };
}

export async function getLatestMarketData() {
  const db = await getDb();
  if (!db) return [];
  const today = nairobiCalendarDate();
  return db.select().from(marketData).where(lte(marketData.observationDate, today)).orderBy(desc(marketData.observationDate)).limit(100);
}

export async function getLatestFxRates() {
  const db = await getDb();
  if (!db) return [];
  const today = nairobiCalendarDate();
  return db.select().from(fxRates).where(lte(fxRates.observationDate, today)).orderBy(desc(fxRates.observationDate)).limit(100);
}

export async function getLatestTreasuryBills() {
  const db = await getDb();
  if (!db) return [];
  // Ignore legacy rows from the old “Bills on Offer” parser and any not-yet-published result dated in the future.
  const today = nairobiCalendarDate();
  const rows = await db.select().from(treasuryBills).where(and(isNotNull(treasuryBills.issueDate), lte(treasuryBills.issueDate, today))).orderBy(desc(treasuryBills.observationDate)).limit(1000);
  const latestByTenor = new Map<number, (typeof rows)[number]>();
  for (const row of rows) if (!latestByTenor.has(row.tenorDays)) latestByTenor.set(row.tenorDays, row);
  return [91, 182, 364].map((tenor) => latestByTenor.get(tenor)).filter((row): row is (typeof rows)[number] => Boolean(row));
}

export async function getLatestTreasuryBonds() {
  const db = await getDb();
  if (!db) return [];
  const today = nairobiCalendarDate();
  return db.select().from(treasuryBonds).where(lte(treasuryBonds.observationDate, today)).orderBy(desc(treasuryBonds.observationDate)).limit(100);
}

export async function getLatestYieldCurve() {
  const db = await getDb();
  if (!db) return [];

  // Resolve the feed by its persisted source identity, not by a hard-coded
  // document URL. CBK can move or replace its auction-result page and the
  // scheduler can also populate curve points from official PDF fallbacks.
  const source = await db.select({ id: dataSources.id })
    .from(dataSources)
    .where(eq(dataSources.name, "CBK yield curve observations"))
    .limit(1);
  if (!source[0]?.id) return [];

  // Only use the latest published shared observation date for this source.
  // Future-dated documents remain quarantined until their Nairobi date arrives.
  const today = nairobiCalendarDate();
  const newest = await db.select({ curveDate: yieldCurve.curveDate })
    .from(yieldCurve)
    .where(and(eq(yieldCurve.sourceId, source[0].id), lte(yieldCurve.curveDate, today)))
    .orderBy(desc(yieldCurve.curveDate))
    .limit(1);
  if (!newest[0]?.curveDate) return [];

  return db.select()
    .from(yieldCurve)
    .where(and(
      eq(yieldCurve.sourceId, source[0].id),
      eq(yieldCurve.curveDate, newest[0].curveDate),
      lte(yieldCurve.curveDate, today),
    ))
    .orderBy(asc(yieldCurve.maturityYears))
    .limit(50);
}

export async function getHistoricalPrices() {
  const db = await getDb();
  if (!db) return [];
  const today = nairobiCalendarDate();
  return db.select().from(historicalPrices).where(lte(historicalPrices.observationDate, today)).orderBy(desc(historicalPrices.observationDate)).limit(250);
}

export async function getHistoricalPriceSeries(instrument: string, limit = 5000) {
  const db = await getDb();
  if (!db) return [];
  const today = nairobiCalendarDate();
  return db.select().from(historicalPrices)
    .where(and(eq(historicalPrices.instrument, instrument), lte(historicalPrices.observationDate, today)))
    .orderBy(asc(historicalPrices.observationDate)).limit(limit);
}

export async function getRecentIngestionRuns(limit = 50) {
  const db = await getDb();
  if (!db) return [];
  return db.select({
    id: ingestionRuns.id, sourceId: ingestionRuns.sourceId, sourceName: dataSources.name,
    status: ingestionRuns.status, attemptedAt: ingestionRuns.attemptedAt, completedAt: ingestionRuns.completedAt,
    observationStart: ingestionRuns.observationStart, observationEnd: ingestionRuns.observationEnd,
    recordsImported: ingestionRuns.recordsImported, recordsRejected: ingestionRuns.recordsRejected,
    duplicates: ingestionRuns.duplicates, error: ingestionRuns.error,
  }).from(ingestionRuns).innerJoin(dataSources, eq(ingestionRuns.sourceId, dataSources.id))
    .orderBy(desc(ingestionRuns.attemptedAt)).limit(limit);
}

export async function getDataHealth() {
  const db = await getDb();
  if (!db) return { database: { status: "BACKEND OFFLINE", lastSuccessfulUpdate: null, lastAttemptedUpdate: null, recordCount: 0, error: "Database unavailable" } };
  const rows = await db.select().from(dataSources);
  const map = new Map(rows.map((row) => [row.name, row]));
  const required = ["CBK key rates and FX", "CBK Treasury Bills", "CBK Treasury Bonds", "CBK yield curve observations", "Historical market database", "Historical T-Bill database"];
  const historicalCoverage = await getHistoricalCoverage();
  const latestHistoricalObservation = historicalCoverage.instruments.reduce<Date | null>((latest, item) => {
    const value = item.end ? new Date(item.end) : null;
    return value && (!latest || value > latest) ? value : latest;
  }, null);
  const rejectedHistoricalRows = map.get("Historical market database")?.recordsRejected ?? 0;
  const historicalWarning = historicalCoverage.futureDatedRecords > 0 || rejectedHistoricalRows > 0
    ? [
        historicalCoverage.futureDatedRecords > 0 ? `${historicalCoverage.futureDatedRecords} future-dated observation(s) are excluded from analysis.` : null,
        rejectedHistoricalRows > 0 ? `${rejectedHistoricalRows} row(s) were rejected or quarantined by the latest historical import.` : null,
        "Stored rows have been retained; inspect the ingestion-run details before treating the history as complete.",
      ].filter(Boolean).join(" ")
    : null;
  const sources = required.map((name) => {
    const row = map.get(name);
    if (name === "Historical market database") {
      return {
        name,
        status: historicalWarning ? "PARTIAL" : row?.status === "STALE" ? "STALE" : historicalCoverage.totalRecords > 0 ? "CURRENT" : row?.status ?? "DATA REQUIRED",
        lastSuccessfulUpdate: row?.lastSuccessfulUpdate ?? null,
        lastAttemptedUpdate: row?.lastAttemptedAt ?? null,
        nextScheduledAt: row?.nextScheduledAt ?? null,
        latestObservation: latestHistoricalObservation,
        expectedFrequency: row?.expectedFrequency ?? "BACKFILL",
        recordCount: historicalCoverage.totalRecords,
        recordsInserted: row?.recordsInserted ?? 0,
        duplicates: row?.duplicates ?? 0,
        recordsRejected: (row?.recordsRejected ?? 0) + historicalCoverage.futureDatedRecords,
        lastRunDurationMs: row?.lastRunDurationMs ?? null,
        progressPercent: row?.progressPercent ?? "0",
        scheduleEnabled: row?.scheduleEnabled ?? false,
        error: historicalWarning ?? row?.lastError ?? null,
        sourceUrl: row?.endpoint ?? null,
      };
    }
    return {
      name, status: row?.status ?? "DATA REQUIRED",
      lastSuccessfulUpdate: row?.lastSuccessfulUpdate ?? null,
      lastAttemptedUpdate: row?.lastAttemptedAt ?? null,
      nextScheduledAt: row?.nextScheduledAt ?? null,
      latestObservation: row?.latestObservation ?? null,
      expectedFrequency: row?.expectedFrequency ?? "DATA REQUIRED",
      recordCount: row?.recordCount ?? 0,
      recordsInserted: row?.recordsInserted ?? 0,
      duplicates: row?.duplicates ?? 0,
      recordsRejected: row?.recordsRejected ?? 0,
      lastRunDurationMs: row?.lastRunDurationMs ?? null,
      progressPercent: row?.progressPercent ?? "0",
      scheduleEnabled: row?.scheduleEnabled ?? false,
      error: row?.lastError ?? null,
      sourceUrl: row?.endpoint ?? null,
    };
  });
  const sourceStatuses = sources.map((source) => source.status);
  const databaseStatus = sourceStatuses.some((status) => status === "ERROR") ? "ERROR"
    : sourceStatuses.some((status) => status === "PARTIAL" || status === "STALE") ? "PARTIAL"
      : sourceStatuses.some((status) => status === "CURRENT" || status === "LIVE") ? "CURRENT" : "DATA REQUIRED";
  const latestSuccessful = rows.map((row) => row.lastSuccessfulUpdate).filter(Boolean).sort((a, b) => b!.getTime() - a!.getTime())[0] ?? null;
  const latestAttempted = rows.map((row) => row.lastAttemptedAt).filter(Boolean).sort((a, b) => b!.getTime() - a!.getTime())[0] ?? null;
  return {
    database: {
      status: databaseStatus,
      lastSuccessfulUpdate: latestSuccessful,
      lastAttemptedUpdate: latestAttempted,
      recordCount: sources.reduce((sum, row) => sum + (row.recordCount ?? 0), 0),
      error: historicalWarning ?? rows.find((row) => row.lastError)?.lastError ?? null,
    },
    sources,
  };
}

export async function getLatestPortfolioPositions(ownerUserId?: number) {
  const db = await getDb();
  if (!db) return { status: "BACKEND OFFLINE" as const, positions: [] };
  const portfolio = (ownerUserId === undefined ? await db.select().from(portfolios).orderBy(desc(portfolios.createdAt)).limit(1) : await db.select().from(portfolios).where(eq(portfolios.ownerUserId, ownerUserId)).orderBy(desc(portfolios.createdAt)).limit(1))[0];
  if (!portfolio) return { status: "NO PORTFOLIO / DATA REQUIRED" as const, positions: [] };
  const positions = await db.select().from(portfolioPositions).where(eq(portfolioPositions.portfolioId, portfolio.id));
  if (!positions.length) return { status: "NO PORTFOLIO / DATA REQUIRED" as const, portfolio, positions: [] };
  return { status: "CURRENT" as const, portfolio, positions };
}


const decimalValue = (value: number | null, scale: number) => value === null || !Number.isFinite(value) ? null : value.toFixed(scale);

export async function persistTreasuryBondBatch(records: BondObservation[], options: { retrievedAt: Date; errors?: Array<{ url: string; error: string }> }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const attemptedAt = options.retrievedAt;
  const publishedRecords = records.filter((row) => !row.observationDate || !isFutureObservationDate(row.observationDate, attemptedAt));
  const futureDatedRows = records.filter((row) => row.observationDate && isFutureObservationDate(row.observationDate, attemptedAt));
  const parsedRejected = records.filter((row) => row.validationStatus !== "VALID" || Boolean(row.observationDate && isFutureObservationDate(row.observationDate, attemptedAt))).length;
  const sourceId = await upsertDataSource({
    name: "CBK Treasury Bonds",
    sourceType: "official PDF result documents",
    endpoint: "https://www.centralbank.go.ke/bills-bonds/treasury-bonds/",
    status: publishedRecords.some((row) => row.validationStatus === "VALID") ? "STALE" : "ERROR",
    attemptedAt,
    successfulAt: null,
    recordCount: publishedRecords.length,
    recordsRejected: parsedRejected,
    latestObservation: publishedRecords.filter((row) => row.validationStatus === "VALID").map((row) => row.observationDate).filter(Boolean).sort((a, b) => b!.getTime() - a!.getTime())[0] ?? null,
    expectedFrequency: "AUCTION",
    lastError: [
      ...(options.errors ?? []).map((item) => item.error),
      parsedRejected ? `${parsedRejected} bond observation(s) failed validation or were quarantined.` : null,
      futureDatedRows.length ? `${futureDatedRows.length} next-Nairobi-day bond observation(s) were quarantined until their publication date.` : null,
    ].filter(Boolean).join("; ") || null,
  });
  let inserted = 0;
  let refreshed = 0;
  let duplicates = 0;
  let rejected = 0;

  for (const row of records) {
    if (row.validationStatus !== "VALID" || Boolean(row.observationDate && isFutureObservationDate(row.observationDate, attemptedAt))) { rejected++; continue; }
    const recordValues = {
      securityCode: row.securityCode,
      isin: row.isin,
      auctionDate: row.auctionDate,
      issueDate: row.issueDate,
      maturityDate: row.maturityDate,
      tenorYears: decimalValue(row.tenorYears, 4),
      couponRate: decimalValue(row.couponRate, 5),
      couponFrequency: row.couponFrequency,
      pricePer100: decimalValue(row.pricePer100, 6),
      yieldToMaturity: decimalValue(row.yieldToMaturity, 5),
      weightedAverageYield: decimalValue(row.weightedAverageYield, 5),
      cutOffYield: decimalValue(row.cutOffYield, 5),
      faceValueKes: decimalValue(row.faceValueKes, 2),
      amountOfferedKes: decimalValue(row.amountOfferedKes, 2),
      bidsReceivedKes: decimalValue(row.bidsReceivedKes, 2),
      bidsAcceptedKes: decimalValue(row.bidsAcceptedKes, 2),
      amountAcceptedKes: decimalValue(row.amountAcceptedKes, 2),
      documentUrl: row.documentUrl,
      duplicateKey: row.duplicateKey,
      validationStatus: row.validationStatus,
      reviewReason: row.reviewReason,
      sourceId,
      quality: "VALIDATED",
      observationDate: row.observationDate,
      publicationTimestamp: attemptedAt,
      retrievalTimestamp: attemptedAt,
      frequency: row.frequency,
      currency: row.currency,
      sourceUrl: row.sourceUrl,
      ingestionStatus: "CURRENT",
      rawValue: row.rawValue,
    } as any;

    const duplicate = await db.select({ id: treasuryBonds.id })
      .from(treasuryBonds)
      .where(eq(treasuryBonds.duplicateKey, row.duplicateKey))
      .limit(1);
    if (duplicate[0]) {
      // Refresh the existing auction/security row when CBK republishes a
      // corrected value for the same duplicate key.
      await db.update(treasuryBonds).set(recordValues).where(eq(treasuryBonds.id, duplicate[0].id));
      refreshed++;
      continue;
    }
    try {
      await db.insert(treasuryBonds).values({ ...recordValues, createdAt: attemptedAt });
      inserted++;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const racedDuplicate = await db.select({ id: treasuryBonds.id })
          .from(treasuryBonds)
          .where(eq(treasuryBonds.duplicateKey, row.duplicateKey))
          .limit(1);
        if (racedDuplicate[0]) {
          await db.update(treasuryBonds).set(recordValues).where(eq(treasuryBonds.id, racedDuplicate[0].id));
          refreshed++;
          continue;
        }
        duplicates++;
        continue;
      }
      throw error;
    }
  }

  const finishedAt = new Date();
  const freshness = assessBondBatchFreshness(records, attemptedAt);
  const latestValidObservation = freshness.latestObservation;
  const processedCount = inserted + refreshed + duplicates;
  const status = processedCount > 0
    ? (freshness.current ? "CURRENT" : "STALE")
    : "ERROR";
  const qualityWarnings = [
    freshness.latestAuctionRejected > 0
      ? `${freshness.latestAuctionRejected} observation(s) from the latest Bond auction failed validation.`
      : null,
    freshness.olderRejected > 0
      ? `${freshness.olderRejected} older Bond observation(s) were quarantined; these do not invalidate a complete latest auction.`
      : null,
    freshness.futureDatedRejected > 0
      ? `${freshness.futureDatedRejected} next-Nairobi-day Bond observation(s) were quarantined until their publication date.`
      : null,
    ...(options.errors ?? []).map((item) => item.error),
    status === "STALE" && freshness.latestAuctionRejected === 0
      ? "The latest validated CBK Treasury Bond observation is outside the 14-day freshness window or the newest result batch is incomplete."
      : null,
  ].filter((value): value is string => Boolean(value));
  const errorMessage = status === "ERROR"
    ? "No validated Treasury Bond observations were imported or confirmed as duplicates."
    : qualityWarnings.length
      ? qualityWarnings.join("; ")
      : null;

  await upsertDataSource({
    name: "CBK Treasury Bonds",
    sourceType: "official PDF result documents",
    endpoint: "https://www.centralbank.go.ke/bills-bonds/treasury-bonds/",
    status,
    attemptedAt,
    successfulAt: processedCount > 0 ? attemptedAt : null,
    recordCount: publishedRecords.length,
    recordsRejected: rejected,
    recordsInserted: inserted,
    duplicates,
    lastRunDurationMs: finishedAt.getTime() - attemptedAt.getTime(),
    latestObservation: latestValidObservation,
    expectedFrequency: "AUCTION",
    lastError: errorMessage,
  });
  await recordIngestionRun({
    sourceId,
    status,
    attemptedAt,
    completedAt: finishedAt,
    observationStart: publishedRecords.map((row) => row.observationDate).filter(Boolean).sort((a, b) => a!.getTime() - b!.getTime())[0] ?? null,
    observationEnd: latestValidObservation,
    recordsImported: inserted + refreshed,
    recordsRejected: rejected,
    duplicates,
    error: errorMessage,
    metadata: {
      documents: new Set(records.map((row) => row.documentUrl)).size,
      refreshed,
      latestAuctionRejected: freshness.latestAuctionRejected,
      olderRejected: freshness.olderRejected,
      futureDatedRejected: freshness.futureDatedRejected,
    },
  });
  return { status, inserted, refreshed, duplicates, rejected, errors: options.errors ?? [], sourceId };
}

export async function persistHistoricalObservations(rows: HistoricalObservation[], options: { sourceName: string; endpoint: string; expectedFrequency: string; retrievedAt: Date; rejected?: number; backfillProgress?: number }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const futureDatedRows = rows.filter((row) => isFutureObservationDate(row.observationDate, options.retrievedAt));
  const acceptedRows = rows.filter((row) => !isFutureObservationDate(row.observationDate, options.retrievedAt));
  let rejected = (options.rejected ?? 0) + futureDatedRows.length;
  const hasRejectedRows = rejected > 0;
  const sourceStatus = hasRejectedRows ? "STALE"
    : acceptedRows.length ? ((options.backfillProgress ?? 0) >= 100 ? "CURRENT" : "BACKFILLING") : "DATA REQUIRED";
  const latestObservation = acceptedRows.map((row) => row.observationDate).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const sourceId = await upsertDataSource({
    name: options.sourceName, sourceType: "official historical dataset", endpoint: options.endpoint,
    status: sourceStatus, attemptedAt: options.retrievedAt, successfulAt: acceptedRows.length ? options.retrievedAt : null,
    recordCount: acceptedRows.length, recordsRejected: rejected, latestObservation,
    expectedFrequency: options.expectedFrequency, progressPercent: options.backfillProgress ?? 0,
    lastError: hasRejectedRows
      ? `${rejected} historical row(s) rejected or quarantined; inspect ingestion-run details before treating this source as complete.`
      : null,
  });
  const grouped = new Map<string, HistoricalObservation[]>();
  for (const row of acceptedRows) { if (!grouped.has(row.instrument)) grouped.set(row.instrument, []); grouped.get(row.instrument)!.push(row); }
  let inserted = 0;
  let duplicates = 0;
  for (const [instrument, instrumentRows] of Array.from(grouped.entries())) {
    const existing = await db.select({ observationDate: historicalPrices.observationDate }).from(historicalPrices).where(eq(historicalPrices.instrument, instrument));
    const existingKeys = new Set(existing.map((row) => row.observationDate?.getTime()).filter((value): value is number => value !== undefined));
    const values: any[] = [];
    for (const row of instrumentRows) {
      if (existingKeys.has(row.observationDate.getTime())) { duplicates++; continue; }
      if (row.quality !== "VALIDATED") { rejected++; continue; }
      existingKeys.add(row.observationDate.getTime());
      values.push({ instrument: row.instrument, price: String(row.value), asOf: row.observationDate, sourceId, quality: row.quality, observationDate: row.observationDate, publicationTimestamp: null, retrievalTimestamp: row.retrievalTimestamp, frequency: row.frequency, currency: row.currency, sourceUrl: row.sourceUrl, ingestionStatus: "CURRENT", rawValue: row.rawValue });
    }
    for (let offset = 0; offset < values.length; offset += 500) {
      const chunk = values.slice(offset, offset + 500);
      if (!chunk.length) continue;
      try {
        await db.insert(historicalPrices).values(chunk);
        inserted += chunk.length;
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        for (const value of chunk) {
          try {
            await db.insert(historicalPrices).values(value);
            inserted++;
          } catch (rowError) {
            if (isDuplicateKeyError(rowError)) duplicates++;
            else throw rowError;
          }
        }
      }
    }
  }
  await recordIngestionRun({
    sourceId,
    status: hasRejectedRows ? "STALE" : options.backfillProgress && options.backfillProgress < 100 ? "BACKFILLING" : "CURRENT",
    attemptedAt: options.retrievedAt,
    completedAt: new Date(),
    observationStart: acceptedRows.map((row) => row.observationDate).sort((a, b) => a.getTime() - b.getTime())[0] ?? null,
    observationEnd: latestObservation,
    recordsImported: inserted,
    recordsRejected: rejected,
    duplicates,
    metadata: { duplicates, futureDatedRejected: futureDatedRows.length },
  });
  return { inserted, duplicates, rejected, futureDatedRejected: futureDatedRows.length, sourceId };
}

export async function recordIngestionRun(input: { sourceId: number; status: "RUNNING" | "CURRENT" | "STALE" | "BACKFILLING" | "ERROR"; attemptedAt: Date; completedAt?: Date | null; observationStart?: Date | null; observationEnd?: Date | null; recordsImported?: number; recordsRejected?: number; duplicates?: number; error?: string | null; metadata?: unknown }) {
  const db = await getDb();
  if (!db || !input.sourceId) return null;
  await db.insert(ingestionRuns).values({ sourceId: input.sourceId, status: input.status, attemptedAt: input.attemptedAt, completedAt: input.completedAt ?? null, observationStart: input.observationStart ?? null, observationEnd: input.observationEnd ?? null, recordsImported: input.recordsImported ?? 0, recordsRejected: input.recordsRejected ?? 0, duplicates: input.duplicates ?? 0, error: input.error ?? null, metadata: input.metadata ?? null } as any);
  return true;
}

export async function getHistoricalCoverage() {
  const db = await getDb();
  if (!db) return { status: "BACKEND OFFLINE", instruments: [], totalRecords: 0, futureDatedRecords: 0, latestObservation: null, missingWeekdays: null };
  const today = nairobiCalendarDate();
  const [rows, futureRows] = await Promise.all([
    db.select({
      instrument: historicalPrices.instrument,
      count: sql<number>`count(*)`,
      start: sql<Date>`min(${historicalPrices.observationDate})`,
      end: sql<Date>`max(${historicalPrices.observationDate})`,
    }).from(historicalPrices)
      .where(and(eq(historicalPrices.quality, "VALIDATED"), lte(historicalPrices.observationDate, today)))
      .groupBy(historicalPrices.instrument),
    db.select({
      instrument: historicalPrices.instrument,
      count: sql<number>`count(*)`,
    }).from(historicalPrices)
      .where(gt(historicalPrices.observationDate, today))
      .groupBy(historicalPrices.instrument),
  ]);
  const totalRecords = rows.reduce((sum, row) => sum + Number(row.count ?? 0), 0);
  const futureDatedRecords = futureRows.reduce((sum, row) => sum + Number(row.count ?? 0), 0);
  const latestObservation = rows.reduce<Date | null>((latest, row) => {
    const value = row.end ? new Date(row.end) : null;
    return value && (!latest || value > latest) ? value : latest;
  }, null);
  const futureCounts = new Map(futureRows.map((row) => [row.instrument, Number(row.count ?? 0)]));
  return {
    status: futureDatedRecords ? "PARTIAL" : totalRecords ? "CURRENT" : "DATA REQUIRED",
    totalRecords,
    futureDatedRecords,
    latestObservation: latestObservation?.toISOString() ?? null,
    instruments: rows.map((row) => ({
      instrument: row.instrument,
      count: Number(row.count ?? 0),
      start: row.start ? new Date(row.start).toISOString() : null,
      end: row.end ? new Date(row.end).toISOString() : null,
      futureDatedRecords: futureCounts.get(row.instrument) ?? 0,
    })),
    missingWeekdays: null,
  };
}

export async function getDataSourceByTaskUid(taskUid: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(dataSources).where(eq(dataSources.scheduleCronTaskUid, taskUid)).limit(1);
  return rows[0];
}


export async function upsertInstrument(input: { symbol: string; name: string; assetClass: string; currency?: string | null; securityCode?: string | null; isin?: string | null; sourceId?: number | null; metadata?: unknown }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const existing = await db.select().from(instruments).where(eq(instruments.symbol, input.symbol)).limit(1);
  const values = { symbol: input.symbol, name: input.name, assetClass: input.assetClass, currency: input.currency ?? null, securityCode: input.securityCode ?? null, isin: input.isin ?? null, sourceId: input.sourceId ?? null, metadata: input.metadata ?? null };
  if (existing[0]) {
    await db.update(instruments).set(values as any).where(eq(instruments.id, existing[0].id));
    return { ...existing[0], ...values, id: existing[0].id };
  }
  const [created] = await db.insert(instruments).values(values as any).returning();
  return created ?? { ...values, id: 0 };
}

export async function listPortfolios(ownerUserId?: number) {
  const db = await getDb();
  if (!db) return { status: "BACKEND OFFLINE" as const, portfolios: [] };
  const rows = ownerUserId ? await db.select().from(portfolios).where(eq(portfolios.ownerUserId, ownerUserId)).orderBy(desc(portfolios.updatedAt)) : await db.select().from(portfolios).orderBy(desc(portfolios.updatedAt));
  return { status: rows.length ? "CURRENT" as const : "DATA REQUIRED" as const, portfolios: rows };
}

export async function createPortfolioRecord(input: { ownerUserId: number; name: string; description?: string | null; baseCurrency?: string }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const [created] = await db.insert(portfolios).values({ ownerUserId: input.ownerUserId, name: input.name, description: input.description ?? null, baseCurrency: input.baseCurrency ?? "KES", status: "ACTIVE" }).returning();
  return created;
}

export async function addPortfolioPositionRecord(input: { portfolioId: number; instrumentId?: number | null; instrument: string; assetClass: string; quantity?: number | null; marketValueKes?: number | null; priceKes?: number | null; currency?: string; positionDate?: Date | null; duration?: number | null; volatility?: number | null; metadata?: unknown }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const [created] = await db.insert(portfolioPositions).values({ portfolioId: input.portfolioId, instrumentId: input.instrumentId ?? null, instrument: input.instrument, assetClass: input.assetClass, quantity: input.quantity?.toFixed(8) ?? null, marketValueKes: input.marketValueKes?.toFixed(2) ?? null, priceKes: input.priceKes?.toFixed(8) ?? null, currency: input.currency ?? "KES", positionDate: input.positionDate ?? new Date(), duration: input.duration?.toFixed(5) ?? null, volatility: input.volatility?.toFixed(5) ?? null, metadata: input.metadata ?? null } as any).returning();
  return created;
}

export async function getPortfolioById(portfolioId: number, ownerUserId?: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(portfolios).where(eq(portfolios.id, portfolioId)).limit(1);
  const portfolio = rows[0];
  if (!portfolio || (ownerUserId !== undefined && portfolio.ownerUserId !== ownerUserId)) return undefined;
  const positions = await db.select().from(portfolioPositions).where(eq(portfolioPositions.portfolioId, portfolioId));
  return { portfolio, positions };
}

const MIN_HISTORICAL_PRICE_OBSERVATIONS = 251;

export async function resolvePortfolioHistoricalSeries(positions: Array<{ instrument: string; instrumentId?: number | null }>, limit = 5000) {
  const db = await getDb();
  if (!db) return { series: {}, missing: positions.map((position) => position.instrument), observations: 0, alignedObservations: 0 };
  const series: Record<string, Array<{ date: string; value: number }>> = {};
  const missing: string[] = [];
  let observations = 0;
  for (const position of Array.from(new Map(positions.map((item) => [item.instrument, item])).values())) {
    let symbol = position.instrument;
    if (position.instrumentId) {
      const instrument = (await db.select({ symbol: instruments.symbol }).from(instruments).where(eq(instruments.id, position.instrumentId)).limit(1))[0];
      if (instrument?.symbol) symbol = instrument.symbol;
    }
    const rows = await getHistoricalPriceSeries(symbol, limit);
    const valid = rows.filter((row) => row.quality === "VALIDATED" && row.price !== null && (row.observationDate ?? row.asOf));
    if (valid.length < MIN_HISTORICAL_PRICE_OBSERVATIONS) {
      missing.push(`${position.instrument} (found ${valid.length}; requires ${MIN_HISTORICAL_PRICE_OBSERVATIONS} validated price observations)`);
      continue;
    }
    series[position.instrument] = valid.map((row) => ({ date: (row.observationDate ?? row.asOf)!.toISOString(), value: Number(row.price) }));
    observations += valid.length;
  }

  const dateSets = Object.values(series).map((rows) => new Set(rows.map((row) => row.date.slice(0, 10))));
  let alignedObservations = 0;
  if (dateSets.length && dateSets.length === new Set(positions.map((position) => position.instrument)).size) {
    const commonDates = [...dateSets[0]!].filter((date) => dateSets.every((set) => set.has(date)));
    alignedObservations = commonDates.length;
    if (alignedObservations < MIN_HISTORICAL_PRICE_OBSERVATIONS) {
      missing.push(`Only ${alignedObservations} common observation dates across all holdings; at least ${MIN_HISTORICAL_PRICE_OBSERVATIONS} are required.`);
    }
  }
  return { series, missing, observations, alignedObservations };
}

export async function getPortfolioRiskReadiness(portfolioId: number, ownerUserId?: number) {
  const portfolio = await getPortfolioById(portfolioId, ownerUserId);
  if (!portfolio) return { status: "DATA REQUIRED" as const, portfolioId, reasons: ["Portfolio not found or not accessible"], instruments: [] };
  if (!portfolio.positions.length) return { status: "DATA REQUIRED" as const, portfolioId, reasons: ["Portfolio contains no persisted positions"], instruments: [] };
  const history = await resolvePortfolioHistoricalSeries(portfolio.positions.map((row) => ({ instrument: row.instrument, instrumentId: row.instrumentId })), 5000);
  const reasons = history.missing.map((instrument) => `Validated historical observations are insufficient for ${instrument}`);
  const sufficient = history.missing.length === 0 && history.alignedObservations >= MIN_HISTORICAL_PRICE_OBSERVATIONS;
  return {
    status: sufficient ? "CURRENT" as const : "DATA REQUIRED" as const,
    portfolioId,
    reasons: sufficient ? [] : reasons.length ? reasons : [`At least ${MIN_HISTORICAL_PRICE_OBSERVATIONS} aligned validated price observations are required.`],
    instruments: portfolio.positions.map((position) => ({ instrument: position.instrument, instrumentId: position.instrumentId ?? null, historicalStatus: history.missing.some((reason) => reason.startsWith(`${position.instrument} (`) || reason.includes("common observation dates")) ? "DATA REQUIRED" : "CURRENT" })),
    observations: history.observations,
    alignedObservations: history.alignedObservations,
  };
}

export async function persistRiskResult(input: { portfolioId: number; method: string; confidence: number; horizonDays: number; varKes?: number | null; cvarKes?: number | null; stress?: unknown; lineage: unknown }) {
  const db = await getDb();
  if (!db) return null;
  await db.insert(riskResults).values({ portfolioId: input.portfolioId, method: input.method, confidence: input.confidence.toFixed(4), horizonDays: input.horizonDays, varKes: input.varKes?.toFixed(2) ?? null, cvarKes: input.cvarKes?.toFixed(2) ?? null, stressJson: input.stress ?? null, lineageJson: input.lineage, calculatedAt: new Date() } as any);
  return true;
}

export async function writeAuditLog(input: { actorUserId?: number | null; action: string; resourceType: string; resourceId?: string | null; result: string; requestId?: string | null; metadata?: unknown }) {
  const db = await getDb();
  if (!db) return false;
  await db.insert(auditLogs).values({ actorUserId: input.actorUserId ?? null, action: input.action, resourceType: input.resourceType, resourceId: input.resourceId ?? null, result: input.result, requestId: input.requestId ?? null, metadata: input.metadata ?? null });
  return true;
}

export async function getAuditLogs(limit = 100) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(limit);
}


export async function createResearchSession(input: { ownerUserId: number; title: string; mode: string }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const [created] = await db.insert(researchSessions).values({ ownerUserId: input.ownerUserId, title: input.title, mode: input.mode, status: "CURRENT" }).returning();
  return created ?? null;
}

export async function listResearchSessions(ownerUserId: number, limit = 50) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(researchSessions).where(eq(researchSessions.ownerUserId, ownerUserId)).orderBy(desc(researchSessions.updatedAt)).limit(limit);
}

export async function getResearchSession(sessionId: number, ownerUserId: number) {
  const db = await getDb();
  if (!db) return null;
  const session = (await db.select().from(researchSessions).where(and(eq(researchSessions.id, sessionId), eq(researchSessions.ownerUserId, ownerUserId))).limit(1))[0];
  if (!session) return null;
  const messages = await db.select().from(researchMessages).where(eq(researchMessages.sessionId, sessionId)).orderBy(asc(researchMessages.createdAt));
  return { session, messages };
}

export async function appendResearchMessage(input: { sessionId: number; role: "user" | "assistant" | "system"; content: string; evidence?: unknown; quantResults?: unknown; sources?: unknown; assumptions?: unknown; limitations?: unknown; status?: string; model?: string | null }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  await db.insert(researchMessages).values({ sessionId: input.sessionId, role: input.role, content: input.content, evidenceJson: input.evidence ?? null, quantResultsJson: input.quantResults ?? null, sourcesJson: input.sources ?? null, assumptionsJson: input.assumptions ?? null, limitationsJson: input.limitations ?? null, status: input.status ?? "CURRENT", model: input.model ?? null });
  await db.update(researchSessions).set({ updatedAt: new Date(), status: (input.status ?? "CURRENT") as any }).where(eq(researchSessions.id, input.sessionId));
  return true;
}

export async function deleteResearchSession(sessionId: number, ownerUserId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const owned = await db.select({ id: researchSessions.id }).from(researchSessions).where(and(eq(researchSessions.id, sessionId), eq(researchSessions.ownerUserId, ownerUserId))).limit(1);
  if (!owned[0]) return false;
  await db.delete(researchMessages).where(eq(researchMessages.sessionId, sessionId));
  await db.delete(researchSessions).where(and(eq(researchSessions.id, sessionId), eq(researchSessions.ownerUserId, ownerUserId)));
  return true;
}

export async function listResearchDocuments(ownerUserId: number, limit = 50) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(researchDocuments).where(eq(researchDocuments.ownerUserId, ownerUserId)).orderBy(desc(researchDocuments.createdAt)).limit(limit);
}

export async function createResearchDocument(input: { ownerUserId: number; filename: string; title?: string; mimeType: string; contentHash: string; storageKey?: string; metadata?: unknown }) {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  const [created] = await db.insert(researchDocuments).values({ ownerUserId: input.ownerUserId, filename: input.filename, title: input.title ?? null, mimeType: input.mimeType, contentHash: input.contentHash, storageKey: input.storageKey ?? null, metadata: input.metadata ?? null, status: "READY" }).returning();
  return created ?? null;
}


/**
 * Lightweight connectivity probe for readiness and operational diagnostics.
 * Never returns the connection string, username, hostname, or driver error text.
 */
export async function checkDatabaseConnection(): Promise<{
  status: "connected" | "unavailable" | "not_configured";
  code?: "DATABASE_URL_MISSING" | "DATABASE_HOST_NOT_RESOLVED" | "DATABASE_CONNECTION_FAILED";
}> {
  if (!process.env.DATABASE_URL) {
    return { status: "not_configured", code: "DATABASE_URL_MISSING" };
  }

  try {
    const db = await getDb();
    if (!db) return { status: "unavailable", code: "DATABASE_CONNECTION_FAILED" };
    await db.execute(sql`SELECT 1`);
    return { status: "connected" };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
    return {
      status: "unavailable",
      code: code === "ENOTFOUND" || code === "EAI_AGAIN"
        ? "DATABASE_HOST_NOT_RESOLVED"
        : "DATABASE_CONNECTION_FAILED",
    };
  }
}


// Local password credentials live outside the public users projection. This keeps
// password hashes out of session/context objects returned by the application.
export type LocalAccountRecord = {
  id: number;
  openId: string;
  name: string | null;
  email: string;
  role: string;
  passwordHash: string;
};

let localAuthSchemaReady: Promise<void> | null = null;

export async function ensureLocalAuthSchema(): Promise<void> {
  if (!localAuthSchemaReady) {
    localAuthSchemaReady = (async () => {
      const database = await getDb();
      if (!database) throw new Error("Database unavailable");
      await database.execute(sql`
        CREATE TABLE IF NOT EXISTS "local_auth_credentials" (
          "userId" integer PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
          "passwordHash" text NOT NULL,
          "createdAt" timestamptz NOT NULL DEFAULT now(),
          "updatedAt" timestamptz NOT NULL DEFAULT now()
        )
      `);
      await database.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS "users_local_email_unique"
        ON "users" (lower("email"))
        WHERE "loginMethod" = 'fintel-local-account' AND "email" IS NOT NULL
      `);
    })();
  }

  try {
    await localAuthSchemaReady;
  } catch (error) {
    localAuthSchemaReady = null;
    throw error;
  }
}

export async function getLocalAccountByEmail(email: string): Promise<LocalAccountRecord | null> {
  await ensureLocalAuthSchema();
  const database = await getDb();
  if (!database) throw new Error("Database unavailable");
  const result = await database.execute(sql`
    SELECT u."id", u."openId", u."name", u."email", u."role", c."passwordHash"
    FROM "users" u
    INNER JOIN "local_auth_credentials" c ON c."userId" = u."id"
    WHERE lower(u."email") = ${email}
      AND u."loginMethod" = 'fintel-local-account'
    LIMIT 1
  `);
  return (result.rows[0] as LocalAccountRecord | undefined) ?? null;
}

export async function createLocalAccount(input: {
  openId: string;
  name: string;
  email: string;
  passwordHash: string;
}): Promise<Omit<LocalAccountRecord, "passwordHash"> | null> {
  await ensureLocalAuthSchema();
  const database = await getDb();
  if (!database) throw new Error("Database unavailable");

  return database.transaction(async (transaction) => {
    // Serialize sign-ups for the same normalised email and make the duplicate
    // check + user/credential inserts a single transaction.
    await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${input.email})::bigint)`);
    const existing = await transaction.execute(sql`
      SELECT 1 FROM "users" WHERE lower("email") = ${input.email} LIMIT 1
    `);
    if (existing.rows.length) return null;

    const created = await transaction.execute(sql`
      INSERT INTO "users" ("openId", "name", "email", "loginMethod", "role", "lastSignedIn")
      VALUES (${input.openId}, ${input.name}, ${input.email}, 'fintel-local-account', 'viewer', now())
      RETURNING "id", "openId", "name", "email", "role"
    `);
    const user = created.rows[0] as Omit<LocalAccountRecord, "passwordHash"> | undefined;
    if (!user) return null;

    await transaction.execute(sql`
      INSERT INTO "local_auth_credentials" ("userId", "passwordHash")
      VALUES (${user.id}, ${input.passwordHash})
    `);
    return user;
  });
}
