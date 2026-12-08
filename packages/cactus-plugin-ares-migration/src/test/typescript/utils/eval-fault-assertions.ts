/*
 * What a run of an evaluation cell with a fault must show, and how what it
 * reports of the fault is read against what its run logged. The suites of
 * the fault cells assert through these, so that a run is held to the same
 * on the simulated pair (ares-eval-fault-cells.test.ts) and on a local EVM
 * node (ares-eval-fault-cells-node.test.ts): the outcome the catalogue
 * prescribes, the escrow as its outcome must leave it, the members the
 * verifier names and nobody else, a clean exit, the times read from the
 * arrival of the fault, and the costs of the run and of the members at
 * fault, each told from what the escrow was asked and what it answered.
 * The driver (eval-reporter.ts) asserts nothing.
 */

import { readFileSync } from "fs";

import { evalMemberIdsOf } from "../../../main/typescript/ledgers/eval-scenario";
import { DEFAULT_FAULT_WAIT_MS, resolveEvalFault } from "./eval-faults";
import {
  EvalCellFault,
  EvalCellResult,
  EvalEnvVariables,
  EvalRunResult,
  evalReportFileName,
} from "./eval-reporter";

/** The members at fault of a cell: the last ones of its committee, as the builder of the faults takes them. */
export function deviatorsOf(vars: EvalEnvVariables): readonly string[] {
  const fault = vars.fault as EvalCellFault;
  return evalMemberIdsOf(vars.committeeSize).slice(-fault.faultyMembers);
}

/** The correct members a forged view names: as many of the first of the committee, as the exit table takes them. */
export function framedOf(vars: EvalEnvVariables): readonly string[] {
  const fault = vars.fault as EvalCellFault;
  return evalMemberIdsOf(vars.committeeSize).slice(0, fault.faultyMembers);
}

/**
 * The transactions a member at fault sends to the escrow under a fault of
 * the catalogue, each in its own name: none. The members at fault are the
 * last of the committee, and the preparing and the approval rounds end at
 * their quorum, which the correct members alone complete before a round
 * reaches them: no member at fault is called on the escrow, whatever the
 * fault. Before 2026-12-05 the rounds called every member, and a member at
 * fault sent a prepare and an approval under most faults; a fault whose
 * member the evaluation wants to see called has to place it before the
 * quorum is complete.
 */
export function transactionsOfAFaultyMember(): 0 {
  return 0;
}

/** The one measured run of a cell of one run; an error when the cell has none. */
export function theRunOf(cell: EvalCellResult): EvalRunResult {
  const [run] = cell.runs;
  if (run === undefined) {
    throw new Error("the cell has no run");
  }
  return run;
}

/**
 * What a run must say of a fault it ended as prescribed: the fault and its
 * committee as the cell names them, the outcome as prescribed, the escrow
 * as its outcome must leave it, the members the verifier must name and
 * nobody else, a clean exit, and the costs of the run. The detection is
 * read unless the run commits under a delay, which leaves no mark. What
 * the members at fault sent is held to what the protocol has them do.
 */
export function expectTheFaultAsPrescribed(
  run: EvalRunResult,
  vars: EvalEnvVariables,
): void {
  const { fault } = run;
  const faultOfTheCell = vars.fault as EvalCellFault;
  const { variant } = resolveEvalFault(faultOfTheCell.id);
  if (fault === null) {
    throw new Error("the run of a cell with a fault says nothing of it");
  }
  expect(fault).toMatchObject({
    id: faultOfTheCell.id,
    faultyMembers: faultOfTheCell.faultyMembers,
    waitMs:
      faultOfTheCell.waitSeconds === undefined
        ? DEFAULT_FAULT_WAIT_MS
        : faultOfTheCell.waitSeconds * 1_000,
    outcome: run.status,
    asPrescribed: true,
    integrityPreserved: true,
    blame: variant.blame === "deviators" ? [...deviatorsOf(vars)].sort() : [],
    blameExact: true,
    cleanExit: true,
    txCount: run.costs.targetTxCount,
    gasTotal: run.costs.targetGasTotal,
  });
  if (variant.prescribed === "committed" || variant.prescribed === "aborted") {
    expect(run.status).toBe(variant.prescribed);
  }
  // A fault the run does without commits or aborts as its built fault prescribes for the scenario: `asPrescribed` says it did.
  // A silent prepare or approval that the round never reached was not
  // called: the fault arrived nowhere, and the times are null.
  if (variant.prescribed === "without-the-member") {
    expect(typeof fault.silentMemberCalled).toBe("boolean");
    if (fault.silentMemberCalled === false) {
      expect(fault.detectionMs).toBeNull();
      expect(fault.exitMs).toBeNull();
      return;
    }
  }
  // The delay leaves no mark when the run commits under it; every other
  // prescribed run shows the mark of its fault.
  const markSeen =
    run.status === "aborted" || variant.prescribed !== "by-the-wait";
  expect(fault.detectionMs !== null).toBe(markSeen);
  expect(fault.exitMs).not.toBe(null);
  // From the arrival of the fault to its end: no longer than the run, and
  // never before the run saw the fault.
  expect(fault.exitMs).toBeLessThanOrEqual(run.phaseLatencyMs.total);
  if (fault.detectionMs !== null) {
    expect(fault.detectionMs).toBeGreaterThanOrEqual(0);
    expect(fault.detectionMs).toBeLessThanOrEqual(fault.exitMs as number);
  }
  // What the members at fault sent, against what the protocol has them do.
  expect(fault.faultyMemberTxCount).toBe(
    transactionsOfAFaultyMember() * faultOfTheCell.faultyMembers,
  );
  if (run.costs.targetGasTotal === null) {
    // A ledger that meters no gas says so of the members at fault too.
    expect(fault.faultyMemberGasTotal).toBeNull();
  } else if ((fault.faultyMemberTxCount ?? 0) > 0) {
    expect(fault.faultyMemberGasTotal).toBeGreaterThan(0);
    expect(fault.faultyMemberGasTotal).toBeLessThan(fault.gasTotal as number);
  } else {
    expect(fault.faultyMemberGasTotal).toBe(0);
  }
}

/** A line of an operation log: a JSON value with what every line carries. */
export interface LoggedLine {
  readonly seq: number;
  readonly timestamp: number;
  readonly run: string;
  readonly kind: string;
  readonly [field: string]: unknown;
}

/** A call of the escrow or of a reader as its line logs it. */
export interface LoggedCall extends LoggedLine {
  readonly method: string;
  readonly member: string | null;
  readonly outcome: string;
}

/** A receipt of a transaction as its line logs it. */
export interface LoggedReceipt extends LoggedLine {
  readonly entryPoint: string;
  readonly gasUsed: number;
}

/** The lines of an operation log, in the order they reached the file. */
export function linesOf(file: string): LoggedLine[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LoggedLine);
}

/** The name of a measured run of a cell in its operation log. */
export function runNameOf(vars: EvalEnvVariables, index: number): string {
  return `${evalReportFileName(vars).replace(/\.json$/, "")}/run-${index}`;
}

/**
 * The lines of one run among those of the log of its cell: in the order
 * the run logged them, a receipt it was handed after its end included.
 */
export function linesOfRun(
  lines: readonly LoggedLine[],
  run: string,
): LoggedLine[] {
  return lines.filter((line) => line.run === run).sort((a, b) => a.seq - b.seq);
}

/** The calls of the escrow that it answered, in the order of the calls. */
export function answeredCallsOf(lines: readonly LoggedLine[]): LoggedCall[] {
  return lines.filter(
    (line): line is LoggedCall =>
      line.kind === "escrow-call" && line.outcome === "answered",
  );
}

/** The receipts of the transactions of a run, in the order the escrow handed them over. */
export function receiptsOf(lines: readonly LoggedLine[]): LoggedReceipt[] {
  return lines.filter(
    (line): line is LoggedReceipt =>
      line.kind === "escrow-receipt" && typeof line.gasUsed === "number",
  );
}

/**
 * Holds what a run reports of its costs, and of what the members at fault
 * spent, against the lines of its operation log. Every transaction of the
 * run is a receipt in its log, a reverted one and one that landed after the
 * run included; the gas of the run is the gas of those receipts. The
 * transactions sent in the name of the members at fault are the prepares
 * and the approvals the escrow answered in their name, and their gas is
 * the gas of the receipts of those calls: the receipts of an entry point
 * are those of its calls, in order.
 */
export function expectCostsReadOffTheLog(
  run: EvalRunResult,
  vars: EvalEnvVariables,
  lines: readonly LoggedLine[],
): void {
  const { fault } = run;
  if (fault === null) {
    throw new Error("the run of a cell with a fault says nothing of it");
  }
  // A run that aborted before any transaction, as one on a view without a
  // signature, sent none: it holds no receipt and no cost.
  const receipts = receiptsOf(lines);
  expect(run.costs.targetTxCount).toBe(receipts.length);
  expect(fault.txCount).toBe(receipts.length);
  if (run.costs.targetGasTotal === null) {
    expect(fault.faultyMemberGasTotal).toBeNull();
  } else {
    expect(run.costs.targetGasTotal).toBe(
      receipts.reduce((sum, receipt) => sum + receipt.gasUsed, 0),
    );
  }
  const deviators = new Set(deviatorsOf(vars));
  const calls = answeredCallsOf(lines).filter(
    (call) => call.method === "prepare" || call.method === "approve",
  );
  const own = calls.filter(
    (call) => call.member !== null && deviators.has(call.member),
  );
  expect(fault.faultyMemberTxCount).toBe(own.length);
  // The others: every prepare and approval the escrow answered was sent in
  // the name of a member of the committee.
  expect(
    calls.every((call) =>
      evalMemberIdsOf(vars.committeeSize).includes(call.member ?? ""),
    ),
  ).toBe(true);
  if (run.costs.targetGasTotal === null) {
    return;
  }
  let ownGas = 0;
  for (const entryPoint of ["prepare", "approve"]) {
    const ofEntryPoint = calls.filter((call) => call.method === entryPoint);
    const sent = receipts.filter(
      (receipt) => receipt.entryPoint === entryPoint,
    );
    expect(sent).toHaveLength(ofEntryPoint.length);
    ofEntryPoint.forEach((call, at) => {
      if (call.member !== null && deviators.has(call.member)) {
        ownGas += (sent[at] as LoggedReceipt).gasUsed;
      }
    });
  }
  expect(fault.faultyMemberGasTotal).toBe(ownGas);
}
