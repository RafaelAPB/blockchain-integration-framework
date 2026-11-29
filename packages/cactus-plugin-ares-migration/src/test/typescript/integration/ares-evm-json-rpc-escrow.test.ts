/*
 * The migration escrow on a real EVM node: the local node of Foundry
 * (anvil), started by this suite and stopped by it, without a fork and
 * without any network. The suite deploys the Solidity escrow as Foundry
 * compiled it, runs the entry points with signed transactions and reads
 * every cost from the receipts.
 *
 * The plans are the differential fixtures: the same digests and proofs that
 * the protocol core computed and that the Foundry suite verified. The
 * agreement of this suite with those two is the three-way check of the
 * escrow discipline on a node.
 *
 * The suite needs anvil (Foundry) on the machine and the compiled escrow
 * (`yarn run build:contracts`); without either it is skipped.
 */

import { existsSync } from "fs";

import { resolve } from "path";

import {
  EvmReceipt,
  EvmReorged,
  EvmRevert,
  EvmSigner,
  EvmSubmission,
  EvmTransactionReverted,
  JsonRpcEscrow,
  signerFromKey,
} from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import { AbiValue, encodeCall } from "../../../main/typescript/ledgers/evm/abi";
import { encodeArm } from "../../../main/typescript/ledgers/evm/escrow-calls";
import { bytesToHex } from "../../../main/typescript/ledgers/evm/hex";
import {
  FetchLike,
  JsonRpcClient,
} from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { StagedPlanTransaction } from "../../../main/typescript/plan-digest";
import {
  ESCROW_ARTIFACT_PATH,
  LOCAL_CHAIN_ID,
  LocalEvmNode,
  creationCodeOfArtifact,
  escrowCreationCode,
  findAnvil,
  fund,
  startLocalEvmNode,
} from "../utils/local-evm-node";
import { buildEscrowFixture, FixtureCase } from "../utils/escrow-fixture";

const describeWithNode =
  findAnvil() !== null && existsSync(ESCROW_ARTIFACT_PATH)
    ? describe
    : describe.skip;

/** The creation code of a contract Foundry compiled into the escrow's directory. */
function creationCodeOf(contractName: string): Uint8Array {
  return creationCodeOfArtifact(
    resolve(
      ESCROW_ARTIFACT_PATH,
      "..",
      "..",
      `${contractName}.sol`,
      `${contractName}.json`,
    ),
  );
}

const utf8 = (text: string): Uint8Array =>
  new Uint8Array(Buffer.from(text, "utf8"));
const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString("utf8");
/** The bytes of a 0x-prefixed hex string (a word, or the whole creation code). */
const hexBytes = (hex: string): Uint8Array =>
  new Uint8Array(Buffer.from(hex.slice(2), "hex"));

describeWithNode("Escrow on a local EVM node (anvil)", () => {
  const fixture = buildEscrowFixture();
  const members: EvmSigner[] = fixture.memberKeys.map((key) =>
    signerFromKey(hexBytes(key)),
  );
  const memberAddresses = members.map((member) => member.address);
  const writer = signerFromKey(hexBytes(`0x${"04".padStart(64, "0")}`));
  /** An account that is in no committee. */
  const outsider = signerFromKey(hexBytes(`0x${"05".padStart(64, "0")}`));

  let node: LocalEvmNode;
  let escrow: JsonRpcEscrow;
  let rpc: JsonRpcClient;

  beforeAll(async () => {
    node = await startLocalEvmNode(LOCAL_CHAIN_ID);
    rpc = new JsonRpcClient({ url: node.url });
    escrow = new JsonRpcEscrow({ url: node.url, chainId: LOCAL_CHAIN_ID });
    for (const signer of [...members, writer, outsider]) {
      // A local node of the test funds the signers; no key of a real network is involved.
      await fund(rpc, signer.address, 100n);
    }
  }, 60_000);

  afterAll(async () => {
    await node.stop();
  });

  /** A freshly deployed escrow with the committee and the quorum of the fixture. */
  async function fresh(): Promise<string> {
    const deployed = await escrow.deploy(
      writer,
      escrowCreationCode(),
      memberAddresses,
      fixture.quorum,
    );
    return deployed.address;
  }

  /** The quorum of the fixture arms the escrow with the plan's tuple. */
  async function armByQuorum(
    address: string,
    plan: FixtureCase,
  ): Promise<EvmReceipt[]> {
    const receipts: EvmReceipt[] = [];
    for (const member of members.slice(0, fixture.quorum)) {
      receipts.push(
        await escrow.arm(
          member,
          address,
          hexBytes(plan.cStar),
          hexBytes(plan.dStar),
          plan.leafCount,
          plan.depth,
        ),
      );
    }
    return receipts;
  }

  /** An armed escrow for the plan, by the quorum. */
  async function armed(plan: FixtureCase): Promise<string> {
    const address = await fresh();
    await armByQuorum(address, plan);
    return address;
  }

  /** Stages one transaction of the plan with the writer's key, and waits for its receipt. */
  async function stage(
    address: string,
    plan: FixtureCase,
    tx: FixtureCase["transactions"][number],
    key: Uint8Array = utf8(tx.key),
    value: Uint8Array = utf8(tx.value),
  ): Promise<EvmReceipt> {
    const sent = await escrow.stage(
      writer,
      address,
      hexBytes(plan.cStar),
      hexBytes(plan.dStar),
      tx as StagedPlanTransaction,
      key,
      value,
    );
    return sent.receipt;
  }

  /** Stages every transaction of the plan in reverse order, with the writer's key. */
  async function stageAll(
    address: string,
    plan: FixtureCase,
  ): Promise<EvmReceipt[]> {
    const receipts: EvmReceipt[] = [];
    for (const tx of [...plan.transactions].reverse()) {
      receipts.push(await stage(address, plan, tx));
    }
    return receipts;
  }

  async function approveAll(
    address: string,
    plan: FixtureCase,
    count: number,
  ): Promise<void> {
    for (const member of members.slice(0, count)) {
      await escrow.approve(
        member,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
      );
    }
  }

  /** Requires the call to revert with the violation the escrow names. */
  async function expectReverted(
    call: Promise<EvmReceipt>,
    violation: string,
  ): Promise<EvmReceipt> {
    try {
      await call;
    } catch (error) {
      expect(error).toBeInstanceOf(EvmTransactionReverted);
      const reverted = error as EvmTransactionReverted;
      expect(reverted.violation).toBe(violation);
      expect(reverted.message).toContain(violation);
      expect(reverted.receipt.status).toBe("reverted");
      return reverted.receipt;
    }
    throw new Error(`expected the transaction to revert with ${violation}`);
  }

  function planAt(index: number): FixtureCase {
    const plan = fixture.cases[index];
    if (plan === undefined) {
      throw new Error("fixture case missing");
    }
    return plan;
  }

  test("the node serves the chain that the transactions are signed for", async () => {
    await expect(escrow.assertChain()).resolves.toBeUndefined();
    const other = new JsonRpcEscrow({
      url: node.url,
      chainId: LOCAL_CHAIN_ID + 1,
    });
    await expect(other.assertChain()).rejects.toThrow("serves chain");
  });

  test("a deployment fixes the committee and the quorum; the address follows from the nonce", async () => {
    const deployed = await escrow.deploy(
      writer,
      escrowCreationCode(),
      memberAddresses,
      fixture.quorum,
    );
    expect(deployed.receipt.status).toBe("success");
    expect(deployed.receipt.contractAddress).toBe(deployed.address);
    expect(deployed.receipt.gasUsed).toBeGreaterThan(100_000n);
    expect(deployed.receipt.fee).toBe(
      deployed.receipt.gasUsed * deployed.receipt.gasPrice,
    );
    expect(deployed.receipt.blockHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await escrow.committee(deployed.address)).toEqual(memberAddresses);
    expect(await escrow.approvalQuorum(deployed.address)).toBe(2n);
    expect(await escrow.phase(deployed.address)).toBe("OPEN");
    expect(await escrow.fullyStaged(deployed.address)).toBe(false);
    expect(await escrow.armedTuple(deployed.address)).toEqual({
      cStar: new Uint8Array(32),
      dStar: new Uint8Array(32),
      leafCount: 0n,
      depth: 0n,
    });
  });

  test.each([0, 1, 2, 3, 8])(
    "fixture case %i: the quorum arms, every transaction stages in any order, the quorum approves, anyone commits",
    async (caseIndex) => {
      const plan = planAt(caseIndex);
      const address = await fresh();
      const arms = await armByQuorum(address, plan);
      // One member alone arms nothing; the quorum does.
      expect(
        await escrow.arms(
          address,
          hexBytes(plan.cStar),
          hexBytes(plan.dStar),
          plan.leafCount,
          plan.depth,
        ),
      ).toEqual(memberAddresses.slice(0, fixture.quorum));
      expect(arms.every((receipt) => receipt.status === "success")).toBe(true);
      expect(await escrow.phase(address)).toBe("ARMED");
      expect(await escrow.armedTuple(address)).toEqual({
        cStar: hexBytes(plan.cStar),
        dStar: hexBytes(plan.dStar),
        leafCount: BigInt(plan.leafCount),
        depth: BigInt(plan.depth),
      });

      const staged = await stageAll(address, plan);
      expect(staged).toHaveLength(plan.leafCount);
      expect(staged.every((receipt) => receipt.status === "success")).toBe(
        true,
      );
      expect(await escrow.stagedCount(address)).toBe(BigInt(plan.leafCount));
      expect(await escrow.fullyStaged(address)).toBe(true);
      expect(await escrow.isStaged(address, 0)).toBe(true);
      expect(await escrow.finalCount(address)).toBe(0n);

      await approveAll(address, plan, fixture.quorum);
      expect(await escrow.approvalCount(address)).toBe(BigInt(fixture.quorum));
      expect(await escrow.approvers(address)).toEqual(
        memberAddresses.slice(0, fixture.quorum),
      );

      // The commit takes no argument.
      const committed = await escrow.commit(writer, address);
      expect(committed.status).toBe("success");
      expect(await escrow.phase(address)).toBe("COMMITTED");
      expect(await escrow.isArmed(address)).toBe(false);
      expect(await escrow.activationCount(address)).toBe(1n);

      // The delivered state is the staged entries: final entry i is the transaction of leaf i.
      expect(await escrow.finalCount(address)).toBe(BigInt(plan.leafCount));
      for (const tx of plan.transactions) {
        expect(text(await escrow.finalGet(address, utf8(tx.key)))).toBe(
          tx.value,
        );
        expect(text(await escrow.finalKeyAt(address, tx.index))).toBe(tx.key);
        expect(text(await escrow.stagedGet(address, utf8(tx.key)))).toBe(
          tx.value,
        );
      }
      // The escrow records what it could verify itself.
      const record = await escrow.commitRecord(address);
      expect(record).toEqual({
        cStar: hexBytes(plan.cStar),
        dStar: hexBytes(plan.dStar),
        approvers: memberAddresses.slice(0, fixture.quorum),
        transactionCount: BigInt(plan.leafCount),
      });

      // Every cost comes from a receipt.
      for (const receipt of [...arms, ...staged, committed]) {
        expect(receipt.gasUsed).toBeGreaterThan(0n);
        expect(receipt.fee).toBe(receipt.gasUsed * receipt.gasPrice);
        expect(receipt.blockNumber).toBeGreaterThan(0n);
      }
    },
    30_000,
  );

  test("the cost of a stage call grows with the length of the proof", async () => {
    const shallow = planAt(0);
    const deep = planAt(8);
    const shallowAddress = await armed(shallow);
    const [oneStage] = await stageAll(shallowAddress, shallow);
    const deepAddress = await armed(deep);
    const deepStages = await stageAll(deepAddress, deep);
    const first = deepStages[deepStages.length - 1]; // the first staged: cold storage, like the one of the shallow plan
    if (oneStage === undefined || first === undefined) {
      throw new Error("no receipts");
    }
    // The same transaction (layer 0, a short key and value), with six more siblings to hash.
    expect(first.gasUsed).toBeGreaterThan(oneStage.gasUsed);
    expect(deepStages).toHaveLength(64);
  });

  test("the commit does no work per entry: its gas does not grow with the plan", async () => {
    const small = planAt(0);
    const large = planAt(8);
    const costs: bigint[] = [];
    for (const plan of [small, large]) {
      const address = await armed(plan);
      await stageAll(address, plan);
      await approveAll(address, plan, fixture.quorum);
      costs.push((await escrow.commit(writer, address)).gasUsed);
    }
    const [smallCommit, largeCommit] = costs;
    // One leaf, then sixty-four: the same commit, within the noise of storage reads.
    expect(smallCommit).toBeDefined();
    expect(largeCommit).toBeDefined();
    expect(Number(largeCommit! - smallCommit!)).toBeLessThan(10_000);
    expect(largeCommit!).toBeLessThan(150_000n);
  }, 60_000);

  test("a commit reverts until the quorum of approvals is on chain", async () => {
    const plan = planAt(1);
    const address = await armed(plan);
    await stageAll(address, plan);
    for (let approved = 0; approved < fixture.quorum; approved += 1) {
      const receipt = await expectReverted(
        escrow.commit(writer, address),
        "commit-without-quorum",
      );
      expect(receipt.gasUsed).toBeLessThan(60_000n);
      await escrow.approve(
        members[approved] as EvmSigner,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
      );
    }
    expect((await escrow.commit(writer, address)).status).toBe("success");
    // A second commit is refused.
    await expectReverted(escrow.commit(writer, address), "already-committed");
    expect(await escrow.activationCount(address)).toBe(1n);
  });

  test("one missing transaction makes the commit revert, whoever approves", async () => {
    const plan = planAt(2);
    const address = await armed(plan);
    const missing = plan.transactions[Math.floor(plan.leafCount / 2)];
    for (const tx of plan.transactions) {
      if (tx !== missing) {
        await stage(address, plan, tx);
      }
    }
    expect(await escrow.fullyStaged(address)).toBe(false);
    expect(await escrow.stagedCount(address)).toBe(BigInt(plan.leafCount - 1));
    await approveAll(address, plan, members.length);
    await expectReverted(
      escrow.commit(writer, address),
      "plan-not-fully-staged",
    );
    expect(await escrow.isCommitted(address)).toBe(false);
  });

  test("an off-plan transaction does not verify, and neither does a proof at another index", async () => {
    const plan = planAt(1);
    const address = await armed(plan);
    const entry = plan.transactions[0];
    if (entry === undefined) {
      throw new Error("fixture case missing");
    }
    await expectReverted(
      stage(address, plan, entry, utf8(entry.key), utf8("off-plan value")),
      "proof-invalid",
    );
    const otherIndex = entry.index === 0 ? 1 : entry.index - 1;
    await expectReverted(
      escrow
        .stage(
          writer,
          address,
          hexBytes(plan.cStar),
          hexBytes(plan.dStar),
          {
            ...entry,
            index: otherIndex,
          } as StagedPlanTransaction,
          utf8(entry.key),
          utf8(entry.value),
        )
        .then((sent) => sent.receipt),
      "proof-invalid",
    );
    expect(await escrow.stagedCount(address)).toBe(0n);
  });

  test("a key is written by one leaf only", async () => {
    const plan = fixture.duplicateKeyCase;
    const address = await armed(plan);
    const [first, second] = [...plan.transactions].sort(
      (left, right) => left.index - right.index,
    );
    if (first === undefined || second === undefined) {
      throw new Error("fixture case missing");
    }
    expect((await stage(address, plan, first)).status).toBe("success");
    // The second leaf is the plan's too: it writes the key the first one wrote.
    await expectReverted(stage(address, plan, second), "duplicate-key");
    expect(await escrow.stagedCount(address)).toBe(1n);
    expect(text(await escrow.stagedGet(address, utf8(first.key)))).toBe(
      first.value,
    );
  });

  test("a resubmission changes nothing; another transaction at a staged index is refused", async () => {
    const plan = planAt(2);
    const address = await armed(plan);
    const entry = plan.transactions[0];
    if (entry === undefined) {
      throw new Error("fixture case missing");
    }
    const first = await stage(address, plan, entry);
    const again = await stage(address, plan, entry);
    expect(again.status).toBe("success");
    // No second write: the resubmission stores nothing new.
    expect(again.gasUsed).toBeLessThan(first.gasUsed);
    expect(await escrow.stagedCount(address)).toBe(1n);
    await expectReverted(
      stage(address, plan, entry, utf8(entry.key), utf8("another value")),
      "already-staged",
    );
  });

  test("approvals are distinct per member and members only", async () => {
    const plan = planAt(0);
    const address = await armed(plan);
    const member = members[0] as EvmSigner;
    await escrow.approve(
      member,
      address,
      hexBytes(plan.cStar),
      hexBytes(plan.dStar),
    );
    await expectReverted(
      escrow.approve(
        member,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
      ),
      "already-approved",
    );
    await expectReverted(
      escrow.approve(
        outsider,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
      ),
      "not-a-member",
    );
    expect(await escrow.approvers(address)).toEqual([member.address]);
  });

  test("the armed labels are checked when staging and approving", async () => {
    const plan = planAt(1);
    const address = await armed(plan);
    const entry = plan.transactions[0];
    const other = new Uint8Array(32).fill(0x99);
    if (entry === undefined) {
      throw new Error("fixture case missing");
    }
    await expectReverted(
      escrow
        .stage(
          writer,
          address,
          other,
          hexBytes(plan.dStar),
          entry as StagedPlanTransaction,
          utf8(entry.key),
          utf8(entry.value),
        )
        .then((sent) => sent.receipt),
      "labels-mismatch",
    );
    await expectReverted(
      escrow
        .stage(
          writer,
          address,
          hexBytes(plan.cStar),
          other,
          entry as StagedPlanTransaction,
          utf8(entry.key),
          utf8(entry.value),
        )
        .then((sent) => sent.receipt),
      "labels-mismatch",
    );
    await expectReverted(
      escrow.approve(
        members[0] as EvmSigner,
        address,
        hexBytes(plan.cStar),
        other,
      ),
      "labels-mismatch",
    );
    expect(await escrow.stagedCount(address)).toBe(0n);
    expect(await escrow.approvers(address)).toEqual([]);
  });

  test("arming is an act of the quorum: one member, or one wrong tuple, arms nothing", async () => {
    const plan = planAt(3);
    const address = await fresh();
    const [first, second, third] = members as [EvmSigner, EvmSigner, EvmSigner];
    // One member arms: the escrow stays open, and nothing can be staged.
    await escrow.arm(
      first,
      address,
      hexBytes(plan.cStar),
      hexBytes(plan.dStar),
      plan.leafCount,
      plan.depth,
    );
    expect(await escrow.phase(address)).toBe("OPEN");
    expect(
      await escrow.arms(
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
        plan.leafCount,
        plan.depth,
      ),
    ).toEqual([first.address]);
    const entry = plan.transactions[0];
    if (entry === undefined) {
      throw new Error("fixture case missing");
    }
    await expectReverted(stage(address, plan, entry), "staging-before-armed");
    // The same member cannot arm twice.
    await expectReverted(
      escrow.arm(
        first,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
        plan.leafCount,
        plan.depth,
      ),
      "already-armed",
    );
    // An account outside the committee cannot arm.
    await expectReverted(
      escrow.arm(
        outsider,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
        plan.leafCount,
        plan.depth,
      ),
      "not-a-member",
    );
    // A wrong tuple by one member counts for nothing.
    const other = new Uint8Array(32).fill(0x22);
    await escrow.arm(
      third,
      address,
      hexBytes(plan.cStar),
      other,
      plan.leafCount,
      plan.depth,
    );
    expect(await escrow.phase(address)).toBe("OPEN");
    // The quorum arms the escrow, with the plan's tuple.
    await escrow.arm(
      second,
      address,
      hexBytes(plan.cStar),
      hexBytes(plan.dStar),
      plan.leafCount,
      plan.depth,
    );
    expect(await escrow.phase(address)).toBe("ARMED");
    expect((await escrow.armedTuple(address)).dStar).toEqual(
      hexBytes(plan.dStar),
    );
    // The other tuple reaches the quorum afterwards: no re-arm.
    await escrow.arm(
      first,
      address,
      hexBytes(plan.cStar),
      other,
      plan.leafCount,
      plan.depth,
    );
    expect((await escrow.armedTuple(address)).dStar).toEqual(
      hexBytes(plan.dStar),
    );
    expect(
      await escrow.arms(
        address,
        hexBytes(plan.cStar),
        other,
        plan.leafCount,
        plan.depth,
      ),
    ).toEqual([third.address, first.address]);
  });

  test("an arm needs a plan of at least one transaction and the depth of its tree", async () => {
    const plan = planAt(1);
    const address = await fresh();
    const first = members[0] as EvmSigner;
    await expectReverted(
      escrow.arm(
        first,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
        0,
        0,
      ),
      "invalid-arm",
    );
    await expectReverted(
      escrow.arm(
        first,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
        plan.leafCount,
        plan.depth + 1,
      ),
      "invalid-arm",
    );
    expect(await escrow.phase(address)).toBe("OPEN");
    expect(
      await escrow.arms(
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
        0,
        0,
      ),
    ).toEqual([]);
  });

  test("nothing is accepted before the escrow is armed, and nothing after it is committed", async () => {
    const plan = planAt(4);
    const address = await fresh();
    const entry = plan.transactions[0];
    if (entry === undefined) {
      throw new Error("fixture case missing");
    }
    await expectReverted(stage(address, plan, entry), "staging-before-armed");
    await expectReverted(
      escrow.approve(
        members[0] as EvmSigner,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
      ),
      "staging-before-armed",
    );
    await expectReverted(escrow.commit(writer, address), "commit-before-armed");
    await armByQuorum(address, plan);
    await stageAll(address, plan);
    await approveAll(address, plan, fixture.quorum);
    await escrow.commit(writer, address);
    await expectReverted(stage(address, plan, entry), "staging-after-commit");
    await expectReverted(
      escrow.approve(
        members[2] as EvmSigner,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
      ),
      "staging-after-commit",
    );
    await expectReverted(
      escrow.arm(
        members[2] as EvmSigner,
        address,
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
        plan.leafCount,
        plan.depth,
      ),
      "staging-after-commit",
    );
    expect(await escrow.activationCount(address)).toBe(1n);
  });

  test("a revert that is not one of the escrow's errors is a failure of the transport, never a violation", async () => {
    const probe = await escrow.deployCode(
      writer,
      creationCodeOf("AresRevertProbe"),
    );
    const call = (
      signature: string,
      args: readonly AbiValue[],
    ): Promise<EvmReceipt> =>
      escrow.send(writer, probe.address, encodeCall(signature, args));

    // Error(string): a require, read at the offset the ABI states.
    const message = await call("asMessage()", []).catch(
      (error: unknown) => error,
    );
    expect(message).toBeInstanceOf(EvmRevert);
    const asMessage = message as EvmRevert;
    expect(asMessage.message).toContain("probe: refused");
    expect(bytesToHex(asMessage.data.subarray(0, 4))).toBe("0x08c379a0");
    expect(asMessage.receipt?.status).toBe("reverted");

    // Panic(uint256): a division by zero.
    const panic = await call("asPanic(uint256)", [0n]).catch(
      (error: unknown) => error,
    );
    expect(panic).toBeInstanceOf(EvmRevert);
    expect((panic as EvmRevert).message).toContain("panic 0x12");
    expect((panic as EvmRevert).data).toHaveLength(36);

    // A custom error of another contract.
    const custom = await call("asCustomError()", []).catch(
      (error: unknown) => error,
    );
    expect(custom).toBeInstanceOf(EvmRevert);
    expect((custom as EvmRevert).message).toContain("revert data 0x");

    // None of the three is a violation of the discipline; the escrow's own
    // refusals are.
    const plan = planAt(0);
    const address = await armed(plan);
    const refusal = await escrow
      .commit(writer, address)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(EvmTransactionReverted);
    expect((refusal as EvmTransactionReverted).violation).toBe(
      "commit-without-quorum",
    );
  });

  test("confirmations: a receipt is final only once its block has them, and a chain that produces no block leaves the transaction unconfirmed", async () => {
    const plan = planAt(0);
    const address = await fresh();
    const tuple = [
      hexBytes(plan.cStar),
      hexBytes(plan.dStar),
      plan.leafCount,
      plan.depth,
    ] as const;
    const cautious = new JsonRpcEscrow({
      url: node.url,
      chainId: LOCAL_CHAIN_ID,
      confirmations: 2,
      receiptPauseMs: 5,
    });
    // The node mines a block on demand only: one is mined while the client
    // waits for the arm's block to be confirmed.
    const arming = cautious.arm(members[0] as EvmSigner, address, ...tuple);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await rpc.call("anvil_mine", [1]);
    const receipt = await arming;
    expect(receipt.status).toBe("success");
    expect(
      (await cautious.blockNumber()) - receipt.blockNumber,
    ).toBeGreaterThanOrEqual(1n);
    expect(await cautious.phase(address)).toBe("OPEN");
    // With no block coming, the client gives up within its budget and
    // reports the transaction as unconfirmed: a failure of the transport,
    // with the hash to look it up by.
    const impatient = new JsonRpcEscrow({
      url: node.url,
      chainId: LOCAL_CHAIN_ID,
      confirmations: 2,
      receiptAttempts: 5,
      receiptPauseMs: 5,
    });
    const stuck = impatient.arm(members[1] as EvmSigner, address, ...tuple);
    await expect(stuck).rejects.toThrow(/not confirmed/);
    // The transaction itself went through: the node holds its receipt. The
    // read goes through a client that took no receipt as final, so it reads
    // the latest block; the shared client reads at the block of its own last
    // receipt, where no member had armed yet.
    expect(await impatient.arms(address, ...tuple)).toEqual(
      memberAddresses.slice(0, 2),
    );
    // One confirmation is the receipt itself: no waiting for any block.
    const plain = new JsonRpcEscrow({ url: node.url, chainId: LOCAL_CHAIN_ID });
    const armed = await plain.arm(members[2] as EvmSigner, address, ...tuple);
    expect(
      (await plain.blockNumber()) - armed.blockNumber,
    ).toBeGreaterThanOrEqual(0n);
  }, 30_000);

  test("a receipt that moved to another block under the confirmations is a reorganisation, and a failure of the transport", async () => {
    // The transport answers every request, save the later readings of the
    // transaction's receipt: once the client has read the receipt, the node
    // "loses" it, as a reorganisation would.
    let hidden = false;
    let readOnce = false;
    let readings = 0;
    const transport: FetchLike = async (url, init) => {
      const body = JSON.parse(init.body) as {
        id?: number;
        method?: string;
        params?: readonly unknown[];
      };
      if (body.method === "eth_getTransactionReceipt") {
        if (hidden) {
          readings += 1;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: null }),
          };
        }
        const response = await fetch(url, init);
        const text = await response.text();
        if ((JSON.parse(text) as { result?: unknown }).result !== null) {
          readOnce = true;
        }
        return {
          ok: response.ok,
          status: response.status,
          text: async () => text,
        };
      }
      return fetch(url, init);
    };
    const client = new JsonRpcEscrow({
      url: node.url,
      chainId: LOCAL_CHAIN_ID,
      confirmations: 2,
      receiptPauseMs: 5,
      fetchImpl: transport,
    });
    const address = await fresh();
    const plan = planAt(0);
    const submitted = client.submit(
      members[0] as EvmSigner,
      address,
      encodeArm(
        hexBytes(plan.cStar),
        hexBytes(plan.dStar),
        plan.leafCount,
        plan.depth,
      ),
    );
    const sent = await submitted;
    // Taken as soon as the transaction is sent: the failure may come before
    // the test awaits it, and a rejection nobody awaits fails the run.
    const failureOf = sent.receipt.catch((error: unknown) => error);
    // The client reads the receipt of the arm; from then on the node reports none.
    for (let attempt = 0; attempt < 100 && !readOnce; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(readOnce).toBe(true);
    hidden = true;
    // A block comes, as on a chain: the client has its confirmations, and
    // reads the receipt once more to check that it stayed in its block.
    await rpc.call("anvil_mine", [1]);
    const failure = await failureOf;
    expect(failure).toBeInstanceOf(EvmReorged);
    const reorged = failure as EvmReorged;
    expect(reorged.transactionHash).toBe(sent.hash);
    expect(reorged.nowInBlock).toBeNull();
    expect(reorged.message).toContain("moved from block");
    expect(reorged.message).toContain("2 confirmations");
    expect(readings).toBeGreaterThan(0);
    // The view the client holds is the one before the vanished receipt: still open.
    expect(await client.phase(address)).toBe("OPEN");
  }, 30_000);

  test("a local nonce count that fell behind the node's follows it again", async () => {
    // Two clients send for the same signer: the first one's count falls
    // behind once the second one's transaction is mined.
    const other = new JsonRpcEscrow({ url: node.url, chainId: LOCAL_CHAIN_ID });
    await other.deployCode(writer, creationCodeOf("AresRevertProbe"));
    // The shared client's count for the writer is now one short.
    const address = await fresh();
    expect(await escrow.phase(address)).toBe("OPEN");
  });

  test("staging pipelines: transactions are sent without waiting for receipts, with consecutive nonces, and their failures surface where awaited", async () => {
    const plan = planAt(3);
    const address = await armed(plan);
    const started = Date.now();
    const sent: EvmSubmission[] = [];
    for (const tx of plan.transactions) {
      sent.push(
        await escrow.stage(
          writer,
          address,
          hexBytes(plan.cStar),
          hexBytes(plan.dStar),
          tx as StagedPlanTransaction,
          utf8(tx.key),
          utf8(tx.value),
        ),
      );
    }
    // Every transaction was sent before any receipt was read.
    const sentWithin = Date.now() - started;
    const receipts = await Promise.all(
      sent.map((submission) => submission.receipt),
    );
    expect(receipts.every((receipt) => receipt.status === "success")).toBe(
      true,
    );
    expect(await escrow.stagedCount(address)).toBe(BigInt(plan.leafCount));
    // The nonces of one signer are consecutive: the receipts' blocks never decrease.
    const nonces = await Promise.all(
      receipts.map((receipt) =>
        rpc.call<{ nonce: string } | null>("eth_getTransactionByHash", [
          receipt.transactionHash,
        ]),
      ),
    );
    const first = BigInt(nonces[0]?.nonce ?? "0x0");
    expect(nonces.map((transaction) => transaction?.nonce)).toEqual(
      receipts.map((_, index) => `0x${(first + BigInt(index)).toString(16)}`),
    );
    expect(sentWithin).toBeLessThan(2_000);
  }, 30_000);

  test("a failure in the pipeline surfaces at the next awaited call, as the violation it is", async () => {
    const plan = planAt(1);
    const address = await armed(plan);
    const [first, ...rest] = plan.transactions;
    if (first === undefined) {
      throw new Error("fixture case missing");
    }
    // The first transaction is off-plan; the others are the plan's.
    const offPlan = await escrow.stage(
      writer,
      address,
      hexBytes(plan.cStar),
      hexBytes(plan.dStar),
      first as StagedPlanTransaction,
      utf8(first.key),
      utf8("off-plan"),
    );
    // Taken now: the node may refuse the transaction before the test awaits
    // its receipt, and a rejection nobody awaits fails the run.
    const failureOfOffPlan = offPlan.receipt.catch((error: unknown) => error);
    const others: EvmSubmission[] = [];
    for (const tx of rest) {
      others.push(
        await escrow.stage(
          writer,
          address,
          hexBytes(plan.cStar),
          hexBytes(plan.dStar),
          tx as StagedPlanTransaction,
          utf8(tx.key),
          utf8(tx.value),
        ),
      );
    }
    const failure = await failureOfOffPlan;
    expect(failure).toBeInstanceOf(EvmTransactionReverted);
    expect((failure as EvmTransactionReverted).violation).toBe("proof-invalid");
    // The transactions after it went through: each had its own nonce.
    const receipts = await Promise.all(
      others.map((submission) => submission.receipt),
    );
    expect(receipts.every((receipt) => receipt.status === "success")).toBe(
      true,
    );
    expect(await escrow.stagedCount(address)).toBe(BigInt(plan.leafCount - 1));
  });
});
