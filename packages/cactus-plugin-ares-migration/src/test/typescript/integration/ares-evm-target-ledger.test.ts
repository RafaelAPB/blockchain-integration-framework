/*
 * The target ledger of a migration on an EVM node: the port of the protocol
 * core (ITargetLedger) realized by the Solidity escrow through a local node
 * (anvil). The plan is a differential fixture: the core computed its digest
 * and its proofs, the Foundry suite verified them in the contract, and this
 * suite drives the same contract through the port, with signed transactions
 * and costs read from the receipts.
 *
 * The suite needs anvil (Foundry) on the machine and the compiled contracts
 * (`yarn run build:contracts`): the escrow, and the plain store the
 * single-operator baseline writes to. Without anvil or the compiled escrow
 * it is skipped; with a build older than the plain store it fails.
 */

import { existsSync } from "fs";

import secp256k1 from "secp256k1";

import {
  AresMigrationRun,
  InMemoryLedger,
  MemberKeyPair,
  MemberRuntime,
  PublicKeyring,
  checkInvariants,
  deliveredValueOf,
  judgeVerifies,
  runBaselineMigration,
} from "../../../main/typescript/index";
import { JsonRpcKvStore } from "../../../main/typescript/ledgers/evm/json-rpc-kv-store";

import { MigrationGranularity } from "../../../main/typescript/ares-cfg";
import {
  StagedPlanTransaction,
  planBodyHex,
} from "../../../main/typescript/plan-digest";
import { StagedPlanBatch } from "../../../main/typescript/escrow-rules";
import {
  EscrowDisciplineError,
  EscrowReceipt,
  ITargetLedger,
  readEscrowSnapshot,
} from "../../../main/typescript/target-ledger";
import {
  JsonRpcTargetLedger,
  JsonRpcTargetLedgerOptions,
} from "../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import * as httpTransport from "../../../main/typescript/ledgers/evm/http-transport";
import {
  EvmSigner,
  signerFromKey,
} from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import { JsonRpcClient } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { hexToBytes } from "../../../main/typescript/ledgers/evm/hex";
import {
  LOCAL_CHAIN_ID,
  ESCROW_ARTIFACT_PATH,
  LocalEvmNode,
  escrowCreationCode,
  findAnvil,
  fund,
  plainStoreCreationCode,
  startLocalEvmNode,
} from "../utils/local-evm-node";
import { buildEscrowFixture } from "../utils/escrow-fixture";
import { makeConfig, seedPublicState } from "../utils/ares-test-harness";

const describeWithNode =
  findAnvil() !== null && existsSync(ESCROW_ARTIFACT_PATH)
    ? describe
    : describe.skip;

/** The levels an escrow stores. */
const LEVELS_ON_NODE: readonly MigrationGranularity[] = [
  "packed",
  "digest",
  "packed-digest",
];

describeWithNode("Target ledger on a local EVM node", () => {
  const fixture = buildEscrowFixture();
  const signers = Object.fromEntries(
    fixture.members.map((member, i) => [
      member,
      signerFromKey(hexToBytes(fixture.memberKeys[i] as string)),
    ]),
  );
  const writer = signerFromKey(hexToBytes(`0x${"04".padStart(64, "0")}`));
  /** The members whose prepares reach the quorum. */
  const quorum = fixture.members.slice(0, fixture.quorum);

  let node: LocalEvmNode;

  beforeAll(async () => {
    node = await startLocalEvmNode(LOCAL_CHAIN_ID);
    const rpc = new JsonRpcClient({ url: node.url });
    for (const signer of [...Object.values(signers), writer]) {
      await fund(rpc, signer.address, 100n);
    }
  }, 60_000);

  afterAll(async () => {
    await node.stop();
  });

  /** Deploys a fresh escrow with the committee and the quorum of the fixture, at a migration granularity. */
  async function deployEscrow(
    migrationGranularity: MigrationGranularity = "packed",
  ): Promise<JsonRpcTargetLedger> {
    const deployed = await JsonRpcTargetLedger.deploy(
      {
        ledgerId: "evm-local",
        url: node.url,
        chainId: LOCAL_CHAIN_ID,
        committee: fixture.members,
        quorum: fixture.quorum,
        signers,
        writer,
        migrationGranularity,
      },
      escrowCreationCode(),
    );
    expect(deployed.receipt.status).toBe("success");
    return deployed.ledger;
  }

  /** Deploys the plain store of the baseline on the node, with the writer as its operator. */
  async function deployPlainStore(): Promise<JsonRpcKvStore> {
    const deployed = await JsonRpcKvStore.deploy(
      {
        ledgerId: "evm-local-kv",
        url: node.url,
        chainId: LOCAL_CHAIN_ID,
        writer,
      },
      plainStoreCreationCode(),
    );
    expect(deployed.receipt.status).toBe("success");
    return deployed.store;
  }

  type Plan = (typeof fixture.cases)[number];

  /** Prepares the escrow with the plan, by the quorum of members, one prepare each. */
  async function prepareByQuorum(
    ledger: ITargetLedger,
    plan: Plan,
  ): Promise<void> {
    for (const member of quorum) {
      await ledger.prepare(
        member,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
      );
    }
  }

  async function expectRefusal(
    call: Promise<unknown>,
    violation: string,
  ): Promise<void> {
    try {
      await call;
    } catch (error) {
      expect(error).toBeInstanceOf(EscrowDisciplineError);
      expect((error as EscrowDisciplineError).violation).toBe(violation);
      return;
    }
    throw new Error(`expected the port to refuse with ${violation}`);
  }

  /**
   * A transaction as it is read: the entry point it called, and the status
   * of its receipt as the ledger keeps it (`success`) or as it hands it over
   * to the listeners (`mined`).
   */
  type Cost = readonly [entryPoint: string, status: string];

  /**
   * What the ledger counts as the cost of its transactions so far, in the
   * order of the sends. Every transaction it sent is one, a reverted too:
   * its gas is spent.
   */
  const costsOf = (ledger: JsonRpcTargetLedger): readonly Cost[] =>
    ledger
      .entryPointCosts()
      .map((cost) => [cost.entryPoint, cost.receipt.status]);

  /** The cost named, as many times as stated. */
  const many = ([entryPoint, status]: Cost, times = 1): readonly Cost[] =>
    Array.from({ length: times }, () => [entryPoint, status]);

  /** A transaction to the escrow does more than pay for its own base cost, a reverted one too. */
  function expectTheGasSpent(ledger: JsonRpcTargetLedger): void {
    for (const cost of ledger.entryPointCosts()) {
      expect(Number(cost.receipt.gasUsed)).toBeGreaterThan(21_000);
    }
  }

  test("preparing by the quorum: one member prepares for nothing, the quorum prepares, a wrong tuple counts for nothing", async () => {
    const plan = fixture.cases[0] as Plan;
    const ledger = await deployEscrow();
    expect(ledger.ledgerId).toBe("evm-local");
    expect(await readEscrowSnapshot(ledger)).toMatchObject({
      isPrepared: false,
      isCommitted: false,
      cStar: "",
      dStar: "",
      leafCount: 0,
      stagedCount: 0,
      fullyStaged: false,
      preparers: [],
      approvals: [],
      commitRecord: null,
      finalState: null,
      stagedEntries: [],
    });

    // An prepare of another tuple is accepted and recorded, and prepares nothing.
    const otherC = `0x${"cd".repeat(32)}`;
    await ledger.prepare(
      quorum[0] as string,
      otherC,
      plan.dStar,
      plan.leafCount,
      plan.depth,
    );
    expect(await ledger.isPrepared()).toBe(false);
    expect(await ledger.preparedPair()).toEqual({ cStar: "", dStar: "" });

    // The same member preparing the same tuple twice is refused.
    await expectRefusal(
      ledger.prepare(
        quorum[0] as string,
        otherC,
        plan.dStar,
        plan.leafCount,
        plan.depth,
      ),
      "already-prepared",
    );
    // A member outside the committee holds no key on this target.
    await expectRefusal(
      ledger.prepare("w1", plan.cStar, plan.dStar, plan.leafCount, plan.depth),
      "not-a-member",
    );

    // One prepare of the endorsed tuple is one prepare short of the quorum.
    await ledger.prepare(
      quorum[0] as string,
      plan.cStar,
      plan.dStar,
      plan.leafCount,
      plan.depth,
    );
    expect(await ledger.isPrepared()).toBe(false);
    expect(await ledger.preparedPair()).toEqual({ cStar: "", dStar: "" });

    // The second prepare of the endorsed tuple prepares the escrow.
    await ledger.prepare(
      quorum[1] as string,
      plan.cStar,
      plan.dStar,
      plan.leafCount,
      plan.depth,
    );
    expect(await readEscrowSnapshot(ledger)).toMatchObject({
      isPrepared: true,
      isCommitted: false,
      cStar: plan.cStar,
      dStar: plan.dStar,
      leafCount: plan.leafCount,
      depth: plan.depth,
      preparers: [...quorum],
    });
    // Nothing is staged and nothing readable: an empty escrow.
    expect(await ledger.stagedEntries()).toEqual([]);
    expect(await ledger.finalState()).toBeNull();
  }, 60_000);

  test("the port drives the escrow: prepare, stage, approve, commit, and what the escrow then holds", async () => {
    const plan = fixture.cases[2];
    if (plan === undefined) {
      throw new Error("fixture case missing");
    }
    const ledger = await deployEscrow();
    await prepareByQuorum(ledger, plan);
    expect(await readEscrowSnapshot(ledger)).toMatchObject({
      isPrepared: true,
      cStar: plan.cStar,
      dStar: plan.dStar,
      leafCount: plan.leafCount,
      depth: plan.depth,
    });

    for (const tx of [...plan.transactions].reverse()) {
      await ledger.stage(plan.cStar, plan.dStar, tx as StagedPlanTransaction);
    }
    const staged = await readEscrowSnapshot(ledger);
    expect(staged.stagedCount).toBe(plan.leafCount);
    expect(staged.fullyStaged).toBe(true);
    // What the escrow holds is the plan, entry by entry, in the order of
    // the leaves whatever the order of the staging.
    expect(staged.stagedEntries).toEqual(
      plan.transactions.map((tx) => ({
        layer: tx.layer,
        key: tx.key,
        value: tx.value,
      })),
    );
    expect(new Set(staged.stagedEntries.map((entry) => entry.key))).toEqual(
      new Set(plan.transactions.map((tx) => tx.key)),
    );

    await ledger.approve("M1", plan.cStar, plan.dStar);
    await ledger.approve("M2", plan.cStar, plan.dStar);
    expect(await ledger.approvals()).toEqual(["M1", "M2"]);

    await ledger.commit();
    const committed = await readEscrowSnapshot(ledger);
    expect(committed.isPrepared).toBe(false);
    expect(committed.isCommitted).toBe(true);
    expect(committed.activationCount).toBe(1);
    expect(committed.commitRecord).toEqual({
      cStar: plan.cStar,
      dStar: plan.dStar,
      approvers: ["M1", "M2"],
      transactionCount: plan.leafCount,
    });
    const expected = new Map<string, string>();
    for (const layer of [
      ...new Set(plan.transactions.map((tx) => tx.layer)),
    ].sort((a, b) => a - b)) {
      for (const tx of plan.transactions) {
        if (tx.layer === layer) {
          expected.set(tx.key, tx.value);
        }
      }
    }
    expect(committed.finalState).toEqual(expected);

    // Every call of an entry point left a receipt with its cost: two prepares,
    // one stage per leaf, two approvals, one commit.
    const costs = ledger.entryPointCosts().map((cost) => cost.entryPoint);
    expect(costs).toEqual([
      "prepare",
      "prepare",
      ...Array(plan.leafCount).fill("stage"),
      "approve",
      "approve",
      "commit",
    ]);
    for (const cost of ledger.entryPointCosts()) {
      expect(cost.receipt.status).toBe("success");
      expect(cost.receipt.gasUsed).toBeGreaterThan(0n);
      expect(cost.receipt.fee).toBe(
        cost.receipt.gasUsed * cost.receipt.gasPrice,
      );
    }
  }, 60_000);

  test("the ledger hands every transaction it took to the listeners of the port as it reads the receipt, and keeps each as a cost: a transaction that reverted too, as its gas is spent", async () => {
    const plan = fixture.cases[1];
    if (plan === undefined) {
      throw new Error("fixture case missing");
    }
    const ledger = await deployEscrow();
    const receipts: EscrowReceipt[] = [];
    const heard: EscrowReceipt[] = [];
    ledger.onReceipt((receipt) => {
      receipts.push(receipt);
    });
    ledger.onReceipt((receipt) => {
      heard.push(receipt);
    });

    // A stage is sent and not awaited: its receipt is read at the next
    // awaited operation, the commit, and it reports the revert.
    const tx = plan.transactions[0] as StagedPlanTransaction;
    await ledger.stage(plan.cStar, plan.dStar, tx);
    expect(receipts).toEqual([]);
    await expectRefusal(ledger.commit(), "staging-before-prepared");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      entryPoint: "stage",
      status: "reverted",
    });
    expect(receipts[0]?.gasUsed).toBeGreaterThan(0);
    expect(receipts[0]?.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(receipts[0]?.receiptMs).toBeGreaterThanOrEqual(0);
    // The reverted stage is a cost too, the first: every transaction the ledger sent is one, kept as it was handed over.
    expect(costsOf(ledger)).toEqual([["stage", "reverted"]]);
    expect(ledger.entryPointCosts()[0]?.receipt.transactionHash).toBe(
      receipts[0]?.transactionHash,
    );
    expect(Number(ledger.entryPointCosts()[0]?.receipt.gasUsed)).toBe(
      receipts[0]?.gasUsed,
    );

    // What goes through is handed over as its receipt is read, and every
    // transaction is what the ledger counts as the cost of the run, in the
    // order of the sends.
    await prepareByQuorum(ledger, plan);
    for (const entry of plan.transactions) {
      await ledger.stage(
        plan.cStar,
        plan.dStar,
        entry as StagedPlanTransaction,
      );
    }
    for (const member of quorum) {
      await ledger.approve(member, plan.cStar, plan.dStar);
    }
    await ledger.commit();
    expect(
      receipts.map((receipt) => [receipt.entryPoint, receipt.status]),
    ).toEqual([
      ["stage", "reverted"],
      ...Array(quorum.length).fill(["prepare", "mined"]),
      ...Array(plan.leafCount).fill(["stage", "mined"]),
      ...Array(quorum.length).fill(["approve", "mined"]),
      ["commit", "mined"],
    ]);
    expect(
      receipts.map((receipt) => [
        receipt.entryPoint,
        receipt.transactionHash,
        receipt.gasUsed,
      ]),
    ).toEqual(
      ledger
        .entryPointCosts()
        .map((cost) => [
          cost.entryPoint,
          cost.receipt.transactionHash,
          Number(cost.receipt.gasUsed),
        ]),
    );
    expectTheGasSpent(ledger);
    // A second listener heard the same receipts, in the same order.
    expect(heard).toEqual(receipts);
  }, 60_000);

  test("stages sent one after another with no receipt awaited, one refused among them: every receipt is a cost and reaches the listeners, in the order of the sends, and the call fails with the refusal", async () => {
    // Five transactions, and the third stages a value outside the plan.
    const plan = fixture.cases[3] as Plan;
    const entries = plan.transactions.slice(0, 5);
    expect(entries).toHaveLength(5);
    const ledger = await deployEscrow();
    const receipts: EscrowReceipt[] = [];
    ledger.onReceipt((receipt) => {
      receipts.push(receipt);
    });
    await prepareByQuorum(ledger, plan);
    for (const [index, entry] of entries.entries()) {
      await ledger.stage(
        plan.cStar,
        plan.dStar,
        index === 2
          ? { ...(entry as StagedPlanTransaction), value: "outside-the-plan" }
          : (entry as StagedPlanTransaction),
      );
    }
    // The two prepares were awaited, receipt by receipt; the five stages followed one another with none awaited.
    expect(
      receipts.map((receipt) => [receipt.entryPoint, receipt.status]),
    ).toEqual([
      ["prepare", "mined"],
      ["prepare", "mined"],
    ]);

    // The read that follows fails with the refusal of the third stage, once every receipt has been dealt with: the two sent after it cost their gas all the same.
    await expectRefusal(ledger.stagedCount(), "proof-invalid");
    expect(
      receipts.map((receipt) => [receipt.entryPoint, receipt.status]),
    ).toEqual([
      ...many(["prepare", "mined"], quorum.length),
      ["stage", "mined"],
      ["stage", "mined"],
      ["stage", "reverted"],
      ["stage", "mined"],
      ["stage", "mined"],
    ]);
    expect(costsOf(ledger)).toEqual([
      ...many(["prepare", "success"], quorum.length),
      ["stage", "success"],
      ["stage", "success"],
      ["stage", "reverted"],
      ["stage", "success"],
      ["stage", "success"],
    ]);
    expect(
      receipts.map((receipt) => [receipt.transactionHash, receipt.gasUsed]),
    ).toEqual(
      ledger
        .entryPointCosts()
        .map((cost) => [
          cost.receipt.transactionHash,
          Number(cost.receipt.gasUsed),
        ]),
    );
    expectTheGasSpent(ledger);
    // The escrow holds the four transactions of the plan, and the failure was that of one call.
    expect(await ledger.stagedCount()).toBe(4);
  }, 60_000);

  test("the port refuses what the contract refuses, with the name of the violation", async () => {
    const plan = fixture.cases[1];
    if (plan === undefined) {
      throw new Error("fixture case missing");
    }
    const ledger = await deployEscrow();
    const tx = plan.transactions[0] as StagedPlanTransaction;
    // A stage is sent and not awaited; its refusal surfaces at the next
    // awaited operation, here the commit.
    await ledger.stage(plan.cStar, plan.dStar, tx);
    await expectRefusal(ledger.commit(), "staging-before-prepared");
    await expectRefusal(ledger.commit(), "commit-before-prepared");
    await prepareByQuorum(ledger, plan);

    const offPlan: StagedPlanTransaction = { ...tx, value: "off-plan" };
    await ledger.stage(plan.cStar, plan.dStar, offPlan);
    await expectRefusal(ledger.stagedCount(), "proof-invalid");
    await ledger.stage("0x" + "ab".repeat(32), plan.dStar, tx);
    await expectRefusal(ledger.stagedCount(), "labels-mismatch");
    for (const entry of plan.transactions) {
      await ledger.stage(
        plan.cStar,
        plan.dStar,
        entry as StagedPlanTransaction,
      );
    }
    await expectRefusal(ledger.commit(), "commit-without-quorum");
    await ledger.approve("M1", plan.cStar, plan.dStar);
    await expectRefusal(
      ledger.approve("M1", plan.cStar, plan.dStar),
      "already-approved",
    );
    await expectRefusal(
      ledger.approve("w1", plan.cStar, plan.dStar),
      "not-a-member",
    );
    await expectRefusal(ledger.commit(), "commit-without-quorum");
    await ledger.approve("M2", plan.cStar, plan.dStar);
    await ledger.commit();
    await ledger.stage(plan.cStar, plan.dStar, tx);
    await expectRefusal(ledger.stagedCount(), "staging-after-commit");
    await expectRefusal(ledger.commit(), "already-committed");
    // Every transaction left a cost, in the order of the sends, the refused
    // ones too: their gas is spent. A call the port refuses before it sends
    // anything, as the approval of a member outside the committee, is none.
    expect(costsOf(ledger)).toEqual([
      // The stage before preparing, read back at the first commit: that commit was not sent.
      ["stage", "reverted"],
      ["commit", "reverted"],
      ...many(["prepare", "success"], quorum.length),
      // A value outside the plan, then a stage under other labels.
      ["stage", "reverted"],
      ["stage", "reverted"],
      ...many(["stage", "success"], plan.leafCount),
      ["commit", "reverted"],
      ["approve", "success"],
      // The approval of a member that approved already.
      ["approve", "reverted"],
      ["commit", "reverted"],
      ["approve", "success"],
      ["commit", "success"],
      // A stage after the commit, and a second commit.
      ["stage", "reverted"],
      ["commit", "reverted"],
    ]);
    expectTheGasSpent(ledger);
  }, 60_000);

  test("a quorum of approvals does not commit a plan that is not fully staged", async () => {
    const plan = fixture.cases[2];
    if (plan === undefined) {
      throw new Error("fixture case missing");
    }
    const ledger = await deployEscrow();
    await prepareByQuorum(ledger, plan);
    for (const entry of plan.transactions.slice(1)) {
      await ledger.stage(
        plan.cStar,
        plan.dStar,
        entry as StagedPlanTransaction,
      );
    }
    expect(await ledger.fullyStaged()).toBe(false);
    for (const member of quorum) {
      await ledger.approve(member as string, plan.cStar, plan.dStar);
    }
    // The approvals are all there; one leaf is missing.
    await expectRefusal(ledger.commit(), "plan-not-fully-staged");
    expect(await ledger.isCommitted()).toBe(false);
    expect(await ledger.finalState()).toBeNull();
    // The missing leaf lands, and the same commit goes through.
    await ledger.stage(
      plan.cStar,
      plan.dStar,
      plan.transactions[0] as StagedPlanTransaction,
    );
    await ledger.commit();
    expect(await ledger.isCommitted()).toBe(true);
  }, 60_000);

  /** A source ledger and a committee whose keys are the signers' keys. */
  function protocolOver(keys: Record<string, EvmSigner>): {
    readonly ledger: InMemoryLedger;
    readonly members: readonly MemberRuntime[];
    readonly pubKeyring: PublicKeyring;
  } {
    const ledger = new InMemoryLedger({ ledgerId: "mock-source" });
    seedPublicState(ledger, { k1: "value-1", k2: "value-2" });
    const keyPairs: Record<string, MemberKeyPair> = {};
    for (const [memberId, signer] of Object.entries(keys)) {
      const privateKey = Buffer.from(signer.privateKey);
      keyPairs[memberId] = {
        memberId,
        privateKey,
        publicKey: new Uint8Array(secp256k1.publicKeyCreate(privateKey, false)),
      };
    }
    const members = Object.keys(keys).map((memberId) => ({
      memberId,
      keyPair: keyPairs[memberId] as MemberKeyPair,
      reader: ledger.createReader({
        readerId: memberId,
        keyPair: keyPairs[memberId] as MemberKeyPair,
        visibility: { kind: "public" },
      }),
      scopeSubset: ["k1", "k2"],
    }));
    const pubKeyring = Object.fromEntries(
      Object.entries(keyPairs).map(([memberId, keyPair]) => [
        memberId,
        keyPair.publicKey,
      ]),
    );
    return { ledger, members, pubKeyring };
  }

  test("a whole run of the protocol over the port: agreement, views, endorsements, the escrow on the node, the verifier", async () => {
    const protocol = protocolOver(signers);
    const deployed = await deployEscrow();
    const outcome = await new AresMigrationRun({
      config: makeConfig({
        memberIds: [...fixture.members],
        quorumSize: fixture.quorum,
        adversaryModel: "crash",
        maxFaults: 1,
      }),
      members: protocol.members,
      pubKeyring: protocol.pubKeyring,
      sourceAnchor: protocol.ledger,
      targetLedger: deployed,
      invariantObserver: (state) => checkInvariants(state),
    }).execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected a committed run, got ${outcome.reason}`);
    }
    // The node holds the source state, delivered by the escrow.
    const finalState = await deployed.finalState();
    expect(Object.fromEntries(finalState?.entries() ?? [])).toEqual({
      k1: "value-1",
      k2: "value-2",
    });
    expect(await deployed.activationCount()).toBe(1);
    // Changed on 2026-12-05: before, every member prepared and approved,
    // after the quorum was in, and the escrow held the three approvals; now
    // a round of the escrow ends once its quorum is in, and it holds the
    // approvals of the quorum alone, the first members of the committee in
    // its order.
    const approvers = fixture.members.slice(0, fixture.quorum);
    expect(await deployed.approvals()).toEqual(approvers);
    // Every step of the migration is a transaction with a receipt: the
    // quorum prepares, the writer stages each transaction, the quorum
    // approves, the writer commits.
    const entryPoints = deployed
      .entryPointCosts()
      .map((cost) => cost.entryPoint);
    expect(entryPoints.filter((name) => name === "prepare")).toHaveLength(
      fixture.quorum,
    );
    expect(entryPoints.filter((name) => name === "stage")).toHaveLength(2);
    expect(entryPoints.filter((name) => name === "approve")).toHaveLength(
      fixture.quorum,
    );
    expect(entryPoints.filter((name) => name === "commit")).toHaveLength(1);
    expect(entryPoints.indexOf("commit")).toBe(entryPoints.length - 1);
    for (const cost of deployed.entryPointCosts()) {
      expect(cost.receipt.status).toBe("success");
      expect(cost.receipt.fee).toBe(
        cost.receipt.gasUsed * cost.receipt.gasPrice,
      );
    }
    // The verifier's verdict over the evidence of the run is clean.
    expect(judgeVerifies(outcome.evidence, protocol.pubKeyring)).toBe(true);
    expect(await readEscrowSnapshot(deployed)).toMatchObject({
      isCommitted: true,
      activationCount: 1,
      commitRecord: {
        approvers,
        transactionCount: 2,
      },
    });
  }, 120_000);

  /** The block of a plan as the writer carries it at a granularity: the body of each entry at digest, its root and proof only at packed digest. */
  function batchOf(
    plan: Plan,
    batch: Plan["batches"][number],
    granularity: "digest" | "packed-digest",
  ): StagedPlanBatch {
    const entries = plan.transactions.filter(
      (tx) =>
        tx.index >= batch.firstIndex &&
        tx.index < batch.firstIndex + batch.blockSize,
    );
    return {
      firstIndex: batch.firstIndex,
      blockSize: batch.blockSize,
      blockRoot: batch.blockRoot,
      entries:
        granularity === "digest" ? entries.map((tx) => planBodyHex(tx)) : [],
      proof: batch.proof,
    };
  }

  test("at digest, the port stages the plan in blocks, and the final state holds the digest that commits to each value", async () => {
    // Five transactions: one block of four and one of one.
    const plan = fixture.cases[3] as Plan;
    const ledger = await deployEscrow("digest");
    await prepareByQuorum(ledger, plan);
    expect(await ledger.migrationGranularity()).toBe("digest");
    // A single entry is not the form at this level: the refusal of the
    // transaction surfaces at the next awaited operation.
    await ledger.stage(
      plan.cStar,
      plan.dStar,
      plan.transactions[0] as StagedPlanTransaction,
    );
    await expectRefusal(ledger.stagedCount(), "stage-form-not-allowed");
    for (const batch of plan.batches) {
      await ledger.stageBatch(
        plan.cStar,
        plan.dStar,
        batchOf(plan, batch, "digest"),
      );
    }
    const staged = await readEscrowSnapshot(ledger);
    expect(staged.migrationGranularity).toBe("digest");
    expect(staged.stagedCount).toBe(plan.leafCount);
    expect(staged.fullyStaged).toBe(true);
    // The layer is bound by the proof and is not recorded at digest: an
    // entry holds zero.
    expect(staged.stagedEntries).toEqual(
      plan.transactions.map((tx) => ({
        layer: 0,
        key: tx.key,
        value: tx.leaf,
      })),
    );
    for (const member of quorum) {
      await ledger.approve(member as string, plan.cStar, plan.dStar);
    }
    await ledger.commit();
    // The escrow could verify the digests only: the values are the users' to read.
    const committed = await readEscrowSnapshot(ledger);
    expect(committed.isCommitted).toBe(true);
    expect(committed.finalState).toEqual(
      new Map(plan.transactions.map((tx) => [tx.key, tx.leaf])),
    );
    expect(await ledger.claimedCount()).toBe(0);
    // Every transaction left a cost, in the order of the sends: two prepares,
    // the single entry the escrow refused at this level, two blocks, two
    // approvals and the commit. The refused stage cost its gas all the same.
    expect(costsOf(ledger)).toEqual([
      ...many(["prepare", "success"], quorum.length),
      ["stage", "reverted"],
      ...many(["stageBatch", "success"], plan.batches.length),
      ...many(["approve", "success"], quorum.length),
      ["commit", "success"],
    ]);
    expectTheGasSpent(ledger);
  }, 60_000);

  test("at packed digest, the port stages the plan as bits, and the final state is what the users claim", async () => {
    const plan = fixture.cases[3] as Plan;
    const ledger = await deployEscrow("packed-digest");
    expect(await ledger.migrationGranularity()).toBe("packed-digest");
    await prepareByQuorum(ledger, plan);
    const first = plan.transactions[0] as StagedPlanTransaction;
    for (const batch of plan.batches) {
      await ledger.stageBatch(
        plan.cStar,
        plan.dStar,
        batchOf(plan, batch, "packed-digest"),
      );
    }
    const staged = await readEscrowSnapshot(ledger);
    expect(staged.migrationGranularity).toBe("packed-digest");
    // The plan is staged, as bits: the escrow holds no entry yet.
    expect(staged.stagedCount).toBe(plan.leafCount);
    expect(staged.fullyStaged).toBe(true);
    expect(staged.stagedEntries).toEqual([]);
    expect(await ledger.claimedCount()).toBe(0);
    await expectRefusal(
      ledger.claim(plan.cStar, plan.dStar, first),
      "claim-before-commit",
    );
    for (const member of quorum) {
      await ledger.approve(member as string, plan.cStar, plan.dStar);
    }
    await ledger.commit();
    // The commit delivers nothing by itself at this level.
    expect((await readEscrowSnapshot(ledger)).finalState).toEqual(new Map());
    // A claim of a value that is not in the tree is refused, as a stage would be.
    await expectRefusal(
      ledger.claim(plan.cStar, plan.dStar, { ...first, value: "off-plan" }),
      "proof-invalid",
    );
    // The users claim their entries after the commit, in any order.
    for (const entry of [...plan.transactions].reverse()) {
      await ledger.claim(
        plan.cStar,
        plan.dStar,
        entry as StagedPlanTransaction,
      );
    }
    expect(await ledger.claimedCount()).toBe(plan.leafCount);
    expect(await ledger.isClaimed(first.index)).toBe(true);
    const delivered = await readEscrowSnapshot(ledger);
    expect(delivered.finalState).toEqual(
      new Map(plan.transactions.map((tx) => [tx.key, tx.value])),
    );
    // What the escrow holds is enumerated by leaf, whatever the order of the claims.
    expect(delivered.stagedEntries).toEqual(
      plan.transactions.map((tx) => ({
        layer: tx.layer,
        key: tx.key,
        value: tx.value,
      })),
    );
    // Every transaction left a cost, in the order of the sends: two prepares,
    // two blocks, a claim before the commit, two approvals, the commit, a
    // claim outside the plan, and the claims of the users. The refused claims
    // cost their gas all the same.
    expect(costsOf(ledger)).toEqual([
      ...many(["prepare", "success"], quorum.length),
      ...many(["stageBatch", "success"], plan.batches.length),
      ["claim", "reverted"],
      ...many(["approve", "success"], quorum.length),
      ["commit", "success"],
      ["claim", "reverted"],
      ...many(["claim", "success"], plan.leafCount),
    ]);
    expectTheGasSpent(ledger);
  }, 60_000);

  test.each(["packed", "digest", "packed-digest"] as const)(
    "a whole run of the protocol over the port at %s: the escrow on the node is committed and the verifier's verdict is clean",
    async (migrationGranularity) => {
      const protocol = protocolOver(signers);
      const deployed = await deployEscrow(migrationGranularity);
      const outcome = await new AresMigrationRun({
        config: makeConfig({
          memberIds: [...fixture.members],
          quorumSize: fixture.quorum,
          adversaryModel: "crash",
          maxFaults: 1,
          migrationGranularity,
        }),
        members: protocol.members,
        pubKeyring: protocol.pubKeyring,
        sourceAnchor: protocol.ledger,
        targetLedger: deployed,
        invariantObserver: (state) => checkInvariants(state),
      }).execute();
      if (outcome.status !== "committed") {
        throw new Error(`expected a committed run, got ${outcome.reason}`);
      }
      expect(await deployed.migrationGranularity()).toBe(migrationGranularity);
      expect(await deployed.activationCount()).toBe(1);
      expect(await readEscrowSnapshot(deployed)).toMatchObject({
        isCommitted: true,
        commitRecord: { transactionCount: 2 },
      });
      // The verifier's verdict over the evidence of the run is clean at each level.
      expect(judgeVerifies(outcome.evidence, protocol.pubKeyring)).toBe(true);
      // At packed each transaction is its own staging unit; at the other
      // levels the two transactions of the plan form one block.
      const entryPoints = deployed
        .entryPointCosts()
        .map((cost) => cost.entryPoint);
      const blocks = migrationGranularity === "packed" ? 0 : 1;
      expect(entryPoints.filter((name) => name === "stage")).toHaveLength(
        migrationGranularity === "packed" ? 2 : 0,
      );
      expect(entryPoints.filter((name) => name === "stageBatch")).toHaveLength(
        blocks,
      );
      expect(entryPoints.filter((name) => name === "claim")).toHaveLength(0);
      for (const cost of deployed.entryPointCosts()) {
        expect(cost.receipt.status).toBe("success");
      }
      // What the escrow delivered is the plan, as the level delivers it.
      const delivered = Object.fromEntries(
        (await deployed.finalState())?.entries() ?? [],
      );
      if (migrationGranularity === "packed-digest") {
        // The claims lie outside the run: nothing is delivered until the users claim.
        expect(delivered).toEqual({});
      } else {
        // At digest the escrow holds the leaf of the body of each entry of
        // the plan, which carries the digest of the value in its place.
        // The plan has one layer per key, in the order of the keys.
        expect(delivered).toEqual(
          Object.fromEntries(
            [
              ["k1", "value-1"],
              ["k2", "value-2"],
            ].map(([key, value], layer) => [
              key,
              deliveredValueOf({ layer, key, value }, migrationGranularity),
            ]),
          ),
        );
      }
    },
    120_000,
  );

  /** How many JSON-RPC requests each body the node took carried. */
  const carriedOf = (bodies: readonly string[]): number[] =>
    bodies.map((body) => {
      const parsed = JSON.parse(body) as unknown;
      return Array.isArray(parsed) ? parsed.length : 1;
    });

  /**
   * A fresh escrow at a granularity, told `how`, whose every request is
   * kept: the bodies it sent over the global fetch, and those it sent over
   * the connections the http module keeps when it was told to keep them.
   */
  async function deployEscrowKeepingItsRequests(
    migrationGranularity: MigrationGranularity,
    how: Pick<JsonRpcTargetLedgerOptions, "readBatchSize" | "transport"> = {},
  ): Promise<{
    readonly ledger: JsonRpcTargetLedger;
    readonly bodies: string[];
  }> {
    const bodies: string[] = [];
    const globalFetch = globalThis.fetch;
    jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async (url: RequestInfo | URL, init?: RequestInit) => {
          bodies.push(init?.body as string);
          return globalFetch(url, init);
        },
      );
    const carried = httpTransport.httpTransportOf;
    jest.spyOn(httpTransport, "httpTransportOf").mockImplementation((url) => {
      const transport = carried(url);
      return transport === null
        ? null
        : async (request) => {
            bodies.push(request.body);
            return transport(request);
          };
    });
    const deployed = await JsonRpcTargetLedger.deploy(
      {
        ledgerId: "evm-local",
        url: node.url,
        chainId: LOCAL_CHAIN_ID,
        committee: fixture.members,
        quorum: fixture.quorum,
        signers,
        writer,
        migrationGranularity,
        ...how,
      },
      escrowCreationCode(),
    );
    expect(deployed.receipt.status).toBe("success");
    return { ledger: deployed.ledger, bodies };
  }

  /** Brings an escrow to hold its plan staged: prepared by the quorum, and staged as its level asks. */
  async function stageThePlan(
    ledger: JsonRpcTargetLedger,
    plan: Plan,
    level: MigrationGranularity,
  ): Promise<void> {
    await prepareByQuorum(ledger, plan);
    for (const tx of level === "packed" ? plan.transactions : []) {
      await ledger.stage(plan.cStar, plan.dStar, tx as StagedPlanTransaction);
    }
    for (const batch of level === "packed" ? [] : plan.batches) {
      await ledger.stageBatch(
        plan.cStar,
        plan.dStar,
        // The level is one of the two that stage in blocks here: "packed" was staged entry by entry.
        batchOf(plan, batch, level === "digest" ? "digest" : "packed-digest"),
      );
    }
  }

  /** Brings a staged escrow to hold its plan delivered: approved by the quorum, committed, and claimed by the users at packed digest. */
  async function deliverThePlan(
    ledger: JsonRpcTargetLedger,
    plan: Plan,
    level: MigrationGranularity,
  ): Promise<void> {
    for (const member of quorum) {
      await ledger.approve(member as string, plan.cStar, plan.dStar);
    }
    await ledger.commit();
    if (level === "packed-digest") {
      for (const tx of [...plan.transactions].reverse()) {
        await ledger.claim(plan.cStar, plan.dStar, tx as StagedPlanTransaction);
      }
    }
  }

  test.each(LEVELS_ON_NODE)(
    "at %s, the final state read by a reader outside a run is the state the run reads, in a fraction of the requests, and so are the entries it holds",
    async (level) => {
      // Five transactions: one block of four and one of one.
      const plan = fixture.cases[3] as Plan;
      const expected =
        level === "digest"
          ? new Map(plan.transactions.map((tx) => [tx.key, tx.leaf]))
          : new Map(plan.transactions.map((tx) => [tx.key, tx.value]));
      const { ledger, bodies } = await deployEscrowKeepingItsRequests(level);
      const batched = new JsonRpcTargetLedger({
        ledgerId: "evm-local",
        url: node.url,
        chainId: LOCAL_CHAIN_ID,
        escrowAddress: ledger.escrowAddress(),
        committee: fixture.members,
        quorum: fixture.quorum,
        signers,
        writer,
        migrationGranularity: level,
        readBatchSize: 100,
      });
      try {
        await stageThePlan(ledger, plan, level);
        // Nothing is final before the commit, for either reading.
        expect(await ledger.finalState()).toBeNull();
        expect(await ledger.settledFinalState()).toBeNull();
        // The entries the escrow holds: a view a request for the run, the
        // tuple and the granularity, then whether each leaf is held and an
        // entry for each one that is; several to a request for a ledger told
        // to batch them; and the same entries.
        bodies.length = 0;
        const entriesOfTheRun = await ledger.stagedEntries();
        expect(carriedOf(bodies)).toEqual(
          Array(2 + plan.leafCount + entriesOfTheRun.length).fill(1),
        );
        bodies.length = 0;
        expect(await batched.stagedEntries()).toEqual(entriesOfTheRun);
        // No entry held, as at packed digest before the claims: no third request.
        expect(carriedOf(bodies)).toEqual([
          2,
          plan.leafCount,
          ...(entriesOfTheRun.length === 0 ? [] : [entriesOfTheRun.length]),
        ]);

        await deliverThePlan(ledger, plan, level);
        // The reading of the run: the committed flag, the granularity and the
        // count, then a key and a value an entry, a request a view.
        bodies.length = 0;
        const ofTheRun = await ledger.finalState();
        expect(ofTheRun).toEqual(expected);
        expect(carriedOf(bodies)).toEqual(
          Array(3 + 2 * plan.leafCount).fill(1),
        );
        // The reading of a reader outside a run: the committed flag, the
        // granularity with the count, the keys, the values.
        bodies.length = 0;
        expect(await ledger.settledFinalState()).toEqual(ofTheRun);
        expect(carriedOf(bodies)).toEqual([
          1,
          2,
          plan.leafCount,
          plan.leafCount,
        ]);
        // The views of one request read one block.
        const tags = new Set(
          (JSON.parse(bodies[2] ?? "[]") as { params: unknown[] }[]).map(
            (request) => request.params[1],
          ),
        );
        expect(tags.size).toBe(1);
        // A ledger told to batch its reads reads the same final state in its turn.
        expect(await batched.finalState()).toEqual(ofTheRun);
        expect(await batched.settledFinalState()).toEqual(ofTheRun);
      } finally {
        jest.restoreAllMocks();
      }
    },
    60_000,
  );

  test("over the connections the http module keeps, the escrow is driven and read as it is over the global fetch", async () => {
    const plan = fixture.cases[3] as Plan;
    const { ledger, bodies } = await deployEscrowKeepingItsRequests("packed", {
      transport: "http",
    });
    try {
      await stageThePlan(ledger, plan, "packed");
      await deliverThePlan(ledger, plan, "packed");
      const expected = new Map(
        plan.transactions.map((tx) => [tx.key, tx.value]),
      );
      bodies.length = 0;
      expect(await ledger.finalState()).toEqual(expected);
      expect(await ledger.settledFinalState()).toEqual(expected);
      // Every request the ledger made went over the kept connections.
      expect(bodies.length).toBe(3 + 2 * plan.leafCount + 4);
    } finally {
      jest.restoreAllMocks();
    }
  }, 60_000);

  test("the single-operator baseline on the node: one transaction per key, no escrow", async () => {
    const protocol = protocolOver(signers);
    const store = await deployPlainStore();
    const events: string[] = [];
    await runBaselineMigration({
      source: {
        ledgerId: protocol.ledger.ledgerId,
        readState: async (at) =>
          new Map(Object.entries(protocol.ledger.publicStateAt(at))),
      },
      target: store,
      height: 1,
      observer: (event) => {
        events.push(event.type);
      },
    });
    expect(events).toEqual([
      "read-started",
      "read-finished",
      "write-started",
      "write-finished",
    ]);
    // The store holds the state; one transaction per key, with its receipt.
    expect(await store.get("k1")).toBe("value-1");
    expect(await store.get("k2")).toBe("value-2");
    expect(await store.get("absent")).toBe("");
    expect(store.writeReceipts()).toHaveLength(2);
    for (const receipt of store.writeReceipts()) {
      expect(receipt.status).toBe("success");
      expect(receipt.gasUsed).toBeGreaterThan(0n);
    }
  }, 60_000);

  /**
   * What one put of the plain store may cost at most, derived from
   * AresPlainStore for a key of at most 31 bytes and a value of 32 bytes.
   * The first put of a store is the dearest one, so it is the one bounded:
   *
   *   the intrinsic gas of a transaction                          21,000
   *   the calldata: 196 bytes at 16 each, every byte non-zero      3,136
   *     (the selector, the two offsets, the two lengths, the key and
   *     the value, each in words of 32 bytes; a zero byte costs 4)
   *   the storage, with every slot cold:
   *     the marker of the key: read, then written from zero        22,100
   *     the tallies of the keys and of the puts: read, then
   *       written from zero, then read and written again           22,300
   *     the head of the value: read, then written from zero        22,100
   *     the data of the value (32 bytes: one slot), written
   *       unread                                                   22,100
   *                                                                ------
   *                                                                88,600
   *   a margin for the rest: the event, the hashes of the two slots
   *     of the key and of the topic of the event, the copying (under
   *     4,000 on anvil)                                              6,000
   *
   * A put after the first does not write the tallies from zero (2,900
   * instead of 20,000), and changes the data of the value rather than
   * setting it, so it costs less than the first. On anvil the first put
   * costs 115,053 and the second 40,252.
   */
  const PUT_GAS_LIMIT = 21_000 + 3_136 + 88_600 + 6_000;

  test("the plain store of the baseline: a put stays below what its storage makes it cost, and a second put of a key costs less than the first", async () => {
    const store = await deployPlainStore();
    const key = "acct:00000000001";
    const first = "abcdefghijklmnopqrstuvwxyzabcdef";
    const second = "ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEF";
    await store.put(key, first);
    await store.put(key, second);
    // The store holds the second value of the key.
    expect(await store.get(key)).toBe(second);
    const [firstPut, secondPut] = store.writeReceipts();
    if (firstPut === undefined || secondPut === undefined) {
      throw new Error("evm: the store kept no receipt for its puts");
    }
    expect(firstPut.status).toBe("success");
    expect(secondPut.status).toBe("success");
    expect(firstPut.gasUsed).toBeLessThan(BigInt(PUT_GAS_LIMIT));
    expect(secondPut.gasUsed).toBeLessThan(firstPut.gasUsed);
  }, 60_000);
});
