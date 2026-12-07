/**
 * @fileoverview Knex-based Local Log Repository Implementation
 *
 * This module provides a Knex.js-based implementation of the local log repository
 * interface for SATP gateway persistence. Handles SQLite database operations for
 * storing, retrieving, and managing local SATP protocol logs with support for
 * crash recovery, session management, and chronological queries.
 *
 * @see {@link https://knexjs.org/guide/} Knex.js Documentation
 * @author Hyperledger Cacti Contributors
 * @since 0.0.3-beta
 */

import {
  NON_SNAPSHOT_LOG_TYPE_PREFIXES,
  type LocalLog,
} from "../../core/types";
import type { ILocalLogRepository } from "./interfaces/repository";
import knex, { type Knex } from "knex";
import { knexLocalInstance } from "../knexfile";
import { createMigrationSource } from "../knex-migration-source";

/** Maximum number of retry attempts for database operations */
const MAX_RETRIES = 3;
/** Base delay in milliseconds for exponential backoff */
const BASE_DELAY_MS = 200;
/** Maximum delay in milliseconds for exponential backoff */
const MAX_DELAY_MS = 3000;

/**
 * Normalizes a log-row timestamp to epoch milliseconds.
 *
 * The logs table stores timestamps as STRINGS in two shapes:
 *  - numeric-ms strings (`Date.now().toString()`) — the production writer
 *    convention (GatewayPersistence, buildTerminalStateLogEntry, every
 *    Temporal-path writer); and
 *  - legacy ISO-8601 strings (`new Date().toISOString()`, documented in the
 *    migration and used by older/foreign writers).
 *
 * Parsing is numeric-first: an ISO string is never a finite `Number`, so it
 * falls through to `Date` parsing. This is the SAME convention
 * `CrashManager#checkCrash` uses for staleness. Returns `NaN` for undefined
 * or unparseable values — callers must treat those as "not comparable".
 */
export function parseLogTimestampMs(timestamp: string | undefined): number {
  if (!timestamp) {
    return Number.NaN;
  }
  const numeric = Number(timestamp);
  if (Number.isFinite(numeric)) {
    return numeric;
  }
  return new Date(timestamp).getTime();
}

/**
 * Knex.js-based implementation of local SATP gateway log repository.
 *
 * Provides SQLite-backed persistence for local SATP protocol logs, supporting
 * session-based queries, timestamp filtering, sequence-based retrieval, and
 * crash recovery operations. Integrates with Knex migration system for
 * database schema management and version control.
 *
 * Key features:
 * - Session-scoped log management
 * - Timestamp-based chronological queries
 * - Sequence number-based crash recovery
 * - Proof evidence filtering
 * - Database lifecycle management
 *
 * @implements {ILocalLogRepository}
 * @since 0.0.3-beta
 * @example
 * ```typescript
 * const repository = new KnexLocalLogRepository({
 *   client: 'sqlite3',
 *   connection: { filename: './gateway.db' },
 *   useNullAsDefault: true
 * });
 *
 * // Create log entry
 * await repository.create({
 *   sessionId: 'session-123',
 *   type: 'state-change',
 *   key: 'log-456',
 *   operation: 'lock-asset',
 *   timestamp: new Date().toISOString(),
 *   data: JSON.stringify(logData),
 *   sequenceNumber: 1
 * });
 *
 * // Retrieve latest log for session
 * const latestLog = await repository.readLastestLog('session-123');
 * ```
 */
export class KnexLocalLogRepository implements ILocalLogRepository {
  /** Knex database connection instance */
  readonly database: Knex;
  /** Repository initialization status flag */
  private created = false;

  /**
   * Initialize the local log repository with database configuration.
   *
   * Creates a Knex database connection with migration support and configures
   * the repository for local SATP log operations. Uses environment-specific
   * configuration with fallback to development settings.
   *
   * @param config - Optional Knex configuration (uses default if undefined)
   * @since 0.0.3-beta
   */
  public constructor(config: Knex.Config | undefined) {
    const envName = process.env.ENVIRONMENT || "default";
    const configFile =
      knexLocalInstance[envName] ?? knexLocalInstance["default"];

    config = config || configFile;

    const migrationSource = createMigrationSource();

    config = {
      ...config,
      migrations: {
        migrationSource: migrationSource,
      },
    } as Knex.Config;
    this.database = knex(config);
  }

  /**
   * Check if repository has been properly initialized.
   *
   * @returns Repository initialization status
   * @since 0.0.3-beta
   */
  public getCreated(): boolean {
    return this.created;
  }

  /**
   * Get Knex query builder for the logs table.
   *
   * @returns Query builder configured for logs table
   * @private
   * @since 0.0.3-beta
   */
  getLogsTable(): Knex.QueryBuilder {
    return this.database("logs");
  }

  /**
   * Retrieve local log entry by unique key identifier.
   *
   * @param logKey - Unique log entry identifier
   * @returns Promise resolving to log entry or undefined
   * @since 0.0.3-beta
   */
  readById(logKey: string): Promise<LocalLog> {
    return this.getLogsTable().where({ key: logKey }).first();
  }

  /**
   * Retrieve the most recent log entry for a specific session.
   *
   * @param sessionID - SATP session identifier
   * @returns Promise resolving to latest log entry for session
   * @since 0.0.3-beta
   */
  readLastestLog(sessionID: string): Promise<LocalLog> {
    return this.snapshotRows()
      .where({ sessionId: sessionID })
      .orderBy([
        { column: "timestamp", order: "desc" },
        { column: "sequenceNumber", order: "desc" },
        { column: "key", order: "desc" },
      ])
      .first();
  }

  /**
   * Rows whose `data` is a SessionData snapshot. Counterparty entries,
   * recovery hashes and the rollback log live in the same table but must
   * never be read as this gateway's own session state.
   */
  private snapshotRows(): Knex.QueryBuilder {
    let query = this.getLogsTable();
    for (const prefix of NON_SNAPSHOT_LOG_TYPE_PREFIXES) {
      query = query.whereNot("type", "like", `${prefix}%`);
    }
    return query;
  }

  /**
   * Read all logs created after the specified timestamp, excluding proofs.
   *
   * @param timestamp - Cutoff in epoch milliseconds (number) or as a
   *   numeric-ms/ISO string; normalized through `parseLogTimestampMs`.
   * @returns Promise resolving to matching log entries
   *
   * Semantics (adversarial-review risk #6): the cutoff is compared against
   * each row's timestamp normalized to epoch ms, so numeric-ms rows (the
   * production writer convention) AND legacy ISO-8601 rows are both handled
   * per the same rule. Previously the raw string comparison
   * `timestamp > <ISO cutoff>` was ALWAYS false for numeric-ms rows ("1797…"
   * sorts before "2026-…"), which made every session look stale to the
   * heartbeat monitor. Rows with unparseable timestamps are EXCLUDED (they
   * cannot be proven recent). The recency filter runs in JS over the
   * non-proof rows: the heartbeat monitor already full-scans the table via
   * `readLogsNotProofs()` in the same tick, and a JS normalization handles
   * both encodings portably (no SQLite/Postgres-specific SQL).
   */
  async readLogsMoreRecentThanTimestamp(
    timestamp: number | string,
  ): Promise<LocalLog[]> {
    const cutoffMs =
      typeof timestamp === "number"
        ? timestamp
        : parseLogTimestampMs(timestamp);
    const rows: LocalLog[] = await this.snapshotRows().whereNot(
      "type",
      "like",
      "%proof%",
    );
    return rows.filter((row) => {
      const tsMs = parseLogTimestampMs(row.timestamp);
      return (
        Number.isFinite(tsMs) && Number.isFinite(cutoffMs) && tsMs > cutoffMs
      );
    });
  }

  /**
   * Create a new local log entry in the database.
   *
   * Uses retry logic with exponential backoff to handle SQLITE_BUSY errors
   * that can occur during concurrent database access.
   *
   * @param log - Local log entry to persist
   * @returns Promise resolving to the created log entry
   * @since 0.0.3-beta
   */
  async create(log: LocalLog): Promise<LocalLog> {
    await this.executeWithRetry(() => this.getLogsTable().insert(log));
    return log;
  }

  /**
   * Insert a local log entry, or overwrite the existing row when an entry
   * with the same key already exists.
   *
   * Uses `INSERT ... ON CONFLICT(key) DO UPDATE` so repeated invocations are
   * idempotent — required for Temporal activity retries and RECOVER-UPDATE
   * replays, since the logs table PRIMARY KEY is `key` (a plain INSERT would
   * fail with a constraint violation on replay).
   *
   * Uses retry logic with exponential backoff to handle SQLITE_BUSY errors
   * that can occur during concurrent database access.
   *
   * @param log - Local log entry to persist
   * @since 0.0.3-beta
   */
  async upsert(log: LocalLog): Promise<void> {
    await this.executeWithRetry(() =>
      this.getLogsTable().insert(log).onConflict("key").merge(),
    );
  }

  /**
   * Execute a database operation with retry logic and exponential backoff.
   *
   * Handles SQLITE_BUSY errors by retrying the operation with increasing delays.
   * Uses randomization to prevent thundering herd problems.
   *
   * @param operation - Database operation to execute
   * @returns Promise resolving to operation result
   * @private
   * @since 0.0.3-beta
   */
  private async executeWithRetry<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await operation();
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        const isSqliteBusy =
          errorMessage.includes("SQLITE_BUSY") ||
          errorMessage.includes("database is locked");

        if (!isSqliteBusy || attempt === MAX_RETRIES) {
          throw error;
        }

        lastError = error instanceof Error ? error : new Error(String(error));

        // Exponential backoff with jitter
        const delay = Math.min(
          BASE_DELAY_MS * Math.pow(2, attempt - 1) + Math.random() * 100,
          MAX_DELAY_MS,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    throw lastError;
  }

  /**
   * Delete all log entries associated with a specific session.
   *
   * @param sessionID - SATP session identifier
   * @returns Database deletion promise
   * @since 0.0.3-beta
   * @todo Fix return type annotation
   */
  deleteBySessionId(sessionID: string): any {
    return this.getLogsTable().where({ sessionId: sessionID }).del();
  }

  /**
   * Read all logs excluding proof-type entries, grouped by session.
   *
   * Returns exactly the LATEST non-proof log per session. The pick is a
   * deterministic, standard-SQL `ROW_NUMBER()` window (adversarial-review
   * risk #5) instead of the previous SQLite-only
   * `GROUP BY sessionID` + bare-columns-with-`MAX(timestamp)` idiom, whose
   * bare-column values were unspecified per the standard (and which never
   * returned `sequenceNumber` at all).
   *
   * Ordering (documented tiebreak): latest `timestamp` wins; same-millisecond
   * ties are broken by the highest `sequenceNumber` (protocol progression);
   * a full tie (same ms AND same sequence number, e.g. a terminal-state row
   * vs a protocol exec row written in the same millisecond) falls to the
   * lexicographically greatest `key` so the result is a TOTAL order — one
   * row per session, deterministically, on every driver. Window functions
   * are standard SQL:2003 (SQLite ≥ 3.25 and Postgres both support them), so
   * Postgres correctness is a config swap, not a rewrite.
   *
   * Column casing note: the explicit select list mirrors the schema's
   * `sessionId`/`sequenceNumber` casing, which is what the node-sqlite3
   * driver already returned and what every consumer (`CrashManager#recoverSessions`,
   * monitor activities) keys on — unchanged.
   *
   * @returns Promise resolving to array of non-proof log entries
   * @since 0.0.3-beta
   */
  async readLogsNotProofs(): Promise<LocalLog[]> {
    const columns = [
      "sessionId",
      "type",
      "key",
      "operation",
      "timestamp",
      "data",
      "sequenceNumber",
    ] as const;
    const ranked = this.snapshotRows()
      .select([
        ...columns,
        this.database.raw(
          "ROW_NUMBER() OVER (PARTITION BY sessionId ORDER BY timestamp DESC, sequenceNumber DESC, key DESC) AS row_number_latest",
        ),
      ])
      .whereNot({ type: "proof" })
      .as("ranked_logs");
    return this.database
      .select(columns)
      .from(ranked)
      .where("row_number_latest", "=", 1);
  }

  /**
   * Fetch logs from a specific sequence number onwards for crash recovery.
   *
   * Retrieves all log entries for a session starting from the specified
   * sequence number (exclusive). Used for crash recovery to replay operations
   * from a known checkpoint.
   *
   * @param sessionId - SATP session identifier
   * @param sequenceNumber - Starting sequence number (exclusive)
   * @returns Promise resolving to array of log entries after sequence number
   * @since 0.0.3-beta
   */
  fetchLogsFromSequence(
    sessionId: string,
    sequenceNumber: number,
  ): Promise<LocalLog[]> {
    return this.getLogsTable()
      .where("sessionId", sessionId)
      .andWhere("sequenceNumber", ">", sequenceNumber);
  }

  /**
   * Run pending database migrations to bring the schema up to date.
   *
   * @returns Promise resolving when all pending migrations have been applied
   * @since 0.0.3-beta
   */
  async migrate(): Promise<void> {
    await this.database.migrate.latest();
  }

  /**
   * Reset the database to initial state by rolling back and reapplying migrations.
   *
   * This operation is destructive and will delete all existing data.
   * Primarily used for testing and development environments.
   *
   * @returns Promise resolving when reset completes
   * @since 0.0.3-beta
   */
  async reset() {
    await this.database.migrate.rollback();
    await this.database.migrate.latest();
  }

  /**
   * Clean up database connections and resources.
   *
   * Properly closes the database connection and releases associated resources.
   * Should be called when the repository is no longer needed.
   *
   * @returns Promise resolving when cleanup completes
   * @since 0.0.3-beta
   */
  async destroy() {
    await this.database.destroy();
  }
}
