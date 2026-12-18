/*
 * A cell with a fault on a local EVM node (anvil) through the reporter: the
 * faults the evaluation measures on the node, run by runEvalCells as the
 * campaign runs a cell (LEDGER=node), with the scenario of every run built
 * by the default factory of the reporter, which starts a fresh anvil for it
 * and stops it once the scenario is no longer used.
 *
 * Seven members with two at fault (Q_e = 5), and one token of four holders
 * for the source. What is checked on the simulated pair
 * (ares-eval-fault-cells.test.ts) is checked here again, through the same
 * assertions (eval-fault-assertions.ts): the outcome the catalogue
 * prescribes, a clean exit, and the costs of the run and of the members at
 * fault, read against the lines of the operation log. The node adds what
 * only a real ledger shows.
 *
 *  - Every transaction is a cost, a refused one included: the transaction
 *    the writer stages outside the plan reverts, and the run pays its gas.
 *  - A transaction the writer delays lands after a run that gave it up. The
 *    reporter waits for it before it reads the costs, so the run pays for
 *    it; a reporter that did not wait would release the node before the
 *    transaction landed, and the log would hold no receipt after the abort.
 *    The guarded twin, which runs under the same fault and on a node of its
 *    own, waits for its own: its escrow hands over the receipt of the
 *    transaction before the twin releases its node.
 *  - The transactions sent in the name of the members at fault are told
 *    from the others, by the gas of their receipts on the node.
 *
 *  - A member whose approval never answers has already prepared. Its
 *    approval costs a wait but no transaction; its prepare receipt counts.
 *  - A cell that committed takes the baseline of the single operator, as a
 *    cell without a fault does.
 *
 * The suite needs anvil (Foundry) and the compiled contracts
 * (`yarn run build:contracts`); without either it is skipped. The reports
 * of its cells and the logs of their operations go into a temporary
 * directory of the suite's own, removed once the suite is over.
 */

import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { expectGuardrailRan } from "./utils/eval-assertions";
import {
  deviatorsOf,
  expectCostsReadOffTheLog,
  expectTheFaultAsPrescribed,
  linesOf,
  linesOfRun,
  receiptsOf,
  runNameOf,
  theRunOf,
} from "./utils/eval-fault-assertions";
import {
  EvalCellFault,
  EvalEnvVariables,
  EvalScenarioFactory,
  evalReportFileName,
  runEvalCells,
} from "./utils/eval-reporter";
import { agreementMembersUnder } from "./utils/eval-faults";
import { nodeScenarioFactory } from "./utils/eval-node-factory";
import { ESCROW_ARTIFACT_PATH, findAnvil } from "../utils/local-evm-node";

const localNodeScenarioFactory: EvalScenarioFactory = (variables) => {
  const agreementMembers = agreementMembersUnder(
    variables.committeeSize,
    variables.fault,
  );
  return nodeScenarioFactory(
    variables,
    agreementMembers === undefined
      ? undefined
      : { scenario: { agreementMembers } },
  );
};

const describeWithNode =
  findAnvil() !== null && existsSync(ESCROW_ARTIFACT_PATH)
    ? describe
    : describe.skip;

/** The committee of the suite: seven members and a quorum of five, two of them at fault. */
const COMMITTEE_SIZE = 7;
const QUORUM = 5;
const FAULTY = 2;

/** The source of the suite: one token of four holders, four entries for the plan. */
const HOLDERS = 4;

/** The base transaction of the node, in gas: any transaction costs more. */
const BASE_TRANSACTION_GAS = 21_000;

/** The wait, in seconds, the calls that never answer and the delay that outlives the run are given: a node answers in a few milliseconds. */
const SHORT_WAIT_SECONDS = 0.5;

/** A wait, in seconds, a run on the node stays far within, where the delay is shorter than the wait. */
const ROOMY_WAIT_SECONDS = 10;

/** How long the writer delays the transaction: under the roomy wait, and far over the short one. */
const DELAY_MS = 1_500;

/**
 * What a time read against a wait may fall short of it by: the run dates
 * its round with the clock of the wall and ends it with a timer, and this
 * suite reads the monotonic clock.
 */
const CLOCK_SLACK_MS = 50;

/** The variables of a cell with a fault on the node: the token for the source, the committee of the suite, the form of the fault given. */
function faultCell(
  ref: string,
  fault: Partial<EvalCellFault> = {},
): EvalEnvVariables {
  return {
    direction: "besu-to-fabric",
    ledger: "evm-evm",
    asset: "token",
    keys: 0,
    contracts: 1,
    holdersPerContract: HOLDERS,
    committeeSize: COMMITTEE_SIZE,
    quorumSize: QUORUM,
    runs: 1,
    warmups: 0,
    seed: 1,
    conflicts: 0,
    abortAt: undefined,
    fault: { id: ref, faultyMembers: FAULTY, ...fault },
  };
}

/** What one cell of the suite hands to a test: its result, its one measured run, and the lines of that run in the log of the cell. */
interface Measured {
  readonly cell: Awaited<ReturnType<typeof runEvalCells>>[number];
  readonly run: ReturnType<typeof theRunOf>;
  readonly lines: ReturnType<typeof linesOfRun>;
}

/** A scenario of a cell as the reporter built it, watched: what its escrow handed over, and when the reporter released it. */
interface WatchedScenario {
  /** The entry point of every receipt the escrow handed over, with the time it did, on the clock of `performance.now()`. */
  readonly receipts: { readonly entryPoint: string; readonly at: number }[];
  /** When the reporter released the scenario, once it has; null until then. */
  releasedAt: number | null;
}

/**
 * The factory of the reporter, building every scenario as it would and
 * watching it: the escrow hands its receipts to a listener of the suite as
 * well, and the release of the scenario is dated once it is over. A
 * scenario on the node is a fresh anvil, which the release stops: released,
 * its escrow hands over nothing more.
 */
function watching(): {
  readonly factory: EvalScenarioFactory;
  readonly scenarios: WatchedScenario[];
} {
  const scenarios: WatchedScenario[] = [];
  return {
    scenarios,
    factory: async (variables) => {
      const scenario = await localNodeScenarioFactory(variables);
      const watched: WatchedScenario = { receipts: [], releasedAt: null };
      scenarios.push(watched);
      const escrow = scenario.target.target;
      if (escrow.onReceipt !== undefined) {
        escrow.onReceipt((receipt) => {
          watched.receipts.push({
            entryPoint: receipt.entryPoint,
            at: performance.now(),
          });
        });
      }
      const { dispose } = scenario;
      return dispose === undefined
        ? scenario
        : {
            ...scenario,
            dispose: async () => {
              await dispose();
              watched.releasedAt = performance.now();
            },
          };
    },
  };
}

describeWithNode(
  "A cell with a fault on a local EVM node through the reporter",
  () => {
    let reportDir: string;

    beforeAll(() => {
      reportDir = mkdtempSync(
        path.join(tmpdir(), "ares-eval-fault-cells-node-"),
      );
    });

    afterAll(() => {
      rmSync(reportDir, { recursive: true, force: true });
    });

    /** Runs the cell once, with its twin under the same fault, and a report and a log in the directory of the suite; the scenarios are built by `factory`, the reporter's own unless another is given. */
    async function measured(
      vars: EvalEnvVariables,
      factory: EvalScenarioFactory = localNodeScenarioFactory,
    ): Promise<Measured> {
      const [cell] = await runEvalCells([vars], {
        runs: 1,
        guardrail: true,
        writeReport: true,
        reportDir,
        delayMs: DELAY_MS,
        scenarioFactory: factory,
      });
      const run = theRunOf(cell);
      return {
        cell,
        run,
        lines: linesOfRun(linesOf(cell.operationLog ?? ""), runNameOf(vars, 0)),
      };
    }

    /** What every cell of the suite shows: the report named after the node, the run as the catalogue prescribes with a clean exit, its costs read off its log, and a twin that ended as the run did. */
    function expectTheCellOnTheNode(
      vars: EvalEnvVariables,
      { cell, run, lines }: Measured,
    ): void {
      expect(path.basename(cell.reportPath ?? "")).toBe(
        evalReportFileName(vars),
      );
      expect(evalReportFileName(vars).startsWith("evm-evm-")).toBe(true);
      expectTheFaultAsPrescribed(run, vars);
      expectCostsReadOffTheLog(run, vars, lines);
      expectGuardrailRan(cell, run.status);
      expect(cell.guardrail).toMatchObject({
        status: run.status,
        abort: run.abort,
      });
      expect(cell.measuredRuns).toBe(1);
    }

    test("off-plan-staging: the run aborts on the refusal of the escrow, and the refused transaction is a cost the run pays for", async () => {
      const vars = faultCell("off-plan-staging");
      const { cell, run, lines } = await measured(vars);
      expectTheCellOnTheNode(vars, { cell, run, lines });
      expect(run.status).toBe("aborted");
      expect(run.abort).toEqual({
        phase: "migration",
        reason: "staging-refused:proof-invalid",
      });
      // The transaction outside the plan is the one the escrow refused.
      const receipts = receiptsOf(lines);
      const refused = receipts.filter(
        (receipt) => receipt.status === "reverted",
      );
      expect(refused).toHaveLength(1);
      expect(refused[0]).toMatchObject({ entryPoint: "stage" });
      // Its gas is spent all the same, and it is among the costs of the run.
      expect(refused[0]?.gasUsed).toBeGreaterThan(BASE_TRANSACTION_GAS);
      expect(
        receipts.filter((receipt) => receipt.status === "mined"),
      ).toHaveLength(receipts.length - 1);
      expect(run.costs.targetGasTotal).toBe(
        receipts.reduce((sum, receipt) => sum + receipt.gasUsed, 0),
      );
      // The ledger sends a staging transaction without waiting for its
      // receipt: the refusal came at a read that followed the staging, and
      // that read is what marks the fault in the log.
      const refusedReads = lines.filter(
        (line) => line.kind === "escrow-call" && line.outcome === "refused",
      );
      expect(refusedReads.length).toBeGreaterThan(0);
      expect(run.fault?.detectionMs).not.toBe(null);
    });

    test("delayed-transaction under a wait shorter than the delay: the run gives the transaction up at the wait, the transaction lands after the run, and the run pays for it", async () => {
      const vars = faultCell("delayed-transaction", {
        waitSeconds: SHORT_WAIT_SECONDS,
      });
      const watched = watching();
      const { cell, run, lines } = await measured(vars, watched.factory);
      expectTheCellOnTheNode(vars, { cell, run, lines });
      expect(run.status).toBe("aborted");
      expect(run.abort?.reason).toBe("budget-exhausted");
      // The time to see the delay is the wait, from the call that delays.
      expect(run.fault?.detectionMs).toBeGreaterThanOrEqual(
        SHORT_WAIT_SECONDS * 1_000 - CLOCK_SLACK_MS,
      );
      const abort = lines.find((line) => line.kind === "aborted");
      const receipts = receiptsOf(lines);
      const late = receipts.filter(
        (receipt) => abort !== undefined && receipt.seq > abort.seq,
      );
      // One transaction lands after the run, once the delay is over: the
      // reporter waited for it before it read the costs and the state.
      expect(abort).toBeDefined();
      expect(late).toHaveLength(1);
      expect(late[0]).toMatchObject({ entryPoint: "stage", status: "mined" });
      expect(late[0]?.gasUsed).toBeGreaterThan(BASE_TRANSACTION_GAS);
      expect(
        late[0]?.timestamp - (abort?.timestamp ?? 0),
      ).toBeGreaterThanOrEqual(
        DELAY_MS - SHORT_WAIT_SECONDS * 1_000 - CLOCK_SLACK_MS,
      );
      // The costs count it, the escrow holds it staged, and the abort
      // activated nothing all the same.
      expect(run.costs.targetTxCount).toBe(receipts.length);
      expect(run.throughputs.stagedTxCount).toBe(
        receipts.filter((receipt) => receipt.entryPoint === "stage").length,
      );
      expect(run.costs.targetGasTotal).toBe(
        receipts.reduce((sum, receipt) => sum + receipt.gasUsed, 0),
      );
      // The run and its guarded twin each waited for the transaction they
      // gave up before they released their node. The twin keeps no log: its
      // escrow tells. In each, the writer staged an entry and then the one
      // it delays, and the run gave that one up before it staged another:
      // the receipt of the delayed entry comes a delay after the one before
      // it, and before the node was released. A twin that waited for nothing
      // would release its node at its abort, a second before the entry
      // landed, and the entry would reach no escrow.
      expect(watched.scenarios).toHaveLength(2);
      for (const scenario of watched.scenarios) {
        const staged = scenario.receipts.filter(
          (receipt) => receipt.entryPoint === "stage",
        );
        expect(staged.length).toBeGreaterThanOrEqual(2);
        const before = staged[staged.length - 2] as { at: number };
        const landedLate = staged[staged.length - 1] as { at: number };
        expect(landedLate.at - before.at).toBeGreaterThanOrEqual(
          DELAY_MS - CLOCK_SLACK_MS,
        );
        expect(scenario.releasedAt).not.toBe(null);
        expect(landedLate.at).toBeLessThanOrEqual(
          scenario.releasedAt as number,
        );
      }
    });

    test("delayed-transaction under a wait longer than the delay: the run commits under the delay, which leaves no mark, and takes the baseline of a cell on the node", async () => {
      const vars = faultCell("delayed-transaction", {
        waitSeconds: ROOMY_WAIT_SECONDS,
      });
      const { cell, run, lines } = await measured(vars);
      expectTheCellOnTheNode(vars, { cell, run, lines });
      expect(run.status).toBe("committed");
      expect(run.fault?.detectionMs).toBeNull();
      expect(run.postConditionsOfLevelHold).toBe(true);
      // The baseline of the single operator is taken as for a cell without
      // a fault: after a measured run that committed.
      expect(run.baseline).not.toBeNull();
      // No transaction lands after the run.
      const abort = lines.find((line) => line.kind === "aborted");
      expect(abort).toBeUndefined();
      expect(run.fault?.exitMs).toBeGreaterThanOrEqual(
        DELAY_MS - CLOCK_SLACK_MS,
      );
    });

    test("silent-approve: a called approval expires without a transaction; quorum commits without blame", async () => {
      const vars = faultCell("silent-approve", {
        waitSeconds: SHORT_WAIT_SECONDS,
      });
      const { cell, run, lines } = await measured(vars);
      expectTheCellOnTheNode(vars, { cell, run, lines });
      expect(run.status).toBe("committed");
      expect(run.fault?.silentMemberCalled).toBe(true);
      expect(run.fault?.detectionMs).toBeGreaterThan(0);
      expect(run.fault?.blame).toEqual([]);
      const expired = lines.filter(
        (line) => line.kind === "escrow-call" && line.outcome === "expired",
      );
      expect(expired.length).toBeGreaterThan(0);
      expect(expired.map(({ method, member }) => [method, member])).toEqual(
        deviatorsOf(vars)
          .slice(0, expired.length)
          .map((member) => ["approve", member]),
      );
      expect(lines.filter((line) => line.kind === "late-answer")).toEqual([]);
      // These members did prepare, so their prepare receipts still cost gas.
      expect(run.fault?.faultyMemberTxCount).toBe(FAULTY);
      expect(run.fault?.faultyMemberGasTotal).toBeGreaterThan(0);
      expect(run.fault?.txCount).toBe(COMMITTEE_SIZE + HOLDERS + QUORUM + 1);
      expect(run.transcript.approvals).toHaveLength(QUORUM);
      expect(
        run.transcript.approvals.filter((member) =>
          deviatorsOf(vars).includes(member),
        ),
      ).toEqual([]);
    });

    test("withheld-approval: members who withhold still pay for preparing", async () => {
      const vars = faultCell("withheld-approval");
      const { cell, run, lines } = await measured(vars);
      expectTheCellOnTheNode(vars, { cell, run, lines });
      expect(run.status).toBe("committed");
      const deviators = deviatorsOf(vars);
      expect(run.fault?.faultyMemberTxCount).toBe(FAULTY);
      expect(run.fault?.faultyMemberGasTotal).toBeGreaterThan(0);
      expect(run.fault?.txCount).toBe(COMMITTEE_SIZE + HOLDERS + QUORUM + 1);
      expect(run.transcript.approvals).toHaveLength(QUORUM);
      expect(
        run.transcript.approvals.filter((member) => deviators.includes(member)),
      ).toEqual([]);
    });

    test("rejecting a false view does not remove its publisher from prepare or approval", async () => {
      const vars = faultCell("fabricated-value");
      const { cell, run, lines } = await measured(vars);
      expectTheCellOnTheNode(vars, { cell, run, lines });
      expect(run.status).toBe("committed");
      expect(run.judge.bundleConsistent).toBe(true);
      expect(run.judge.verdictClean).toBe(false);
      expect(run.judge.blamedMembers).toBe(FAULTY);
      expect(run.fault?.blame).toEqual([...deviatorsOf(vars)].sort());
      expect(run.fault?.faultyMemberTxCount).toBe(2 * FAULTY);
      expect(run.fault?.faultyMemberGasTotal).toBeGreaterThan(0);
      expect(run.fault?.txCount).toBe(2 * COMMITTEE_SIZE + HOLDERS + 1);
      expect(
        run.transcript.approvals.filter((member) =>
          deviatorsOf(vars).includes(member),
        ),
      ).toEqual(deviatorsOf(vars));
      expect(run.endorsementRounds.rejectedViews).toBe(FAULTY);
    });
  },
);
