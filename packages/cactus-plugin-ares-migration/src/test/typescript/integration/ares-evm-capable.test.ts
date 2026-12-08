/*
 * A contract that implements IMigrationCapable on a local EVM node (anvil):
 * the example token and the KV store as the source of a migration.
 *
 * The state of a contract is read through the node and committed again by
 * the tree of the protocol core: the root the contract publishes must be
 * the root the core computes over the same entries, so that the two
 * constructions (AresKvTree.sol and merkle.ts) stay one. The Foundry suite
 * checks the same against constants the core produced; here the core runs.
 *
 * A snapshot commits the state of the contract at the height of its
 * transaction. The reader of each member extracts the view of the scope at
 * that height and proves every entry against the root of the snapshot; the
 * anchor reads that root back from the state of the cut-off block, which is
 * the commitment the acceptance of a view asks for. The decommission is
 * proven by a write the contract refuses.
 *
 * The suite needs anvil (Foundry) and the compiled contracts
 * (`yarn run build:contracts`); without either it is skipped.
 */

import { existsSync } from "fs";

import secp256k1 from "secp256k1";

import {
  AresMigrationRun,
  AresOperation,
  CapabilityAnchor,
  CapabilityReader,
  JsonRpcKvNamespace,
  JsonRpcMigrationToken,
  MemberKeyPair,
  MemberRuntime,
  PublicKeyring,
  acceptSignedView,
  checkInvariants,
  inMemoryOperationLog,
  judgeVerifies,
  keccak256Hashing,
  sourceCommitmentView,
  verifyMerkleInclusion,
} from "../../../main/typescript/index";
import { AresExtractionError } from "../../../main/typescript/ledger-reader";
import { MigrationCapableContract } from "../../../main/typescript/ledgers/capability";
import { JsonRpcTargetLedger } from "../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import {
  EvmRevert,
  EvmSigner,
  signerFromKey,
} from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import { JsonRpcClient } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { hexToBytes } from "../../../main/typescript/ledgers/evm/hex";
import { buildMerkleTree } from "../../../main/typescript/merkle";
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
import { makeConfig } from "../utils/ares-test-harness";

const describeWithNode =
  findAnvil() !== null && existsSync(ESCROW_ARTIFACT_PATH)
    ? describe
    : describe.skip;

/** An account whose key is one byte, the rest of the word being zero. */
const account = (byte: string): EvmSigner =>
  signerFromKey(hexToBytes(`0x${byte.padStart(64, "0")}`));

const ISSUER = account("01");
const WRITER = account("04");
/** Holders of the token, each with its own key. */
const HOLDERS: readonly EvmSigner[] = ["11", "12", "13"].map(account);
/** The members of the committee, with the keys their readers sign with. */
const MEMBER_IDS = ["M1", "M2", "M3"] as const;

/** The quorum of the committee of the escrow: two members prepare and two approve. */
const QUORUM = 2;
const MEMBER_SIGNERS: Readonly<Record<string, EvmSigner>> = {
  M1: account("21"),
  M2: account("22"),
  M3: account("23"),
};
const BALANCES = [
  1_000_000_000_000_000_000n,
  7n,
  999_999_999_999_999_999n,
] as const;

/** The root the core computed over the five entries below, for the Foundry suite (AresKvTree.t.sol). */
const VECTOR_ROOT =
  "6ff781e2396b5a14f541dfcfd6593a7e9c177fe2ffc25e187bae8cd6ed023b22";

/** Five holders derived from numbers, with five balances. */
function vectorEntries(): Array<{ key: string; value: string }> {
  const balances = [
    "1000000000000000000",
    "2500000000000000000",
    "750000000000000000",
    "1",
    "999999999999999999999",
  ];
  return balances.map((value, index) => {
    const word = Buffer.alloc(32);
    word.writeUInt32BE(index + 1, 28);
    const digest = Buffer.from(
      keccak256Hashing.keccak256([new Uint8Array(word)]),
    ).toString("hex");
    return { key: `0x${digest.slice(24)}`, value };
  });
}

describeWithNode("A MigrationCapable contract on a local EVM node", () => {
  let node: LocalEvmNode;

  beforeAll(async () => {
    node = await startLocalEvmNode(LOCAL_CHAIN_ID);
    const rpc = new JsonRpcClient({ url: node.url });
    for (const signer of [
      ISSUER,
      WRITER,
      ...HOLDERS,
      ...Object.values(MEMBER_SIGNERS),
    ]) {
      // A local node of the test funds the signers; no key of a real network is involved.
      await fund(rpc, signer.address, 100n);
    }
  }, 60_000);

  afterAll(async () => {
    await node.stop();
  });

  /** Deploys the example token, with the issuer as its deployer. */
  async function deployToken(): Promise<JsonRpcMigrationToken> {
    const deployed = await JsonRpcMigrationToken.deploy(
      {
        ledgerId: "mock-source",
        url: node.url,
        chainId: LOCAL_CHAIN_ID,
        issuer: ISSUER,
        probeRecipient: WRITER.address,
        deployer: ISSUER,
      },
      contractCreationCode("AresMigrationToken"),
    );
    expect(deployed.receipt.status).toBe("success");
    return deployed.token;
  }

  /** The token with its three holders, and the state it is expected to hold. */
  async function tokenWithHolders(): Promise<{
    readonly token: JsonRpcMigrationToken;
    readonly entries: Array<{ key: string; value: string }>;
    readonly root: string;
  }> {
    const token = await deployToken();
    for (const [index, holder] of HOLDERS.entries()) {
      const minted = await token.mint(
        holder.address,
        BALANCES[index] as bigint,
      );
      expect(minted.status).toBe("success");
    }
    const entries = HOLDERS.map((holder, index) => ({
      key: holder.address,
      value: (BALANCES[index] as bigint).toString(),
    }));
    return { token, entries, root: buildMerkleTree(entries).root };
  }

  /** The members of the committee over a contract, each with its own reader and key pair. */
  function membersOver(contract: MigrationCapableContract): {
    readonly members: readonly MemberRuntime[];
    readonly pubKeyring: PublicKeyring;
  } {
    const keyPairs: Record<string, MemberKeyPair> = {};
    for (const [memberId, signer] of Object.entries(MEMBER_SIGNERS)) {
      const privateKey = Buffer.from(signer.privateKey);
      keyPairs[memberId] = {
        memberId,
        privateKey,
        publicKey: new Uint8Array(secp256k1.publicKeyCreate(privateKey, false)),
      };
    }
    const members = MEMBER_IDS.map((memberId) => ({
      memberId,
      keyPair: keyPairs[memberId] as MemberKeyPair,
      reader: new CapabilityReader({
        readerId: memberId,
        keyPair: keyPairs[memberId] as MemberKeyPair,
        contract,
      }),
    }));
    const pubKeyring = Object.fromEntries(
      Object.entries(keyPairs).map(([memberId, keyPair]) => [
        memberId,
        keyPair.publicKey,
      ]),
    );
    return { members, pubKeyring };
  }

  /** Deploys the escrow of the committee on the node, as the target of a run. */
  async function deployEscrow(): Promise<JsonRpcTargetLedger> {
    const deployed = await JsonRpcTargetLedger.deploy(
      {
        ledgerId: "mock-target",
        url: node.url,
        chainId: LOCAL_CHAIN_ID,
        committee: [...MEMBER_IDS],
        quorum: QUORUM,
        signers: { ...MEMBER_SIGNERS },
        writer: WRITER,
      },
      escrowCreationCode(),
    );
    expect(deployed.receipt.status).toBe("success");
    return deployed.ledger;
  }

  /** The configuration of a run of the committee over a scope, at a cut-off height. */
  const configOver = (
    scope: readonly string[],
    cutoffHeight: number,
    confirmationBufferDepth = 0,
  ) =>
    makeConfig({
      memberIds: [...MEMBER_IDS],
      quorumSize: 2,
      adversaryModel: "crash",
      maxFaults: 1,
      scope,
      cutoffHeight,
      confirmationBufferDepth,
    });

  /** What a call that must fail returns: the error itself, so that it can be inspected. */
  const failureOf = (call: Promise<unknown>): Promise<unknown> =>
    call.catch((error: unknown) => error);

  test("the root the token publishes is the root the core computes over the same entries", async () => {
    const token = await deployToken();
    expect(await token.name()).toBe("Ares Migration Token");
    expect(await token.snapshotState()).toEqual({
      taken: false,
      root: null,
      entryCount: 0,
      height: 0,
    });
    expect((await token.state()).entries.size).toBe(0);

    const entries = vectorEntries();
    for (const entry of entries) {
      const minted = await token.mint(entry.key, BigInt(entry.value));
      expect(minted.status).toBe("success");
    }
    const state = await token.state();
    // The entries come in the order of the sorted keys.
    expect(state.keys).toEqual(entries.map((entry) => entry.key).sort());
    expect(
      buildMerkleTree(
        [...state.entries].map(([key, value]) => ({ key, value })),
      ).root,
    ).toBe(state.root);
    // And that root is the one the core gave the Foundry suite.
    expect(state.root).toBe(VECTOR_ROOT);
    expect(await token.holderCount()).toBe(5);
    for (const entry of entries) {
      expect(await token.balanceOf(entry.key)).toBe(BigInt(entry.value));
    }
  }, 30_000);

  test("a snapshot commits the state of the token at its height, and every member reads the scope against its root", async () => {
    const source = await tokenWithHolders();
    const token = source.token;
    expect((await token.snapshotState()).taken).toBe(false);

    const { receipt, state } = await token.snapshot();
    expect(receipt.status).toBe("success");
    const cutoff = Number(receipt.blockNumber);
    expect(state).toEqual({
      taken: true,
      root: `0x${source.root}`,
      entryCount: 3,
      height: cutoff,
    });
    // The block before the snapshot holds none.
    expect((await token.snapshotState(cutoff - 1)).taken).toBe(false);

    const { members, pubKeyring } = membersOver(token);
    const anchor = new CapabilityAnchor({ contract: token });
    const cfg = configOver(
      source.entries.map((entry) => entry.key),
      cutoff,
    );
    const commitment = await sourceCommitmentView(anchor, cutoff);
    expect(commitment).toEqual({
      ledgerId: "mock-source",
      height: cutoff,
      committedStateRoots: [source.root],
    });
    for (const member of members) {
      const view = await member.reader.extractView(cfg);
      expect(view.header).toEqual({
        readerId: member.memberId,
        height: cutoff,
        stateRoot: source.root,
        viewRoot: buildMerkleTree(source.entries).root,
      });
      expect(acceptSignedView(view, cfg, commitment, pubKeyring)).toEqual({
        accepted: true,
      });
      // Every entry is proven against the root of the snapshot.
      expect(view.entries).toHaveLength(3);
      for (const entry of view.entries) {
        expect(
          verifyMerkleInclusion(
            entry.key,
            entry.value,
            entry.proof,
            source.root,
          ),
        ).toBe(true);
      }
    }
  }, 30_000);

  test("a reader signs nothing but the snapshot: not before the confirmation buffer, not at a height without one, not state that moved on", async () => {
    const source = await tokenWithHolders();
    const token = source.token;
    const { members } = membersOver(token);
    const reader = (members[0] as MemberRuntime).reader;
    const keys = source.entries.map((entry) => entry.key);
    const latest = Number(await token.blockNumber());

    // The cut-off height is not confirmed deep enough.
    const buffered = configOver(keys, latest, 2);
    await expect(reader.extractView(buffered)).rejects.toBeInstanceOf(
      AresExtractionError,
    );
    await expect(reader.extractView(buffered)).rejects.toThrow(
      "confirmation buffer",
    );
    // No snapshot was taken yet, at the latest block or at the genesis block.
    await expect(reader.extractView(configOver(keys, latest))).rejects.toThrow(
      "committed no snapshot",
    );
    await expect(reader.extractView(configOver(keys, 0))).rejects.toThrow(
      "committed no snapshot",
    );

    // A snapshot, then a transfer: the state moves on.
    const snapshot = await token.snapshot();
    const cutoff = Number(snapshot.receipt.blockNumber);
    const [first, second, third] = HOLDERS;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("no holders");
    }
    const moved = await token.transfer(second, third.address, BALANCES[1]);
    const movedAt = Number(moved.blockNumber);
    expect(await token.balanceOf(second.address)).toBe(0n);
    await expect(reader.extractView(configOver(keys, movedAt))).rejects.toThrow(
      "is not the state it holds",
    );

    // The cut-off height still holds the snapshot, whatever came after.
    const view = await reader.extractView(configOver(keys, cutoff));
    expect(view.header.stateRoot).toBe(source.root);
    expect(view.entries).toHaveLength(3);

    // A new snapshot commits the state as it stands then: two holders now.
    const again = await token.snapshot();
    const secondCutoff = Number(again.receipt.blockNumber);
    expect(again.state).toMatchObject({
      taken: true,
      entryCount: 2,
      height: secondCutoff,
    });
    const secondView = await reader.extractView(configOver(keys, secondCutoff));
    expect(secondView.entries).toHaveLength(2);
    expect(secondView.header.stateRoot).not.toBe(source.root);
  }, 30_000);

  test("the anchor publishes the root the contract committed at a height, and none elsewhere", async () => {
    const source = await tokenWithHolders();
    const { receipt } = await source.token.snapshot();
    const cutoff = Number(receipt.blockNumber);
    const anchor = new CapabilityAnchor({ contract: source.token });
    expect(anchor.ledgerId).toBe("mock-source");
    expect(await anchor.committedStateRootsAt(cutoff)).toEqual([source.root]);
    expect(await anchor.committedStateRootsAt(cutoff - 1)).toEqual([]);
    // A height that is yet to come commits nothing.
    expect(await anchor.committedStateRootsAt(cutoff + 10)).toEqual([]);
  }, 30_000);

  test("the decommission closes the token for good, and the anchor proves it with a write that is refused", async () => {
    const source = await tokenWithHolders();
    const token = source.token;
    await token.snapshot();
    const [first, second] = HOLDERS;
    if (first === undefined || second === undefined) {
      throw new Error("no holders");
    }
    const anchor = new CapabilityAnchor({
      contract: token,
      name: "the token",
    });
    expect(await token.isDecommissioned()).toBe(false);

    const record = await anchor.decommission();
    expect(record).toEqual({
      ledgerId: "mock-source",
      complete: true,
      failure: null,
      namespaces: [
        {
          namespace: "the token",
          frozen: true,
          freezeTxId: expect.stringMatching(/^0x[0-9a-f]{64}$/),
          furtherWriteRefused: true,
        },
      ],
    });
    expect(await token.isDecommissioned()).toBe(true);

    // Every write is refused with the error of the closure: a transfer, a mint, a snapshot.
    const transfer = await failureOf(token.transfer(first, second.address, 1n));
    expect(transfer).toBeInstanceOf(EvmRevert);
    expect(token.isRefusal(transfer)).toBe(true);
    expect(
      token.isRefusal(await failureOf(token.mint(WRITER.address, 1n))),
    ).toBe(true);
    expect(token.isRefusal(await failureOf(token.snapshot()))).toBe(true);
    // The reads answer still, with the state as it stood.
    expect(await token.balanceOf(first.address)).toBe(BALANCES[0]);
    expect((await token.state()).root).toBe(source.root);

    // Called again: the contract is left alone, and the closure is proven again.
    const again = await anchor.decommission();
    expect(again.complete).toBe(true);
    expect(again.namespaces).toEqual([
      {
        namespace: "the token",
        frozen: true,
        freezeTxId: null,
        furtherWriteRefused: true,
      },
    ]);
  }, 30_000);

  test("a whole run over the token as the source: the escrow on the node receives the balances, and the token is decommissioned", async () => {
    const source = await tokenWithHolders();
    const token = source.token;
    const { receipt } = await token.snapshot();
    const cutoff = Number(receipt.blockNumber);
    const { members, pubKeyring } = membersOver(token);
    const target = await deployEscrow();
    const outcome = await new AresMigrationRun({
      config: configOver(
        source.entries.map((entry) => entry.key),
        cutoff,
      ),
      members,
      pubKeyring,
      sourceAnchor: new CapabilityAnchor({ contract: token }),
      targetLedger: target,
      invariantObserver: (state) => checkInvariants(state),
    }).execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected a committed run, got ${outcome.reason}`);
    }
    expect(judgeVerifies(outcome.evidence, pubKeyring)).toBe(true);
    expect(outcome.sourceDecommission?.complete).toBe(true);
    // The escrow holds the balances, by the keys of the token.
    const finalState = await target.finalState();
    expect(
      finalState === null ? null : Object.fromEntries(finalState.entries()),
    ).toEqual(
      Object.fromEntries(
        source.entries.map((entry) => [entry.key, entry.value]),
      ),
    );
    // The token is closed, and its snapshot still reads at the cut-off height.
    expect(await token.isDecommissioned()).toBe(true);
    expect(await token.snapshotState(cutoff)).toMatchObject({
      taken: true,
      entryCount: 3,
      root: `0x${source.root}`,
    });
  }, 120_000);

  test("the KV store is a source too: its root is the core's, its view is read, its run commits, and its namespace is closed", async () => {
    const deployed = await JsonRpcKvNamespace.deploy(
      {
        ledgerId: "mock-source",
        url: node.url,
        chainId: LOCAL_CHAIN_ID,
        operator: ISSUER,
        deployer: ISSUER,
      },
      contractCreationCode("AresKVStore"),
    );
    const store = deployed.store;
    const entries = [
      { key: "k1", value: "value-1" },
      { key: "k3", value: "value-3" },
      { key: "k2", value: "value-2" },
    ];
    for (const entry of entries) {
      expect((await store.put(entry.key, entry.value)).status).toBe("success");
    }
    const root = buildMerkleTree(entries).root;
    const state = await store.state();
    expect(state.root).toBe(root);
    expect(state.keys).toEqual(["k1", "k2", "k3"]);
    expect(await store.root()).toBe(root);
    expect(await store.status()).toBe("OPEN");
    expect(await store.get("k2")).toBe("value-2");

    const { receipt } = await store.snapshot();
    const cutoff = Number(receipt.blockNumber);
    const { members, pubKeyring } = membersOver(store);
    const anchor = new CapabilityAnchor({
      contract: store,
      name: "kv",
    });
    const cfg = configOver(["k1", "k2", "k3"], cutoff);
    const commitment = await sourceCommitmentView(anchor, cutoff);
    for (const member of members) {
      const view = await member.reader.extractView(cfg);
      expect(view.header.stateRoot).toBe(root);
      expect(acceptSignedView(view, cfg, commitment, pubKeyring)).toEqual({
        accepted: true,
      });
    }

    const target = await deployEscrow();
    const outcome = await new AresMigrationRun({
      config: cfg,
      members,
      pubKeyring,
      sourceAnchor: anchor,
      targetLedger: target,
      invariantObserver: (state) => checkInvariants(state),
    }).execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected a committed run, got ${outcome.reason}`);
    }
    const finalState = await target.finalState();
    expect(
      finalState === null ? null : Object.fromEntries(finalState.entries()),
    ).toEqual({
      k1: "value-1",
      k2: "value-2",
      k3: "value-3",
    });
    expect(outcome.sourceDecommission).toMatchObject({
      complete: true,
      namespaces: [
        { namespace: "kv", frozen: true, furtherWriteRefused: true },
      ],
    });
    // The namespace is closed: a write is refused with its own error, the reads answer.
    expect(await store.status()).toBe("MIGRATED");
    const put = await failureOf(store.put("k4", "value-4"));
    expect(store.isRefusal(put)).toBe(true);
    expect(await store.get("k4")).toBe("");
    expect(await store.root()).toBe(root);
  }, 120_000);

  test("two tokens form one source on the node: the keys are qualified by the token, the view commits to one root over both snapshots, and the run closes both", async () => {
    const first = await deployToken();
    const second = await deployToken();
    const [alice, bob, carol] = HOLDERS;
    if (alice === undefined || bob === undefined || carol === undefined) {
      throw new Error("no holders");
    }
    // Bob holds both tokens: an address may; the key of the scope names both.
    const mints = [
      [first, alice, 11n],
      [first, bob, 7n],
      [second, bob, 3n],
      [second, carol, 5n],
    ] as const;
    for (const [token, holder, amount] of mints) {
      expect((await token.mint(holder.address, amount)).status).toBe("success");
    }
    await first.snapshot();
    const second_ = await second.snapshot();
    const cutoff = Number(second_.receipt.blockNumber);

    const source = {
      contracts: [
        { domain: "token-a", contract: first },
        { domain: "token-b", contract: second },
      ],
    };
    const entries = [
      { key: `token-a/${alice.address}`, value: "11" },
      { key: `token-a/${bob.address}`, value: "7" },
      { key: `token-b/${bob.address}`, value: "3" },
      { key: `token-b/${carol.address}`, value: "5" },
    ];
    const root = buildMerkleTree(entries).root;
    const keyPairs: Record<string, MemberKeyPair> = {};
    for (const [memberId, signer] of Object.entries(MEMBER_SIGNERS)) {
      const privateKey = Buffer.from(signer.privateKey);
      keyPairs[memberId] = {
        memberId,
        privateKey,
        publicKey: new Uint8Array(secp256k1.publicKeyCreate(privateKey, false)),
      };
    }
    const pubKeyring = Object.fromEntries(
      Object.entries(keyPairs).map(([memberId, keyPair]) => [
        memberId,
        keyPair.publicKey,
      ]),
    );
    const members = MEMBER_IDS.map((memberId) => ({
      memberId,
      keyPair: keyPairs[memberId] as MemberKeyPair,
      reader: new CapabilityReader({
        readerId: memberId,
        keyPair: keyPairs[memberId] as MemberKeyPair,
        ...source,
      }),
    }));
    const anchor = new CapabilityAnchor(source);
    const cfg = configOver(
      entries.map((entry) => entry.key),
      cutoff,
    );

    // One root over the qualified entries of both tokens, each held to its
    // snapshot; the height before the second snapshot commits nothing.
    const commitment = await sourceCommitmentView(anchor, cutoff);
    expect(commitment.committedStateRoots).toEqual([root]);
    expect(await anchor.committedStateRootsAt(cutoff - 1)).toEqual([]);
    for (const member of members) {
      const view = await member.reader.extractView(cfg);
      expect(view.header.stateRoot).toBe(root);
      expect(view.entries.map((entry) => entry.key).sort()).toEqual(
        entries.map((entry) => entry.key).sort(),
      );
      expect(acceptSignedView(view, cfg, commitment, pubKeyring)).toEqual({
        accepted: true,
      });
    }

    const target = await deployEscrow();
    const outcome = await new AresMigrationRun({
      config: cfg,
      members,
      pubKeyring,
      sourceAnchor: anchor,
      targetLedger: target,
      invariantObserver: (state) => checkInvariants(state),
    }).execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected a committed run, got ${outcome.reason}`);
    }
    expect(judgeVerifies(outcome.evidence, pubKeyring)).toBe(true);
    const finalState = await target.finalState();
    expect(
      finalState === null ? null : Object.fromEntries(finalState.entries()),
    ).toEqual(
      Object.fromEntries(entries.map((entry) => [entry.key, entry.value])),
    );
    // Each token is closed, in its own right and under its domain.
    expect(
      outcome.sourceDecommission?.namespaces.map((freeze) => freeze.namespace),
    ).toEqual(["token-a", "token-b"]);
    expect(await first.isDecommissioned()).toBe(true);
    expect(await second.isDecommissioned()).toBe(true);
  }, 120_000);

  test("the operation log of a run on the node: every transaction of the escrow has its receipt as the node reads it, with the gas the node measured, and the receipts are the ledger's own costs", async () => {
    const source = await tokenWithHolders();
    const token = source.token;
    const { receipt } = await token.snapshot();
    const cutoff = Number(receipt.blockNumber);
    const { members, pubKeyring } = membersOver(token);
    const target = await deployEscrow();
    const { log, operations } = inMemoryOperationLog("node/token");
    const outcome = await new AresMigrationRun({
      config: configOver(
        source.entries.map((entry) => entry.key),
        cutoff,
      ),
      members,
      pubKeyring,
      sourceAnchor: new CapabilityAnchor({ contract: token }),
      targetLedger: target,
      operationLog: log,
    }).execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected a committed run, got ${outcome.reason}`);
    }

    // One receipt for every prepare of the quorum, every balance staged,
    // every approval the run collected, and the commit; each is the
    // ledger's own account of a transaction, in the order the ledger read
    // them.
    // Changed on 2026-12-05: before, every member prepared and approved,
    // after the quorum was in, so there were three prepares; now a round of
    // the escrow ends once its quorum is in, and there are two.
    expect(outcome.evidence.approvals).toHaveLength(QUORUM);
    const receipts = operations.filter(
      (operation) => operation.kind === "escrow-receipt",
    );
    expect(receipts.map((operation) => operation.entryPoint)).toEqual([
      ...Array.from({ length: QUORUM }, () => "prepare"),
      ...HOLDERS.map(() => "stage"),
      ...outcome.evidence.approvals.map(() => "approve"),
      "commit",
    ]);
    expect(
      receipts.map((operation) => [
        operation.entryPoint,
        operation.transactionHash,
        operation.gasUsed,
      ]),
    ).toEqual(
      target
        .entryPointCosts()
        .map((cost) => [
          cost.entryPoint,
          cost.receipt.transactionHash,
          Number(cost.receipt.gasUsed),
        ]),
    );
    for (const receipt of receipts) {
      expect(receipt).toMatchObject({ status: "mined", run: "node/token" });
      expect(receipt.gasUsed).toBeGreaterThan(21_000);
      expect(receipt.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(receipt.receiptMs).toBeGreaterThanOrEqual(0);
    }
    // Staging is pipelined on the node: a stage is logged as its call
    // returns, and its receipt is read at the call that follows.
    const stageCalls = operations.filter(
      (operation) =>
        operation.kind === "escrow-call" && operation.method === "stage",
    );
    const stageReceipts = receipts.filter(
      (operation) => operation.entryPoint === "stage",
    );
    expect(stageCalls).toHaveLength(HOLDERS.length);
    stageReceipts.forEach((receipt, index) => {
      expect((stageCalls[index] as AresOperation).seq).toBeLessThan(
        receipt.seq,
      );
    });
    // Every line of a run on the node is a JSON value.
    for (const operation of operations) {
      expect(JSON.parse(JSON.stringify(operation))).toEqual(operation);
    }
  }, 120_000);
});
