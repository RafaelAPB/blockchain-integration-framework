/*
 * An evaluation cell on a local EVM node through the reporter: what
 * runEvalCell measures, what it counts as the cost of a run, and what it
 * holds a run to, when its cell names the node (LEDGER=node), at the three
 * levels of migration granularity.
 *
 * The cells are small, so that the suite stays short: one token of four
 * holders, and the committee of the paper's worked example, three members
 * and a quorum of three; where the time of the baseline is what is checked,
 * one token of twenty holders, that the writes be enough to time; and where
 * the blocks of the seeding are counted, one token of a hundred holders,
 * that the mints be enough to share blocks were several in flight.
 * Their scenarios are built by the default factory of the reporter, which
 * starts a fresh anvil for each of them (eval-node-factory.ts); the
 * reporter stops each node once its scenario is no longer used, which one
 * test checks on the nodes themselves.
 *
 * What is checked is what the report of a node cell rests on:
 *  - the report is named after the node, with its operation log beside it;
 *  - the cost of a run is what the node mined for it: its transactions are
 *    the receipts of the run in the operation log, in number, in bytes of
 *    calldata, and in gas, a reverted transaction included;
 *  - at packed digest the claims of the users were paid for, apart from
 *    the run, and each is logged as a call beside the receipt of its
 *    transaction;
 *  - after the run the baseline of the single operator copied the same
 *    state into a plain store, one transaction per key, and the store holds
 *    the scope;
 *  - the store of the baseline waited for its receipts as the escrow of the
 *    run waited: a cell of twenty holders has its baseline in a fraction of
 *    the time the default pause of a client of the node takes;
 *  - a scenario of the default factory waits a minute for the receipt of a
 *    transaction, and the facade of its node says so;
 *  - a run writes to its source through that waiting: the token of the
 *    source is deployed and built with it, the decommission and the probe
 *    transfer of the run go through a capability built that way, and every
 *    client of the node the run constructs was told it;
 *  - the seeding of the source lands one transaction per block: each mint
 *    goes out once the node mined the one before, so that the pool of a
 *    node on a busy machine is never left waiting behind nonces it mined;
 *  - the requests of a cell that no measured number passes through, the
 *    seeding's, go over the connections the http module keeps, and those
 *    the report measures, the escrow of the run and the baseline, over the
 *    global fetch; the cost of the run is read off the ledger without a
 *    request, and what is read once the run is over goes in batches;
 *  - the post-conditions of the level hold on the node as they hold in the
 *    simulation (eval-assertions.ts).
 *
 * The suite needs anvil (Foundry) and the compiled contracts
 * (`yarn run build:contracts`); without either it is skipped. The reports
 * of its cells and the logs of their operations go into a temporary
 * directory of the suite's own, removed once the suite is over: the report
 * of a test run is not a report of the campaign, whose post-processing
 * reads every report under local/reports/eval/.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { MigrationGranularity } from "../../../main/typescript/protocol/ares-cfg";
import { nodeAccount } from "./scenarios/eval-node-scenario";
import { functionSelector } from "../../../main/typescript/ledgers/evm/abi";
import { ESCROW_SIGNATURES } from "../../../main/typescript/ledgers/evm/escrow-calls";
import { bytesToHex } from "../../../main/typescript/ledgers/evm/hex";
import * as httpTransport from "../../../main/typescript/ledgers/evm/http-transport";
import * as jsonRpcCapable from "../../../main/typescript/ledgers/evm/json-rpc-capable";
import * as jsonRpcEscrow from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import {
  EvalEnvVariables,
  EvalScenarioFactory,
  evalReportFileName,
  runEvalCell,
} from "./utils/eval-reporter";
import {
  evalCellTitle,
  expectCommittedWithCleanPostConditions,
  expectGuardrailRan,
  expectReportAndOperationLog,
  scopeEntryCountOf,
} from "./utils/eval-assertions";
import { nodeScenarioFactory } from "./utils/eval-node-factory";
import {
  ESCROW_ARTIFACT_PATH,
  findAnvil,
  startLocalEvmNode,
} from "../utils/local-evm-node";

const describeWithNode =
  findAnvil() !== null && existsSync(ESCROW_ARTIFACT_PATH)
    ? describe
    : describe.skip;

/** The levels an escrow stores; `full` is no level a plan is built for. */
const LEVELS: readonly MigrationGranularity[] = [
  "packed",
  "digest",
  "packed-digest",
];

/** The entries of the cell: the balances of the four holders of its one token. */
const ENTRIES = 4;

/** The holders of the cell whose baseline is timed: twenty writes, for the pause between two readings of a receipt to count. */
const TIMED_ENTRIES = 20;

/** The holders of the token whose seeding is counted by block: a hundred mints, enough to share blocks were several in flight. */
const SEEDED_ENTRIES = 100;

/** The selector of mint(address,uint256), at the head of the calldata of a mint as the node reports it. */
const MINT = "0x40c10f19";

/** The variables of the cell on the node, at a level, with a number of holders per token: one token, three members and a quorum of three. */
function varsAt(
  level: MigrationGranularity,
  holders: number = ENTRIES,
): EvalEnvVariables {
  return {
    direction: "besu-to-fabric",
    ledger: "evm-evm",
    asset: "token",
    keys: 0,
    contracts: 1,
    holdersPerContract: holders,
    committeeSize: 3,
    quorumSize: 3,
    conflicts: 0,
    abortAt: undefined,
    migrationGranularity: level,
    runs: 1,
    warmups: 0,
    seed: 1,
  };
}

/** The name of the report of the cell at a level: prefixed by the ledger pair. */
function reportNameAt(level: MigrationGranularity): string {
  const granularity = level === "packed" ? "" : `-${level}`;
  return `evm-evm-token-H4-K0-C1-N3-Q3${granularity}.json`;
}

/** A line of an operation log: a JSON value with what every line carries. */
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

/** The gas of receipts, added up by the entry point of their transactions. */
function gasByEntryPointOf(receipts: readonly Line[]): Record<string, number> {
  const gas: Record<string, number> = {};
  for (const receipt of receipts) {
    const entryPoint = receipt.entryPoint as string;
    gas[entryPoint] = (gas[entryPoint] ?? 0) + (receipt.gasUsed as number);
  }
  return gas;
}

/** A call to the JSON-RPC interface of a node, with the result it returned. */
async function callNode(
  url: string,
  method: string,
  params: readonly unknown[] = [],
): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(5_000),
  });
  const body = (await response.json()) as { result?: unknown };
  return body.result;
}

/** The number of the last block of a node. */
async function blockNumberOf(url: string): Promise<number> {
  return Number(BigInt((await callNode(url, "eth_blockNumber")) as string));
}

/**
 * The transactions a node mined. The blocks are not counted in their place:
 * the node mines on demand, and two transactions sent together, the
 * preparations or the approvals of the members for one, share a block or
 * not as they arrive, so the number of the blocks moves from one run to the
 * next.
 */
async function transactionsOn(url: string): Promise<number> {
  const last = await blockNumberOf(url);
  let count = 0;
  for (let block = 1; block <= last; block += 1) {
    const mined = (await callNode(url, "eth_getBlockByNumber", [
      `0x${block.toString(16)}`,
      false,
    ])) as { transactions: readonly unknown[] } | null;
    count += mined?.transactions.length ?? 0;
  }
  return count;
}

/**
 * The calldata of the transactions of every block of a node, from the first
 * to the last. Transactions sent while the node mined share a block, so a
 * block of more than one transaction tells of several in flight.
 */
async function calldataByBlockOn(url: string): Promise<string[][]> {
  const last = await blockNumberOf(url);
  const blocks: string[][] = [];
  for (let block = 1; block <= last; block += 1) {
    const mined = (await callNode(url, "eth_getBlockByNumber", [
      `0x${block.toString(16)}`,
      // With their content, for the calldata of each.
      true,
    ])) as {
      transactions: readonly { readonly input?: string }[];
    } | null;
    blocks.push(
      (mined?.transactions ?? []).map((transaction) => transaction.input ?? ""),
    );
  }
  return blocks;
}

describeWithNode(
  `ares eval on a local node: ${evalCellTitle(varsAt("packed"))}`,
  () => {
    /** The directory of the reports of the suite: a temporary one of its own, made once the suite runs. */
    let reportDir: string;

    beforeAll(() => {
      reportDir = mkdtempSync(path.join(tmpdir(), "ares-eval-node-cell-"));
    });

    afterAll(() => {
      rmSync(reportDir, { recursive: true, force: true });
    });

    test.each(LEVELS)(
      "at %s the report is named after the node, the cost of the run is that of its receipts, and the baseline copied the scope",
      async (level) => {
        const vars = varsAt(level);
        const entries = scopeEntryCountOf(vars);
        const cell = await runEvalCell(vars, {
          runs: 1,
          warmups: 0,
          seed: 1,
          reportDir,
          scenarioFactory: nodeScenarioFactory,
        });
        const run = cell.runs[0];
        if (run === undefined) {
          throw new Error("expected one measured run");
        }

        // Named after the node, after everything else in the name, and landed
        // in the directory of the suite with its operation log beside it; the
        // twin checked the invariants.
        const reportName = reportNameAt(level);
        expect(path.basename(cell.reportPath ?? "")).toBe(reportName);
        expect(evalReportFileName(vars)).toBe(reportName);
        expectReportAndOperationLog(cell, reportDir);
        expectGuardrailRan(cell, "committed");

        // The post-conditions of the level hold on the node as in the simulation.
        expect(entries).toBe(ENTRIES);
        expectCommittedWithCleanPostConditions(vars, run);

        // The lines of the measured run in its operation log. The transactions
        // of the run are the receipts of the run itself: the claims at packed
        // digest are the driver's, made after the run.
        const stem = reportName.replace(/\.json$/, "");
        const ofRun = linesOf(cell.operationLog ?? "").filter(
          (line) => line.run === `${stem}/run-0`,
        );
        const receipts = ofRun.filter(
          (line) =>
            line.kind === "escrow-receipt" && line.entryPoint !== "claim",
        );
        const claimReceipts = ofRun.filter(
          (line) =>
            line.kind === "escrow-receipt" && line.entryPoint === "claim",
        );
        const claimCalls = ofRun.filter(
          (line) => line.kind === "escrow-call" && line.method === "claim",
        );
        expect(receipts.length).toBeGreaterThan(0);
        for (const receipt of receipts) {
          // A transaction the node mined, or one it refused: its gas is spent
          // all the same, and the cost of the run counts it.
          expect(["mined", "reverted"]).toContain(receipt.status);
          expect(receipt.gasUsed).toBeGreaterThan(0);
        }

        // The cost of the run is what the node measured for it: one transaction
        // per receipt, mined or reverted, and the gas of each receipt, by entry
        // point too; what it wrote is the calldata of those transactions.
        expect(run.costs.targetTxCount).toBe(receipts.length);
        expect(run.costs.targetGasTotal).toBe(
          receipts.reduce(
            (sum, receipt) => sum + (receipt.gasUsed as number),
            0,
          ),
        );
        expect(run.costs.targetGasByMethod).toEqual(
          gasByEntryPointOf(receipts),
        );
        expect(run.costs.targetWrittenBytes).toBeGreaterThan(0);
        expect(run.costs.targetGasByMethod).not.toHaveProperty("claim");

        // At packed digest the claims of the users were paid for, apart from
        // the run, and logged: a call beside the receipt of each.
        if (level === "packed-digest") {
          expect(run.claims.count).toBe(entries);
          expect(run.claims.refused).toBe(0);
          expect(claimReceipts).toHaveLength(entries);
          expect(claimCalls).toHaveLength(entries);
          expect(run.claims.gasTotal).toBe(
            claimReceipts.reduce(
              (sum, receipt) => sum + (receipt.gasUsed as number),
              0,
            ),
          );
          expect(run.claims.gasTotal).toBeGreaterThan(0);
        } else {
          expect(run.claims.count).toBe(0);
          expect(claimReceipts).toEqual([]);
          expect(claimCalls).toEqual([]);
        }
        expect(run.operations["escrow-receipt"]).toBe(
          receipts.length + claimReceipts.length,
        );

        // After the run the baseline of the single operator copied the state
        // of the source into a plain store: one transaction per entry, their
        // gas, and a store that holds the scope.
        const { baseline } = run;
        expect(baseline).not.toBeNull();
        expect(baseline).toMatchObject({
          entries,
          txCount: entries,
          finalStateEqualsScope: true,
        });
        expect(baseline?.latencyMs).toBeGreaterThan(0);
        expect(baseline?.gasTotal).toBeGreaterThan(0);
        expect(cell.statistics.baselineMs?.n).toBe(1);
        expect(cell.statistics.baselineMs?.median).toBe(baseline?.latencyMs);
        expect(cell.statistics.baselineGasTotal?.median).toBe(
          baseline?.gasTotal,
        );
        expect(cell.statistics.baselineTxCount?.median).toBe(entries);

        // The report names the ledger of the cell, and says what was done.
        const report = JSON.parse(
          readFileSync(cell.reportPath ?? "", "utf8"),
        ) as {
          meta: { ledger: string; variables: { ledger?: string } };
          runs: { baseline: unknown }[];
          notes: string[];
        };
        expect(report.meta.ledger).toBe("node");
        expect(report.meta.variables.ledger).toBe("node");
        expect(report.runs[0]?.baseline).toEqual(baseline);
        expect(
          report.notes.filter((note) => note.startsWith("ledgers:")),
        ).toEqual([
          "ledgers: a local EVM node (Foundry's anvil), fresh for each run, holding the source contracts and the escrow of the run; the gas of a run is the gas of the receipts of the transactions the node mined for it",
        ]);
        expect(
          report.notes.filter((note) => note.startsWith("baseline:")),
        ).toHaveLength(1);
      },
      120_000,
    );

    test("every node the factory of a cell starts is stopped once its scenario is no longer used, and only a measured run left the store of a baseline on its node", async () => {
      const vars = varsAt("packed");
      const nodeUrls: string[] = [];
      /** The transactions every node mined, read as its scenario is released, in the order the scenarios were built: the warm-up run, the two measured runs, then the twin. */
      const transactionsOf: number[] = [];
      let built = 0;
      let released = 0;
      // The factory of the node, wrapped: it counts the scenarios it builds
      // and the nodes it hands back, counts the transactions of each as it is
      // released, and counts their release.
      const scenarioFactory: EvalScenarioFactory = async (variables) => {
        built += 1;
        const scenario = await nodeScenarioFactory(variables);
        const facade = scenario.target.facade;
        if (facade.kind !== "node") {
          throw new Error("the scenario is not on a node");
        }
        nodeUrls.push(facade.url);
        return {
          ...scenario,
          dispose: async () => {
            released += 1;
            transactionsOf.push(await transactionsOn(facade.url));
            await scenario.dispose?.();
          },
        };
      };
      const cell = await runEvalCell(vars, {
        runs: 2,
        warmups: 1,
        seed: 1,
        scenarioFactory,
        reportDir,
      });
      // Each measured run has its baseline, a figure of the statistics over
      // the two.
      expect(cell.runs.map((run) => run.baseline !== null)).toEqual([
        true,
        true,
      ]);
      expect(cell.statistics.baselineMs?.n).toBe(2);
      // The warm-up run, the two measured runs and the twin: four scenarios,
      // on a node of their own, each released once.
      expect(cell.runs.map((run) => run.status)).toEqual([
        "committed",
        "committed",
      ]);
      expectGuardrailRan(cell, "committed");
      expectReportAndOperationLog(cell, reportDir);
      expect(built).toBe(4);
      expect(released).toBe(4);
      expect(new Set(nodeUrls).size).toBe(4);
      // What a run left on its node tells whether it took a baseline: the
      // baseline deploys its store there and writes one key per entry, so a
      // measured run's node holds that many transactions more than a node
      // of a run that took none. The warm-up run takes none, its result
      // being discarded, and neither does the twin.
      const ofMeasured = transactionsOf[1];
      if (ofMeasured === undefined) {
        throw new Error("expected the transactions of a measured run's node");
      }
      expect(transactionsOf).toEqual([
        ofMeasured - (1 + ENTRIES),
        ofMeasured,
        ofMeasured,
        ofMeasured - (1 + ENTRIES),
      ]);
      // Released means stopped: none of the four nodes answers any more.
      for (const url of nodeUrls) {
        await expect(callNode(url, "eth_blockNumber")).rejects.toThrow();
      }
    }, 120_000);

    test("the baseline waits for its receipts as the escrow of the cell did: a cell of twenty holders is copied in a fraction of the time the default pause takes", async () => {
      const vars = varsAt("packed", TIMED_ENTRIES);
      const cell = await runEvalCell(vars, {
        runs: 1,
        warmups: 0,
        seed: 1,
        reportDir,
        scenarioFactory: nodeScenarioFactory,
      });
      const run = cell.runs[0];
      if (run === undefined) {
        throw new Error("expected one measured run");
      }
      expectGuardrailRan(cell, "committed");
      expectCommittedWithCleanPostConditions(vars, run);
      // The baseline copied the twenty balances of the cell: one transaction
      // each, into a store that holds the scope.
      const { baseline } = run;
      if (baseline === null) {
        throw new Error("expected the baseline of the run");
      }
      expect(baseline).toMatchObject({
        entries: TIMED_ENTRIES,
        txCount: TIMED_ENTRIES,
        finalStateEqualsScope: true,
      });
      expect(baseline.latencyMs).toBeGreaterThan(0);
      // The store of the baseline waits as the escrow of the run does: a
      // pause of 2 ms between two readings of a receipt. A node answers the
      // send of a transaction before its receipt can be read, so every write
      // waits one pause at least. At the default pause of a client of the
      // node, 50 ms, the twenty writes would take a second at the very
      // least, and the baseline would read about twenty-five times slower
      // than the escrow of the run.
      expect(baseline.latencyMs).toBeLessThan(400);
      expect(cell.statistics.baselineMs).toMatchObject({
        n: 1,
        median: baseline.latencyMs,
      });
      expectReportAndOperationLog(cell, reportDir);
    }, 120_000);

    test("a scenario of the default factory waits a minute for the receipt of a transaction, and the facade of its node says so", async () => {
      const scenario = await nodeScenarioFactory(varsAt("packed"));
      try {
        const facade = scenario.target.facade;
        if (facade.kind !== "node") {
          throw new Error("the scenario is not on a node");
        }
        // The builder of a scenario allows ten seconds for a receipt on its
        // own; the factory asks for a minute, and the facade of the node
        // carries the waiting the clients of the scenario used, for the
        // baseline of the cell to wait the same way.
        expect(facade.receiptWaiting).toEqual({
          receiptPauseMs: 2,
          receiptWaitMs: 60_000,
        });
      } finally {
        await scenario.dispose?.();
      }
    }, 60_000);

    test("a run of the default factory writes to its source through the waiting of the scenario: its token is deployed and built with it, its decommission and its probe transfer go through a capability built that way, and every client of the node the run constructs is told the waiting", async () => {
      const vars = varsAt("packed");
      const Token = jsonRpcCapable.JsonRpcMigrationToken;
      const receiptWaiting = { receiptPauseMs: 2, receiptWaitMs: 60_000 };
      // The options of every client of the node the run constructs: the
      // export stands watched, and builds the real one.
      const Client = jsonRpcEscrow.JsonRpcEscrow;
      const clients: jsonRpcEscrow.JsonRpcEscrowOptions[] = [];
      jest
        .spyOn(jsonRpcEscrow, "JsonRpcEscrow")
        .mockImplementation(function (options) {
          clients.push(options);
          return new Client(options);
        });
      // The options every capability of a token was built with, by the
      // instance, and those of the client it built: the export stands
      // watched, and builds the real one.
      const built = new Map<object, jsonRpcCapable.JsonRpcTokenOptions>();
      const clientsOf = new Map<object, jsonRpcEscrow.JsonRpcEscrowOptions>();
      const exported = jest
        .spyOn(jsonRpcCapable, "JsonRpcMigrationToken")
        .mockImplementation(function (options) {
          const firstClient = clients.length;
          const token = new Token(options);
          built.set(token, options);
          clientsOf.set(token, clients[firstClient]);
          return token;
        });
      // The builder of a scenario reaches the deployment of the token
      // through the export: it keeps the deployment of the real class, as a
      // spy that lets it run.
      const deployed = jest.spyOn(Token, "deploy");
      Object.assign(exported, { deploy: deployed });
      /** What the runs wrote to their source, and through which capability. */
      const written: { readonly through: object; readonly what: string }[] = [];
      const issuer = nodeAccount("issuer").address;
      const scenarioFactory: EvalScenarioFactory = async (variables) => {
        const scenario = await nodeScenarioFactory(variables);
        const [token] = scenario.token?.tokens ?? [];
        if (token === undefined) {
          throw new Error("expected the token of the scenario");
        }
        // The capability the anchor of the source writes through is the one
        // the source hands out for the token: its two writes are counted as
        // they are sent, each left to go as it would.
        const capability = scenario.source.capability(token.namespace, issuer);
        const decommission = capability.decommission.bind(capability);
        const probeWrite = capability.probeWrite.bind(capability);
        capability.decommission = async () => {
          written.push({ through: capability, what: "decommission" });
          return decommission();
        };
        capability.probeWrite = async () => {
          written.push({ through: capability, what: "probeWrite" });
          return probeWrite();
        };
        return scenario;
      };
      try {
        const cell = await runEvalCell(vars, {
          runs: 1,
          warmups: 0,
          seed: 1,
          reportDir,
          scenarioFactory,
        });
        const run = cell.runs[0];
        if (run === undefined) {
          throw new Error("expected one measured run");
        }
        // The run commits, and its costs are those of its receipts on the
        // node.
        expectGuardrailRan(cell, "committed");
        expectCommittedWithCleanPostConditions(vars, run);
        expect(run.costs.targetTxCount).toBeGreaterThan(0);
        expect(run.costs.targetGasTotal).toBeGreaterThan(0);
        expect(run.baseline?.finalStateEqualsScope).toBe(true);
        expectReportAndOperationLog(cell, reportDir);
        // The token of the source was deployed with the waiting of the
        // scenario, in the scenario of the run as in that of the twin ...
        expect(deployed).toHaveBeenCalledTimes(2);
        for (const [options] of deployed.mock.calls) {
          expect(options.receiptWaiting).toEqual(receiptWaiting);
        }
        // ... and every capability of a token was built with it: the one the
        // registry builds over the source of each scenario.
        expect(built.size).toBe(2);
        for (const options of built.values()) {
          expect(options.receiptWaiting).toEqual(receiptWaiting);
        }
        // The decommission and the probe transfer went through capabilities
        // built that way: once in the run, once in its twin, and nothing
        // else was written to the source.
        expect(written.map((entry) => entry.what)).toEqual([
          "decommission",
          "probeWrite",
          "decommission",
          "probeWrite",
        ]);
        for (const { through } of written) {
          expect(built.get(through)?.receiptWaiting).toEqual(receiptWaiting);
          // The client behind the capability was told the waiting, in the
          // terms of a client: the pause, and as many readings as the wait
          // holds at it.
          expect(clientsOf.get(through)).toEqual(
            expect.objectContaining({
              receiptPauseMs: 2,
              receiptAttempts: 30_000,
            }),
          );
        }
        // Every client of the node the run constructed was told it alike:
        // the client of each deployment of the source and of each capability
        // of a token, as the client of the escrow and that of the store of
        // the baseline.
        expect(clients.length).toBeGreaterThan(0);
        for (const client of clients) {
          expect(client).toEqual(
            expect.objectContaining({
              receiptPauseMs: 2,
              receiptAttempts: 30_000,
            }),
          );
        }
      } finally {
        jest.restoreAllMocks();
      }
    }, 120_000);

    test("the seeding of the source lands one transaction per block: each mint goes out once the node mined the one before", async () => {
      // A node of the test, for the blocks to be read once the scenario is
      // built: the factory builds over it and leaves it to the test.
      const node = await startLocalEvmNode();
      try {
        await nodeScenarioFactory(varsAt("packed", SEEDED_ENTRIES), {
          node,
        });
        const blocks = await calldataByBlockOn(node.url);

        // Each of the hundred mints is in a block of its own ...
        const mints = blocks.filter((calls) =>
          calls.some((input) => input.startsWith(MINT)),
        );
        expect(mints).toHaveLength(SEEDED_ENTRIES);
        expect(mints.every((calls) => calls.length === 1)).toBe(true);
        // ... and so is every other transaction of the scenario: with one
        // in flight, no two ever shared a block.
        expect(blocks.filter((calls) => calls.length > 1)).toEqual([]);
      } finally {
        await node.stop();
      }
    }, 60_000);

    test("the requests no measured number passes through go over the kept connections, those the report measures over the global fetch; the cost of the run is read without a request, and the state is read in batches once the run is over", async () => {
      /** The requests the cell made, by what carried them: the global fetch, or the connections the http module keeps. */
      const byFetch: string[] = [];
      const byKept: string[] = [];
      const globalFetch = globalThis.fetch;
      jest
        .spyOn(globalThis, "fetch")
        .mockImplementation(
          async (url: RequestInfo | URL, init?: RequestInit) => {
            byFetch.push(init?.body as string);
            return globalFetch(url, init);
          },
        );
      const carried = httpTransport.httpTransportOf;
      jest.spyOn(httpTransport, "httpTransportOf").mockImplementation((url) => {
        const transport = carried(url);
        return transport === null
          ? null
          : async (request) => {
              byKept.push(request.body);
              return transport(request);
            };
      });
      /** The JSON-RPC requests of the bodies, flattened: a batch is its requests. */
      const requestsOf = (bodies: readonly string[]) =>
        bodies.flatMap((body) => {
          const parsed = JSON.parse(body) as {
            method: string;
            params: { to?: string; data?: string }[];
          }[];
          return Array.isArray(parsed) ? parsed : [parsed];
        });
      /** The selectors of the views only the escrow of a run is asked for. */
      const escrowViews = new Set(
        [
          ESCROW_SIGNATURES.isCommitted,
          ESCROW_SIGNATURES.isStaged,
          ESCROW_SIGNATURES.stagedEntry,
          ESCROW_SIGNATURES.finalKeyAt,
          ESCROW_SIGNATURES.finalGet,
          ESCROW_SIGNATURES.granularity,
          ESCROW_SIGNATURES.finalCount,
        ].map((signature) => bytesToHex(functionSelector(signature))),
      );
      /** The bodies that carry views of a selector: several to a body or one. */
      const bodiesOfViews = (
        bodies: readonly string[],
        selector: string,
      ): string[] =>
        bodies.filter((body) =>
          requestsOf([body]).some((request) =>
            request.params[0]?.data?.startsWith(selector),
          ),
        );
      try {
        const vars = varsAt("packed", SEEDED_ENTRIES);
        const cell = await runEvalCell(vars, {
          runs: 1,
          warmups: 0,
          seed: 1,
          reportDir,
          scenarioFactory: nodeScenarioFactory,
        });
        const run = cell.runs[0];
        if (run === undefined) {
          throw new Error("expected one measured run");
        }
        expectCommittedWithCleanPostConditions(vars, run);

        // The seeding, that no measured number passes through: over the kept
        // connections, a send a mint.
        const sent = requestsOf(byKept).filter(
          (request) => request.method === "eth_sendRawTransaction",
        ).length;
        expect(sent).toBeGreaterThanOrEqual(SEEDED_ENTRIES);
        // Each held to its receipt, read over the same connections.
        expect(
          requestsOf(byKept).filter(
            (request) => request.method === "eth_getTransactionReceipt",
          ).length,
        ).toBeGreaterThanOrEqual(SEEDED_ENTRIES);
        // The run itself, and the baseline: over the global fetch. The escrow
        // of the run is read through it, a view a request, and never over
        // the kept connections.
        const runSends = requestsOf(byFetch).filter(
          (request) => request.method === "eth_sendRawTransaction",
        ).length;
        expect(runSends).toBeGreaterThanOrEqual(SEEDED_ENTRIES);
        const viewsOfTheEscrow = (bodies: readonly string[]) =>
          requestsOf(bodies).filter(
            (request) =>
              request.method === "eth_call" &&
              escrowViews.has(request.params[0]?.data?.slice(0, 10) ?? ""),
          );
        expect(viewsOfTheEscrow(byFetch).length).toBeGreaterThan(0);
        expect(viewsOfTheEscrow(byKept)).toEqual([]);
        // What the run sent is one request a view: the reads inside it are.
        expect(
          bodiesOfViews(
            byFetch,
            bytesToHex(functionSelector(ESCROW_SIGNATURES.isStaged)),
          ).filter((body) => Array.isArray(JSON.parse(body))),
        ).toEqual([]);

        // The cost of the run: read off the ledger, and the node was asked
        // for no transaction on either way.
        expect(
          [...requestsOf(byFetch), ...requestsOf(byKept)].filter(
            (request) => request.method === "eth_getTransactionByHash",
          ),
        ).toEqual([]);

        // Once the run is over, the final state is read for a reader outside
        // a run: the hundred keys in one request, and the hundred values in
        // another. Two readers do: the liveness of the token, and the
        // post-conditions of the reporter.
        const keys = bodiesOfViews(
          byFetch,
          bytesToHex(functionSelector(ESCROW_SIGNATURES.finalKeyAt)),
        ).map((body) => requestsOf([body]).length);
        const values = bodiesOfViews(
          byFetch,
          bytesToHex(functionSelector(ESCROW_SIGNATURES.finalGet)),
        ).map((body) => requestsOf([body]).length);
        // Beside the readings of the run and of its twin, which stay a view
        // a request: whole readings of a hundred, one a reader.
        for (const readings of [keys, values]) {
          expect(
            readings.filter((carried) => carried === 1).length,
          ).toBeGreaterThan(0);
          expect(
            readings.filter((carried) => carried === 1).length % SEEDED_ENTRIES,
          ).toBe(0);
          expect(readings.filter((carried) => carried > 1)).toEqual([
            SEEDED_ENTRIES,
            SEEDED_ENTRIES,
          ]);
        }
        // The store of the baseline is read back the same way: a request a
        // hundred keys.
        const reads = bodiesOfViews(
          byFetch,
          bytesToHex(functionSelector("get(string)")),
        );
        expect(reads).toHaveLength(1);
        expect(requestsOf(reads).length).toBe(SEEDED_ENTRIES);
      } finally {
        jest.restoreAllMocks();
      }
    }, 120_000);
  },
);
