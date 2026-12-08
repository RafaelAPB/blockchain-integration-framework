/*
 * The operation log of a run (operation-log.ts, the `operationLog` option
 * of AresMigrationRun): one line for everything the run does, in the order
 * it does it.
 *
 * A line is a plain JSON value, numbered from 1, and carries the name of
 * its run. Every event the run emits is a line of its event's kind. Every
 * call to a ledger port is a line of the escrow, of a reader or of the
 * anchor, with the member it is in the name of, its duration and how it
 * ended: answered, refused, expired or failed. A ledger that reports the
 * receipts of its transactions has a line for each, as it reports it.
 */

import {
  AresMigrationRun,
  AresOperation,
  AresRunEvent,
  ESCROW_VIOLATIONS,
  EscrowReceipt,
  ILedgerReader,
  ITargetLedger,
  InMemoryTargetLedger,
  LedgerCallOperation,
  RunEventOperation,
  SignedView,
  countOperationsByKind,
  escrowReceiptsByEntryPoint,
  formatEscrowGas,
  inMemoryOperationLog,
} from "../../../main/typescript/index";
import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

const RUN = "unit/run-1";
const MEMBERS = ["M1", "M2"] as const;

/** A crash-only committee of two, whose source holds the two keys of the scope. */
function committee(): CommitteeFixture {
  const fixture = makeCommittee({
    memberIds: MEMBERS,
    quorumSize: 2,
  });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  return fixture;
}

function config(): ReturnType<typeof makeConfig> {
  return makeConfig({
    memberIds: MEMBERS,
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 0,
  });
}

type RunOptions = Partial<
  Omit<ConstructorParameters<typeof AresMigrationRun>[0], "config">
>;

/** A run of the committee over its source, with the options of the test. */
function runOf(fixture: CommitteeFixture, options: RunOptions = {}) {
  return new AresMigrationRun({
    config: config(),
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    ...options,
  });
}

const CALL_KINDS = ["escrow-call", "reader-call", "anchor-call"] as const;

function isCall(operation: AresOperation): operation is LedgerCallOperation {
  return (CALL_KINDS as readonly string[]).includes(operation.kind);
}

function isReceipt(
  operation: AresOperation,
): operation is AresOperation & { readonly kind: "escrow-receipt" } {
  return operation.kind === "escrow-receipt";
}

function isEvent(operation: AresOperation): operation is RunEventOperation {
  return !isCall(operation) && !isReceipt(operation);
}

/** An escrow that reports its transactions as a ledger reading receipts does. */
function reportingEscrow(
  base: InMemoryTargetLedger,
  options: { readonly reportAt: "once" | "commit" },
): ITargetLedger {
  const listeners: ((receipt: EscrowReceipt) => void)[] = [];
  const held: EscrowReceipt[] = [];
  let count = 0;
  return new Proxy(base, {
    get(owner, property) {
      if (property === "onReceipt") {
        return (listener: (receipt: EscrowReceipt) => void) => {
          listeners.push(listener);
        };
      }
      const value: unknown = Reflect.get(owner, property, owner);
      if (typeof value !== "function") {
        return value;
      }
      const entryPoints = ["prepare", "stage", "approve", "commit"];
      if (typeof property !== "string" || !entryPoints.includes(property)) {
        return (value as (...args: unknown[]) => unknown).bind(owner);
      }
      return async (...args: unknown[]) => {
        const result = await (
          value as (...callArgs: unknown[]) => unknown
        ).apply(owner, args);
        count += 1;
        const receipt: EscrowReceipt = {
          entryPoint: property as EscrowReceipt["entryPoint"],
          transactionHash: `tx-${count}`,
          status: "mined",
          gasUsed: 1_000 + count,
        };
        const report = (reported: EscrowReceipt): void => {
          for (const listener of listeners) {
            listener(reported);
          }
        };
        // A ledger that settles at once reports as it sends; one that
        // pipelines reports what it sent once the commit awaits it, and
        // the commit after them.
        if (property === "commit") {
          for (const delayed of held.splice(0)) {
            report(delayed);
          }
        }
        if (options.reportAt === "commit" && property !== "commit") {
          held.push(receipt);
        } else {
          report(receipt);
        }
        return result;
      };
    },
  }) as unknown as ITargetLedger;
}

describe("The operation log of a run", () => {
  test("a committed run is numbered from 1, each line a JSON value under its run's name, opened by the agreement and closed by the migration", async () => {
    const { log, operations } = inMemoryOperationLog(RUN);
    const outcome = await runOf(committee(), { operationLog: log }).execute();
    expect(outcome.status).toBe("committed");

    expect(operations.length).toBeGreaterThan(10);
    expect(operations.map((operation) => operation.seq)).toEqual(
      operations.map((_, index) => index + 1),
    );
    // Each line is what JSON makes of it: no bytes, no bigint, nothing a
    // line of a file could not carry.
    for (const operation of operations) {
      expect(JSON.parse(JSON.stringify(operation))).toEqual(operation);
      expect(operation.run).toBe(RUN);
      expect(operation.timestamp).toBeGreaterThan(0);
      expect(operation.kind).toEqual(expect.any(String));
    }
    expect(operations[0]).toMatchObject({
      seq: 1,
      run: RUN,
      kind: "phase-started",
      phase: "agreement",
    });
    // The last event closes the migration; the run then reads the ledgers
    // once more to assemble its evidence, which are the last lines.
    expect(operations.at(-2)).toMatchObject({
      kind: "escrow-call",
      method: "finalState",
      evidence: true,
    });
    expect(operations.at(-1)).toMatchObject({
      seq: operations.length,
      kind: "anchor-call",
      method: "committedStateRootsAt",
      evidence: true,
    });
    // The phases bracket one another, in the order of the protocol.
    const phases = operations
      .filter(isEvent)
      .filter((operation) => operation.kind.startsWith("phase-"))
      .map((operation) => [operation.kind, operation.phase]);
    expect(phases[0]).toEqual(["phase-started", "agreement"]);
    expect(new Set(phases.map(([kind]) => kind))).toEqual(
      new Set(["phase-started", "phase-finished"]),
    );
    for (let index = 1; index < phases.length; index += 2) {
      const opened = phases[index - 1];
      const closed = phases[index];
      expect(opened?.[0]).toBe("phase-started");
      expect(closed?.[0]).toBe("phase-finished");
      expect(closed?.[1]).toBe(opened?.[1]);
    }
  });

  test("every event of the run is a line of its kind, logged as the observer receives the event", async () => {
    const { log, operations } = inMemoryOperationLog(RUN);
    const events: AresRunEvent[] = [];
    // How many lines the log held when the observer received each event.
    const linesWhenReceived: number[] = [];
    const outcome = await runOf(committee(), {
      operationLog: log,
      observer: (event) => {
        events.push(event);
        linesWhenReceived.push(operations.length);
      },
    }).execute();
    expect(outcome.status).toBe("committed");

    const eventLines = operations.filter(isEvent);
    expect(eventLines.map((operation) => operation.kind)).toEqual(
      events.map((event) => event.type),
    );
    // The line of an event follows the lines logged before it.
    eventLines.forEach((line, index) => {
      expect(line.seq).toBe((linesWhenReceived[index] ?? -1) + 1);
    });
    // An artifact is told by what identifies it, never carried whole.
    const checkpoints = eventLines
      .filter(isEvent)
      .filter((operation) => operation.kind === "checkpoint-recorded");
    expect(checkpoints.length).toBeGreaterThan(0);
    for (const checkpoint of checkpoints) {
      expect(checkpoint.recordedBy).toBe("M1");
      expect(checkpoint.layerDigest).toMatch(/^(0x)?[0-9a-f]{64}$/);
      expect(checkpoint).not.toHaveProperty("checkpoint");
      expect(checkpoint).not.toHaveProperty("signature");
    }
    expect(eventLines.at(-1)).toMatchObject({
      kind: "phase-finished",
      phase: "migration",
    });
    expect(eventLines.some((line) => line.kind === "aborted")).toBe(false);
  });

  test("every call of a ledger port is a line: the escrow's by entry point, prepare and approve in the name of a member; each reader's in the name of its member; the anchor's, the decommission of the source included", async () => {
    const { log, operations } = inMemoryOperationLog(RUN);
    const outcome = await runOf(committee(), { operationLog: log }).execute();
    expect(outcome.status).toBe("committed");

    const calls = operations.filter(isCall);
    const escrow = calls.filter((call) => call.kind === "escrow-call");
    const methods = new Set(escrow.map((call) => call.method));
    for (const method of ["prepare", "stage", "approve", "commit"]) {
      expect(methods.has(method)).toBe(true);
    }
    // One stage per key of the scope, of no member in particular.
    const stages = escrow.filter((call) => call.method === "stage");
    expect(stages).toHaveLength(2);
    expect(stages.every((call) => call.member === null)).toBe(true);
    // Every member prepares and approves, in its own name.
    for (const method of ["prepare", "approve"]) {
      const named = escrow.filter((call) => call.method === method);
      expect(new Set(named.map((call) => call.member))).toEqual(
        new Set(MEMBERS),
      );
    }
    // Each member's reader read once, in its name.
    const reads = calls.filter((call) => call.kind === "reader-call");
    expect(reads.map((call) => call.member).sort()).toEqual([...MEMBERS]);
    expect(reads.every((call) => call.method === "extractView")).toBe(true);
    // The anchor was asked for its committed roots, and closed the source.
    const anchor = calls.filter((call) => call.kind === "anchor-call");
    expect(
      anchor.filter((call) => call.method === "decommission"),
    ).toHaveLength(1);
    expect(anchor.filter((call) => call.evidence !== true)).toHaveLength(2);
    // An honest run: every port answered, in measurable time or none.
    for (const call of calls) {
      expect(call.outcome).toBe("answered");
      expect(call.durationMs).toBeGreaterThanOrEqual(0);
      expect(call).not.toHaveProperty("refusal");
      expect(call).not.toHaveProperty("failure");
    }
    // An escrow in memory sends no transaction: the log holds no receipt.
    expect(operations.filter(isReceipt)).toEqual([]);
  });

  test("the two reads that assemble the evidence at the end of the run are logged, and told apart from the calls of the protocol", async () => {
    const { log, operations } = inMemoryOperationLog(RUN);
    const outcome = await runOf(committee(), { operationLog: log }).execute();
    expect(outcome.status).toBe("committed");

    const evidenceReads = operations
      .filter(isCall)
      .filter((call) => call.evidence === true);
    expect(evidenceReads.map((call) => call.method)).toEqual([
      "finalState",
      "committedStateRootsAt",
    ]);
    expect(evidenceReads.map((call) => call.kind)).toEqual([
      "escrow-call",
      "anchor-call",
    ]);
    // Nothing of the protocol runs after them: they are the last calls.
    const lastCall = operations.filter(isCall).at(-1);
    expect(lastCall).toBe(evidenceReads[1]);
  });

  test("a call the escrow refuses is logged as refused with the violation it named, and the abort is the last line", async () => {
    const { log, operations } = inMemoryOperationLog(RUN);
    const outcome = await runOf(committee(), {
      operationLog: log,
      // The writer stages another value under the second key: the proof of
      // the leaf no longer verifies.
      writer: (transaction) =>
        transaction.key === "k2"
          ? { ...transaction, value: "tampered" }
          : transaction,
    }).execute();
    expect(outcome.status).toBe("aborted");

    const refused = operations
      .filter(isCall)
      .filter((call) => call.outcome === "refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      kind: "escrow-call",
      method: "stage",
      member: null,
      outcome: "refused",
    });
    expect(ESCROW_VIOLATIONS).toContain(refused[0]?.refusal);
    expect(refused[0]).not.toHaveProperty("failure");
    // The failure reached the abort, which closes the log.
    expect(operations.at(-1)).toMatchObject({
      kind: "aborted",
      seq: operations.length,
    });
  });

  test("a port that does not answer within its budget is logged as expired, with what the budget reported", async () => {
    const fixture = committee();
    const silent: ILedgerReader = {
      readerId: "M2",
      sourceLedgerId: "mock-source",
      extractView: () => new Promise<SignedView>(() => undefined),
    };
    const { log, operations } = inMemoryOperationLog(RUN);
    const outcome = await runOf(fixture, {
      operationLog: log,
      members: [
        fixture.members[0] as (typeof fixture.members)[number],
        { ...fixture.members[1], reader: silent },
      ],
      budgets: { portCallMs: 40, roundMs: 10_000 },
    }).execute();
    // Changed on 2026-12-05: before, a reader that did not answer ended the
    // run with an abort on the extraction budget, and the log closed on
    // "aborted"; now the call costs its budget and no more, the member is
    // recorded absent, and the run commits without its view.
    expect(outcome.status).toBe("committed");

    const expired = operations
      .filter(isCall)
      .filter((call) => call.outcome === "expired");
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({
      kind: "reader-call",
      method: "extractView",
      member: "M2",
      outcome: "expired",
      failure:
        "the reader M2 of mock-source did not answer extractView within 40 ms (budget portCallMs)",
    });
    expect(expired[0]?.durationMs).toBeGreaterThanOrEqual(30);
    expect(expired[0]).not.toHaveProperty("refusal");
    // The member is recorded absent, with the budget its call was given; the
    // run goes on to its commit, and the log to its last call.
    expect(
      operations.filter((operation) => operation.kind === "member-absent"),
    ).toMatchObject([
      {
        kind: "member-absent",
        seq: expect.any(Number),
        round: "extraction",
        memberId: "M2",
        budgetMs: 40,
      },
    ]);
    expect(operations.at(-1)).toMatchObject({ kind: "anchor-call" });
  });

  test("a port that fails otherwise is logged as failed with its message, and the run aborts on it", async () => {
    const fixture = committee();
    const broken: ILedgerReader = {
      readerId: "M2",
      sourceLedgerId: "mock-source",
      extractView: () => Promise.reject(new Error("the node is down")),
    };
    const { log, operations } = inMemoryOperationLog(RUN);
    // A crashing reader is a crash fault: the run fails closed, with
    // evidence, instead of letting the port's exception escape.
    const outcome = await runOf(fixture, {
      operationLog: log,
      members: [
        fixture.members[0] as (typeof fixture.members)[number],
        { ...fixture.members[1], reader: broken },
      ],
    }).execute();
    if (outcome.status !== "aborted") {
      throw new Error("expected the run to abort on its crashing reader");
    }
    expect(outcome.reason).toBe("extraction-failed");

    const failed = operations
      .filter(isCall)
      .filter((call) => call.outcome === "failed");
    expect(failed).toEqual([
      expect.objectContaining({
        kind: "reader-call",
        method: "extractView",
        member: "M2",
        outcome: "failed",
        failure: "the node is down",
      }),
    ]);
    expect(operations.at(-1)).toMatchObject({
      kind: "aborted",
      reason: "extraction-failed",
      members: ["M2"],
    });
  });

  test("a ledger that reports its transactions has a line per receipt: a ledger that settles at once reports from inside the call", async () => {
    const fixture = committee();
    const { log, operations } = inMemoryOperationLog(RUN);
    const outcome = await runOf(fixture, {
      operationLog: log,
      targetLedger: reportingEscrow(fixture.target, { reportAt: "once" }),
    }).execute();
    expect(outcome.status).toBe("committed");

    const receipts = operations.filter(isReceipt);
    const escrow = operations
      .filter(isCall)
      .filter((call) => call.kind === "escrow-call");
    // Two prepares, two stages, two approvals and the commit.
    expect(receipts.map((receipt) => receipt.entryPoint)).toEqual([
      "prepare",
      "prepare",
      "stage",
      "stage",
      "approve",
      "approve",
      "commit",
    ]);
    expect(receipts.every((receipt) => receipt.status === "mined")).toBe(true);
    expect(receipts.map((receipt) => receipt.gasUsed)).toEqual(
      receipts.map((_, index) => 1_001 + index),
    );
    // The receipt is reported before the call returns: its line comes
    // first, and the line of the call follows it.
    receipts.forEach((receipt) => {
      expect(operations[receipt.seq]).toMatchObject({
        kind: "escrow-call",
        method: receipt.entryPoint,
        outcome: "answered",
      });
    });
    // Every transaction the escrow took is both a call and a receipt.
    const transactions = escrow.filter((call) =>
      ["prepare", "stage", "approve", "commit"].includes(call.method),
    );
    expect(transactions).toHaveLength(receipts.length);
  });

  test("a ledger that sends without waiting reports each receipt when it reads it: the lines of the receipts come after the calls, in the order of the sends", async () => {
    const fixture = committee();
    const { log, operations } = inMemoryOperationLog(RUN);
    const outcome = await runOf(fixture, {
      operationLog: log,
      targetLedger: reportingEscrow(fixture.target, { reportAt: "commit" }),
    }).execute();
    expect(outcome.status).toBe("committed");

    const receipts = operations.filter(isReceipt);
    expect(receipts.map((receipt) => receipt.entryPoint)).toEqual([
      "prepare",
      "prepare",
      "stage",
      "stage",
      "approve",
      "approve",
      "commit",
    ]);
    const lastTransactionCall = operations
      .filter(isCall)
      .filter((call) => ["prepare", "stage", "approve"].includes(call.method))
      .at(-1);
    // Every call of a transaction was logged before the first receipt was.
    for (const receipt of receipts.slice(0, -1)) {
      expect(lastTransactionCall?.seq).toBeLessThan(receipt.seq);
    }
    // The commit awaits the receipts of what was sent before it, and is
    // itself reported last.
    const commitCall = operations
      .filter(isCall)
      .find((call) => call.method === "commit");
    for (const receipt of receipts) {
      expect(receipt.seq).toBeLessThan(commitCall?.seq ?? 0);
    }
    expect(receipts.at(-1)?.entryPoint).toBe("commit");
  });

  test("a receipt of a reverted transaction is logged as reverted: its gas is spent all the same", async () => {
    const fixture = committee();
    const listeners: ((receipt: EscrowReceipt) => void)[] = [];
    const base = fixture.target;
    const target: ITargetLedger = Object.create(base);
    target.onReceipt = (listener: (receipt: EscrowReceipt) => void) => {
      listeners.push(listener);
    };
    const { log, operations } = inMemoryOperationLog(RUN);
    // The run listens to the ledger from the moment it is built.
    runOf(fixture, { operationLog: log, targetLedger: target });
    expect(listeners).toHaveLength(1);
    // The ledger reports a reverted transaction on its own: the run logs
    // what the ledger hands over, whoever called the ledger.
    (listeners[0] as (receipt: EscrowReceipt) => void)({
      entryPoint: "stage",
      transactionHash: "0x" + "ab".repeat(32),
      status: "reverted",
      gasUsed: 21_000,
      receiptMs: 12,
    });
    expect(operations.filter(isReceipt)).toEqual([
      {
        seq: operations.length,
        timestamp: expect.any(Number),
        run: RUN,
        kind: "escrow-receipt",
        entryPoint: "stage",
        transactionHash: `0x${"ab".repeat(32)}`,
        status: "reverted",
        gasUsed: 21_000,
        receiptMs: 12,
      },
    ]);
  });
});

describe("The summaries of the operation log", () => {
  const BASE = { timestamp: 1, run: "unit/summary" };

  /** A receipt as a run logs it. */
  function receipt(
    entryPoint: EscrowReceipt["entryPoint"],
    gasUsed?: number,
    status: EscrowReceipt["status"] = "mined",
  ): AresOperation {
    return {
      ...BASE,
      seq: 0,
      kind: "escrow-receipt",
      entryPoint,
      transactionHash: `tx-${entryPoint}`,
      status,
      ...(gasUsed === undefined ? {} : { gasUsed }),
    };
  }

  test("the operations are counted by kind, and the counts add up to the operations", async () => {
    const { log, operations } = inMemoryOperationLog(RUN);
    await runOf(committee(), { operationLog: log }).execute();
    const counts = countOperationsByKind(operations);
    expect(Object.values(counts).reduce((sum, count) => sum + count, 0)).toBe(
      operations.length,
    );
    expect(counts["phase-started"]).toBe(6);
    expect(counts["reader-call"]).toBe(2);
    expect(counts["escrow-receipt"]).toBeUndefined();
  });

  test("the receipts of the escrow are gathered by entry point: the transactions, the reverted among them, and their gas", () => {
    const receipts = [
      receipt("prepare", 100),
      receipt("prepare", 300),
      receipt("stage", 10),
      receipt("stage", 20),
      receipt("stage", 30),
      receipt("commit", 1_000),
    ];
    expect(escrowReceiptsByEntryPoint(receipts)).toEqual({
      prepare: { mined: 2, reverted: 0, gasUsed: 400 },
      stage: { mined: 3, reverted: 0, gasUsed: 60 },
      commit: { mined: 1, reverted: 0, gasUsed: 1_000 },
    });
    expect(formatEscrowGas(receipts)).toBe(
      "prepare: 2 tx, 200 gas each; stage: 3 tx, 20 gas each; commit: 1 tx, 1,000 gas each; total 1,460 gas",
    );
  });

  test("a ledger that meters no gas stays unmetered receipt after receipt: none of its figures is a zero", () => {
    // Fabric: every entry point reports its transactions and no gas.
    const receipts = [
      receipt("prepare"),
      receipt("prepare"),
      receipt("stage"),
      receipt("stage"),
      receipt("approve"),
      receipt("commit"),
    ];
    expect(escrowReceiptsByEntryPoint(receipts)).toEqual({
      prepare: { mined: 2, reverted: 0, gasUsed: null },
      stage: { mined: 2, reverted: 0, gasUsed: null },
      approve: { mined: 1, reverted: 0, gasUsed: null },
      commit: { mined: 1, reverted: 0, gasUsed: null },
    });
    expect(formatEscrowGas(receipts)).toBe(
      "prepare: 2 tx, no gas metered; stage: 2 tx, no gas metered; approve: 1 tx, no gas metered; commit: 1 tx, no gas metered; total not metered",
    );
    // One entry point without gas among metered ones: no total either.
    expect(
      formatEscrowGas([
        receipt("prepare", 100),
        receipt("stage"),
        receipt("stage"),
      ]),
    ).toBe(
      "prepare: 1 tx, 100 gas each; stage: 2 tx, no gas metered; total not metered",
    );
  });

  test("a transaction that reverted counts as one, and its gas as spent", () => {
    const receipts = [
      receipt("stage", 10),
      receipt("stage", 50_000, "reverted"),
      receipt("commit", 1_000),
    ];
    expect(escrowReceiptsByEntryPoint(receipts)).toEqual({
      stage: { mined: 1, reverted: 1, gasUsed: 50_010 },
      commit: { mined: 1, reverted: 0, gasUsed: 1_000 },
    });
    expect(formatEscrowGas(receipts)).toBe(
      "stage: 2 tx (1 reverted), 25,005 gas each; commit: 1 tx, 1,000 gas each; total 51,010 gas",
    );
  });

  test("without a receipt the escrow cost nothing that a transcript can tell", () => {
    expect(formatEscrowGas([])).toBe("no transaction reached the escrow");
    expect(escrowReceiptsByEntryPoint([])).toEqual({});
  });
});
