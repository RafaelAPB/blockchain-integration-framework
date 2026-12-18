/*
 * Measurement correctness of the evaluation reporter: phases are derived
 * from the run's typed events on a monotonic nanosecond clock, the invariant
 * guardrail runs in one twin run per cell outside every timed run, each
 * verifier function is timed on its own, the warm-up runs are discarded,
 * the statistics rest on the measured runs, the runs of several cells
 * are interleaved, and the post-conditions of a run are those of its level
 * of migration granularity. What a cell on a local EVM node adds to a
 * report - the costs read off the receipts of the node, the baseline of the
 * single operator, the ledger named - is checked here over the scenario of
 * the simulation dressed as one on a node: no node is started in the unit
 * tier, and the suites on the node cover the real one. Nothing is written
 * to disk here outside a temporary directory, which is removed again.
 *
 * The time of the baseline is held to what it measures: the baseline takes
 * the waiting of the escrow of the run off the facade of the node and tells
 * it to the store it deploys, and a node that says not how it waited is
 * refused; and the baseline is not taken after a warm-up run, whose result
 * is discarded. How a scenario on a node waits for a receipt, and how its
 * store and its source contracts take that waiting, is checked in
 * ares-eval-node-receipt-waiting.test.ts.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import {
  EscrowDisciplineError,
  EscrowEntryPoint,
  ITargetLedger,
} from "../../../main/typescript/migration/target-ledger";
import {
  AresMigrationRun,
  AresRunOutcome,
} from "../../../main/typescript/protocol/run";
import { RunLog } from "../../../main/typescript/evidence/run-log";
import { collectAuditContext } from "../../../main/typescript/evidence/audit-context";
import { digestConfig } from "../../../main/typescript/protocol/ares-cfg";
import { BesuEscrowTarget } from "../../../main/typescript/ledgers/besu/BesuEscrowTarget";
import { SimulatedBesuLedger } from "../../../main/typescript/ledgers/besu/simulated-besu-ledger";
import { FabricEscrowTarget } from "../../../main/typescript/ledgers/fabric/FabricEscrowTarget";
import {
  LedgerDescriptor,
  NodeLedgerBinding,
  NodeLedgerFacade,
  nodeAdapterSetFor,
} from "../../../main/typescript/ledgers/adapter-registry";
import {
  BuiltEvalScenario,
  EvalScenarioVariables,
  buildEvalScenario,
} from "./scenarios/eval-scenario";
import * as evalNodeScenario from "./scenarios/eval-node-scenario";
import {
  EntryPointCost,
  JsonRpcTargetLedger,
} from "../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import { EvmReceipt } from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import {
  JsonRpcKvStore,
  ReceiptWaiting,
} from "../../../main/typescript/ledgers/evm/json-rpc-kv-store";
import { MigrationCapableContract } from "../../../main/typescript/ledgers/capability";
import { baselineSourceOf, measureNodeBaseline } from "./utils/eval-baseline";
import { nodeScenarioFactory } from "./utils/eval-node-factory";
import * as localEvmNode from "../utils/local-evm-node";
import {
  EvalCellResult,
  EvalEnvVariables,
  EvalGuardrail,
  EvalRunResult,
  EvalScenarioFactory,
  GUARDRAIL_SKIPPED_BY_CALLER,
  defaultReportDir,
  defaultScenarioFactory,
  evalConfigurationOf,
  evalReportFileName,
  readEvalEnvVars,
  runEvalCell as runEvalCellReal,
  runEvalCells as runEvalCellsReal,
  simulatedScenarioFactory,
  stallNotesOf,
} from "./utils/eval-reporter";
import * as evalRealScenario from "./scenarios/eval-real-scenario";
import * as evalBlockLedgers from "./utils/eval-block-ledgers";
import { EvalRunTiming } from "./utils/eval-manifest";

const runEvalCell: typeof runEvalCellReal = (vars, opts) =>
  runEvalCellReal(vars, { scenarioFactory: simulatedScenarioFactory, ...opts });
const runEvalCells: typeof runEvalCellsReal = (cells, opts) =>
  runEvalCellsReal(cells, {
    scenarioFactory: simulatedScenarioFactory,
    ...opts,
  });

jest.mock("./scenarios/eval-real-scenario", () => ({
  ...jest.requireActual("./scenarios/eval-real-scenario"),
  buildEvalRealScenario: jest.fn(),
}));

jest.mock("./utils/eval-block-ledgers", () => ({
  ...jest.requireActual("./utils/eval-block-ledgers"),
  startBlockLedgers: jest.fn(),
}));

// The unit tier starts no node. The factory of the node is replaced by a
// mock, so that the default factory can be checked handing it a cell; the
// baseline of a node is a spy that acts for real until a test replaces it.
jest.mock("./utils/eval-node-factory", () => ({
  ...jest.requireActual("./utils/eval-node-factory"),
  nodeScenarioFactory: jest.fn(),
}));

jest.mock("./utils/eval-baseline", () => ({
  ...jest.requireActual("./utils/eval-baseline"),
  measureNodeBaseline: jest.fn(),
}));

/** The baseline of a node as the tests that need none replace it: a node is never reached. */
const BASELINE = Object.freeze({
  latencyMs: 12.5,
  entries: 5,
  txCount: 5,
  gasTotal: 450_000,
  finalStateEqualsScope: true,
});

// The scenarios of the unit tier are on no node: the baseline of a node is
// replaced before every test, and a test that looks at the call replaces
// it again.
beforeEach(() => {
  jest.mocked(measureNodeBaseline).mockReset().mockResolvedValue(BASELINE);
});

/** A small cell, fast enough for the unit tier. */
function smallCell(
  overrides: Partial<EvalEnvVariables> = {},
): EvalEnvVariables {
  return {
    direction: "besu-to-fabric",
    keys: 4,
    contracts: 1,
    committeeSize: 1,
    quorumSize: 1,
    runs: 1,
    warmups: 0,
    seed: 1,
    conflicts: 0,
    abortAt: undefined,
    ...overrides,
  };
}

/** The levels an escrow stores, the default first. */
const LEVELS = ["packed", "digest", "packed-digest"] as const;

/** A level of migration granularity an escrow stores. */
type Level = (typeof LEVELS)[number];

/** One small cell of the levels, and what its plan takes. */
interface MatrixCell {
  readonly name: string;
  readonly vars: EvalEnvVariables;
  /** The entries of its scope. */
  readonly entries: number;
  /**
   * The calls that stage its plan at digest and packed digest: blocks of at
   * most sixteen entries, aligned and complete. Five entries take a block of
   * four and one of one; six take a block of four and one of two.
   */
  readonly blocks: number;
  /** Whether its target meters gas. */
  readonly metered: boolean;
}

/**
 * Two small cells, one per pair and per asset: the token is the source of
 * the Besu to Fabric direction only.
 */
const MATRIX: readonly MatrixCell[] = [
  {
    name: "migration tokens from Besu to Fabric",
    vars: smallCell({
      asset: "token",
      keys: 0,
      contracts: 2,
      holdersPerContract: 3,
    }),
    entries: 6,
    blocks: 2,
    metered: false,
  },
  {
    name: "the oracle from Fabric to Besu",
    vars: smallCell({ direction: "fabric-to-besu" }),
    entries: 5,
    blocks: 2,
    metered: true,
  },
];

/**
 * Transitions a committed run passes through, one per invariant check:
 * agreement, extraction, consolidation, the endorsement rounds on c* and on
 * d*, and the commit.
 */
const COMMITTED_TRANSITIONS = 6;

/** A receipt of a transaction on a node, as a ledger of the test reports it: the gas given, under a hash of its own. */
function receiptOf(gasUsed: bigint, index: number): EvmReceipt {
  return {
    transactionHash: `0x${(index + 1).toString(16).padStart(64, "0")}`,
    status: "success",
    blockNumber: BigInt(index + 1),
    blockHash: `0x${"ab".repeat(32)}`,
    gasUsed,
    gasPrice: 1n,
    fee: gasUsed,
    contractAddress: null,
  };
}

/** The gas a ledger of the test reports for the n-th transaction it was sent. */
const gasOf = (index: number): bigint => BigInt(20_000 + index);

/**
 * A scenario of the simulation whose target reports as an escrow on a
 * node: the facade of the target is that of a node, and the ledger it
 * carries keeps a cost for every call of an entry point the escrow takes,
 * as the ledger on a node keeps the receipt of every transaction it sends.
 * The run is the simulation's; what the reporter reads off the target is
 * the node's. A test that runs it replaces the baseline of the node, which
 * would otherwise look for the node at the URL of the facade.
 */
async function nodeLookingScenario(variables: EvalEnvVariables): Promise<{
  readonly scenario: BuiltEvalScenario;
  /** The costs the ledger of the test reports, in the order of the calls. */
  readonly costs: EntryPointCost[];
}> {
  const scenario = await buildEvalScenario(variables);
  const costs: EntryPointCost[] = [];
  const escrow = scenario.target.target;
  /** Records the transaction of the call of an entry point that answered. */
  const record = (method: EscrowEntryPoint): void => {
    costs.push({
      entryPoint: method,
      receipt: receiptOf(gasOf(costs.length), costs.length),
    });
  };
  // The entry points of the escrow, each recording its transaction once it
  // answered; the views are the escrow's own, found through the prototype.
  const target: ITargetLedger = Object.assign(Object.create(escrow), {
    prepare: async (...args: Parameters<ITargetLedger["prepare"]>) => {
      await escrow.prepare(...args);
      record("prepare");
    },
    storeBatch: async (...args: Parameters<ITargetLedger["storeBatch"]>) => {
      await escrow.storeBatch(...args);
      record("storeBatch");
    },
    claim: async (...args: Parameters<ITargetLedger["claim"]>) => {
      await escrow.claim(...args);
      record("claim");
    },
    approve: async (...args: Parameters<ITargetLedger["approve"]>) => {
      await escrow.approve(...args);
      record("approve");
    },
    commit: async (...args: Parameters<ITargetLedger["commit"]>) => {
      await escrow.commit(...args);
      record("commit");
    },
  });
  const facade: NodeLedgerFacade = {
    kind: "node",
    url: "http://node.test",
    chainId: 1,
    node: {
      entryPointCosts: () => [...costs],
      deploymentReceipt: {
        ...receiptOf(765_432n, 123),
        contractAddress: scenario.config.migratorAddress,
        transactionHashVerified: true,
      },
    } as unknown as JsonRpcTargetLedger,
    blockNumber: async () => 0n,
  };
  return {
    scenario: { ...scenario, target: { ...scenario.target, target, facade } },
    costs,
  };
}

/**
 * A cell on a node by the look of its target: a factory that builds a
 * fresh scenario dressed as one on a node (nodeLookingScenario) per call,
 * keeping the costs each of them reports.
 */
function nodeCellOf(): {
  readonly scenarioFactory: EvalScenarioFactory;
  /** The costs of every scenario the factory built, in the order it built them. */
  readonly costsOf: EntryPointCost[][];
} {
  const costsOf: EntryPointCost[][] = [];
  return {
    costsOf,
    scenarioFactory: async (variables) => {
      const { scenario, costs } = await nodeLookingScenario(variables);
      costsOf.push(costs);
      return scenario;
    },
  };
}

/**
 * A node of the test behind the global fetch, holding every transaction by
 * its hash with the calldata the test gives it, and answering nothing else.
 * Returns what puts the fetch of the runtime back.
 */
function serveTransactionsOverFetch(
  calldataBytesOf: (transactionHash: string) => number,
): () => void {
  const fetchOf = globalThis.fetch;
  globalThis.fetch = (async (
    _url: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const request = JSON.parse(init?.body as string) as {
      id: number;
      method: string;
      params: unknown[];
    };
    if (request.method !== "eth_getTransactionByHash") {
      throw new Error(
        `the node of the test answers nothing for ${request.method}`,
      );
    }
    const [hash] = request.params as [string];
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { input: `0x${"00".repeat(calldataBytesOf(hash))}` },
        }),
    };
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = fetchOf;
  };
}

describe("Eval reporter: phases come from the typed run events", () => {
  test("accounts for closure, prepare and each verifying member exactly once", async () => {
    const vars = smallCell({ committeeSize: 2, quorumSize: 2 });
    const scenario = await buildEvalScenario(vars);
    const target = scenario.target.target;
    let now = 0n;
    const clock = jest
      .spyOn(process.hrtime, "bigint")
      .mockImplementation(() => now);
    const publish = RunLog.prototype.publishClosure;
    const closure = jest
      .spyOn(RunLog.prototype, "publishClosure")
      .mockImplementation(function (this: RunLog, value) {
        now += 3_000_000n;
        publish.call(this, value);
      });
    const prepare = target.prepare.bind(target);
    const prepares = jest
      .spyOn(target, "prepare")
      .mockImplementation((...args) => {
        now += 5_000_000n;
        return prepare(...args);
      });
    const execute = jest.spyOn(AresMigrationRun.prototype, "execute");
    try {
      const {
        runs: [run],
      } = await runEvalCell(vars, {
        runs: 1,
        writeReport: false,
        guardrail: false,
        scenarioFactory: () => ({
          ...scenario,
          members: scenario.members.map((member) => ({
            ...member,
            targetLedger: Object.assign(Object.create(target), {
              fullyStaged: () => {
                now += 7_000_000n;
                return target.fullyStaged();
              },
            }),
          })),
        }),
      });
      expect(run.phaseLatencyMs).toMatchObject({
        extract: 0,
        closure: 3,
        prepare: 10,
        verification: 14,
        approve: 0,
        approvalRound: 14,
        migrationOther: 0,
        total: 27,
      });
      const { evidence } = (await execute.mock.results[0]
        .value) as AresRunOutcome;
      expect(evidence.acceptedViews[0].entries.length).toBeGreaterThan(0);
      expect(run.artifactSizes.authenticatedLogBytes).toBe(
        evidence.logRecords.reduce(
          (sum, record) => sum + Buffer.byteLength(JSON.stringify(record)),
          0,
        ),
      );
    } finally {
      execute.mockRestore();
      prepares.mockRestore();
      closure.mockRestore();
      clock.mockRestore();
    }
  });

  test("every phase of a committed run is timed, and the phases tile the timed run", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 2,
      guardrail: false,
      writeReport: false,
    });

    expect(cell.runs).toHaveLength(2);
    // No twin: the caller turned the guardrail off, and the result says so.
    expect(cell.guardrail).toHaveProperty("skipped", true);
    for (const run of cell.runs) {
      expect(run.status).toBe("committed");
      const phases = run.phaseLatencyMs;
      expect(run).toMatchObject({
        vetted: true,
        challengeCount: 0,
        costs: { deploymentGas: null, deploymentTxHash: null },
      });
      expect(phases.closure).toBeGreaterThan(0);
      expect(phases.viewCheck).toBeGreaterThan(0);
      expect(phases.prepare).toBeGreaterThan(0);
      expect(phases.verification).toBeGreaterThan(0);
      // Each phase does real work, so no phase boundary is missing.
      expect(phases.agree).toBeGreaterThan(0);
      expect(phases.extract).toBeGreaterThan(0);
      expect(phases.consolidate).toBeGreaterThanOrEqual(0);
      expect(phases.endorseCStar).toBeGreaterThan(0);
      expect(phases.endorseDStar).toBeGreaterThan(0);
      expect(phases.stage).toBeGreaterThan(0);
      expect(phases.approve).toBeGreaterThan(0);
      expect(phases.commit).toBeGreaterThan(0);
      expect(phases.total).toBeGreaterThan(0);
      // The approval round starts where the plan is fully staged (the last
      // checkpoint) and ends with the last approval the escrow recorded.
      expect(phases.approvalRound).toBeGreaterThan(0);
      expect(phases.approvalRound).toBeGreaterThanOrEqual(phases.approve);
      // The phases are disjoint intervals inside the timed run (stage,
      // approve and commit sit in the migration span), so their sum cannot
      // exceed it. The approval round contains the approvals, so it is not
      // added.
      expect(
        phases.agree +
          phases.extract +
          phases.closure +
          phases.viewCheck +
          phases.consolidate +
          phases.endorseCStar +
          phases.endorseDStar +
          phases.prepare +
          phases.stage +
          phases.verification +
          phases.approve +
          phases.commit +
          phases.migrationOther,
      ).toBeLessThanOrEqual(phases.total + 1e-6);
      expect(phases.migrationOther).toBeGreaterThanOrEqual(0);
    }
    expect(cell.median.totalMs).toBeGreaterThan(0);
    expect(cell.median.stageMs).toBeGreaterThan(0);
    expect(cell.median.commitMs).toBeGreaterThan(0);
    expect(cell.median.judgeVerificationMs).toBeGreaterThan(0);
  });

  test("an aborted cell reports the time-to-abort in the aborted phase and nothing after it", async () => {
    const cell = await runEvalCell(smallCell({ abortAt: "agree" }), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const [run] = cell.runs;
    if (run === undefined) {
      throw new Error("expected one measured run");
    }

    expect(run.status).toBe("aborted");
    expect(run.abort).toEqual({
      phase: "agreement",
      reason: "insufficient valid config endorsements",
    });
    // Agreement started and aborted; every later phase counts as 0.
    expect(run.phaseLatencyMs.agree).toBeGreaterThan(0);
    expect(run).toMatchObject({
      vetted: false,
      challengeCount: 0,
      phaseLatencyMs: { closure: 0, viewCheck: 0, prepare: 0, verification: 0 },
    });
    expect(run.phaseLatencyMs.extract).toBe(0);
    expect(run.phaseLatencyMs.consolidate).toBe(0);
    expect(run.phaseLatencyMs.endorseCStar).toBe(0);
    expect(run.phaseLatencyMs.endorseDStar).toBe(0);
    expect(run.phaseLatencyMs.approve).toBe(0);
    expect(run.phaseLatencyMs.approvalRound).toBe(0);
    expect(run.phaseLatencyMs.migrationOther).toBe(0);
    expect(run.throughputs.stagedTxCount).toBe(0);
    // Nothing reached the escrow: not prepared, not approved, nothing committed.
    expect(run.seamCalls.prepare.count).toBe(0);
    expect(run.endorsementRounds.approvals).toBe(0);
    expect(run.transcript.dStarDigest).toBeNull();
    expect(run.transcript.commitRecord).toBeNull();
    expect(run.transcript.escrowCommitRecord).toBeNull();
  });
});

describe("Eval reporter: the guardrail runs in a twin, never in the timed window", () => {
  test("one guarded twin run per cell: the check never touches a timed run", async () => {
    let guardrailCalls = 0;
    const guardrail: EvalGuardrail = () => {
      guardrailCalls += 1;
    };

    const cell = await runEvalCell(smallCell(), {
      runs: 3,
      guardrail,
      writeReport: false,
    });

    expect(cell.runs).toHaveLength(3);
    // The twin ran once, and only it: a committed run passes six
    // transitions. Three guarded timed runs would have made eighteen more.
    expect(cell.guardrail).toEqual({
      status: "committed",
      abort: undefined,
      checkedTransitions: COMMITTED_TRANSITIONS,
    });
    expect(guardrailCalls).toBe(COMMITTED_TRANSITIONS);
  });

  test("without the guardrail no twin run is recorded, and the result says that the caller skipped it", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });

    expect(cell.runs).toHaveLength(1);
    // Not a twin that failed, which would have thrown: a twin that never
    // ran, because the caller turned the guardrail off.
    expect(cell.guardrail).toEqual(GUARDRAIL_SKIPPED_BY_CALLER);
    expect(cell.guardrail).toMatchObject({
      skipped: true,
      reason: expect.stringContaining("the caller turned the guardrail off"),
    });
    expect(cell.notes).toContain(
      "timing: process.hrtime.bigint(); phases come from the run's typed events; the invariant guardrail was skipped by the caller (guardrail: false): no twin run checked the invariants of this cell",
    );
  });

  test("guardrail: false builds no scenario for a twin, and the report it writes says that the caller skipped the guardrail", async () => {
    const reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-report-"));
    let built = 0;
    const scenarioFactory: EvalScenarioFactory = (variables) => {
      built += 1;
      return buildEvalScenario(variables);
    };
    try {
      const cell = await runEvalCell(smallCell(), {
        runs: 2,
        warmups: 1,
        guardrail: false,
        scenarioFactory,
        reportDir,
      });
      // Three slots of the sweep, and no fourth scenario for a twin.
      expect(built).toBe(3);
      const report = JSON.parse(
        readFileSync(cell.reportPath ?? "", "utf8"),
      ) as {
        meta: { guardrail: boolean };
        guardrail: { skipped: boolean; reason: string };
        notes: string[];
      };
      expect(report.guardrail).toEqual({
        skipped: true,
        reason: expect.stringContaining("the caller turned the guardrail off"),
      });
      expect(report.meta.guardrail).toBe(false);
      expect(
        report.notes.filter((note) => note.includes("skipped by the caller")),
      ).toHaveLength(1);
      expect(
        report.notes.some((note) =>
          note.includes("guardrail runs in one twin"),
        ),
      ).toBe(false);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("with the guardrail on, the report says that a twin ran and what it came to", async () => {
    const reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-report-"));
    try {
      const cell = await runEvalCell(smallCell(), {
        runs: 1,
        reportDir,
      });
      const report = JSON.parse(
        readFileSync(cell.reportPath ?? "", "utf8"),
      ) as {
        meta: { guardrail: boolean };
        guardrail: { status: string; checkedTransitions: number };
      };
      expect(report.meta.guardrail).toBe(true);
      expect(report.guardrail).toEqual({
        status: "committed",
        abort: undefined,
        checkedTransitions: COMMITTED_TRANSITIONS,
      });
      expect(cell.guardrail).toEqual(report.guardrail);
      expect(cell.notes.filter((note) => note.startsWith("timing:"))).toEqual([
        "timing: process.hrtime.bigint(); phases come from the run's typed events; the invariant guardrail runs in one twin run per cell, outside the timed runs",
      ]);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test.each([
    ["a committed cell", undefined, "committed", COMMITTED_TRANSITIONS],
    ["an aborted cell", "agree", "aborted", 1],
  ] as const)(
    "the default guardrail checks the invariants of %s in its twin run",
    async (_label, abortAt, status, transitions) => {
      const cell = await runEvalCell(smallCell({ abortAt }), {
        runs: 1,
        writeReport: false,
      });

      // guardrail defaults to on: one twin run through checkInvariants,
      // which would have thrown on any violated invariant. The twin ends
      // as the runs do, with the abort of the phase it starved.
      expect(cell.guardrail).toMatchObject({
        status,
        checkedTransitions: transitions,
        ...(abortAt === "agree"
          ? { abort: { phase: "agreement" } }
          : { abort: undefined }),
      });
      expect("skipped" in cell.guardrail).toBe(false);
    },
  );
});

describe("Eval reporter: judge timing and the burn-on-source result", () => {
  test("one audit reports strict verification separately from delivery and blame", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const [run] = cell.runs;
    if (run === undefined) {
      throw new Error("expected one measured run");
    }

    expect(run.judge).toMatchObject({
      verdictClean: true,
      bundleConsistent: true,
      auditCoverage: "complete",
      deploymentIdentity: "matched",
      commitPair: "matched",
      controllerActions: "matched",
      targetStateAt: "after-commit",
    });
    expect(run.configuration).toMatchObject({
      confirmationBufferDepth: 0,
      nonIdentityMapEntries: 0,
      remappedMigratedKeys: 0,
      application: null,
      referencePolicy: null,
      migratedKeys: 5,
      referencedKeys: 0,
      proofFormat: "merkle",
      proofFormatExplicit: false,
    });
    expect(run.judge.blamedMembers).toBe(0);
    expect(run.judge.verificationMs).toBeGreaterThan(0);
    expect(run.judge.blameMs).toBeGreaterThan(0);
  });

  test("a binding shortfall observes no deployment and never audits an empty escrow", async () => {
    const [run] = (
      await runEvalCell(smallCell(), {
        runs: 1,
        guardrail: false,
        writeReport: false,
        scenarioFactory: (vars) =>
          buildEvalScenario(vars, { bindingMembers: [] }),
      })
    ).runs;
    expect(run?.abort?.reason).toBe("insufficient returned bindings");
    expect(run?.judge).toMatchObject({
      deploymentIdentity: "not-deployed",
      controllerActions: "unavailable",
      auditCoverage: "partial",
      verdictClean: false,
      checks: {
        B1: { status: "unknown", members: [] },
        B5: { status: "unknown", members: [] },
      },
    });
    expect(run?.transcript.activationCount).toBe(0);
  });

  test("configuration metadata counts effective remapping only for migrated keys", async () => {
    const { config } = await buildEvalScenario(smallCell());
    const application = {
      contracts: ["store"],
      domains: ["private", "public"],
    };
    const referencePolicy = { private: "referenced" } as const;
    expect(
      evalConfigurationOf({
        ...config,
        application,
        referencePolicy,
        confirmationBufferDepth: 7,
        scope: ["private/ref", "public/value", "public/unchanged"],
        identityMap: {
          "private/ref": "elsewhere",
          "public/value": "destination",
          "public/unchanged": "public/unchanged",
          unused: "also-unused",
        },
        proofFormat: "merkle",
      }),
    ).toMatchObject({
      confirmationBufferDepth: 7,
      application,
      referencePolicy,
      identityMapEntries: 4,
      nonIdentityMapEntries: 3,
      remappedMigratedKeys: 1,
      migratedKeys: 2,
      referencedKeys: 1,
      proofFormat: "merkle",
      proofFormatExplicit: true,
    });
  });

  test("audit observations cannot substitute the bundle for a mismatched deployment, pair, unavailable controller read or settled target read", async () => {
    const vars = smallCell();
    const scenario = await buildEvalScenario(vars);
    const [run] = (
      await runEvalCell(vars, {
        runs: 1,
        guardrail: false,
        writeReport: false,
        scenarioFactory: () => scenario,
      })
    ).runs;
    if (!run) throw new Error("expected a committed run");
    const member = scenario.members[0];
    const invitation = member?.expectedInstance;
    if (!invitation) throw new Error("no independently provisioned invitation");
    const input = {
      invitation,
      expectedRuntimeCodeDigest: member.expectedRuntimeCodeDigest,
      cfgDigest: digestConfig(scenario.config),
      cutoffHeight: scenario.config.cutoffHeight,
      sourceAnchor: scenario.source.anchor,
      target: scenario.target.target,
      claimedPair: run.transcript,
    };
    const wrongDeployment = await collectAuditContext({
      ...input,
      invitation: { ...invitation, migratorAddress: "another-instance" },
    });
    expect(wrongDeployment.deploymentIdentity).toBe("mismatch");
    expect(wrongDeployment.context.bindings).toBeUndefined();
    expect(wrongDeployment.context.ledgerReads).toBeUndefined();
    const otherPair = await collectAuditContext({
      ...input,
      claimedPair: { ...run.transcript, dStarDigest: "ab".repeat(32) },
    });
    expect(otherPair.deploymentIdentity).toBe("matched");
    expect(otherPair.commitPair).toBe("mismatch");
    expect(otherPair.context.ledgerReads).toBeUndefined();
    const unreadState = await collectAuditContext({
      ...input,
      readSettledState: async () => null,
    });
    expect(unreadState.commitPair).toBe("matched");
    expect(unreadState.targetStateAt).toBe("unavailable");
    expect(unreadState.context.ledgerReads).toBeUndefined();
    const sample = await collectAuditContext({
      ...input,
      readSettledState: async () => ({ state: new Map(), complete: false }),
    });
    expect(sample.targetStateRead).toBe("partial");
    expect(sample.context.ledgerReads?.target.complete).toBe(false);
    const multipleRoots = await collectAuditContext({
      ...input,
      sourceAnchor: {
        ledgerId: input.sourceAnchor.ledgerId,
        committedStateRootsAt: (height) =>
          input.sourceAnchor.committedStateRootsAt(height),
        canonicalStateRootAt: async () => "ab".repeat(32),
      },
    });
    expect(multipleRoots.context.sourceCommitment).toBeDefined();
    expect(multipleRoots.context.ledgerReads).toBeUndefined();
    jest
      .spyOn(input.target, "readControllerActions")
      .mockRejectedValue(new Error("offline"));
    const raw = await input.target.readControllerCommit?.();
    if (!raw?.commit) throw new Error("expected an independent raw receipt");
    const readRaw = jest.spyOn(input.target, "readControllerCommit");
    readRaw.mockResolvedValueOnce({
      ...raw,
      migratorAddress: "another-escrow",
    });
    const otherReceipt = await collectAuditContext(input);
    expect(otherReceipt.commitObservation).toBe("mismatch");
    expect(otherReceipt.context.ledgerReads).toBeUndefined();
    readRaw.mockResolvedValueOnce({
      ...raw,
      commit: { ...raw.commit, cStar: `0x${"ab".repeat(32)}` },
    });
    const unrelatedPair = await collectAuditContext(input);
    expect(unrelatedPair.commitPair).toBe("mismatch");
    expect(unrelatedPair.context.ledgerReads).toBeUndefined();
    readRaw.mockResolvedValueOnce({ ...raw, commit: null });
    expect((await collectAuditContext(input)).commitPair).toBe("not-committed");
    readRaw.mockRejectedValue(new Error("raw receipt unavailable"));
    const unreadActions = await collectAuditContext(input);
    expect(unreadActions.controllerActions).toBe("unavailable");
    expect(unreadActions.commitObservation).toBe("display-receipt");
    expect(unreadActions.context.ledgerReads?.target).toMatchObject({
      migratorAddress: invitation.migratorAddress,
      commit: { approvers: ["M1"] },
    });
    expect(unreadActions.context.ledgerReads?.target.rawCommit).toBeUndefined();
    jest
      .spyOn(input.target, "commitRecord")
      .mockRejectedValue(new Error("no read"));
    const unavailable = await collectAuditContext(input);
    expect(unavailable.commitObservation).toBe("unavailable");
    expect(unavailable.commitPair).toBe("unavailable");
  });

  test.each([
    "controller-history",
    "controller-commit",
    "display-receipt",
  ] as const)(
    "B5 judges a settled target read independently of a successful run using %s",
    async (source) => {
      const vars = smallCell();
      const scenario = await buildEvalScenario(vars);
      if (source !== "controller-history") {
        jest
          .spyOn(scenario.target.target, "readControllerActions")
          .mockRejectedValue(new Error("history unavailable"));
      }
      if (source === "display-receipt") {
        jest
          .spyOn(scenario.target.target, "readControllerCommit")
          .mockRejectedValue(new Error("raw receipt unavailable"));
      }
      const [run] = (
        await runEvalCell(vars, {
          runs: 1,
          guardrail: false,
          writeReport: false,
          scenarioFactory: () => ({
            ...scenario,
            settledFinalState: async () => new Map(),
          }),
        })
      ).runs;
      expect(run?.status).toBe("committed");
      expect(run?.judge).toMatchObject({
        verdictClean: false,
        auditCoverage: source === "controller-history" ? "complete" : "partial",
        commitPair: "matched",
        commitObservation: source,
        checks: {
          B5: {
            status: "violation",
            members: source === "display-receipt" ? [] : ["M1"],
          },
        },
      });
      if (source !== "controller-history")
        expect(run?.judge.checks.B4.status).toBe("unknown");
    },
  );

  test("the burn-on-source step is the run's own: the harness only reads its result", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const [run] = cell.runs;
    if (run === undefined) {
      throw new Error("expected one measured run");
    }

    expect(run.status).toBe("committed");
    expect(run.postConditions.sourceFrozenMigrated).toBe(true);
    expect(run.postConditions.targetFinalStateEqualsScope).toBe(true);
    expect(run.postConditions.activationCountIsOne).toBe(true);
    // The escrow committed on the quorum of approvals, and holds the record
    // the writers submitted: the pair and the final checkpoint.
    expect(run.postConditions.escrowCommittedOnQuorum).toBe(true);
    expect(run.postConditions.escrowHoldsTheCommitRecord).toBe(true);
    // One member: one endorsement of d*, one approval, one preparing.
    expect(run.endorsementRounds.dStar).toBe(1);
    expect(run.endorsementRounds.approvals).toBe(1);
    expect(run.transcript.approvals).toEqual(["M1"]);
    expect(run.seamCalls.prepare.count).toBe(1);
    expect(run.transcript.dStarDigest).toMatch(/^[0-9a-f]{64}$/);
    const { commitRecord, escrowCommitRecord } = run.transcript;
    expect(commitRecord).not.toBeNull();
    // The escrow records what it could verify itself.
    expect(escrowCommitRecord).toMatchObject({
      cStar: commitRecord?.cStar,
      dStar: commitRecord?.dStar,
      approvers: ["M1"],
      transactionCount: run.throughputs.stagedTxCount,
    });
    // The decommissioning is one seam call on the source, timed like the rest.
    expect(run.seamCalls.anchorDecommission.count).toBe(1);
    expect(run.transcript.sourceDecommission).toEqual({
      ledgerId: "sim-besu-source",
      namespaces: [
        {
          namespace: "satp-oracle",
          frozen: true,
          freezeTxId: expect.stringMatching(/^tx-\d{8}-decommission$/),
          furtherWriteRefused: true,
        },
      ],
      complete: true,
      failure: null,
    });
  });
});

describe("Eval reporter: the statistics of a cell rest on its measured runs", () => {
  test("the warm-up runs are executed and discarded, and six measured runs give the interval of the median", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 6,
      warmups: 1,
      guardrail: false,
      writeReport: false,
    });

    expect(cell.warmups).toBe(1);
    expect(cell.runs).toHaveLength(6);
    expect(cell.runs.map((run) => run.runIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(cell.measuredRuns).toBe(6);
    // The order of the sweep: the warm-up run first, then the six measured
    // runs, each slot once.
    expect(cell.order).toHaveLength(7);
    expect(cell.order[0]).toEqual({ cell: 0, index: 0, warmup: true });
    expect(cell.order.slice(1).every((slot) => !slot.warmup)).toBe(true);
    expect(new Set(cell.order.slice(1).map((slot) => slot.index)).size).toBe(6);

    const total = cell.statistics.totalMs;
    expect(total?.n).toBe(6);
    expect(total?.median).toBe(cell.median.totalMs);
    expect(total?.min).toBe(
      Math.min(...cell.runs.map((run) => run.phaseLatencyMs.total)),
    );
    expect(total?.max).toBe(
      Math.max(...cell.runs.map((run) => run.phaseLatencyMs.total)),
    );
    expect(total?.cv).not.toBeNull();
    expect(total?.cv).toBeGreaterThanOrEqual(0);
    expect(total?.interval).not.toBeNull();
    expect(total?.interval?.coverage).toBeGreaterThanOrEqual(0.95);
    expect(total?.interval?.low).toBeLessThanOrEqual(total?.median ?? 0);
    expect(total?.interval?.high).toBeGreaterThanOrEqual(total?.median ?? 0);
    // Every phase, the throughput, the verifier and staging per call have
    // their statistics, over the same runs, and nothing else is a figure
    // here: the target is Fabric, which reports no gas.
    const figures = [
      "agreeMs",
      "extractMs",
      "closureMs",
      "consolidateMs",
      "endorseCStarMs",
      "endorseDStarMs",
      "prepareMs",
      "stageMs",
      "verificationMs",
      "approveMs",
      "approvalRoundMs",
      "commitMs",
      "migrationOtherMs",
      "totalMs",
      "keysPerSecond",
      "stagedTxPerSecond",
      "judgeVerificationMs",
      "judgeBlameMs",
      "stageCallMedianMs",
      "stageCallP95Ms",
    ];
    expect(Object.keys(cell.statistics).sort()).toEqual([...figures].sort());
    for (const figure of figures) {
      expect(cell.statistics[figure]?.n).toBe(6);
      expect(cell.statistics[figure]?.median).toBeGreaterThan(0);
    }
    expect(cell.median.keysPerSecond).toBe(
      cell.statistics.keysPerSecond?.median,
    );

    // With Besu as the target, the gas of the target is a figure too, one
    // value per run.
    const toBesu = await runEvalCell(
      smallCell({ direction: "fabric-to-besu" }),
      { runs: 2, guardrail: false, writeReport: false },
    );
    expect(toBesu.statistics.targetGasTotal?.n).toBe(2);
  });

  test("two runs carry their obtained 50% interval, and one run does not vary", async () => {
    const few = await runEvalCell(smallCell(), {
      runs: 2,
      guardrail: false,
      writeReport: false,
    });
    expect(few.warmups).toBe(0);
    expect(few.statistics.totalMs?.n).toBe(2);
    expect(few.statistics.totalMs?.interval?.coverage).toBe(0.5);
    expect(few.statistics.totalMs?.cv).not.toBeNull();

    const one = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    expect(one.statistics.totalMs?.cv).toBeNull();
    expect(one.statistics.totalMs?.interval).toBeNull();
  });

  test("staging is reported per call: every call counted, with its median and its 95th percentile", async () => {
    const cell = await runEvalCell(smallCell({ keys: 12 }), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const [run] = cell.runs;
    if (run === undefined) {
      throw new Error("expected one measured run");
    }

    expect(run.stageCall.count).toBeGreaterThan(0);
    expect(run.stageCall.count).toBeLessThanOrEqual(
      run.throughputs.stagedTxCount,
    );
    expect(run.stageCall.medianMs).toBeGreaterThan(0);
    expect(run.stageCall.p95Ms).toBeGreaterThanOrEqual(
      run.stageCall.medianMs ?? Number.POSITIVE_INFINITY,
    );
    expect(run.stageCall.maxMs).toBeGreaterThanOrEqual(
      run.stageCall.p95Ms ?? Number.POSITIVE_INFINITY,
    );
    // The durations of the calls add up to the staging phase.
    expect(run.phaseLatencyMs.stage).toBeGreaterThan(0);
    expect(cell.statistics.stageCallMedianMs?.n).toBe(1);
    expect(cell.statistics.stageCallP95Ms?.median).toBe(run.stageCall.p95Ms);
  });

  test("a cell that is meant to abort rests its statistics on the aborted runs", async () => {
    const cell = await runEvalCell(smallCell({ abortAt: "agree" }), {
      runs: 2,
      guardrail: false,
      writeReport: false,
    });

    expect(cell.measuredRuns).toBe(2);
    expect(cell.statistics.totalMs?.n).toBe(2);
    expect(cell.statistics.agreeMs?.median).toBeGreaterThan(0);
    // Nothing was staged, so staging per call is a figure of no run.
    expect(cell.statistics.stageCallMedianMs).toBeUndefined();
    expect(cell.statistics.targetGasTotal).toBeUndefined();
  });

  test("a sweep refuses two cells that would write the same report, and a cell without a run", async () => {
    await expect(
      runEvalCells([smallCell(), smallCell()], {
        runs: 1,
        writeReport: false,
      }),
    ).rejects.toThrow(/same report/);
    await expect(
      runEvalCells([], { runs: 1, writeReport: false }),
    ).rejects.toThrow(/at least one cell/);
    await expect(
      runEvalCells([smallCell()], { runs: 0, writeReport: false }),
    ).rejects.toThrow(/runs must be an integer/);
  });
});

describe("Eval reporter: the runs of several cells are interleaved", () => {
  const options = {
    runs: 4,
    warmups: 1,
    seed: 7,
    guardrail: false,
    writeReport: false,
  } as const;

  test("every cell gets its runs, in an order that the seed fixes", async () => {
    const cells = [smallCell({ keys: 3 }), smallCell({ keys: 4 })];
    const first = await runEvalCells(cells, options);
    const second = await runEvalCells(cells, options);

    // The results come back in the order of the cells, whatever the order
    // of the runs: each cell stages its records and its nonce.
    expect(first.map((cell) => cell.variables.keys)).toEqual([3, 4]);
    expect(
      first.map((cell) => cell.runs[0]?.throughputs.stagedTxCount),
    ).toEqual([4, 5]);
    expect(first[0]?.order).toEqual(second[0]?.order);
    for (const cell of first) {
      expect(cell.runs).toHaveLength(4);
      expect(cell.runs.map((run) => run.runIndex)).toEqual([0, 1, 2, 3]);
      expect(cell.warmups).toBe(1);
      expect(cell.measuredRuns).toBe(4);
      expect(cell.statistics.totalMs?.n).toBe(4);
      expect(cell.guardrail).toHaveProperty("skipped", true);
    }

    // Two warm-up slots, one per cell, then eight measured slots: every
    // slot once, and the measured runs of the two cells mixed.
    const order = first[0]?.order ?? [];
    expect(order).toHaveLength(10);
    expect(new Set(order.slice(0, 2).map((slot) => slot.cell)).size).toBe(2);
    expect(order.slice(0, 2).every((slot) => slot.warmup)).toBe(true);
    expect(order.slice(2).every((slot) => !slot.warmup)).toBe(true);
    expect(
      new Set(order.slice(2).map((slot) => `${slot.cell}:${slot.index}`)).size,
    ).toBe(8);
    const measuredCells = order.slice(2).map((slot) => slot.cell);
    expect(measuredCells).not.toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    expect(measuredCells).not.toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
  });

  test("the guardrail runs once per cell of a sweep", async () => {
    const cells = [smallCell({ keys: 3 }), smallCell({ keys: 4 })];
    const results = await runEvalCells(cells, {
      runs: 2,
      warmups: 0,
      seed: 1,
      guardrail: true,
      writeReport: false,
    });
    expect(results.map((cell) => cell.guardrail)).toEqual([
      {
        status: "committed",
        abort: undefined,
        checkedTransitions: COMMITTED_TRANSITIONS,
      },
      {
        status: "committed",
        abort: undefined,
        checkedTransitions: COMMITTED_TRANSITIONS,
      },
    ]);
  });
});

describe("Eval reporter: the report", () => {
  test("the report carries the measured runs, their statistics and the order of the sweep", async () => {
    const reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-report-"));
    try {
      const cell = await runEvalCell(smallCell(), {
        runs: 2,
        warmups: 1,
        seed: 3,
        guardrail: false,
        reportDir,
      });
      const file = cell.reportPath;
      if (file === null) {
        throw new Error("expected a written report");
      }
      expect(path.dirname(file)).toBe(reportDir);
      expect(path.basename(file)).toBe("evm-fabric-K4-C1-N1-Q1.json");
      const report = JSON.parse(readFileSync(file, "utf8")) as {
        meta: Record<string, unknown>;
        runs: EvalRunResult[];
        measuredRuns: number;
        statistics: Record<string, { n: number }>;
        notes: string[];
      };
      expect(report.meta.runs).toBe(2);
      expect(report.meta.warmups).toBe(1);
      expect(report.meta.seed).toBe(3);
      expect(report.meta.guardrail).toBe(false);
      expect(report.meta.order).toHaveLength(3);
      expect(report.runs).toHaveLength(2);
      expect(report.runs.map((run) => run.judge.checks)).toEqual(
        cell.runs.map((run) => run.judge.checks),
      );
      expect(report.measuredRuns).toBe(2);
      expect(report.statistics.totalMs?.n).toBe(2);
      expect(report.notes.join("\n")).toContain("after 1 warm-up runs");
      expect(report.meta.ledger).toBe("evm-fabric");
      expect(
        report.notes.filter((note) => note.startsWith("ledgers:")),
      ).toEqual([
        "ledgers: EVM–Fabric (evm-fabric) on real containerized test ledgers (EVM = Foundry anvil 1.5.1 in Docker; Fabric = FabricTestLedgerV1 2.5.6 LevelDB with multi-tenant ares-kv chaincode via PluginLedgerConnectorFabric)",
      ]);
      expect(report.runs.map((run) => run.baseline)).toEqual([null, null]);
      expect(report.notes.some((note) => note.startsWith("baseline:"))).toBe(
        false,
      );
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("a cell at another level writes its report under a name that carries the level and names the level in its notes; at packed digest the claims are figures of its statistics", async () => {
    const reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-report-"));
    /** What a report says of one of its runs, at a level other than packed. */
    type LevelReport = {
      readonly meta: {
        readonly variables: { readonly migrationGranularity?: string };
      };
      readonly runs: {
        readonly claims: unknown;
        readonly postConditionsOfLevelHold: boolean;
        readonly postConditions: Readonly<Record<string, boolean>>;
      }[];
    };
    try {
      const options = { runs: 2, guardrail: false, reportDir };
      const digest = await runEvalCell(
        smallCell({ migrationGranularity: "digest" }),
        options,
      );
      expect(path.basename(digest.reportPath ?? "")).toBe(
        "evm-fabric-K4-C1-N1-Q1-digest.json",
      );
      expect(path.basename(digest.operationLog ?? "")).toBe(
        "evm-fabric-K4-C1-N1-Q1-digest.operations.jsonl",
      );
      expect(
        digest.notes.filter((note) => note.startsWith("granularity: digest")),
      ).toHaveLength(1);
      expect(digest.notes.some((note) => note.startsWith("claims:"))).toBe(
        false,
      );
      // No claim, no figure of the claims.
      expect(digest.statistics).not.toHaveProperty("claimMs");
      expect(digest.statistics).not.toHaveProperty("claimGasTotal");
      // The report itself carries the level, and what each run came to.
      const report = JSON.parse(
        readFileSync(digest.reportPath ?? "", "utf8"),
      ) as LevelReport;
      expect(report.meta.variables.migrationGranularity).toBe("digest");
      expect(report.runs).toHaveLength(2);
      for (const run of report.runs) {
        expect(run.postConditionsOfLevelHold).toBe(true);
        expect(run.postConditions.targetFinalStateEqualsPlanDigests).toBe(true);
        expect(run.claims).toEqual({
          count: 0,
          refused: 0,
          totalMs: 0,
          gasTotal: null,
        });
      }

      // At packed digest on a target that meters gas: two measured runs,
      // two values of each figure of the claims.
      const packedDigest = await runEvalCell(
        smallCell({
          direction: "fabric-to-besu",
          migrationGranularity: "packed-digest",
        }),
        options,
      );
      expect(path.basename(packedDigest.reportPath ?? "")).toBe(
        "fabric-evm-K4-C1-N1-Q1-packed-digest.json",
      );
      expect(
        packedDigest.notes.filter((note) =>
          note.startsWith("granularity: packed-digest"),
        ),
      ).toHaveLength(1);
      expect(
        packedDigest.notes.filter((note) => note.startsWith("claims:")),
      ).toHaveLength(1);
      const claimGas = packedDigest.runs.map((run) => run.claims.gasTotal);
      expect(packedDigest.statistics.claimMs?.n).toBe(2);
      expect(packedDigest.statistics.claimGasTotal?.n).toBe(2);
      expect(packedDigest.statistics.claimGasTotal?.median).toBe(
        ((claimGas[0] ?? 0) + (claimGas[1] ?? 0)) / 2,
      );
      // On a target that meters no gas, the duration of the claims is a
      // figure and their gas is not.
      const unmetered = await runEvalCell(
        smallCell({ migrationGranularity: "packed-digest" }),
        { ...options, runs: 1 },
      );
      expect(unmetered.statistics.claimMs?.n).toBe(1);
      expect(unmetered.statistics).not.toHaveProperty("claimGasTotal");

      // At the default level no note names a level, and the claims are no
      // figure: nothing changed for the cells that were always run.
      const packed = await runEvalCell(smallCell(), { ...options, runs: 1 });
      expect(packed.notes.some((note) => note.startsWith("granularity:"))).toBe(
        false,
      );
      expect(packed.statistics).not.toHaveProperty("claimMs");
      expect(packed.statistics).not.toHaveProperty("claimGasTotal");
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("the directory of the reports by default is local/ at the root of the repository", () => {
    const directory = defaultReportDir();
    expect(directory).toBe(
      path.resolve(__dirname, "../../../../../../local/reports/eval"),
    );
    expect(directory.split(path.sep)).toContain("local");
    // Six levels above the reporter is the root of the repository, a
    // worktree or the repository itself.
    expect(existsSync(path.resolve(__dirname, "../../../../../../.git"))).toBe(
      true,
    );
  });
});

describe("Eval reporter: the asset of the cell", () => {
  test("ASSET, HOLDERS and KEYS are read from the environment; an unknown asset is refused", () => {
    const before = {
      asset: process.env.ASSET,
      holders: process.env.HOLDERS,
      keys: process.env.KEYS,
    };
    try {
      delete process.env.ASSET;
      delete process.env.HOLDERS;
      delete process.env.KEYS;
      // The oracle is the asset when the environment names none, and
      // HOLDERS counts nothing for it; its records are ten.
      const oracle = readEvalEnvVars("besu-to-fabric");
      expect(oracle.asset).toBe("oracle");
      expect(oracle.holdersPerContract).toBeUndefined();
      expect(oracle.keys).toBe(10);

      process.env.ASSET = "token";
      process.env.HOLDERS = "4";
      // KEYS counts the records of the oracle: the token has none, so it
      // names none and may be left out or set to zero.
      expect(readEvalEnvVars("fabric-to-besu")).toMatchObject({
        asset: "token",
        holdersPerContract: 4,
        keys: 0,
      });
      process.env.KEYS = "0";
      expect(readEvalEnvVars("fabric-to-besu").keys).toBe(0);
      process.env.ASSET = "oracle";
      expect(() => readEvalEnvVars("besu-to-fabric")).toThrow(
        /KEYS must be an integer >= 1, got 0/,
      );

      process.env.ASSET = "nft";
      expect(() => readEvalEnvVars("besu-to-fabric")).toThrow(
        /ASSET must be oracle or token/,
      );
    } finally {
      if (before.asset === undefined) {
        delete process.env.ASSET;
      } else {
        process.env.ASSET = before.asset;
      }
      if (before.holders === undefined) {
        delete process.env.HOLDERS;
      } else {
        process.env.HOLDERS = before.holders;
      }
      if (before.keys === undefined) {
        delete process.env.KEYS;
      } else {
        process.env.keys = before.keys;
      }
    }
  });

  test("GRANULARITY is read from the environment: the default level when it names none, a level an escrow stores, and nothing else", () => {
    const before = process.env.GRANULARITY;
    try {
      delete process.env.GRANULARITY;
      // The cell runs at the default level, and its variables do not name
      // it: the report keeps the name it always had.
      expect(readEvalEnvVars("besu-to-fabric")).not.toHaveProperty(
        "migrationGranularity",
      );
      for (const level of LEVELS) {
        process.env.GRANULARITY = level;
        expect(readEvalEnvVars("fabric-to-besu").migrationGranularity).toBe(
          level,
        );
      }
      // The level of the whole history is one no escrow stores, and so is
      // anything else: both are refused before a cell is built.
      process.env.GRANULARITY = "full";
      expect(() => readEvalEnvVars("besu-to-fabric")).toThrow(
        /GRANULARITY must be packed, digest or packed-digest, got full/,
      );
      process.env.GRANULARITY = "DIGEST";
      expect(() => readEvalEnvVars("besu-to-fabric")).toThrow(
        /GRANULARITY must be packed, digest or packed-digest, got DIGEST/,
      );
    } finally {
      if (before === undefined) {
        delete process.env.GRANULARITY;
      } else {
        process.env.GRANULARITY = before;
      }
    }
  });

  test("LEDGER is read from the environment: omitted when unset, one of the four real pairs when set, and nothing else", () => {
    const before = process.env.LEDGER;
    try {
      delete process.env.LEDGER;
      expect(readEvalEnvVars("besu-to-fabric")).not.toHaveProperty("ledger");
      process.env.LEDGER = "evm-fabric";
      expect(readEvalEnvVars("besu-to-fabric").ledger).toBe("evm-fabric");
      process.env.LEDGER = "evm-evm";
      expect(readEvalEnvVars("fabric-to-besu").ledger).toBe("evm-evm");
      process.env.LEDGER = "fabric-fabric";
      expect(readEvalEnvVars("fabric-to-besu").ledger).toBe("fabric-fabric");
      // Simulated and unknown ledgers are refused before a cell is built.
      process.env.LEDGER = "simulated";
      expect(() => readEvalEnvVars("besu-to-fabric")).toThrow(
        /LEDGER must be evm-evm, evm-fabric, fabric-evm, fabric-fabric, got simulated/,
      );
    } finally {
      if (before === undefined) {
        delete process.env.LEDGER;
      } else {
        process.env.LEDGER = before;
      }
    }
  });

  test("a cell of the token asset runs the checks of the token, and none of the oracle", async () => {
    const cell = await runEvalCell(
      smallCell({
        asset: "token",
        keys: 0,
        contracts: 2,
        holdersPerContract: 3,
      }),
      { runs: 1, guardrail: false, writeReport: false },
    );
    expect(cell.runs).toHaveLength(1);
    const run = cell.runs[0];
    if (run === undefined) {
      throw new Error("expected one measured run");
    }
    expect(run.status).toBe("committed");
    expect(run.postConditions.targetFinalStateEqualsScope).toBe(true);
    expect(run.postConditions.sourceFrozenMigrated).toBe(true);
    // The balances of the target serve the balances of the source.
    expect(run.postConditions.tokenBalancesServeSource).toBe(true);
    expect(run.transcript.tokenLiveness).toEqual({
      sampledBalancesOk: 3,
      sampledBalancesTotal: 3,
    });
    // Six balances, in two tokens: one staged transaction each at pack.
    expect(run.throughputs.keyCount).toBe(6);
    expect(run.throughputs.stagedTxCount).toBe(6);
    // The checks of the oracle did not run.
    expect(run.postConditions.oracleRecordsServeExactPayloads).toBe(false);
    expect(run.postConditions.oracleNonceMatchesSource).toBe(false);
    expect(run.postConditions.oracleRolesReestablished).toBe(false);
    expect(run.transcript.oracleRoleGrants).toEqual([]);
    expect(cell.notes.join("\n")).toContain("migration tokens");
  });

  test("a cell of the oracle asset runs the checks of the oracle, and none of the token", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    const run = cell.runs[0];
    if (run === undefined) {
      throw new Error("expected one measured run");
    }
    expect(run.postConditions.oracleRecordsServeExactPayloads).toBe(true);
    expect(run.postConditions.oracleRolesReestablished).toBe(true);
    expect(run.postConditions.tokenBalancesServeSource).toBe(false);
    expect(run.transcript.tokenLiveness).toEqual({
      sampledBalancesOk: 0,
      sampledBalancesTotal: 0,
    });
  });

  test("the report of a token cell is named apart from that of an oracle cell, and apart from that of another holder count or level", () => {
    const oracle = evalReportFileName(smallCell());
    expect(oracle).toBe("evm-fabric-K4-C1-N1-Q1.json");
    expect(
      evalReportFileName(
        smallCell({ asset: "token", keys: 0, holdersPerContract: 3 }),
      ),
    ).toBe("evm-fabric-token-H3-K0-C1-N1-Q1.json");
    expect(
      evalReportFileName(
        smallCell({ asset: "token", keys: 0, holdersPerContract: 10 }),
      ),
    ).not.toBe(
      evalReportFileName(
        smallCell({ asset: "token", keys: 0, holdersPerContract: 3 }),
      ),
    );
    expect(evalReportFileName(smallCell({ asset: "token", keys: 0 }))).toBe(
      "evm-fabric-token-H10-K0-C1-N1-Q1.json",
    );
    expect(
      evalReportFileName(smallCell({ migrationGranularity: "digest" })),
    ).toBe("evm-fabric-K4-C1-N1-Q1-digest.json");
    expect(
      evalReportFileName(smallCell({ migrationGranularity: "packed-digest" })),
    ).toBe("evm-fabric-K4-C1-N1-Q1-packed-digest.json");
    expect(
      evalReportFileName(
        smallCell({
          asset: "token",
          keys: 0,
          holdersPerContract: 3,
          migrationGranularity: "digest",
          conflicts: 2,
        }),
      ),
    ).toBe("evm-fabric-token-H3-K0-C1-N1-Q1-digest-D2.json");
    expect(evalReportFileName(smallCell({ ledger: "evm-evm" }))).toBe(
      "evm-evm-K4-C1-N1-Q1.json",
    );
    expect(
      evalReportFileName(
        smallCell({ ledger: "evm-evm", migrationGranularity: "digest" }),
      ),
    ).toBe("evm-evm-K4-C1-N1-Q1-digest.json");
    expect(
      evalReportFileName(
        smallCell({ ledger: "evm-evm", conflicts: 2, abortAt: "agree" }),
      ),
    ).toBe("evm-evm-K4-C1-N1-Q1-D2-abort-agree.json");
    expect(evalReportFileName(smallCell({ ledger: "evm-fabric" }))).toBe(
      oracle,
    );
    expect(
      evalReportFileName(smallCell({ migrationGranularity: "packed" })),
    ).toBe(oracle);
  });
});

describe("Eval reporter: the ledger of a cell and its scenario factory", () => {
  afterEach(() => {
    jest.mocked(nodeScenarioFactory).mockReset();
    jest.mocked(evalRealScenario.buildEvalRealScenario).mockReset();
    jest.mocked(evalBlockLedgers.startBlockLedgers).mockReset();
  });

  test("a scenarioFactory builds the scenario of every run of a cell and of its twin, whatever ledger the cell names", async () => {
    const vars = smallCell({ ledger: "evm-evm", keys: 3 });
    const built: EvalEnvVariables[] = [];
    const scenarioFactory: EvalScenarioFactory = (variables) => {
      built.push(variables);
      return buildEvalScenario(variables);
    };
    const cell = await runEvalCell(vars, {
      runs: 2,
      warmups: 1,
      scenarioFactory,
      writeReport: false,
    });
    // One scenario per slot of the sweep, the warm-up run included, and
    // one for the twin, each built from the variables of the cell.
    expect(built).toHaveLength(4);
    expect(built.every((variables) => variables === vars)).toBe(true);
    expect(cell.runs.map((run) => run.status)).toEqual([
      "committed",
      "committed",
    ]);
    expect(cell.guardrail).toEqual({
      status: "committed",
      abort: undefined,
      checkedTransitions: COMMITTED_TRANSITIONS,
    });
  });

  test("the scenario a factory builds is the one that runs, in the measured runs and in the twin alike", async () => {
    // The factory seeds one record more than the variables of the cell
    // ask: the runs stage it.
    const vars = smallCell({ keys: 3 });
    let built = 0;
    const scenarioFactory: EvalScenarioFactory = (variables) => {
      built += 1;
      return buildEvalScenario({ ...variables, keys: variables.keys + 1 });
    };
    const cell = await runEvalCell(vars, {
      runs: 1,
      scenarioFactory,
      writeReport: false,
    });
    // One scenario for the measured run and one for the twin.
    expect(built).toBe(2);
    // Four records and the nonce, what the factory seeded; the variables
    // of the cell asked for three.
    expect(cell.runs[0]?.throughputs.keyCount).toBe(5);
    expect(cell.variables.keys).toBe(3);
  });

  test("by default a cell opens a per-block real-ledger session once, builds each run's scenario on it, and closes the session when the block ends", async () => {
    const vars = smallCell({ ledger: "evm-evm", keys: 3 });
    const built: EvalScenarioVariables[] = [];
    let released = 0;
    let closedSession = 0;
    let runCounter = 0;
    const fakeSession: evalBlockLedgers.BlockLedgerSession = {
      pair: "evm-evm",
      blockName: "evm-evm-K3-C1-N1-Q1",
      sessionTag: "s1",
      manifestLedgers: [],
      openRunAnvil: async () => {
        throw new Error(
          "unexpected openRunAnvil in mocked buildEvalRealScenario",
        );
      },
      nextRunBinding: () => {
        runCounter += 1;
        return {
          sourceInstanceId: "anvil-1",
          targetInstanceId: "anvil-1",
          runNamespacePrefix: `s1_r${runCounter}`,
        };
      },
      close: async () => {
        closedSession += 1;
      },
    };
    jest
      .mocked(evalBlockLedgers.startBlockLedgers)
      .mockResolvedValue(fakeSession);
    jest
      .mocked(evalRealScenario.buildEvalRealScenario)
      .mockImplementation(async (variables) => {
        built.push(variables);
        const scenario = await buildEvalScenario(variables);
        return {
          ...scenario,
          pair: "evm-evm",
          ledgerInstanceRefs: {
            sourceInstanceId: "anvil-1",
            targetInstanceId: "anvil-1",
            runNamespacePrefix: "s1_r1",
          },
          dispose: async () => {
            released += 1;
          },
        };
      });
    const cell = await runEvalCellReal(vars, {
      runs: 2,
      warmups: 1,
      writeReport: false,
    });
    expect(evalBlockLedgers.startBlockLedgers).toHaveBeenCalledTimes(1);
    expect(closedSession).toBe(1);
    expect(built).toEqual([vars, vars, vars, vars]);
    expect(released).toBe(4);
    expect(cell.runs.map((run) => run.status)).toEqual([
      "committed",
      "committed",
    ]);
    expect(cell.guardrail).toMatchObject({
      status: "committed",
      checkedTransitions: COMMITTED_TRANSITIONS,
    });
  });

  test("the default factory refuses a ledger it knows nothing of, naming it: such a cell would else run on the wrong pair without a word", () => {
    expect(() =>
      defaultScenarioFactory({ ...smallCell(), ledger: "testnet" as never }),
    ).toThrow(
      'the ledger "testnet" is not a valid ledger pair (evm-evm, evm-fabric, fabric-evm, fabric-fabric)',
    );
    expect(() =>
      defaultScenarioFactory({ ...smallCell(), ledger: "simulated" as never }),
    ).toThrow(
      'the ledger "simulated" is not a valid ledger pair (evm-evm, evm-fabric, fabric-evm, fabric-fabric)',
    );
  });
});

describe("Eval reporter: every scenario is released once it is no longer used", () => {
  /**
   * A factory over the builder of the simulation whose every scenario
   * reports when it is built and when it is released, and what its escrow
   * held when it was: released after its run, the scenario of a committed
   * run finds its escrow committed, and at packed digest claimed whole.
   */
  function trackingFactory(): {
    readonly factory: EvalScenarioFactory;
    /** `built-N` and `disposed-N`, in the order they happened. */
    readonly events: string[];
    /** What the escrow of each scenario held when it was released, in the order of release. */
    readonly escrowAtRelease: {
      readonly committed: boolean;
      readonly claimed: number;
    }[];
    /** The `dispose` of every scenario, in the order they were built. */
    readonly disposers: jest.Mock[];
  } {
    const events: string[] = [];
    const escrowAtRelease: {
      committed: boolean;
      claimed: number;
    }[] = [];
    const disposers: jest.Mock[] = [];
    let built = 0;
    return {
      events,
      escrowAtRelease,
      disposers,
      factory: async (variables) => {
        const scenario = await buildEvalScenario(variables);
        built += 1;
        const index = built;
        events.push(`built-${index}`);
        const dispose = jest.fn(async () => {
          events.push(`disposed-${index}`);
          escrowAtRelease.push({
            committed: await scenario.target.target.isCommitted(),
            claimed: await scenario.target.target.claimedCount(),
          });
        });
        disposers.push(dispose);
        return { ...scenario, dispose };
      },
    };
  }

  test("after the warm-up runs, the measured runs and the twin: one release per scenario, each once its run and its claims were over", async () => {
    const { factory, events, escrowAtRelease, disposers } = trackingFactory();
    const cell = await runEvalCell(
      smallCell({
        direction: "fabric-to-besu",
        migrationGranularity: "packed-digest",
      }),
      {
        runs: 2,
        warmups: 1,
        seed: 3,
        scenarioFactory: factory,
        writeReport: false,
      },
    );
    // As many scenarios released as built: the warm-up run, the two
    // measured runs and the twin. Each is released right after its use,
    // before the next one is built.
    expect(disposers).toHaveLength(4);
    expect(events).toEqual([
      "built-1",
      "disposed-1",
      "built-2",
      "disposed-2",
      "built-3",
      "disposed-3",
      "built-4",
      "disposed-4",
    ]);
    for (const dispose of disposers) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }
    // Released after the run, not before it: the escrow of every scenario
    // was committed when its scenario was released. The claims of the
    // driver are the last thing a measured run does with its scenario: the
    // escrow was claimed whole (five entries) when each slot's scenario was
    // released, and holds no claim after the twin, which makes none.
    expect(escrowAtRelease).toEqual([
      { committed: true, claimed: 5 },
      { committed: true, claimed: 5 },
      { committed: true, claimed: 5 },
      { committed: true, claimed: 0 },
    ]);
    expect(cell.runs.map((run) => run.status)).toEqual([
      "committed",
      "committed",
    ]);
  });

  test("when the run aborts: the scenario of every aborted run is released, and that of the twin", async () => {
    const { factory, events, escrowAtRelease } = trackingFactory();
    const cell = await runEvalCell(smallCell({ abortAt: "agree" }), {
      runs: 2,
      scenarioFactory: factory,
      writeReport: false,
    });
    expect(events).toEqual([
      "built-1",
      "disposed-1",
      "built-2",
      "disposed-2",
      "built-3",
      "disposed-3",
    ]);
    expect(escrowAtRelease).toEqual([
      { committed: false, claimed: 0 },
      { committed: false, claimed: 0 },
      { committed: false, claimed: 0 },
    ]);
    expect(cell.runs.map((run) => run.status)).toEqual(["aborted", "aborted"]);
    expect(cell.guardrail).toMatchObject({ status: "aborted" });
  });

  test("when the run throws: the scenario is released all the same, and the failure is the one reported", async () => {
    const { factory, events } = trackingFactory();
    // A claim of the driver that fails as a port fails, after the run: the
    // cell throws out of its first slot.
    const claim = jest
      .spyOn(BesuEscrowTarget.prototype, "claim")
      .mockRejectedValue(new Error("the node did not answer the claim"));
    try {
      await expect(
        runEvalCell(
          smallCell({
            direction: "fabric-to-besu",
            migrationGranularity: "packed-digest",
          }),
          {
            runs: 2,
            warmups: 1,
            scenarioFactory: factory,
            writeReport: false,
          },
        ),
      ).rejects.toThrow("the node did not answer the claim");
      // The scenario of the slot was released; the sweep stopped there, so
      // no other scenario was built, and no twin.
      expect(events).toEqual(["built-1", "disposed-1"]);
    } finally {
      claim.mockRestore();
    }
  });
});

/** What a contract of the test holds, and at which heights it was asked for it: the entries given, and the heights recorded. */
function contractOf(
  entries: Readonly<Record<string, string>>,
  askedAt: number[] = [],
): MigrationCapableContract {
  return {
    ledgerId: "ledger-of-the-test",
    contractId: "contract-of-the-test",
    blockNumber: async () => 0n,
    state: async (height) => {
      askedAt.push(height ?? -1);
      const keys = Object.keys(entries);
      return {
        keys,
        values: keys.map((key) => entries[key] as string),
        root: "00",
        entries: new Map(Object.entries(entries)),
      };
    },
    snapshotState: async () => ({
      taken: true,
      root: "0x00",
      entryCount: 0,
      height: 0,
    }),
    isFrozen: async () => false,
    isDecommissioned: async () => false,
    freeze: async () => ({ transactionHash: "0x00" }),
    unfreeze: async () => ({ transactionHash: "0x00" }),
    snapshot: async () => ({ transactionHash: "0x00" }),
    decommission: async () => ({ transactionHash: "0x00" }),
    probeWrite: async () => ({ transactionHash: "0x00" }),
    isRefusal: () => false,
    isFrozenRefusal: () => false,
  };
}

describe("Eval reporter: what a run costs on the target", () => {
  test("on a node: the transactions the ledger of the escrow reports, the bytes of their calldata as the node holds them, and their gas by entry point", async () => {
    const vars = smallCell({ direction: "fabric-to-besu", ledger: "evm-evm" });
    const { scenarioFactory, costsOf } = nodeCellOf();
    // The node of the test holds every transaction with the calldata the
    // test gives it: a hundred bytes, four more for each transaction after
    // the first, under the hashes the ledger of the test reports.
    const restore = serveTransactionsOverFetch(
      (hash) => 100 + 4 * Number(BigInt(hash) - 1n),
    );
    try {
      const cell = await runEvalCell(vars, {
        runs: 1,
        guardrail: false,
        writeReport: false,
        scenarioFactory,
      });
      const run = cell.runs[0];
      const costs = costsOf[0];
      if (run === undefined || costs === undefined) {
        throw new Error("expected one measured run on the node");
      }
      expect(costs.map((cost) => cost.entryPoint)).toEqual([
        "prepare",
        "storeBatch",
        "storeBatch",
        "approve",
        "commit",
      ]);
      expect(run.costs.targetTxCount).toBe(5);
      expect(run.costs.deploymentGas).toBe(765_432);
      expect(run.costs.targetGasTotal).toBe(
        20_000 + 20_001 + 20_002 + 20_003 + 20_004,
      );
      expect(run.costs.targetGasByMethod).toMatchObject({
        prepare: 20_000,
        storeBatch: 20_001 + 20_002,
        approve: 20_003,
        commit: 20_004,
      });
    } finally {
      restore();
    }
  });

  test("on a node the gas of the claims is that of their receipts, apart from the transactions and the gas of the run", async () => {
    const vars = smallCell({
      direction: "fabric-to-besu",
      ledger: "evm-evm",
      migrationGranularity: "packed-digest",
    });
    const { scenarioFactory, costsOf } = nodeCellOf();
    const restore = serveTransactionsOverFetch(() => 4);
    try {
      const cell = await runEvalCell(vars, {
        runs: 1,
        guardrail: false,
        writeReport: false,
        scenarioFactory,
      });
      const run = cell.runs[0];
      const costs = costsOf[0] ?? [];
      if (run === undefined) {
        throw new Error("expected one measured run on the node");
      }
      // The prepare, two blocks of entries, the approval and the commit;
      // then the five claims, which the costs of the run leave out.
      expect(costs.map((cost) => cost.entryPoint)).toEqual([
        "prepare",
        "storeBatch",
        "storeBatch",
        "approve",
        "commit",
        "claim",
        "claim",
        "claim",
        "claim",
        "claim",
      ]);
      expect(run.costs.targetTxCount).toBe(5);
      expect(run.costs.targetGasTotal).toBe(
        20_000 + 20_001 + 20_002 + 20_003 + 20_004,
      );
      // The five transactions the run sent, four bytes of calldata each.
      expect(run.costs.targetWrittenBytes).toBe(5 * 4);
      expect(run.costs.targetGasByMethod).not.toHaveProperty("claim");
      expect(run.claims).toEqual({
        count: 5,
        refused: 0,
        totalMs: expect.any(Number),
        gasTotal: 20_005 + 20_006 + 20_007 + 20_008 + 20_009,
      });
    } finally {
      restore();
    }
  });

  test("on a simulated Besu target, the bytes written are those the facade of the target counted over the run", async () => {
    const targets: {
      readonly ledger: SimulatedBesuLedger;
      readonly before: number;
    }[] = [];
    const scenarioFactory: EvalScenarioFactory = async (variables) => {
      const scenario = await buildEvalScenario(variables);
      const facade = scenario.target.facade;
      if (
        facade.kind !== "besu" ||
        !(facade.besu instanceof SimulatedBesuLedger)
      ) {
        throw new Error("expected a simulated Besu target");
      }
      targets.push({
        ledger: facade.besu,
        before: facade.besu.simulatedCore.writtenBytes,
      });
      return scenario;
    };
    const cell = await runEvalCell(
      smallCell({ direction: "fabric-to-besu", keys: 12 }),
      { runs: 1, guardrail: false, writeReport: false, scenarioFactory },
    );
    const target = targets[0];
    if (target === undefined) {
      throw new Error("expected one scenario on a simulated Besu target");
    }
    // Thirteen entries written to the escrow during the run: the count of
    // the facade rose by their bytes, and by nothing the seeding wrote.
    const written = target.ledger.simulatedCore.writtenBytes - target.before;
    expect(written).toBeGreaterThan(0);
    expect(cell.runs[0]?.costs.targetWrittenBytes).toBe(written);
  });
});

describe("Eval reporter: a cell on a local node", () => {
  // The reporter reads the transactions of the run off the node for their
  // calldata: the node of the test answers that, and nothing else.
  let restoreFetch: () => void;
  beforeEach(() => {
    restoreFetch = serveTransactionsOverFetch(() => 4);
  });
  afterEach(() => {
    restoreFetch();
  });

  /** A report of a node cell, as the tests below read it. */
  type NodeReport = {
    readonly meta: {
      readonly ledger: string;
      readonly variables: { readonly ledger?: string };
    };
    readonly runs: { readonly baseline: unknown }[];
    readonly statistics: Record<string, { readonly n: number }>;
    readonly guardrail: unknown;
    readonly notes: string[];
  };

  test("the report names the ledger of the cell and says what its ledgers are", async () => {
    const reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-report-"));
    const vars = smallCell({ direction: "fabric-to-besu", ledger: "evm-evm" });
    const { scenarioFactory } = nodeCellOf();
    try {
      const cell = await runEvalCell(vars, {
        runs: 1,
        scenarioFactory,
        reportDir,
      });
      const ledgersNote =
        "ledgers: EVM–EVM (evm-evm) on real containerized test ledgers (EVM = Foundry anvil 1.5.1 in Docker; Fabric = FabricTestLedgerV1 2.5.6 LevelDB with multi-tenant ares-kv chaincode via PluginLedgerConnectorFabric)";
      expect(cell.notes.filter((note) => note.startsWith("ledgers:"))).toEqual([
        ledgersNote,
      ]);
      const report = JSON.parse(
        readFileSync(cell.reportPath ?? "", "utf8"),
      ) as NodeReport;
      expect(report.meta.ledger).toBe("evm-evm");
      expect(report.meta.variables.ledger).toBe("evm-evm");
      expect(report.notes).toContain(ledgersNote);
      expect(path.basename(cell.reportPath ?? "")).toBe(
        "evm-evm-K4-C1-N1-Q1.json",
      );
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("after every measured run that committed, its claims over, the baseline of the single operator is taken, and it is a figure of the statistics", async () => {
    const vars = smallCell({
      direction: "fabric-to-besu",
      ledger: "evm-evm",
      migrationGranularity: "packed-digest",
    });
    const { scenarioFactory } = nodeCellOf();
    /** What the escrow of a scenario held when the baseline was taken of it. */
    const takenOf: {
      readonly outcome: string;
      readonly committed: boolean;
      readonly claimed: number;
    }[] = [];
    jest
      .mocked(measureNodeBaseline)
      .mockImplementation(async (ofRun, committed) => {
        takenOf.push({
          outcome: committed.status,
          committed: await ofRun.target.target.isCommitted(),
          claimed: await ofRun.target.target.claimedCount(),
        });
        return { ...BASELINE, latencyMs: 10 + takenOf.length };
      });
    const cell = await runEvalCell(vars, {
      runs: 2,
      warmups: 1,
      scenarioFactory,
      writeReport: false,
    });
    // The two measured runs alone, the warm-up run taking none: a baseline
    // after each committed run, handed the outcome of that run, and taken
    // once the run and the claims of the driver were over (the escrow
    // claimed whole).
    expect(takenOf).toEqual([
      { outcome: "committed", committed: true, claimed: 5 },
      { outcome: "committed", committed: true, claimed: 5 },
    ]);
    expect(cell.runs.map((run) => run.baseline?.latencyMs).sort()).toEqual([
      11, 12,
    ]);
    for (const run of cell.runs) {
      expect(run.baseline).toEqual({
        ...BASELINE,
        latencyMs: run.baseline?.latencyMs,
      });
    }
    // The figures of the baseline rest on the two measured runs.
    expect(cell.statistics.baselineMs).toMatchObject({
      n: 2,
      median: 11.5,
      min: 11,
      max: 12,
    });
    expect(cell.statistics.baselineGasTotal).toMatchObject({
      n: 2,
      median: 450_000,
    });
    expect(cell.statistics.baselineTxCount).toMatchObject({ n: 2, median: 5 });
    const notes = cell.notes.filter((note) => note.startsWith("baseline:"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(
      "after each measured run that committed, outside its timed window",
    );
    expect(notes[0]).toContain(
      "it is not taken after a warm-up run, whose result is discarded",
    );
  });

  test("a warm-up run takes no baseline and a measured run does: it is taken for the scenario of the measured slot alone", async () => {
    const built: BuiltEvalScenario[] = [];
    const scenarioFactory: EvalScenarioFactory = async (variables) => {
      const { scenario } = await nodeLookingScenario(variables);
      built.push(scenario);
      return scenario;
    };
    const cell = await runEvalCell(smallCell({ ledger: "evm-evm" }), {
      runs: 1,
      warmups: 2,
      scenarioFactory,
      writeReport: false,
    });
    // The scenarios were built as the slots ran: the two warm-up runs
    // first, then the measured run, then the twin of the guardrail.
    expect(built).toHaveLength(4);
    // The baseline was taken once, for the scenario of the measured run:
    // for neither warm-up run's, whose results are discarded, nor for the
    // twin's.
    expect(measureNodeBaseline).toHaveBeenCalledTimes(1);
    const [ofRun] = jest.mocked(measureNodeBaseline).mock.calls[0] ?? [];
    expect(ofRun).toBe(built[2]);
    expect(cell.runs).toHaveLength(1);
    expect(cell.runs[0]?.baseline).toEqual(BASELINE);
    expect(cell.statistics.baselineMs?.n).toBe(1);
  });

  test("a run that aborts takes no baseline, and a cell of such runs has no figure of the baseline", async () => {
    const vars = smallCell({
      ledger: "evm-evm",
      abortAt: "agree",
    });
    const { scenarioFactory } = nodeCellOf();
    const cell = await runEvalCell(vars, {
      runs: 1,
      scenarioFactory,
      writeReport: false,
    });
    expect(measureNodeBaseline).not.toHaveBeenCalled();
    expect(cell.runs[0]?.baseline).toBeNull();
    for (const figure of [
      "baselineMs",
      "baselineGasTotal",
      "baselineTxCount",
    ]) {
      expect(cell.statistics).not.toHaveProperty(figure);
    }
  });
});

describe("The baseline of a cell on a local node: the source it reads", () => {
  test("one token is the whole source: its balances are read under the bare addresses of their holders, as the scope names them", async () => {
    const scenario = await buildEvalScenario(
      smallCell({
        asset: "token",
        keys: 0,
        contracts: 1,
        holdersPerContract: 2,
      }),
    );
    const source = baselineSourceOf(scenario);
    expect(source.ledgerId).toBe(scenario.source.ledgerId);
    // Read at the cut-off height of the scenario, as the baseline of a run is.
    const state = await source.readState(scenario.config.cutoffHeight);
    expect(Object.fromEntries(state)).toEqual(scenario.expectedFinalState);
    expect([...state.keys()].sort()).toEqual(scenario.config.scope);
  });

  test("several tokens qualify the balance of every holder by the name of its token", async () => {
    const scenario = await buildEvalScenario(
      smallCell({
        asset: "token",
        keys: 0,
        contracts: 2,
        holdersPerContract: 2,
      }),
    );
    const state = await baselineSourceOf(scenario).readState(
      scenario.config.cutoffHeight,
    );
    expect(Object.fromEntries(state)).toEqual(scenario.expectedFinalState);
    expect([...state.keys()].sort()).toEqual(scenario.config.scope);
    expect([...state.keys()].every((key) => key.includes("/"))).toBe(true);
  });

  test("the namespaces of the oracle qualify their keys by their name, and every contract is read at the height given", async () => {
    const base = await buildEvalScenario(smallCell());
    const askedAt: number[] = [];
    const scenario: BuiltEvalScenario = {
      ...base,
      sourceDescriptor: {
        ...base.sourceDescriptor,
        contracts: {
          ...base.sourceDescriptor.contracts,
          kv: [
            { name: "satp-oracle", contractId: "ares-kv-satp-oracle" },
            { name: "satp-oracle-2", contractId: "ares-kv-satp-oracle-2" },
          ],
        },
      },
      source: {
        ...base.source,
        capability: (name: string) =>
          contractOf(
            name === "satp-oracle"
              ? { "record-a": "value-a" }
              : { "record-b": "value-b", nonce: "2" },
            askedAt,
          ),
      },
      token: null,
      expectedFinalState: {
        "satp-oracle/record-a": "value-a",
        "satp-oracle-2/record-b": "value-b",
        "satp-oracle-2/nonce": "2",
      },
    };
    const state = await baselineSourceOf(scenario).readState(17);
    expect(Object.fromEntries(state)).toEqual(scenario.expectedFinalState);
    expect(askedAt).toEqual([17, 17]);
  });
});

/** The URL of the node the facades of the tests name: no test of the unit tier reaches a node. */
const NODE_URL = "http://node.test";

/** The account that writes on the node of a scenario, as the scenarios name it. */
const NODE_WRITER = evalNodeScenario.nodeAccount("writer");

/** A run that committed: what the baseline of a node is taken after. */
type CommittedRun = Extract<AresRunOutcome, { status: "committed" }>;

/**
 * A scenario of the simulation whose target reports as a ledger on a node,
 * waiting as told for its receipts, and the outcome of its run, which
 * commits: what the baseline of a node is taken after. The run is the
 * simulation's; the facade of the target alone is the node's.
 */
async function committedOnNodeWaiting(
  variables: EvalEnvVariables,
  receiptWaiting?: ReceiptWaiting,
): Promise<{
  readonly scenario: BuiltEvalScenario;
  readonly committed: CommittedRun;
}> {
  const base = await buildEvalScenario(variables);
  const facade: NodeLedgerFacade = {
    kind: "node",
    url: NODE_URL,
    chainId: 1,
    ...(receiptWaiting === undefined ? {} : { receiptWaiting }),
    blockNumber: async () => 0n,
  };
  const scenario: BuiltEvalScenario = {
    ...base,
    target: { ...base.target, facade },
  };
  const outcome = await new AresMigrationRun({
    config: scenario.config,
    members: scenario.members,
    pubKeyring: scenario.pubKeyring,
    sourceAnchor: scenario.source.anchor,
    targetLedger: scenario.target.target,
    rounds: scenario.roundsPolicy,
  }).execute();
  if (outcome.status !== "committed") {
    throw new Error(`expected the run to commit; it ${outcome.status}`);
  }
  return { scenario, committed: outcome };
}

/** The baseline of a node as it is, reached past the mock of the file. */
function realMeasureNodeBaseline(): typeof measureNodeBaseline {
  return jest.requireActual<typeof import("./utils/eval-baseline")>(
    "./utils/eval-baseline",
  ).measureNodeBaseline;
}

/**
 * The store of the baseline as the tests stand it up for the one the node
 * deploys: it keeps what was written to it and reports a receipt, of a
 * thousand units of gas, for each write.
 */
function stoodUpStore(): {
  readonly store: JsonRpcKvStore;
  readonly written: Map<string, string>;
  readonly receipts: EvmReceipt[];
} {
  const written = new Map<string, string>();
  const receipts: EvmReceipt[] = [];
  return {
    written,
    receipts,
    store: {
      put: async (key: string, value: string) => {
        written.set(key, value);
        receipts.push(receiptOf(1_000n, receipts.length));
      },
      get: async (key: string) => written.get(key) ?? "",
      getMany: async (keys: readonly string[]) =>
        keys.map((key) => written.get(key) ?? ""),
      writeReceipts: () => receipts,
    } as unknown as JsonRpcKvStore,
  };
}

describe("The baseline of a cell on a local node: how its store is told to wait", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("takes the waiting off the facade of the node and tells it to the store it deploys: the pause and the wait of the escrow of the run, and no other", async () => {
    const receiptWaiting = { receiptPauseMs: 2, receiptWaitMs: 60_000 };
    const { scenario, committed } = await committedOnNodeWaiting(
      smallCell({ ledger: "evm-evm" }),
      receiptWaiting,
    );
    const { store, written, receipts } = stoodUpStore();
    const creationCode = new Uint8Array([0x60, 0x00]);
    const deploy = jest
      .spyOn(JsonRpcKvStore, "deploy")
      .mockResolvedValue({ store, receipt: receiptOf(0n, 99) });
    jest
      .spyOn(localEvmNode, "plainStoreCreationCode")
      .mockReturnValue(creationCode);

    const baseline = await realMeasureNodeBaseline()(scenario, committed);

    // One store, deployed on the node of the facade for the ledger of the
    // target, in the name of the writer of a scenario, over the creation
    // code of the plain store, and told to wait exactly as the facade says:
    // the waiting the escrow of the scenario used, not a second constant.
    expect(deploy).toHaveBeenCalledTimes(1);
    const [options, code] = deploy.mock.calls[0] ?? [];
    expect(options?.ledgerId).toBe(scenario.target.ledgerId);
    expect(options?.url).toBe(NODE_URL);
    expect(options?.chainId).toBe(1);
    expect(options?.receiptWaiting).toEqual(receiptWaiting);
    // The account is compared by its address and by a yes or a no on its
    // key: a failure has nothing to print of it.
    expect(options?.writer.address).toBe(NODE_WRITER.address);
    expect(
      Buffer.from(options?.writer.privateKey ?? new Uint8Array()).equals(
        Buffer.from(NODE_WRITER.privateKey),
      ),
    ).toBe(true);
    expect(Buffer.from(code ?? new Uint8Array()).equals(creationCode)).toBe(
      true,
    );
    // The copy wrote one transaction per entry of the scope, the store
    // holds the scope, and the figures say so.
    const entries = Object.keys(scenario.expectedFinalState).length;
    expect(Object.fromEntries(written)).toEqual(scenario.expectedFinalState);
    expect(receipts).toHaveLength(entries);
    expect(baseline).toEqual({
      latencyMs: expect.any(Number),
      entries,
      txCount: entries,
      gasTotal: entries * 1_000,
      finalStateEqualsScope: true,
    });
  });

  test("refuses a node that says not how the scenario waited: its baseline would time the pause of another client", async () => {
    const { scenario, committed } = await committedOnNodeWaiting(
      smallCell({ ledger: "evm-evm" }),
    );
    const deploy = jest.spyOn(JsonRpcKvStore, "deploy");
    const creationCode = jest.spyOn(localEvmNode, "plainStoreCreationCode");

    await expect(
      realMeasureNodeBaseline()(scenario, committed),
    ).rejects.toThrow(
      `measureNodeBaseline: the node of the scenario (${NODE_URL}) says not how it waits for the receipt of a transaction, so the baseline cannot wait as the escrow of the run did`,
    );
    // Refused before anything was read or deployed.
    expect(deploy).not.toHaveBeenCalled();
    expect(creationCode).not.toHaveBeenCalled();
  });

  test("the facade of a node carries the waiting of its binding, and says none when the binding names none", () => {
    const escrowAddress = `0x${"ab".repeat(20)}`;
    const escrow = new JsonRpcTargetLedger({
      ledgerId: evalNodeScenario.NODE_TARGET_LEDGER_ID,
      url: NODE_URL,
      chainId: 1,
      escrowAddress,
      committee: ["M1"],
      quorum: 1,
      signers: { M1: evalNodeScenario.nodeMemberSigner("M1") },
      writer: NODE_WRITER,
    });
    const descriptor: LedgerDescriptor = {
      kind: "besu",
      ledgerId: evalNodeScenario.NODE_TARGET_LEDGER_ID,
      endpoints: [NODE_URL],
      contracts: {
        kv: [],
        escrow: { contractId: "AresEscrow", address: escrowAddress },
      },
    };
    const binding: NodeLedgerBinding = {
      url: NODE_URL,
      chainId: 1,
      operator: evalNodeScenario.nodeAccount("issuer"),
      probeRecipient: NODE_WRITER.address,
    };
    const receiptWaiting = { receiptPauseMs: 2, receiptWaitMs: 60_000 };
    const told = nodeAdapterSetFor(
      descriptor,
      { ...binding, receiptWaiting },
      escrow,
    ).facade;
    const untold = nodeAdapterSetFor(descriptor, binding, escrow).facade;
    if (told.kind !== "node" || untold.kind !== "node") {
      throw new Error("expected the facades of a node");
    }
    // What the binding says, the facade says; a binding that says nothing
    // gives the facade no waiting to fall back on.
    expect(told.receiptWaiting).toEqual(receiptWaiting);
    expect("receiptWaiting" in untold).toBe(false);
  });
});

describe("Eval reporter: the post-conditions of each level of granularity", () => {
  /** One measured run, nothing written: how the cells of the level are run. */
  const UNWRITTEN = { runs: 1, guardrail: false, writeReport: false } as const;

  /** Every cell of the matrix at every level, as one row. */
  const ROWS = LEVELS.flatMap((level) =>
    MATRIX.map((cell) => ({ level, name: cell.name, cell })),
  );
  const ran = new Map<string, EvalCellResult>();

  beforeAll(async () => {
    for (const { level, cell } of ROWS) {
      ran.set(
        `${level}:${cell.name}`,
        await runEvalCell(
          { ...cell.vars, migrationGranularity: level },
          UNWRITTEN,
        ),
      );
    }
  });

  /** The one measured run of a cell of the matrix at a level. */
  function runOf(level: Level, cell: MatrixCell): EvalRunResult {
    const run = ran.get(`${level}:${cell.name}`)?.runs[0];
    if (run === undefined) {
      throw new Error(`expected one run of ${cell.name} at ${level}`);
    }
    return run;
  }

  test.each(ROWS)(
    "at $level a run of $name commits, and the post-conditions of the level alone hold",
    ({ level, cell }) => {
      const run = runOf(level, cell);
      const post = run.postConditions;
      expect(run.status).toBe("committed");
      expect(run.postConditionsOfLevelHold).toBe(true);
      expect(run.judge.verdictClean).toBe(true);
      expect(run.judge.checks.B5).toEqual({ status: "clear", members: [] });
      expect(run.judge.targetStateAt).toBe(
        level === "packed-digest" ? "after-claims" : "after-commit",
      );
      // The simulated ledgers take no baseline: neither asset, at no level.
      expect(run.baseline).toBeNull();

      // The final state is the one of the level. The post-conditions of the
      // other levels are measured all the same, and are false here.
      expect(post.targetFinalStateEqualsScope).toBe(level !== "digest");
      expect(post.targetFinalStateEqualsPlanDigests).toBe(level === "digest");
      expect(post.targetHoldsNoValueBeforeClaims).toBe(
        level === "packed-digest",
      );

      // The escrow and the source, at every level.
      expect(post.activationCountIsOne).toBe(true);
      expect(post.sourceFrozenMigrated).toBe(true);
      expect(post.escrowCommittedOnQuorum).toBe(true);
      expect(post.escrowHoldsTheCommitRecord).toBe(true);

      // The asset serves what it served on the source where the escrow holds
      // a payload: at packed, and at packed digest once its users claimed
      // the entries. At digest the escrow holds the digest of each value,
      // and nothing is served.
      const serves = level !== "digest";
      if (cell.vars.asset === "token") {
        expect(post.tokenBalancesServeSource).toBe(serves);
        expect(run.transcript.tokenLiveness).toEqual({
          sampledBalancesOk: serves ? 3 : 0,
          sampledBalancesTotal: 3,
        });
        // The checks of the oracle did not run.
        expect(post.oracleRecordsServeExactPayloads).toBe(false);
        expect(post.oracleNonceMatchesSource).toBe(false);
        expect(post.oracleRolesReestablished).toBe(false);
      } else {
        expect(post.oracleRecordsServeExactPayloads).toBe(serves);
        expect(post.oracleNonceMatchesSource).toBe(serves);
        // The roles of the oracle are configuration, not migrated state:
        // they are re-granted at every level.
        expect(post.oracleRolesReestablished).toBe(true);
        expect(run.transcript.oracleLiveness).toEqual({
          sampledRecordsOk: serves ? 3 : 0,
          sampledRecordsTotal: 3,
          nonceChecksOk: serves ? 1 : 0,
          nonceChecksTotal: 1,
        });
      }

      // One entry of the scope, one entry staged, at every level: the commit
      // delivered the plan whole, whatever the number of calls it took.
      expect(run.throughputs.keyCount).toBe(cell.entries);
      expect(run.throughputs.stagedTxCount).toBe(cell.entries);
      expect(run.transcript.stagedCount).toBe(cell.entries);
      expect(run.transcript.escrowCommitRecord?.transactionCount).toBe(
        cell.entries,
      );

      // The staging calls: one stage per entry at packed; one stageBatch per
      // block at digest and packed digest, and no stage at all. Each block
      // is one timed staging call, counted under the staging phase.
      expect(run.stageCall.stageBatchCount).toBe(run.stageCall.count);
      expect(run.stageCall.count).toBe(cell.blocks);
      expect(run.phaseLatencyMs.stage).toBeGreaterThan(0);
    },
  );

  test.each(LEVELS)(
    "at %s the driver claims the entries for their users at packed digest only, one per entry of the scope, apart from the costs of the run",
    async (level) => {
      const spies = {
        "besu-to-fabric": jest.spyOn(FabricEscrowTarget.prototype, "claim"),
        "fabric-to-besu": jest.spyOn(BesuEscrowTarget.prototype, "claim"),
      };
      try {
        for (const cell of MATRIX) {
          const spy = spies[cell.vars.direction];
          const result = await runEvalCell(
            { ...cell.vars, migrationGranularity: level },
            UNWRITTEN,
          );
          const run = result.runs[0];
          if (run === undefined) {
            throw new Error("expected one measured run");
          }
          // The claims made for this cell: the spy hands over what it saw,
          // and starts over for the next one.
          const made = spy.mock.calls.splice(0);
          if (level !== "packed-digest") {
            expect(run.claims).toEqual({
              count: 0,
              refused: 0,
              totalMs: 0,
              gasTotal: null,
            });
            expect(made).toEqual([]);
            continue;
          }
          expect(run.claims).toEqual({
            count: cell.entries,
            refused: 0,
            totalMs: expect.any(Number),
            gasTotal: cell.metered ? expect.any(Number) : null,
          });
          expect(run.claims.totalMs).toBeGreaterThan(0);
          if (cell.metered) {
            expect(run.claims.gasTotal).toBeGreaterThan(0);
          }
          // One claim per transaction of the plan: every leaf once, under
          // the labels the run prepared the escrow with, which are those of
          // the commit its writers submitted.
          expect(made).toHaveLength(cell.entries);
          expect(
            made
              .map(([, , transaction]) => transaction.index)
              .sort((left, right) => left - right),
          ).toEqual(Array.from({ length: cell.entries }, (_, index) => index));
          const record = run.transcript.commitRecord;
          expect(record).not.toBeNull();
          for (const [cStar, dStar] of made) {
            expect(cStar).toBe(record?.cStar);
            expect(dStar).toBe(record?.dStar);
          }
          // Apart from the costs of the run: its transactions are those of
          // the escrow before the claims (prepare, the blocks, the approval
          // and the commit), and its gas by entry point names no claim.
          expect(run.costs.targetTxCount).toBe(cell.blocks + 3);
          expect(run.costs.targetGasByMethod ?? {}).not.toHaveProperty("claim");
        }
      } finally {
        spies["besu-to-fabric"].mockRestore();
        spies["fabric-to-besu"].mockRestore();
      }
    },
  );

  test("a claim the escrow refuses is counted and the post-conditions of the level fail; any other failure of a claim surfaces", async () => {
    const vars = smallCell({
      direction: "fabric-to-besu",
      migrationGranularity: "packed-digest",
    });
    const honest = BesuEscrowTarget.prototype.claim;
    const claim = jest.spyOn(BesuEscrowTarget.prototype, "claim");
    try {
      // The escrow refuses the second claim, as it does a forged one.
      let calls = 0;
      claim.mockImplementation(function (
        this: BesuEscrowTarget,
        cStar,
        dStar,
        transaction,
      ) {
        calls += 1;
        return calls === 2
          ? Promise.reject(
              new EscrowDisciplineError(
                "proof-invalid",
                "the transaction's leaf does not verify at that index against d*",
              ),
            )
          : honest.call(this, cStar, dStar, transaction);
      });
      const refused = (await runEvalCell(vars, UNWRITTEN)).runs[0];
      if (refused === undefined) {
        throw new Error("expected one measured run");
      }
      // Five claims were made and one was refused: the escrow held no value
      // before them, and does not hold the scope after them.
      expect(refused.claims).toEqual({
        count: 5,
        refused: 1,
        totalMs: expect.any(Number),
        gasTotal: expect.any(Number),
      });
      expect(refused.postConditions.targetHoldsNoValueBeforeClaims).toBe(true);
      expect(refused.postConditions.targetFinalStateEqualsScope).toBe(false);
      expect(refused.postConditionsOfLevelHold).toBe(false);

      // A failure of the port that is not a refusal of the escrow says
      // nothing about the post-conditions: it surfaces, as it does in a run.
      claim.mockImplementation(() =>
        Promise.reject(new Error("the node did not answer the claim")),
      );
      await expect(runEvalCell(vars, UNWRITTEN)).rejects.toThrow(
        "the node did not answer the claim",
      );
    } finally {
      claim.mockRestore();
    }
  });

  test("at digest the post-condition compares the final state with the digests of the plan, entry for entry", async () => {
    const vars = smallCell({
      direction: "fabric-to-besu",
      migrationGranularity: "digest",
    });
    const served = BesuEscrowTarget.prototype.finalState;
    const finalState = jest.spyOn(BesuEscrowTarget.prototype, "finalState");
    try {
      // An escrow that serves one entry fewer than the plan.
      finalState.mockImplementation(async function (this: BesuEscrowTarget) {
        const state = await served.call(this);
        return new Map(state === null ? [] : [...state].slice(1));
      });
      const short = (await runEvalCell(vars, UNWRITTEN)).runs[0];
      if (short === undefined) {
        throw new Error("expected one measured run");
      }
      expect(short.postConditions.targetFinalStateEqualsPlanDigests).toBe(
        false,
      );
      expect(short.postConditionsOfLevelHold).toBe(false);

      // One that serves the values of the scope, as the escrow does at
      // packed: that is the scope, and not the state of digest.
      const { expectedFinalState } = await buildEvalScenario(vars);
      finalState.mockImplementation(
        async () => new Map(Object.entries(expectedFinalState)),
      );
      const values = (await runEvalCell(vars, UNWRITTEN)).runs[0];
      if (values === undefined) {
        throw new Error("expected one measured run");
      }
      expect(values.postConditions.targetFinalStateEqualsPlanDigests).toBe(
        false,
      );
      expect(values.postConditions.targetFinalStateEqualsScope).toBe(true);
      expect(values.postConditionsOfLevelHold).toBe(false);
    } finally {
      finalState.mockRestore();
    }
  });

  test("at packed digest the escrow must hold no value before the claims: the post-condition measures the state the run left", async () => {
    const vars = smallCell({ migrationGranularity: "packed-digest" });
    const finalState = jest.spyOn(FabricEscrowTarget.prototype, "finalState");
    try {
      // An escrow that already holds a value when the run is over.
      finalState.mockImplementation(
        async () => new Map([["a-key", "a-value"]]),
      );
      const run = (await runEvalCell(vars, UNWRITTEN)).runs[0];
      if (run === undefined) {
        throw new Error("expected one measured run");
      }
      expect(run.postConditions.targetHoldsNoValueBeforeClaims).toBe(false);
      expect(run.postConditionsOfLevelHold).toBe(false);
    } finally {
      finalState.mockRestore();
    }
  });

  test.each(LEVELS)(
    "at %s the guarded twin run of a cell commits under the invariant checks",
    async (level) => {
      const cell = await runEvalCell(
        smallCell({ migrationGranularity: level }),
        { runs: 1, writeReport: false },
      );
      expect(cell.guardrail).toEqual({
        status: "committed",
        abort: undefined,
        checkedTransitions: COMMITTED_TRANSITIONS,
      });
    },
  );
});

describe("Eval reporter: the operation log of a cell", () => {
  type Line = Record<string, unknown> & {
    readonly seq: number;
    readonly run: string;
    readonly kind: string;
  };

  /** The lines of an operation log: each one JSON value. */
  function linesOf(file: string): Line[] {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Line);
  }

  /** The name of a run in the operation log of its cell. */
  function runName(
    report: string,
    slot: { readonly index: number; readonly warmup: boolean },
  ): string {
    const kind = slot.warmup ? "warmup" : "run";
    return `${report.replace(/\.json$/, "")}/${kind}-${slot.index}`;
  }

  /**
   * The transactions of a committed run of a cell with one member: its
   * prepare, one stage per entry of the scope, its approval and the commit.
   */
  function entryPointsOf(batches: number): readonly string[] {
    return [
      "prepare",
      ...Array<string>(batches).fill("storeBatch"),
      "approve",
      "commit",
    ];
  }

  test("a cell writes the operations of its runs beside its report: one JSON line per operation, each naming its run and numbered within it; the warm-up run is logged under its own name", async () => {
    const reportDir = mkdtempSync(
      path.join(tmpdir(), "ares-eval-operation-log-"),
    );
    try {
      const cell = await runEvalCell(smallCell(), {
        runs: 2,
        warmups: 1,
        seed: 3,
        guardrail: false,
        reportDir,
      });
      const file = cell.operationLog;
      if (file === null) {
        throw new Error("expected a written operation log");
      }
      // Beside the report, which names it.
      expect(path.dirname(file)).toBe(reportDir);
      expect(path.basename(file)).toBe(
        "evm-fabric-K4-C1-N1-Q1.operations.jsonl",
      );
      const report = JSON.parse(
        readFileSync(cell.reportPath ?? "", "utf8"),
      ) as {
        meta: { operationLog: string };
        notes: string[];
      };
      expect(report.meta.operationLog).toBe(
        "evm-fabric-K4-C1-N1-Q1.operations.jsonl",
      );
      expect(report.notes.join("\n")).toContain("operation log");

      // One name per slot of the sweep: the warm-up run and the two
      // measured runs, each run's lines following one another.
      const reportName = "evm-fabric-K4-C1-N1-Q1.json";
      const namesOfTheSweep = cell.order.map((slot) =>
        runName(reportName, slot),
      );
      const lines = linesOf(file);
      const runsInOrder = lines
        .map((line, index) =>
          index === 0 || lines[index - 1]?.run !== line.run ? line.run : null,
        )
        .filter((name): name is string => name !== null);
      expect(runsInOrder).toEqual(namesOfTheSweep);

      // Every line is a JSON value of the log's shape, numbered from 1 in
      // its run; the log opens on the agreement.
      for (const name of namesOfTheSweep) {
        const own = lines.filter((line) => line.run === name);
        expect(own.length).toBeGreaterThan(10);
        expect(own.map((line) => line.seq)).toEqual(
          own.map((_, index) => index + 1),
        );
        expect(own[0]).toMatchObject({
          seq: 1,
          kind: "phase-started",
          phase: "agreement",
        });
        for (const line of own) {
          expect(line.timestamp).toBeGreaterThan(0);
          expect(line.kind).toEqual(expect.any(String));
        }
      }

      // The counts the result carries are those of the file; every
      // transaction of the escrow is a call and a receipt. Five entries are
      // in the scope (four records and the nonce), staged one transaction
      // each; Fabric meters no gas, so no receipt carries it.
      for (const run of cell.runs) {
        const own = lines.filter(
          (line) =>
            line.run ===
            runName(reportName, { index: run.runIndex, warmup: false }),
        );
        const counted: Record<string, number> = {};
        for (const line of own) {
          counted[line.kind] = (counted[line.kind] ?? 0) + 1;
        }
        expect(run.operations).toEqual(counted);
        const receipts = own.filter((line) => line.kind === "escrow-receipt");
        expect(receipts.map((line) => line.entryPoint)).toEqual(
          entryPointsOf(2),
        );
        expect(receipts.every((line) => line.gasUsed === undefined)).toBe(true);
        const stages = own.filter(
          (line) => line.kind === "escrow-call" && line.method === "storeBatch",
        );
        expect(stages).toHaveLength(2);
        expect(
          stages.every(
            (line) =>
              line.outcome === "answered" &&
              typeof line.durationMs === "number",
          ),
        ).toBe(true);
      }
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("on a target that meters gas, every receipt carries the gas of its transaction, and the receipts of a run add up to the gas the reporter counts", async () => {
    const reportDir = mkdtempSync(
      path.join(tmpdir(), "ares-eval-operation-log-"),
    );
    try {
      const cell = await runEvalCell(
        smallCell({ direction: "fabric-to-besu" }),
        { runs: 1, guardrail: false, reportDir },
      );
      const file = cell.operationLog;
      if (file === null) {
        throw new Error("expected a written operation log");
      }
      expect(path.basename(file)).toBe(
        "fabric-evm-K4-C1-N1-Q1.operations.jsonl",
      );
      const receipts = linesOf(file).filter(
        (line) => line.kind === "escrow-receipt",
      );
      expect(receipts.map((line) => line.entryPoint)).toEqual(entryPointsOf(2));
      for (const receipt of receipts) {
        expect(receipt.status).toBe("mined");
        expect(receipt.gasUsed).toBeGreaterThan(0);
        expect(receipt.transactionHash).toEqual(expect.any(String));
      }
      expect(cell.runs[0]?.costs.targetGasTotal).toBe(
        receipts.reduce((sum, receipt) => sum + (receipt.gasUsed as number), 0),
      );
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("at digest and packed digest the staging calls of the log are stageBatch calls, one per block, and never a stage; at packed digest the claims of the driver close the lines of their run", async () => {
    const reportDir = mkdtempSync(
      path.join(tmpdir(), "ares-eval-operation-log-"),
    );
    try {
      for (const level of ["digest", "packed-digest"] as const) {
        const cell = await runEvalCell(
          smallCell({ migrationGranularity: level }),
          { runs: 1, guardrail: false, reportDir },
        );
        const lines = linesOf(cell.operationLog ?? "");
        const calls = lines.filter((line) => line.kind === "escrow-call");
        // Five entries, in a block of four and one of one: two staging
        // transactions, both stageBatch, and no stage.
        expect(calls.filter((line) => line.method === "stage")).toEqual([]);
        expect(
          calls.filter((line) => line.method === "storeBatch"),
        ).toHaveLength(2);
        const ofClaims = lines.filter(
          (line) =>
            line.kind === "escrow-receipt" && line.entryPoint === "claim",
        );
        if (level === "packed-digest") {
          // The claims are the driver's, after the run: the last ten lines
          // of the log are their receipts and their calls, one receipt then
          // its call, numbered after the run's own operations and counted
          // with them.
          expect(ofClaims).toHaveLength(5);
          expect(calls.filter((line) => line.method === "claim")).toHaveLength(
            5,
          );
          expect(lines.slice(-10).map((line) => [line.kind, line.seq])).toEqual(
            [
              ["escrow-receipt", lines.length - 9],
              ["escrow-call", lines.length - 8],
              ["escrow-receipt", lines.length - 7],
              ["escrow-call", lines.length - 6],
              ["escrow-receipt", lines.length - 5],
              ["escrow-call", lines.length - 4],
              ["escrow-receipt", lines.length - 3],
              ["escrow-call", lines.length - 2],
              ["escrow-receipt", lines.length - 1],
              ["escrow-call", lines.length],
            ],
          );
          expect(cell.runs[0]?.operations["escrow-receipt"]).toBe(10);
        } else {
          expect(ofClaims).toEqual([]);
          expect(calls.filter((line) => line.method === "claim")).toEqual([]);
          expect(cell.runs[0]?.operations["escrow-receipt"]).toBe(5);
        }
      }
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("at packed digest every claim of the driver is logged as a call of its run, under the name of the run, right after the line of the receipt of its transaction", async () => {
    const reportDir = mkdtempSync(
      path.join(tmpdir(), "ares-eval-operation-log-"),
    );
    try {
      const cell = await runEvalCell(
        smallCell({
          direction: "fabric-to-besu",
          migrationGranularity: "packed-digest",
        }),
        { runs: 1, guardrail: false, reportDir },
      );
      const reportName = "fabric-evm-K4-C1-N1-Q1-packed-digest.json";
      const runNameOfRun = runName(reportName, { index: 0, warmup: false });
      const own = linesOf(cell.operationLog ?? "").filter(
        (line) => line.run === runNameOfRun,
      );
      // The run's own lines, then the five claims: each the receipt of its
      // transaction and the call that sent it, no line else.
      const ownCount = own.length - 10;
      expect(ownCount).toBeGreaterThan(10);
      const tail = own.slice(ownCount);
      expect(
        tail.map((line) => [
          line.kind,
          line.entryPoint ?? line.method,
          line.member,
          line.seq,
        ]),
      ).toEqual([
        ["escrow-receipt", "claim", undefined, ownCount + 1],
        ["escrow-call", "claim", null, ownCount + 2],
        ["escrow-receipt", "claim", undefined, ownCount + 3],
        ["escrow-call", "claim", null, ownCount + 4],
        ["escrow-receipt", "claim", undefined, ownCount + 5],
        ["escrow-call", "claim", null, ownCount + 6],
        ["escrow-receipt", "claim", undefined, ownCount + 7],
        ["escrow-call", "claim", null, ownCount + 8],
        ["escrow-receipt", "claim", undefined, ownCount + 9],
        ["escrow-call", "claim", null, ownCount + 10],
      ]);
      // Each call is no member's and was answered, timed like the calls of
      // the run; its receipt is mined and carries the gas of its claim.
      for (let claim = 0; claim < 5; claim += 1) {
        const receipt = tail[2 * claim];
        const call = tail[2 * claim + 1];
        expect(receipt).toMatchObject({
          kind: "escrow-receipt",
          entryPoint: "claim",
          status: "mined",
          gasUsed: expect.any(Number),
        });
        expect(call).toMatchObject({
          kind: "escrow-call",
          method: "claim",
          member: null,
          outcome: "answered",
          durationMs: expect.any(Number),
          timestamp: expect.any(Number),
        });
        expect(call).not.toHaveProperty("evidence");
        expect(call).not.toHaveProperty("refusal");
      }
      // Numbered after the last line of the run itself, and nothing of the
      // run came between the two.
      expect(own[ownCount - 1]?.seq).toBe(ownCount);
      // The counts the result carries are those of the file, the calls of
      // the claims included.
      const counted: Record<string, number> = {};
      for (const line of own) {
        counted[line.kind] = (counted[line.kind] ?? 0) + 1;
      }
      expect(cell.runs[0]?.operations).toEqual(counted);
      expect(cell.runs[0]?.operations["escrow-call"]).toBeGreaterThan(5);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("a claim the escrow refuses is logged as a refused call, naming its violation, and has no receipt", async () => {
    const reportDir = mkdtempSync(
      path.join(tmpdir(), "ares-eval-operation-log-"),
    );
    const honest = BesuEscrowTarget.prototype.claim;
    const claim = jest.spyOn(BesuEscrowTarget.prototype, "claim");
    try {
      // The escrow refuses the second claim, as it does a forged one.
      let calls = 0;
      claim.mockImplementation(function (
        this: BesuEscrowTarget,
        cStar,
        dStar,
        transaction,
      ) {
        calls += 1;
        return calls === 2
          ? Promise.reject(
              new EscrowDisciplineError(
                "proof-invalid",
                "the transaction's leaf does not verify at that index against d*",
              ),
            )
          : honest.call(this, cStar, dStar, transaction);
      });
      const cell = await runEvalCell(
        smallCell({
          direction: "fabric-to-besu",
          migrationGranularity: "packed-digest",
        }),
        { runs: 1, guardrail: false, reportDir },
      );
      const reportName = "fabric-evm-K4-C1-N1-Q1-packed-digest.json";
      const own = linesOf(cell.operationLog ?? "").filter(
        (line) => line.run === runName(reportName, { index: 0, warmup: false }),
      );
      // Four claims went through, a receipt and a call each; the refused
      // one has its call alone, and the count of the claims is still five.
      expect(
        own.slice(-9).map((line) => [line.kind, line.outcome ?? line.status]),
      ).toEqual([
        ["escrow-receipt", "mined"],
        ["escrow-call", "answered"],
        ["escrow-call", "refused"],
        ["escrow-receipt", "mined"],
        ["escrow-call", "answered"],
        ["escrow-receipt", "mined"],
        ["escrow-call", "answered"],
        ["escrow-receipt", "mined"],
        ["escrow-call", "answered"],
      ]);
      expect(own.at(-7)).toMatchObject({
        kind: "escrow-call",
        method: "claim",
        member: null,
        outcome: "refused",
        refusal: "proof-invalid",
      });
      expect(cell.runs[0]?.claims).toMatchObject({ count: 5, refused: 1 });
    } finally {
      claim.mockRestore();
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("on a target that meters gas, the receipts of the claims add up to the gas counted for the claims, apart from the gas of the run", async () => {
    const reportDir = mkdtempSync(
      path.join(tmpdir(), "ares-eval-operation-log-"),
    );
    try {
      const cell = await runEvalCell(
        smallCell({
          direction: "fabric-to-besu",
          migrationGranularity: "packed-digest",
        }),
        { runs: 1, guardrail: false, reportDir },
      );
      const run = cell.runs[0];
      if (run === undefined) {
        throw new Error("expected one measured run");
      }
      const receipts = linesOf(cell.operationLog ?? "").filter(
        (line) => line.kind === "escrow-receipt",
      );
      const gasOf = (ofTheClaims: boolean): number =>
        receipts
          .filter((line) => (line.entryPoint === "claim") === ofTheClaims)
          .reduce((sum, line) => sum + (line.gasUsed as number), 0);
      expect(gasOf(true)).toBe(run.claims.gasTotal);
      expect(gasOf(false)).toBe(run.costs.targetGasTotal);
      expect(run.claims.gasTotal).toBeGreaterThan(0);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("two cells of one sweep log into two files, each holding the runs of its cell alone", async () => {
    const reportDir = mkdtempSync(
      path.join(tmpdir(), "ares-eval-operation-log-"),
    );
    try {
      const cells = await runEvalCells(
        [smallCell(), smallCell({ direction: "fabric-to-besu", keys: 2 })],
        { runs: 2, seed: 7, guardrail: false, reportDir },
      );
      expect(
        cells.map((cell) => path.basename(cell.operationLog ?? "")),
      ).toEqual([
        "evm-fabric-K4-C1-N1-Q1.operations.jsonl",
        "fabric-evm-K2-C1-N1-Q1.operations.jsonl",
      ]);
      for (const cell of cells) {
        const lines = linesOf(cell.operationLog ?? "");
        const reportName = path.basename(cell.reportPath ?? "");
        const expected = new Set(
          cell.order.map((slot) => runName(reportName, slot)),
        );
        expect(new Set(lines.map((line) => line.run))).toEqual(expected);
      }
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("without a report there is no operation log, and the runs log nothing", async () => {
    const cell = await runEvalCell(smallCell(), {
      runs: 1,
      guardrail: false,
      writeReport: false,
    });
    expect(cell.operationLog).toBeNull();
    expect(cell.runs[0]?.operations).toEqual({});
  });

  test("the log of a sweep replaces the log of the sweep before, and a run of more operations than a block reaches its file whole", async () => {
    const reportDir = mkdtempSync(
      path.join(tmpdir(), "ares-eval-operation-log-"),
    );
    try {
      // Two hundred and twenty records, and the nonce: with the prepare,
      // the approval and the commit, two hundred and twenty-four
      // transactions, and six lines per entry, past a block of a thousand
      // lines.
      const vars = smallCell({ keys: 220 });
      const first = await runEvalCell(vars, {
        runs: 1,
        guardrail: false,
        reportDir,
      });
      const file = first.operationLog ?? "";
      const lines = linesOf(file);
      expect(lines.length).toBeGreaterThan(100);
      expect(
        lines.filter((line) => line.kind === "escrow-receipt").length,
      ).toBeGreaterThan(5);
      expect(lines.at(-1)?.seq).toBe(lines.length);
      // The cell run again into the same directory: the log holds the runs
      // of that sweep alone.
      const second = await runEvalCell(vars, {
        runs: 1,
        guardrail: false,
        reportDir,
      });
      const again = linesOf(second.operationLog ?? "");
      expect(again).toHaveLength(lines.length);
      expect(new Set(again.map((line) => line.run))).toEqual(
        new Set(["evm-fabric-K220-C1-N1-Q1/run-0"]),
      );
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });
});

describe("The notes that name a slot of a cell that stalled", () => {
  const timing = (name: string, durationMs: number): EvalRunTiming => ({
    name: `a-cell/${name}`,
    warmup: name.startsWith("warmup"),
    startedAt: "2026-12-05T03:00:00.000Z",
    durationMs,
    status: "committed",
    load: {
      atStart: [1.5, 1.25, 1.1],
      atEnd: [1.5, 1.25, 1.1],
      freeBytes: 8_000_000_000,
    },
  });
  const run = (runIndex: number, total: number): EvalRunResult =>
    ({ runIndex, phaseLatencyMs: { total } }) as unknown as EvalRunResult;

  test("a slot that took ten times the median slot of its cell and half a minute at least is named, with what its run measured inside its timed window", () => {
    const timings = [
      ...Array.from({ length: 21 }, (_, index) =>
        timing(`run-${index}`, 10_500),
      ),
      timing("run-14", 960_470),
    ];
    const notes = stallNotesOf(
      timings,
      Array.from({ length: 22 }, (_, index) => run(index, 4_071)),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(
      "the slot of run-14 took 960.5 s for a median slot of 10.5 s",
    );
    expect(notes[0]).toContain(
      "the run of that slot measured 4071 ms inside its timed window",
    );
  });

  test("a stalled warm-up slot says so; a cell whose slots are alike names none, nor one of fewer than three slots, nor a slot under the factor", () => {
    const runs = Array.from({ length: 20 }, (_, index) => run(index, 1_500));
    const warm = stallNotesOf(
      [
        timing("warmup-0", 400_000),
        ...Array.from({ length: 21 }, (_, index) =>
          timing(index === 0 ? "warmup-1" : `run-${index - 1}`, 2_000),
        ),
      ],
      runs,
    );
    expect(warm).toHaveLength(1);
    expect(warm[0]).toContain("that slot was a warm-up run");

    // Every slot as long as the others: none stands out of its cell.
    expect(
      stallNotesOf(
        [
          timing("run-0", 60_000),
          timing("run-1", 61_000),
          timing("run-2", 60_500),
        ],
        [run(0, 1), run(1, 1), run(2, 1)],
      ),
    ).toEqual([]);
    // No median stands on two slots.
    expect(
      stallNotesOf(
        [timing("run-0", 10), timing("run-1", 960_000)],
        [run(0, 1), run(1, 1)],
      ),
    ).toEqual([]);
    // Nine and a half times the median: under the factor of ten.
    expect(
      stallNotesOf(
        [
          timing("run-0", 10_000),
          timing("run-1", 10_000),
          timing("run-2", 95_000),
        ],
        [run(0, 1), run(1, 1), run(2, 1)],
      ),
    ).toEqual([]);
  });
});
