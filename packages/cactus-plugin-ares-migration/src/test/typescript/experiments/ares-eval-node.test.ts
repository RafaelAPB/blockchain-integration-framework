/*
 * An evaluation cell on a local EVM node (anvil): the scenario that
 * eval-node-scenario.ts builds - the source contracts and the escrow
 * deployed on the node with signed transactions, the source seeded, the
 * committee on deterministic keys - run by AresMigrationRun over what the
 * node holds.
 *
 * What is checked is what a report of the cell rests on: the run commits at
 * the three levels of migration granularity, the judge accepts its evidence,
 * the escrow delivers what the level stores, and the cost of the run is the
 * gas of the receipts the node gave, one transaction for every call of an
 * entry point.
 *
 * The suite needs anvil (Foundry) and the compiled contracts
 * (`yarn run build:contracts`); without either it is skipped.
 */

import { existsSync } from "fs";

import {
  AresMigrationRun,
  AresRunOutcome,
  MigrationGranularity,
  buildMerkleTree,
  buildPlanWithDigest,
  checkInvariants,
  escrowLabelOf,
  inMemoryOperationLog,
  judgeBlame,
  judgeVerifiesBundle,
  sourceCommitmentView,
} from "../../../main/typescript/index";
import {
  BuiltEvalScenario,
  EvalScenarioVariables,
} from "./scenarios/eval-scenario";
import type { MemberKeyPair } from "../../../main/typescript/cryptography/crypto";
import { AresOperation } from "../../../main/typescript/evidence/operation-log";
import {
  EvalNodeScenarioOptions,
  NODE_SOURCE_LEDGER_ID,
  NODE_TARGET_LEDGER_ID,
  buildEvalNodeScenario,
  nodeAccount,
  nodeCutOffOf,
  nodeGasOf,
  nodeMemberKeyPair,
  nodeMemberSigner,
  finalStateAfterTheRun,
  nodeTargetCostsOf,
} from "./scenarios/eval-node-scenario";
import { NodeLedgerFacade } from "../../../main/typescript/ledgers/adapter-registry";
import { JsonRpcEscrow } from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import { JsonRpcClient } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { GRANULARITY_CODES } from "../../../main/typescript/migration/escrow-rules";
import {
  checkOracleLiveness,
  reestablishOracleRoles,
} from "../../../main/typescript/ledgers/oracle-scenario";
import { checkTokenLiveness } from "../../../main/typescript/ledgers/token-scenario";
import {
  ESCROW_ARTIFACT_PATH,
  LOCAL_CHAIN_ID,
  LocalEvmNode,
  contractCreationCode,
  escrowCreationCode,
  findAnvil,
  fund,
  startLocalEvmNode,
} from "../utils/local-evm-node";

const describeWithNode =
  findAnvil() !== null && existsSync(ESCROW_ARTIFACT_PATH)
    ? describe
    : describe.skip;

type Committed = Extract<AresRunOutcome, { status: "committed" }>;

/** The committee of the suite: three members and a quorum of three, the paper's worked example. */
const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3"];

/** The quorum of its committee of the escrow: all three members prepare and approve. */
const QUORUM = 3;

/** The levels an escrow stores; `full` is no level a plan is built for. */
const LEVELS: readonly MigrationGranularity[] = [
  "packed",
  "digest",
  "packed-digest",
];

/** The variables of one cell on the node: two tokens of four holders, unless overridden. */
function variablesOf(
  overrides: Partial<EvalScenarioVariables> = {},
): EvalScenarioVariables {
  return {
    direction: "besu-to-fabric",
    asset: "token",
    keys: 0,
    contracts: 2,
    holdersPerContract: 4,
    committeeSize: MEMBER_IDS.length,
    quorumSize: QUORUM,
    conflicts: 0,
    abortAt: undefined,
    ...overrides,
  };
}

describeWithNode("an evaluation cell on a local EVM node", () => {
  let node: LocalEvmNode;

  beforeAll(async () => {
    node = await startLocalEvmNode(LOCAL_CHAIN_ID);
    const rpc = new JsonRpcClient({ url: node.url });
    for (const signer of [
      nodeAccount("issuer"),
      nodeAccount("writer"),
      ...MEMBER_IDS.map(nodeMemberSigner),
    ]) {
      // A local node of the test funds the accounts of the scenario; no key
      // of a real network is involved.
      await fund(rpc, signer.address, 1_000n);
    }
  }, 60_000);

  afterAll(async () => {
    await node.stop();
  });

  /** The node as the builder takes it: the compiled contracts of Foundry. */
  function nodeOptions(
    overrides: Partial<EvalNodeScenarioOptions> = {},
  ): EvalNodeScenarioOptions {
    return {
      url: node.url,
      chainId: LOCAL_CHAIN_ID,
      escrowCreationCode: escrowCreationCode(),
      tokenCreationCode: contractCreationCode("AresMigrationToken"),
      kvStoreCreationCode: contractCreationCode("AresKVStore"),
      ...overrides,
    };
  }

  /** The facade of the target of a scenario on the node. */
  function targetFacadeOf(scenario: BuiltEvalScenario): NodeLedgerFacade {
    const facade = scenario.target.facade;
    if (facade.kind !== "node") {
      throw new Error("the target of the scenario is not a ledger on a node");
    }
    return facade;
  }

  /** Runs a scenario with the invariants checked at every transition and its operations kept; anything but a commit fails the test. */
  async function committedRunOf(scenario: BuiltEvalScenario): Promise<{
    readonly committed: Committed;
    readonly operations: readonly AresOperation[];
  }> {
    const { log, operations } = inMemoryOperationLog("node/eval");
    const outcome = await new AresMigrationRun({
      config: scenario.config,
      members: scenario.members,
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: scenario.target.target,
      invariantObserver: (state) => checkInvariants(state),
      operationLog: log,
    }).execute();
    if (outcome.status !== "committed") {
      throw new Error(
        `expected a committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
      );
    }
    return { committed: outcome, operations };
  }

  /** What the escrow of the scenario holds, as a plain object. */
  async function finalStateOf(
    scenario: BuiltEvalScenario,
  ): Promise<Record<string, string>> {
    return Object.fromEntries(
      (await scenario.target.target.finalState()) ?? [],
    );
  }

  /** The transactions of the plan a committed run staged, with their proofs. */
  function transactionsOf(committed: Committed, scenario: BuiltEvalScenario) {
    return buildPlanWithDigest(committed.consolidatedView, scenario.config).tree
      .transactions;
  }

  /**
   * The transactions the escrow's ledger kept are the transactions the log
   * holds the receipts of: the same entry point, hash and gas on both sides,
   * in the order the ledger read the receipts; every one of them mined, at
   * more than the base cost of a transaction.
   */
  function expectCostsToMatchReceipts(
    scenario: BuiltEvalScenario,
    operations: readonly AresOperation[],
  ): void {
    const ledger = targetFacadeOf(scenario).node;
    if (ledger === undefined) {
      throw new Error("the target of the scenario holds no escrow");
    }
    const costs = ledger.entryPointCosts();
    const receipts = operations.filter(
      (operation) => operation.kind === "escrow-receipt",
    );
    expect(
      costs.map((cost) => [
        cost.entryPoint,
        cost.receipt.transactionHash,
        Number(cost.receipt.gasUsed),
      ]),
    ).toEqual(
      receipts.map((receipt) => [
        receipt.entryPoint,
        receipt.transactionHash,
        receipt.gasUsed,
      ]),
    );
    for (const cost of costs) {
      expect(cost.receipt.status).toBe("success");
      expect(Number(cost.receipt.gasUsed)).toBeGreaterThan(21_000);
    }
  }

  /**
   * One transaction for every call the run made to an entry point of the
   * escrow; its views send none.
   */
  function expectOneTransactionPerCall(
    scenario: BuiltEvalScenario,
    operations: readonly AresOperation[],
  ): void {
    const ledger = targetFacadeOf(scenario).node;
    if (ledger === undefined) {
      throw new Error("the target of the scenario holds no escrow");
    }
    const costs = ledger.entryPointCosts();
    for (const entryPoint of [
      "prepare",
      "stage",
      "stageBatch",
      "claim",
      "approve",
      "commit",
    ]) {
      expect(
        costs.filter((cost) => cost.entryPoint === entryPoint),
      ).toHaveLength(
        operations.filter(
          (operation) =>
            operation.kind === "escrow-call" && operation.method === entryPoint,
        ).length,
      );
    }
  }

  test("the scenario deploys and seeds the source on the node: one mint per holder, one snapshot per token, and the cut-off at the last snapshot", async () => {
    const scenario = await buildEvalNodeScenario(
      variablesOf({ contracts: 2, holdersPerContract: 3 }),
      nodeOptions(),
    );
    const token = scenario.token;
    if (token === null) {
      throw new Error("the scenario holds no token");
    }
    expect(scenario.asset).toBe("token");
    expect(token.holdersPerContract).toBe(3);
    expect(token.entries).toBe(6);
    expect(token.tokens.map((entry) => entry.namespace)).toEqual([
      "ares-token",
      "ares-token-2",
    ]);
    // Several tokens qualify their keys: the scope holds one balance per
    // holder of each token, sorted, and the target is to hold them all.
    expect(scenario.config.scope).toHaveLength(6);
    expect(scenario.config.scope).toEqual([...scenario.config.scope].sort());
    for (const entry of token.tokens) {
      expect(entry.contractId).toBe(`AresMigrationToken-${entry.namespace}`);
      for (const holder of entry.holders) {
        expect(
          scenario.expectedFinalState[`${entry.namespace}/${holder.address}`],
        ).toBe(holder.balance.toString());
      }
    }
    // Six mints and two snapshots; the two deployments are not counted, as
    // they are none in the simulation.
    expect(scenario.sourceSeedTxCount).toBe(8);
    expect(scenario.oracle).toEqual({
      records: 0,
      recordKeys: [],
      nonceKeys: [],
    });
    // The identity map of the token scenario: the users keep their identity.
    expect(scenario.config.identityMap).toEqual({
      "ares-eval-user": "ares-eval-user",
    });
    expect(scenario.config.sourceLedgerId).toBe(NODE_SOURCE_LEDGER_ID);
    expect(scenario.config.targetLedgerId).toBe(NODE_TARGET_LEDGER_ID);

    // Each token holds its three holders and took its snapshot; the last
    // snapshot is the cut-off, which the block before it does not hold.
    const issuer = nodeAccount("issuer").address;
    const contracts = token.tokens.map((entry) =>
      scenario.source.capability(entry.namespace, issuer),
    );
    const cutoff = scenario.config.cutoffHeight;
    for (const contract of contracts) {
      expect((await contract.state(cutoff)).entries.size).toBe(3);
      expect(await contract.snapshotState(cutoff)).toMatchObject({
        taken: true,
        entryCount: 3,
      });
    }
    const last = contracts[1];
    if (last === undefined) {
      throw new Error("the scenario seeds two tokens");
    }
    expect((await last.snapshotState(cutoff)).height).toBe(cutoff);
    expect((await last.snapshotState(cutoff - 1)).taken).toBe(false);
    // The root the anchor publishes at the cut-off is the root over the six
    // balances; the height before the last snapshot commits nothing.
    const root = buildMerkleTree(
      Object.entries(scenario.expectedFinalState).map(([key, value]) => ({
        key,
        value,
      })),
    ).root;
    expect(await sourceCommitmentView(scenario.source.anchor, cutoff)).toEqual({
      ledgerId: NODE_SOURCE_LEDGER_ID,
      height: cutoff,
      committedStateRoots: [root],
    });
    expect(
      await scenario.source.anchor.committedStateRootsAt(cutoff - 1),
    ).toEqual([]);

    // The escrow is deployed for the committee, by the addresses of the
    // members' accounts, for the quorum, and for the level; the descriptor
    // of the target names its address, and the source names no escrow.
    const facade = targetFacadeOf(scenario);
    const escrow = facade.node;
    if (escrow === undefined) {
      throw new Error("the target of the scenario holds no escrow");
    }
    expect(facade.url).toBe(node.url);
    expect(facade.chainId).toBe(LOCAL_CHAIN_ID);
    // Both facades read the same tip. Seeding reserved an address but
    // did not send the CREATE.
    const sourceFacade = scenario.source.facade;
    if (sourceFacade.kind !== "node") {
      throw new Error("the source of the scenario is not a ledger on a node");
    }
    const tip = Number(await facade.blockNumber());
    expect(tip).toBeGreaterThanOrEqual(cutoff);
    expect(Number(await sourceFacade.blockNumber())).toBe(tip);
    expect(scenario.targetDescriptor.contracts.escrow.address).toBe(
      escrow.escrowAddress(),
    );
    expect(scenario.sourceDescriptor.contracts.escrow.address).toBeUndefined();
    expect(
      scenario.sourceDescriptor.contracts.tokens?.map((entry) => entry.address),
    ).toEqual(token.tokens.map((entry) => entry.address));
    const views = new JsonRpcEscrow({ url: node.url, chainId: LOCAL_CHAIN_ID });
    expect(await views.codeOf(escrow.escrowAddress())).toHaveLength(0);
    await escrow.deployMigrator();
    expect(await views.committee(escrow.escrowAddress())).toEqual(
      MEMBER_IDS.map((id) => nodeMemberSigner(id).address),
    );
    expect(await views.approvalQuorum(escrow.escrowAddress())).toBe(
      BigInt(QUORUM),
    );
    expect(await views.granularity(escrow.escrowAddress())).toBe(
      GRANULARITY_CODES.packed,
    );
    await expect(escrow.checkDeployment()).resolves.toBeUndefined();

    // Deterministic: the same variables build the same source under the
    // same committee, whose keys derive from the ids of its members alone.
    const again = await buildEvalNodeScenario(
      variablesOf({ contracts: 2, holdersPerContract: 3 }),
      nodeOptions(),
    );
    expect(again.config.scope).toEqual(scenario.config.scope);
    expect(again.expectedFinalState).toEqual(scenario.expectedFinalState);
    // Compared as a yes or a no per member: a failure has nothing to print of the keys.
    expect(Object.keys(again.keyPairs)).toEqual([...MEMBER_IDS]);
    expect(Object.keys(scenario.keyPairs)).toEqual([...MEMBER_IDS]);
    for (const id of MEMBER_IDS) {
      const derived = nodeMemberKeyPair(id);
      const holdsTheDerivedKeys = (keyPair: MemberKeyPair): boolean =>
        Buffer.from(keyPair.privateKey).equals(
          Buffer.from(derived.privateKey),
        ) &&
        Buffer.from(keyPair.publicKey).equals(Buffer.from(derived.publicKey));
      const built = scenario.keyPairs[id];
      const rebuilt = again.keyPairs[id];
      if (built === undefined || rebuilt === undefined) {
        throw new Error(`the scenario hands out no keys of ${id}`);
      }
      expect(holdsTheDerivedKeys(built)).toBe(true);
      expect(holdsTheDerivedKeys(rebuilt)).toBe(true);
    }
  }, 30_000);

  test.each(LEVELS)(
    "at %s the run commits on the node, the judge verifies, the escrow delivers what the level stores, and the gas of the run is the gas of its receipts",
    async (level) => {
      const scenario = await buildEvalNodeScenario(
        variablesOf({ migrationGranularity: level }),
        nodeOptions(),
      );
      const { committed, operations } = await committedRunOf(scenario);
      expect(committed.migrationGranularity).toBe(level);
      expect(judgeVerifiesBundle(committed.evidence, scenario.pubKeyring)).toBe(
        true,
      );
      expect(judgeBlame(committed.evidence, scenario.pubKeyring).size).toBe(0);
      expect(committed.sourceDecommission).toMatchObject({
        ledgerId: NODE_SOURCE_LEDGER_ID,
        complete: true,
        failure: null,
      });
      expect(
        committed.sourceDecommission?.namespaces.map(
          (freeze) => freeze.namespace,
        ),
      ).toEqual(["ares-token", "ares-token-2"]);

      // The scope holds the balances of the holders of every contract, and
      // the plan one transaction for each.
      const target = scenario.target.target;
      const transactions = transactionsOf(committed, scenario);
      expect(scenario.config.scope).toHaveLength(8);
      expect(transactions).toHaveLength(8);
      expect(await target.migrationGranularity()).toBe(level);
      if (level === "packed") {
        expect(await finalStateOf(scenario)).toEqual(
          scenario.expectedFinalState,
        );
        expect(await target.claimedCount()).toBe(0);
        expect(
          await checkTokenLiveness(scenario, { sampleSize: 8 }),
        ).toMatchObject({
          ok: true,
          balancesServeSource: true,
        });
      } else if (level === "digest") {
        expect(await finalStateOf(scenario)).toEqual(
          Object.fromEntries(
            transactions.map((transaction) => [
              transaction.key,
              transaction.leaf,
            ]),
          ),
        );
      } else {
        // Nothing is delivered until the holders claim their entries after
        // the commit, with the transaction and the proof of each.
        expect(await finalStateOf(scenario)).toEqual({});
      }

      // One transaction per call of an entry point: a prepare for each
      // member of the quorum, a stage per entry at packed and a stageBatch
      // per block at the other levels, an approve per approval, and the
      // commit.
      // Changed on 2026-12-05: before, every member prepared and approved,
      // after the quorum was in; now a round of the escrow ends once its
      // quorum is in, and the third member is not asked.
      const ledger = targetFacadeOf(scenario).node;
      if (ledger === undefined) {
        throw new Error("the target of the scenario holds no escrow");
      }
      const approvals = await target.approvals();
      expect(approvals).toHaveLength(QUORUM);
      const blocks = committed.evidence.checkpoints.length;
      expect(ledger.entryPointCosts().map((cost) => cost.entryPoint)).toEqual([
        ...Array.from({ length: QUORUM }, () => "prepare"),
        ...Array.from(
          { length: level === "packed" ? transactions.length : blocks },
          () => (level === "packed" ? "stage" : "stageBatch"),
        ),
        ...approvals.map(() => "approve"),
        "commit",
      ]);
      if (level !== "packed") {
        // Eight entries in one block: the four of one token and the four of
        // the other take less than a block holds.
        expect(blocks).toBe(1);
      }
      expectOneTransactionPerCall(scenario, operations);
      expectCostsToMatchReceipts(scenario, operations);
      // Once the run is over, the final state read for a reader outside a
      // run, several views to a request, is the state the run reads through
      // its port, a view a request.
      expect(await finalStateAfterTheRun(scenario)).toEqual(
        await target.finalState(),
      );

      // The figures of a report, as the node measured them: the transactions
      // and their gas, in all and by entry point.
      const facade = targetFacadeOf(scenario);
      // The cost is read off the ledger, which keeps what it sent: the node
      // is asked for nothing.
      const asking = jest.spyOn(globalThis, "fetch");
      const costs = await nodeTargetCostsOf(facade);
      expect(asking).not.toHaveBeenCalled();
      asking.mockRestore();
      const receipts = operations.filter(
        (operation) => operation.kind === "escrow-receipt",
      );
      expect(costs.targetTxCount).toBe(receipts.length);
      expect(costs.targetGasTotal).toBe(
        receipts.reduce((sum, receipt) => sum + (receipt.gasUsed ?? 0), 0),
      );
      // The bytes are the calldata of those transactions as the node holds
      // it, the four bytes of the selector included.
      const reader = new JsonRpcClient({ url: node.url });
      let held = 0;
      for (const { receipt } of ledger.entryPointCosts()) {
        const transaction = (await reader.call("eth_getTransactionByHash", [
          receipt.transactionHash,
        ])) as { input?: string } | null;
        held += ((transaction?.input ?? "0x").length - 2) / 2;
      }
      expect(costs.targetWrittenBytes).toBe(held);
      expect(held).toBeGreaterThan(0);
      const byEntryPoint: Record<string, number> = {};
      for (const receipt of receipts) {
        byEntryPoint[receipt.entryPoint] =
          (byEntryPoint[receipt.entryPoint] ?? 0) + (receipt.gasUsed ?? 0);
      }
      expect(costs.targetGasByMethod).toEqual(byEntryPoint);
      // The gas is read off the costs the ledger keeps, with no call to the node.
      expect(nodeGasOf(ledger.entryPointCosts())).toEqual({
        txCount: costs.targetTxCount,
        gasTotal: costs.targetGasTotal,
        gasByMethod: costs.targetGasByMethod,
      });

      if (level === "packed-digest") {
        // The claims of the users come after the run, through the same
        // ledger: they are transactions of the entry point claim, counted
        // and metered like those of the run.
        const cStar = escrowLabelOf(committed.cStarDigest);
        const dStar = escrowLabelOf(committed.dStarDigest);
        for (const transaction of transactions) {
          await target.claim(cStar, dStar, transaction);
        }
        expect(await target.claimedCount()).toBe(8);
        expect(await finalStateOf(scenario)).toEqual(
          scenario.expectedFinalState,
        );
        expect(ledger.entryPointCosts().map((cost) => cost.entryPoint)).toEqual(
          [
            ...Array.from({ length: QUORUM }, () => "prepare"),
            "stageBatch",
            ...approvals.map(() => "approve"),
            "commit",
            ...transactions.map(() => "claim"),
          ],
        );
        // The claims are not calls of the run: what they left are their
        // receipts, which the ledger still hands to the log of the run.
        expectCostsToMatchReceipts(scenario, operations);
        const withClaims = await nodeTargetCostsOf(facade);
        expect(withClaims.targetTxCount).toBe(receipts.length + 8);
        expect(Object.keys(withClaims.targetGasByMethod)).toEqual([
          "prepare",
          "stageBatch",
          "approve",
          "commit",
          "claim",
        ]);
      }
    },
    30_000,
  );

  test("the direction of the variables names the cell and nothing more: the token is a source on the node under either name of a cell", async () => {
    // The simulated builder refuses a token outside the besu-to-fabric
    // direction, as the Fabric side deploys none; on a node both sides are
    // the node, and the cell keeps its name in the identifier of the
    // migration.
    const scenario = await buildEvalNodeScenario(
      variablesOf({
        direction: "fabric-to-besu",
        contracts: 1,
        holdersPerContract: 2,
      }),
      nodeOptions(),
    );
    expect(scenario.asset).toBe("token");
    expect(scenario.config.migrationId).toMatch(
      /^ares-eval-node-[0-9a-f-]{36}$/,
    );
    expect(scenario.config.scope).toHaveLength(2);
    const { committed } = await committedRunOf(scenario);
    expect(judgeVerifiesBundle(committed.evidence, scenario.pubKeyring)).toBe(
      true,
    );
    expect(await finalStateOf(scenario)).toEqual(scenario.expectedFinalState);
  }, 30_000);

  test("a confirmation buffer is honoured: the source lies deep enough past the cut-off when the scenario is returned, and every member extracts under it", async () => {
    const scenario = await buildEvalNodeScenario(
      variablesOf({ contracts: 1, holdersPerContract: 4 }),
      nodeOptions({ confirmationBufferDepth: 3 }),
    );
    const cutoff = scenario.config.cutoffHeight;
    expect(scenario.config.confirmationBufferDepth).toBe(3);
    // The cut-off stays the block of the snapshot; the node was brought to
    // lie three blocks above it, which a node that mines on request does not
    // do by itself.
    const issuer = nodeAccount("issuer").address;
    const contract = scenario.source.capability("ares-token", issuer);
    expect((await contract.snapshotState(cutoff)).height).toBe(cutoff);
    const tip = Number(await targetFacadeOf(scenario).blockNumber());
    expect(tip - cutoff).toBeGreaterThanOrEqual(3);
    expect(nodeCutOffOf(cutoff, tip, 3).unconfirmedBlocks).toBe(0);

    // The readers extract under the buffer, which refuses a cut-off that
    // does not lie deep enough.
    const { committed } = await committedRunOf(scenario);
    expect(committed.evidence.acceptedViews).toHaveLength(MEMBER_IDS.length);
    expect(judgeVerifiesBundle(committed.evidence, scenario.pubKeyring)).toBe(
      true,
    );
    expect(await finalStateOf(scenario)).toEqual(scenario.expectedFinalState);
  }, 30_000);

  test("the SATP oracle is a source on the node too: its records and nonces are written and snapshotted, the run commits, and the oracle serves its records on the target", async () => {
    const scenario = await buildEvalNodeScenario(
      variablesOf({ asset: "oracle", keys: 5, contracts: 2 }),
      nodeOptions(),
    );
    expect(scenario.asset).toBe("oracle");
    expect(scenario.token).toBeNull();
    expect(scenario.oracle.records).toBe(5);
    expect(scenario.oracle.recordKeys).toHaveLength(5);
    expect(scenario.oracle.nonceKeys).toHaveLength(2);
    // Five records, the nonce of each of the two namespaces, and two
    // snapshots; every key is qualified by its namespace.
    expect(scenario.config.scope).toHaveLength(7);
    expect(scenario.sourceSeedTxCount).toBe(9);
    for (const key of scenario.config.scope) {
      expect(key).toMatch(/^satp-oracle(-2)?\/.+$/);
    }
    expect(scenario.config.identityMap).toEqual({
      "ares-eval-user": "ares-eval-user",
      "satp-oracle-operator": "satp-oracle-operator",
    });

    const { committed, operations } = await committedRunOf(scenario);
    expect(judgeVerifiesBundle(committed.evidence, scenario.pubKeyring)).toBe(
      true,
    );
    expect(await finalStateOf(scenario)).toEqual(scenario.expectedFinalState);
    expect(committed.sourceDecommission).toMatchObject({ complete: true });
    expect(
      committed.sourceDecommission?.namespaces.map(
        (freeze) => freeze.namespace,
      ),
    ).toEqual(["satp-oracle", "satp-oracle-2"]);
    expect(await checkOracleLiveness(scenario)).toMatchObject({
      recordsServeExactPayloads: true,
      nonceMatchesSource: true,
    });
    expect(reestablishOracleRoles(scenario)).toHaveLength(2);
    expectOneTransactionPerCall(scenario, operations);
    expectCostsToMatchReceipts(scenario, operations);
  }, 30_000);

  test("an altered opening of a signed balance aborts without blaming its publisher", async () => {
    const scenario = await buildEvalNodeScenario(
      variablesOf({ conflicts: 1 }),
      nodeOptions(),
    );
    const outcome = await new AresMigrationRun({
      config: scenario.config,
      members: scenario.members,
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: scenario.target.target,
    }).execute();
    expect(outcome).toMatchObject({
      status: "aborted",
      reason: "view-unavailable",
      members: ["M3"],
    });
    expect(judgeBlame(outcome.evidence, scenario.pubKeyring).size).toBe(0);
    expect(await scenario.target.target.isCommitted()).toBe(false);
  }, 30_000);

  test("a token of 1,000 holders is seeded in seconds: the mints go out one at a time, each held to its receipt, and the token holds them all when it takes its snapshot", async () => {
    const started = Date.now();
    const scenario = await buildEvalNodeScenario(
      variablesOf({ contracts: 1, holdersPerContract: 1_000 }),
      nodeOptions(),
    );
    const seedMs = Date.now() - started;
    expect(scenario.sourceSeedTxCount).toBe(1_001);
    expect(scenario.config.scope).toHaveLength(1_000);
    expect(scenario.token?.entries).toBe(1_000);
    // One mint in flight, held to its receipt, is the default of the
    // scenario: it keeps the pool of the node from wedging under load, and
    // the bound leaves room for a machine that is busy.
    expect(seedMs).toBeLessThan(15_000);

    const contract = scenario.source.capability(
      "ares-token",
      nodeAccount("issuer").address,
    );
    const state = await contract.state(scenario.config.cutoffHeight);
    expect(state.entries.size).toBe(1_000);
    for (const [key, value] of state.entries) {
      expect(scenario.expectedFinalState[key]).toBe(value);
    }
    expect(
      await contract.snapshotState(scenario.config.cutoffHeight),
    ).toMatchObject({
      taken: true,
      entryCount: 1_000,
    });
  }, 60_000);

  test("a thousand entries commit, and once the run is over the final state is read for a reader in twenty-two requests: the state the run reads through its port in two thousand and three", async () => {
    // Every request of the scenario goes through the global fetch, as a
    // scenario built by the builder alone reads: the calls are counted.
    const asking = jest.spyOn(globalThis, "fetch");
    try {
      const scenario = await buildEvalNodeScenario(
        variablesOf({ contracts: 1, holdersPerContract: 1_000 }),
        nodeOptions(),
      );
      await committedRunOf(scenario);
      const target = scenario.target.target;
      // The reading of the run: the committed flag, the granularity and the
      // count, then a key and a value an entry, a request a view.
      asking.mockClear();
      const ofTheRun = await target.finalState();
      expect(asking).toHaveBeenCalledTimes(2_003);
      expect(ofTheRun).not.toBeNull();
      expect(Object.fromEntries(ofTheRun ?? [])).toEqual(
        scenario.expectedFinalState,
      );
      // The reading of a reader outside a run: the committed flag, the
      // granularity with the count, ten requests of a hundred keys and ten
      // of a hundred values: the same state.
      asking.mockClear();
      expect(await finalStateAfterTheRun(scenario)).toEqual(ofTheRun);
      expect(asking).toHaveBeenCalledTimes(22);
      expect(
        await checkTokenLiveness(scenario, { sampleSize: 1_000 }),
      ).toMatchObject({ ok: true, balancesServeSource: true });
    } finally {
      asking.mockRestore();
    }
  }, 180_000);
});
