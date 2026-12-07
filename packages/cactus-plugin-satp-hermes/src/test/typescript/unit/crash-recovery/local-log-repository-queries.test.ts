/**
 * Unit tests for the local log repository query semantics:
 *
 *  - Risk #6 (heartbeat timestamp math): `readLogsMoreRecentThanTimestamp`
 *    compared an ISO cutoff against numeric-ms stored timestamps with a raw
 *    SQL string comparison — which is ALWAYS false for numeric rows, making
 *    every session look stale to the heartbeat monitor. The reader now
 *    normalizes BOTH encodings (numeric-ms strings — the production writer
 *    convention — and legacy ISO strings) to epoch ms before comparing.
 *
 *  - Risk #5 (SQLite-only latest-pick): `readLogsNotProofs` used SQLite's
 *    bare-columns-with-MAX idiom — unspecified per the standard, and it never
 *    returned `sequenceNumber`. The pick is now a standard `ROW_NUMBER()`
 *    window with a documented total order, deterministic by construction.
 *
 * Real seeded SQLite repository (migrated) — the query RESULTS are the unit
 * under test.
 */
import "jest-extended";
import {
  KnexLocalLogRepository as LocalLogRepository,
  parseLogTimestampMs,
} from "../../../../main/typescript/database/repository/knex-local-log-repository";
import { knexLocalInstance } from "../../../../main/typescript/database/knexfile";
import knex, { type Knex } from "knex";
import { createMigrationSource } from "../../../../main/typescript/database/knex-migration-source";
import type { LocalLog } from "../../../../main/typescript/core/types";

async function migrate(): Promise<void> {
  const migrationSource = await createMigrationSource();
  const knexInstance = knex({
    ...knexLocalInstance.default,
    migrations: { migrationSource },
  });
  await knexInstance.migrate.latest();
  await knexInstance.destroy();
}

function makeLog(
  sessionId: string,
  key: string,
  timestamp: string,
  sequenceNumber: number,
  type = "stage-1",
  operation = "exec",
): LocalLog {
  return {
    sessionId,
    type,
    key,
    operation,
    timestamp,
    data: JSON.stringify({ id: sessionId, key }),
    sequenceNumber,
  };
}

describe("readLogsMoreRecentThanTimestamp — mixed timestamp encodings (risk #6)", () => {
  let repository: LocalLogRepository;
  let knexInstance: Knex;

  beforeAll(async () => {
    await migrate();
    knexInstance = knex({ ...knexLocalInstance.default });
    repository = new LocalLogRepository(knexLocalInstance.default);
    await repository.migrate();

    const now = Date.now();
    // Session A: a RECENT numeric-ms row (the production writer convention).
    await repository.create(
      makeLog("sess-numeric-recent", "a:1", String(now), 1),
    );
    // Session B: an OLD numeric-ms row.
    await repository.create(
      makeLog("sess-numeric-old", "b:1", String(now - 60_000), 1),
    );
    // Session C: a RECENT legacy ISO row.
    await repository.create(
      makeLog("sess-iso-recent", "c:1", new Date(now).toISOString(), 1),
    );
    // Session D: an OLD legacy ISO row.
    await repository.create(
      makeLog("sess-iso-old", "d:1", new Date(now - 60_000).toISOString(), 1),
    );
    // Session E: proof rows are excluded regardless of recency.
    await repository.create(
      makeLog("sess-proof", "e:1", String(now), 1, "stage-1-proof"),
    );
  });

  afterAll(async () => {
    await knexInstance.destroy();
    await repository.destroy();
  });

  it("finds a RECENT numeric-ms row (previously impossible: '17…' never sorts above an ISO cutoff)", async () => {
    const cutoff = Date.now() - 10_000;
    const found = await repository.readLogsMoreRecentThanTimestamp(cutoff);
    expect(found.map((l) => l.sessionId)).toContain("sess-numeric-recent");
  });

  it("EXCLUDES an old numeric-ms row", async () => {
    const cutoff = Date.now() - 10_000;
    const found = await repository.readLogsMoreRecentThanTimestamp(cutoff);
    expect(found.map((l) => l.sessionId)).not.toContain("sess-numeric-old");
  });

  it("finds a RECENT legacy ISO row (ISO cutoff parity)", async () => {
    const found = await repository.readLogsMoreRecentThanTimestamp(
      new Date(Date.now() - 10_000).toISOString(),
    );
    expect(found.map((l) => l.sessionId)).toContain("sess-iso-recent");
    expect(found.map((l) => l.sessionId)).toContain("sess-numeric-recent");
  });

  it("EXCLUDES an old legacy ISO row", async () => {
    const found = await repository.readLogsMoreRecentThanTimestamp(
      new Date(Date.now() - 10_000).toISOString(),
    );
    expect(found.map((l) => l.sessionId)).not.toContain("sess-iso-old");
  });

  it("excludes proof rows regardless of recency", async () => {
    const found = await repository.readLogsMoreRecentThanTimestamp(
      Date.now() - 10_000,
    );
    expect(found.map((l) => l.sessionId)).not.toContain("sess-proof");
  });

  it("accepts the cutoff as an epoch-ms number (monitor-activities convention)", async () => {
    const found = await repository.readLogsMoreRecentThanTimestamp(
      Date.now() - 10_000,
    );
    const ids = found.map((l) => l.sessionId);
    expect(ids).toContain("sess-numeric-recent");
    expect(ids).toContain("sess-iso-recent");
    expect(ids).not.toContain("sess-numeric-old");
    expect(ids).not.toContain("sess-iso-old");
  });

  it("excludes rows with unparseable timestamps (cannot be proven recent)", async () => {
    await repository.create(makeLog("sess-garbage", "f:1", "not-a-date", 1));
    const found = await repository.readLogsMoreRecentThanTimestamp(
      Date.now() - 10_000,
    );
    expect(found.map((l) => l.sessionId)).not.toContain("sess-garbage");
  });
});

describe("parseLogTimestampMs — numeric-first normalization", () => {
  it("parses numeric-ms strings as numbers", () => {
    expect(parseLogTimestampMs("1726000000000")).toBe(1726000000000);
  });

  it("parses ISO strings via Date", () => {
    const iso = "2026-09-18T10:00:00.000Z";
    expect(parseLogTimestampMs(iso)).toBe(Date.parse(iso));
  });

  it("returns NaN for undefined or garbage", () => {
    expect(parseLogTimestampMs(undefined)).toBeNaN();
    expect(parseLogTimestampMs("not-a-date")).toBeNaN();
  });
});

describe("readLogsNotProofs — deterministic latest-per-session pick (risk #5)", () => {
  let repository: LocalLogRepository;
  let knexInstance: Knex;

  beforeAll(async () => {
    await migrate();
    knexInstance = knex({ ...knexLocalInstance.default });
    repository = new LocalLogRepository(knexLocalInstance.default);
    await repository.migrate();
  });

  afterAll(async () => {
    await knexInstance.destroy();
    await repository.destroy();
  });

  it("returns exactly ONE row per session — the latest by timestamp", async () => {
    const sessionId = "latest-sess";
    await repository.create(makeLog(sessionId, `${sessionId}:1`, "1000", 1));
    await repository.create(makeLog(sessionId, `${sessionId}:3`, "3000", 3));
    await repository.create(makeLog(sessionId, `${sessionId}:2`, "2000", 2));

    const rows = await repository.readLogsNotProofs();
    const forSession = rows.filter((l) => l.sessionId === sessionId);

    expect(forSession).toHaveLength(1);
    expect(forSession[0].key).toBe(`${sessionId}:3`);
    // The old GROUP BY idiom never returned sequenceNumber at all.
    expect(forSession[0].sequenceNumber).toBe(3);
  });

  it("breaks same-millisecond ties by the highest sequenceNumber", async () => {
    const sessionId = "tie-sess";
    // Two rows written in the SAME millisecond.
    await repository.create(makeLog(sessionId, `${sessionId}:1`, "5000", 1));
    await repository.create(makeLog(sessionId, `${sessionId}:2`, "5000", 2));

    const rows = await repository.readLogsNotProofs();
    const forSession = rows.filter((l) => l.sessionId === sessionId);

    expect(forSession).toHaveLength(1);
    // Documented tiebreak: latest timestamp, then highest sequenceNumber
    // (protocol progression), then greatest key (total-order fallback).
    expect(forSession[0].sequenceNumber).toBe(2);
    expect(forSession[0].key).toBe(`${sessionId}:2`);
  });

  it("returns rows for ALL sessions independently", async () => {
    await repository.create(makeLog("multi-a", "multi-a:9", "9000", 9));
    await repository.create(makeLog("multi-b", "multi-b:4", "4000", 4));

    const rows = await repository.readLogsNotProofs();
    expect(rows.filter((l) => l.sessionId === "multi-a")).toHaveLength(1);
    expect(rows.filter((l) => l.sessionId === "multi-b")).toHaveLength(1);
    expect(rows.find((l) => l.sessionId === "multi-a")!.sequenceNumber).toBe(9);
    expect(rows.find((l) => l.sessionId === "multi-b")!.sequenceNumber).toBe(4);
  });

  it("excludes proof rows from the latest-pick", async () => {
    const sessionId = "proof-filter-sess";
    await repository.create(makeLog(sessionId, `${sessionId}:1`, "1000", 1));
    await repository.create(
      makeLog(sessionId, `${sessionId}-proof`, "9000", 1, "proof"),
    );

    const rows = await repository.readLogsNotProofs();
    const forSession = rows.filter((l) => l.sessionId === sessionId);
    expect(forSession).toHaveLength(1);
    expect(forSession[0].key).toBe(`${sessionId}:1`);
  });

  it("repeated calls are deterministic (same result order and content)", async () => {
    const first = await repository.readLogsNotProofs();
    const second = await repository.readLogsNotProofs();
    expect(second).toEqual(first);
  });
});
