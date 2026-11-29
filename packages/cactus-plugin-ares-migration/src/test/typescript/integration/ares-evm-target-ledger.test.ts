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
  judgeVerifies,
  runBaselineMigration,
} from "../../../main/typescript/index";
import { JsonRpcKvStore } from "../../../main/typescript/ledgers/evm/json-rpc-kv-store";

import { StagedPlanTransaction } from "../../../main/typescript/plan-digest";
import {
  EscrowDisciplineError,
  ITargetLedger,
  readEscrowSnapshot,
} from "../../../main/typescript/target-ledger";
import { JsonRpcTargetLedger } from "../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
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

describeWithNode("Target ledger on a local EVM node", () => {
  const fixture = buildEscrowFixture();
  const signers = Object.fromEntries(
    fixture.members.map((member, i) => [
      member,
      signerFromKey(hexToBytes(fixture.memberKeys[i] as string)),
    ]),
  );
  const writer = signerFromKey(hexToBytes(`0x${"04".padStart(64, "0")}`));
  /** The members whose arms reach the quorum. */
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

  /** Deploys a fresh escrow with the committee and the quorum of the fixture. */
  async function deployEscrow(): Promise<JsonRpcTargetLedger> {
    const deployed = await JsonRpcTargetLedger.deploy(
      {
        ledgerId: "evm-local",
        url: node.url,
        chainId: LOCAL_CHAIN_ID,
        committee: fixture.members,
        quorum: fixture.quorum,
        signers,
        writer,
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

  /** Arms the escrow with the plan, by the quorum of members, one arm each. */
  async function armByQuorum(ledger: ITargetLedger, plan: Plan): Promise<void> {
    for (const member of quorum) {
      await ledger.arm(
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

  test("arming by the quorum: one member arms for nothing, the quorum arms, a wrong tuple counts for nothing", async () => {
    const plan = fixture.cases[0] as Plan;
    const ledger = await deployEscrow();
    expect(ledger.ledgerId).toBe("evm-local");
    expect(await readEscrowSnapshot(ledger)).toMatchObject({
      isArmed: false,
      isCommitted: false,
      cStar: "",
      dStar: "",
      leafCount: 0,
      stagedCount: 0,
      fullyStaged: false,
      arms: [],
      approvals: [],
      commitRecord: null,
      finalState: null,
      stagedEntries: [],
    });

    // An arm of another tuple is accepted and recorded, and arms nothing.
    const otherC = `0x${"cd".repeat(32)}`;
    await ledger.arm(
      quorum[0] as string,
      otherC,
      plan.dStar,
      plan.leafCount,
      plan.depth,
    );
    expect(await ledger.isArmed()).toBe(false);
    expect(await ledger.armedPair()).toEqual({ cStar: "", dStar: "" });

    // The same member arming the same tuple twice is refused.
    await expectRefusal(
      ledger.arm(
        quorum[0] as string,
        otherC,
        plan.dStar,
        plan.leafCount,
        plan.depth,
      ),
      "already-armed",
    );
    // A member outside the committee holds no key on this target.
    await expectRefusal(
      ledger.arm("w1", plan.cStar, plan.dStar, plan.leafCount, plan.depth),
      "not-a-member",
    );

    // One arm of the endorsed tuple is one arm short of the quorum.
    await ledger.arm(
      quorum[0] as string,
      plan.cStar,
      plan.dStar,
      plan.leafCount,
      plan.depth,
    );
    expect(await ledger.isArmed()).toBe(false);
    expect(await ledger.armedPair()).toEqual({ cStar: "", dStar: "" });

    // The second arm of the endorsed tuple arms the escrow.
    await ledger.arm(
      quorum[1] as string,
      plan.cStar,
      plan.dStar,
      plan.leafCount,
      plan.depth,
    );
    expect(await readEscrowSnapshot(ledger)).toMatchObject({
      isArmed: true,
      isCommitted: false,
      cStar: plan.cStar,
      dStar: plan.dStar,
      leafCount: plan.leafCount,
      depth: plan.depth,
      arms: [...quorum],
    });
    // Nothing is staged and nothing readable: an empty escrow.
    expect(await ledger.stagedEntries()).toEqual([]);
    expect(await ledger.finalState()).toBeNull();
  }, 60_000);

  test("the port drives the escrow: arm, stage, approve, commit, and what the escrow then holds", async () => {
    const plan = fixture.cases[2];
    if (plan === undefined) {
      throw new Error("fixture case missing");
    }
    const ledger = await deployEscrow();
    await armByQuorum(ledger, plan);
    expect(await readEscrowSnapshot(ledger)).toMatchObject({
      isArmed: true,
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
    expect(committed.isArmed).toBe(false);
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

    // Every call of an entry point left a receipt with its cost: two arms,
    // one stage per leaf, two approvals, one commit.
    const costs = ledger.entryPointCosts().map((cost) => cost.entryPoint);
    expect(costs).toEqual([
      "arm",
      "arm",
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
    await expectRefusal(ledger.commit(), "staging-before-armed");
    await expectRefusal(ledger.commit(), "commit-before-armed");
    await armByQuorum(ledger, plan);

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
    // Only the transactions that succeeded left a cost: two arms, one stage
    // per leaf, two approvals, one commit; none of the refused calls.
    expect(ledger.entryPointCosts().map((cost) => cost.entryPoint)).toEqual([
      "arm",
      "arm",
      ...Array(plan.leafCount).fill("stage"),
      "approve",
      "approve",
      "commit",
    ]);
  }, 60_000);

  test("a quorum of approvals does not commit a plan that is not fully staged", async () => {
    const plan = fixture.cases[2];
    if (plan === undefined) {
      throw new Error("fixture case missing");
    }
    const ledger = await deployEscrow();
    await armByQuorum(ledger, plan);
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
    expect(await deployed.approvals()).toEqual([...fixture.members]);
    // Every step of the migration is a transaction with a receipt: each
    // member arms, the writer stages each transaction, each member approves,
    // the writer commits.
    const entryPoints = deployed
      .entryPointCosts()
      .map((cost) => cost.entryPoint);
    expect(entryPoints.filter((name) => name === "arm")).toHaveLength(
      fixture.members.length,
    );
    expect(entryPoints.filter((name) => name === "stage")).toHaveLength(2);
    expect(entryPoints.filter((name) => name === "approve")).toHaveLength(
      fixture.members.length,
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
        approvers: [...fixture.members],
        transactionCount: 2,
      },
    });
  }, 120_000);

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
