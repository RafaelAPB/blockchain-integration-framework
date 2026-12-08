/*
 * What a scenario on an EVM node holds before any node is reached: the keys
 * its accounts derive to, the rule that fixes its cut-off height, the
 * adapter set the registry builds over a node, the refusals of its builder,
 * and the cost figures a report reads off the ledger of the node. The runs
 * themselves are the matter of the integration suite on the local node
 * (ares-eval-node.test.ts).
 */

import {
  AresConfig,
  EscrowDisciplineError,
  generateMemberKeyPair,
  keccak256Hex,
  signDigestHex,
  verifyDigestHex,
} from "../../../main/typescript/index";
import {
  AresExtractionError,
  assertCutOffConfirmed,
} from "../../../main/typescript/ledger-reader";
import {
  LedgerAdapterSet,
  LedgerDescriptor,
  capabilitySourceOf,
  nodeAdapterSetFor,
} from "../../../main/typescript/ledgers/adapter-registry";
import {
  EvalNodeScenarioOptions,
  NODE_SOURCE_LEDGER_ID,
  NODE_TARGET_LEDGER_ID,
  buildEvalNodeScenario,
  finalStateAfterTheRun,
  nodeAccount,
  nodeCutOffOf,
  nodeGasOf,
  nodeMemberKeyPair,
  nodeMemberSigner,
  nodeTargetCostsOf,
} from "../../../main/typescript/ledgers/eval-node-scenario";
import {
  BuiltEvalScenario,
  EvalScenarioVariables,
  evalAdversaryOf,
  evalMemberIdsOf,
  evalRoundsPolicyOf,
  oracleGridOf,
  recordTokenScope,
  tokenHoldersOf,
} from "../../../main/typescript/ledgers/eval-scenario";
import {
  ORACLE_NONCE_KEY,
  oracleNamespaceNames,
  oracleNonceValue,
  oracleObservation,
  oracleRecordId,
} from "../../../main/typescript/ledgers/oracle-scenario";
import {
  checkTokenLiveness,
  tokenContractId,
  tokenHolderAddress,
  tokenHolderBalance,
  tokenNamespaceNames,
} from "../../../main/typescript/ledgers/token-scenario";
import { namespacedKey } from "../../../main/typescript/ledgers/simulated/simulated-kv-core";
import { CapabilityDomain } from "../../../main/typescript/ledgers/capability";
import {
  JsonRpcKvNamespace,
  JsonRpcMigrationToken,
} from "../../../main/typescript/ledgers/evm/json-rpc-capable";
import {
  EvmReceipt,
  EvmSigner,
  signerFromKey,
} from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import { JsonRpcTargetLedger } from "../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import { FetchLike } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { addressFromPrivateKey } from "../../../main/typescript/ledgers/evm/legacy-transaction";
import { StagedPlanTransaction } from "../../../main/typescript/plan-digest";
import { makeConfig } from "../utils/ares-test-harness";

/** A node no test reaches: every call the builder makes before it refuses would fail against it. */
const UNREACHABLE = "http://127.0.0.1:9";

/** A transaction of a plan as the escrow port takes it; the call that carries it is refused before it is read. */
function stubTransaction(): StagedPlanTransaction {
  return {
    layer: 0,
    key: "k",
    value: "v",
    index: 0,
    leaf: `0x${"ab".repeat(32)}`,
    proof: [],
  };
}

/** The variables of a token cell, unless overridden. */
function variablesOf(
  overrides: Partial<EvalScenarioVariables> = {},
): EvalScenarioVariables {
  return {
    direction: "besu-to-fabric",
    asset: "token",
    keys: 0,
    contracts: 1,
    holdersPerContract: 4,
    committeeSize: 3,
    quorumSize: 2,
    conflicts: 0,
    abortAt: undefined,
    ...overrides,
  };
}

/** The options of the builder against the unreachable node, with a creation code for every contract. */
function optionsOf(
  overrides: Partial<EvalNodeScenarioOptions> = {},
): EvalNodeScenarioOptions {
  return {
    url: UNREACHABLE,
    chainId: 31_337,
    escrowCreationCode: new Uint8Array([1]),
    tokenCreationCode: new Uint8Array([2]),
    kvStoreCreationCode: new Uint8Array([3]),
    ...overrides,
  };
}

/** An account whose key is one byte, the rest of the word being zero. */
const account = (byte: string): EvmSigner =>
  signerFromKey(
    new Uint8Array(
      Buffer.from(`${byte.padStart(2, "0")}${"00".repeat(31)}`, "hex"),
    ),
  );

const ISSUER = account("a1");
const WRITER = account("a2");
const URL = "http://127.0.0.1:8546";
const CHAIN_ID = 31_337;

/** A token deployed at an address on the node of the binding. */
function tokenDeployment(namespace: string, issuer = ISSUER.address) {
  return {
    name: namespace,
    contractId: tokenContractId(namespace),
    address: `0x${namespace.length.toString(16).padStart(2, "0").repeat(20)}`,
    issuer,
  };
}

/** A KV namespace deployed at an address on the node of the binding. */
function kvDeployment(namespace: string) {
  return {
    name: namespace,
    contractId: `AresKVStore-${namespace}`,
    address: `0x${(namespace.length + 5).toString(16).padStart(2, "0").repeat(20)}`,
  };
}

/** The descriptor of a ledger on the node. */
function descriptorOf(
  ledgerId: string,
  contracts: LedgerDescriptor["contracts"],
): LedgerDescriptor {
  return { kind: "besu", ledgerId, endpoints: [URL], contracts };
}

describe("the accounts of a scenario on a node", () => {
  test("an account derives from its role alone: the same key and address every time, the issuer and the writer apart", () => {
    for (const role of ["issuer", "writer"] as const) {
      const again = nodeAccount(role);
      expect(again.address).toBe(nodeAccount(role).address);
      // The keys are compared as a yes or a no: a failure has nothing to print of them.
      expect(
        Buffer.from(again.privateKey).equals(
          Buffer.from(nodeAccount(role).privateKey),
        ),
      ).toBe(true);
      expect(again.address).toBe(
        addressFromPrivateKey(again.privateKey).toLowerCase(),
      );
      expect(again.privateKey).toHaveLength(32);
    }
    expect(nodeAccount("issuer").address).not.toBe(
      nodeAccount("writer").address,
    );
  });

  test("the key pair of a member derives from its id: it signs and verifies, it is the key of the account of the member, and two members never share one", () => {
    const ids = ["M1", "M2", "M3", "M4"];
    const addresses = new Set<string>();
    const keys = new Set<string>();
    for (const memberId of ids) {
      const keyPair = nodeMemberKeyPair(memberId);
      const again = nodeMemberKeyPair(memberId);
      // Deterministic. The keys are compared as a yes or a no: a failure has
      // nothing to print of them.
      expect(
        again.memberId === memberId &&
          Buffer.from(again.privateKey).equals(
            Buffer.from(keyPair.privateKey),
          ) &&
          Buffer.from(again.publicKey).equals(Buffer.from(keyPair.publicKey)),
      ).toBe(true);
      // The public key is the one of the private key: what the latter signs,
      // the former verifies.
      const digest = keccak256Hex({ memberId });
      const signature = signDigestHex(digest, keyPair.privateKey);
      expect(verifyDigestHex(digest, signature, keyPair.publicKey)).toBe(true);
      expect(
        verifyDigestHex(
          keccak256Hex({ other: memberId }),
          signature,
          keyPair.publicKey,
        ),
      ).toBe(false);
      // One key signs the views of the member and its transactions on the
      // escrow: the account of the member is its key pair's.
      const signer = nodeMemberSigner(memberId);
      expect(
        Buffer.from(signer.privateKey).equals(Buffer.from(keyPair.privateKey)),
      ).toBe(true);
      expect(signer.address).toBe(
        addressFromPrivateKey(keyPair.privateKey).toLowerCase(),
      );
      addresses.add(signer.address);
      // Told apart by a digest, so that the set never holds a key.
      keys.add(
        keccak256Hex({ key: Buffer.from(keyPair.privateKey).toString("hex") }),
      );
    }
    expect(addresses.size).toBe(ids.length);
    expect(keys.size).toBe(ids.length);
    // The simulation draws a fresh key per build; the node does not.
    expect(
      Buffer.from(generateMemberKeyPair("M1").privateKey).equals(
        Buffer.from(nodeMemberKeyPair("M1").privateKey),
      ),
    ).toBe(false);
  });
});

describe("the holders of a token of a scenario", () => {
  test("are the ones the simulated token derives, by token and by index, and never two the same within a token", () => {
    for (const namespace of tokenNamespaceNames(3)) {
      const holders = tokenHoldersOf(namespace, 12);
      expect(holders).toHaveLength(12);
      const addresses = new Set<string>();
      holders.forEach((holder, index) => {
        expect(holder.address).toBe(tokenHolderAddress(namespace, index));
        expect(holder.balance).toBe(tokenHolderBalance(namespace, index));
        expect(holder.address).toMatch(/^0x[0-9a-f]{40}$/);
        // A balance is minted as a positive amount below 10^18.
        expect(holder.balance).toBeGreaterThanOrEqual(1n);
        expect(holder.balance).toBeLessThan(10n ** 18n);
        addresses.add(holder.address);
      });
      expect(addresses.size).toBe(12);
      expect(tokenHoldersOf(namespace, 12)).toEqual(holders);
    }
  });
});

describe("the cut-off height of a scenario on a node", () => {
  test("is the block of the last snapshot, whatever the tip of the node", () => {
    expect(nodeCutOffOf(41, 41, 0)).toEqual({
      cutoffHeight: 41,
      unconfirmedBlocks: 0,
    });
    expect(nodeCutOffOf(41, 97, 0).cutoffHeight).toBe(41);
    expect(nodeCutOffOf(41, 97, 12)).toEqual({
      cutoffHeight: 41,
      unconfirmedBlocks: 0,
    });
  });

  test("with a confirmation buffer, asks for the blocks the node still owes above the cut-off, and for none once it lies deep enough", () => {
    // The node stands at the snapshot: the whole buffer is missing.
    expect(nodeCutOffOf(41, 41, 3).unconfirmedBlocks).toBe(3);
    expect(nodeCutOffOf(41, 42, 3).unconfirmedBlocks).toBe(2);
    expect(nodeCutOffOf(41, 43, 3).unconfirmedBlocks).toBe(1);
    expect(nodeCutOffOf(41, 44, 3).unconfirmedBlocks).toBe(0);
    // It never asks for less than none.
    expect(nodeCutOffOf(41, 1_000, 3).unconfirmedBlocks).toBe(0);
  });

  test("agrees with the check a reader makes before it extracts, over every tip and every buffer", () => {
    for (let buffer = 0; buffer <= 5; buffer += 1) {
      const config: AresConfig = makeConfig({
        memberIds: ["M1", "M2", "M3"],
        quorumSize: 2,
        adversaryModel: "crash",
        maxFaults: 1,
        cutoffHeight: 41,
        confirmationBufferDepth: buffer,
      });
      for (let tip = 36; tip <= 50; tip += 1) {
        let readerExtracts = true;
        try {
          assertCutOffConfirmed(config, tip);
        } catch (error) {
          if (!(error instanceof AresExtractionError)) {
            throw error;
          }
          readerExtracts = false;
        }
        expect(nodeCutOffOf(41, tip, buffer).unconfirmedBlocks === 0).toBe(
          readerExtracts,
        );
      }
    }
  });
});

describe("the adapter set the registry builds over a node", () => {
  const binding = {
    url: URL,
    chainId: CHAIN_ID,
    operator: ISSUER,
    probeRecipient: WRITER.address,
  };

  /** A capability of the binding that reaches no node: what stands for a deployed contract. */
  function contractAt(address: string): JsonRpcMigrationToken {
    return new JsonRpcMigrationToken({
      ledgerId: NODE_SOURCE_LEDGER_ID,
      url: URL,
      chainId: CHAIN_ID,
      tokenAddress: address,
      issuer: ISSUER,
      probeRecipient: WRITER.address,
    });
  }

  /** A KV namespace of the binding that reaches no node: what stands for a deployed store. */
  function namespaceAt(address: string): JsonRpcKvNamespace {
    return new JsonRpcKvNamespace({
      ledgerId: NODE_SOURCE_LEDGER_ID,
      url: URL,
      chainId: CHAIN_ID,
      storeAddress: address,
      operator: ISSUER,
    });
  }

  test.each([
    { name: "one token", namespaces: [], tokens: ["ares-token"], whole: true },
    {
      name: "two tokens",
      namespaces: [],
      tokens: ["ares-token", "ares-token-2"],
      whole: false,
    },
    {
      name: "one KV namespace",
      namespaces: ["satp-oracle"],
      tokens: [],
      whole: false,
    },
  ])(
    "over $name: the source stands as the contracts are named",
    ({ namespaces, tokens, whole }) => {
      const domains: CapabilityDomain[] = tokens.map((domain, index) => ({
        domain,
        contract: contractAt(
          `0x${index.toString(16).padStart(2, "0").repeat(20)}`,
        ),
      }));
      const source = capabilitySourceOf({
        namespaces: namespaces.map((domain) => ({
          domain,
          contract: namespaceAt(`0x${"11".repeat(20)}`),
        })),
        tokens: domains,
      });
      if (whole) {
        // One token is the whole source: its keys are the keys of the scope,
        // and it keeps its name in the record of the decommission.
        expect(source).toEqual({
          contract: domains[0]?.contract,
          name: "ares-token",
        });
      } else {
        // Several qualify their keys by the name of each; a namespace always does.
        expect("contract" in source).toBe(false);
        expect(
          "contracts" in source &&
            source.contracts.map((entry) => entry.domain),
        ).toEqual([...namespaces, ...tokens]);
        expect(source).not.toHaveProperty("name");
      }
    },
  );

  test("of a source: the contracts by the addresses of the descriptor, the readers over them, no escrow, and the facade of a node", async () => {
    const deployments = tokenNamespaceNames(2).map((namespace) =>
      tokenDeployment(namespace),
    );
    const descriptor = descriptorOf(NODE_SOURCE_LEDGER_ID, {
      kv: [],
      tokens: deployments,
      escrow: { contractId: "AresEscrow" },
    });
    const source = nodeAdapterSetFor(descriptor, binding);

    expect(source.ledgerId).toBe(NODE_SOURCE_LEDGER_ID);
    expect(source.facade.kind).toBe("node");
    if (source.facade.kind !== "node") {
      throw new Error("the facade is not the one of a node");
    }
    // A ledger that holds no escrow leaves the escrow of the facade out.
    expect(source.facade).not.toHaveProperty("node");
    expect(source.facade.url).toBe(URL);
    expect(source.facade.chainId).toBe(CHAIN_ID);

    // The capability of a contract by the name of its deployment, in the
    // name of the operator of the node, at the address of the descriptor.
    // The operator is named by its address in any case, as the node does.
    const token = source.capability(
      "ares-token-2",
      `0x${ISSUER.address.slice(2).toUpperCase()}`,
    );
    expect(token).toBeInstanceOf(JsonRpcMigrationToken);
    expect(token.contractId).toBe(deployments[1]?.address);
    expect(token.ledgerId).toBe(NODE_SOURCE_LEDGER_ID);
    expect(source.capability("ares-token", ISSUER.address)).not.toBe(token);
    expect(() => source.capability("ares-token-3", ISSUER.address)).toThrow(
      /deploys no contract named ares-token-3/,
    );
    expect(() => source.capability("ares-token", WRITER.address)).toThrow(
      /held in the name of/,
    );
    expect(() => source.capability("ares-token", "not-an-address")).toThrow(
      /held in the name of/,
    );

    // Every member reads the same source, under its own id.
    const keyPair = nodeMemberKeyPair("M2");
    const reader = source.createReader({ readerId: "M2", keyPair });
    expect(reader.readerId).toBe("M2");
    expect(reader.sourceLedgerId).toBe(NODE_SOURCE_LEDGER_ID);
    expect(source.anchor.ledgerId).toBe(NODE_SOURCE_LEDGER_ID);
    expect(typeof source.anchor.decommission).toBe("function");

    // The source holds no escrow: every entry point and every view of the
    // port is refused, with the refusal the simulated source gives.
    const refused = { violation: "staging-before-prepared" };
    await expect(
      source.target.prepare("M1", "0x", "0x", 1, 1),
    ).rejects.toBeInstanceOf(EscrowDisciplineError);
    await expect(
      source.target.prepare("M1", "0x", "0x", 1, 1),
    ).rejects.toMatchObject(refused);
    await expect(
      source.target.stage("0x", "0x", stubTransaction()),
    ).rejects.toMatchObject(refused);
    await expect(source.target.isCommitted()).rejects.toMatchObject(refused);
    await expect(source.target.finalState()).rejects.toMatchObject(refused);
    await expect(source.target.activationCount()).rejects.toMatchObject(
      refused,
    );
  });

  test("of a target: the escrow deployed already, a facade that exposes it, and no contract to read", async () => {
    const escrow = new JsonRpcTargetLedger({
      ledgerId: NODE_TARGET_LEDGER_ID,
      url: URL,
      chainId: CHAIN_ID,
      escrowAddress: `0x${"ab".repeat(20)}`,
      committee: ["M1"],
      quorum: 1,
      signers: { M1: nodeMemberSigner("M1") },
      writer: WRITER,
    });
    const descriptor = descriptorOf(NODE_TARGET_LEDGER_ID, {
      kv: [],
      escrow: { contractId: "AresEscrow", address: `0x${"AB".repeat(20)}` },
    });
    const target: LedgerAdapterSet = nodeAdapterSetFor(
      descriptor,
      binding,
      escrow,
    );
    expect(target.ledgerId).toBe(NODE_TARGET_LEDGER_ID);
    expect(target.target).toBe(escrow);
    if (target.facade.kind !== "node") {
      throw new Error("the facade is not the one of a node");
    }
    expect(target.facade.node).toBe(escrow);

    // Nothing to read: the anchor commits no root, a reader signs nothing,
    // and no capability is handed out.
    await expect(target.anchor.committedStateRootsAt(0)).rejects.toThrow(
      /node-target deploys no contract that implements IMigrationCapable/,
    );
    await expect(
      target
        .createReader({ readerId: "M1", keyPair: nodeMemberKeyPair("M1") })
        .extractView(
          makeConfig({
            memberIds: ["M1"],
            quorumSize: 1,
            adversaryModel: "crash",
            maxFaults: 0,
            cutoffHeight: 0,
          }),
        ),
    ).rejects.toBeInstanceOf(AresExtractionError);
    expect(() => target.capability("ares-token", ISSUER.address)).toThrow(
      /no capability is handed out/,
    );
  });

  test("with the KV namespaces of the oracle: qualified by their namespace, in the operator's name", () => {
    const namespaces = oracleNamespaceNames(2);
    const source = nodeAdapterSetFor(
      descriptorOf(NODE_SOURCE_LEDGER_ID, {
        kv: namespaces.map(kvDeployment),
        escrow: { contractId: "AresEscrow" },
      }),
      binding,
    );
    const store = source.capability("satp-oracle-2", ISSUER.address);
    expect(store.contractId).toBe(kvDeployment("satp-oracle-2").address);
    expect(() => source.capability("satp-oracle-2", WRITER.address)).toThrow(
      /held in the name of/,
    );
    expect(source.anchor.ledgerId).toBe(NODE_SOURCE_LEDGER_ID);
  });

  test("refuses a descriptor that is not of the besu kind, a contract without an address, a token of another issuer, and an escrow deployed elsewhere", () => {
    const fabric: LedgerDescriptor = {
      ...descriptorOf(NODE_SOURCE_LEDGER_ID, {
        kv: [],
        escrow: { contractId: "ares-escrow", channelName: "mychannel" },
      }),
      kind: "fabric",
    };
    expect(() => nodeAdapterSetFor(fabric, binding)).toThrow(
      /is a fabric ledger; an EVM node fronts a descriptor of the besu kind/,
    );
    expect(() =>
      nodeAdapterSetFor(
        descriptorOf(NODE_SOURCE_LEDGER_ID, {
          kv: [{ name: "satp-oracle", contractId: "AresKVStore-satp-oracle" }],
          escrow: { contractId: "AresEscrow" },
        }),
        binding,
      ),
    ).toThrow(/names no address for the contract satp-oracle/);
    expect(() =>
      nodeAdapterSetFor(
        descriptorOf(NODE_SOURCE_LEDGER_ID, {
          kv: [],
          tokens: [tokenDeployment("ares-token", WRITER.address)],
          escrow: { contractId: "AresEscrow" },
        }),
        binding,
      ),
    ).toThrow(/takes .* for its issuer, not /);

    const elsewhere = new JsonRpcTargetLedger({
      ledgerId: NODE_TARGET_LEDGER_ID,
      url: URL,
      chainId: CHAIN_ID,
      escrowAddress: `0x${"cd".repeat(20)}`,
      committee: ["M1"],
      quorum: 1,
      signers: { M1: nodeMemberSigner("M1") },
      writer: WRITER,
    });
    expect(() =>
      nodeAdapterSetFor(
        descriptorOf(NODE_TARGET_LEDGER_ID, {
          kv: [],
          escrow: { contractId: "AresEscrow", address: `0x${"ab".repeat(20)}` },
        }),
        binding,
        elsewhere,
      ),
    ).toThrow(/is not the one deployed at/);
    // The same address under another ledger is not the target's escrow either.
    expect(() =>
      nodeAdapterSetFor(
        descriptorOf("another-target", {
          kv: [],
          escrow: { contractId: "AresEscrow", address: `0x${"cd".repeat(20)}` },
        }),
        binding,
        elsewhere,
      ),
    ).toThrow(/is not the one deployed at/);
  });
});

describe("the builder of a scenario on a node refuses, before it reaches the node", () => {
  test("what the simulated builder refuses: no holder, no record, no contract, no member, a quorum over the committee", async () => {
    await expect(
      buildEvalNodeScenario(
        variablesOf({ holdersPerContract: 0 }),
        optionsOf(),
      ),
    ).rejects.toThrow(/buildEvalNodeScenario: HOLDERS must be >= 1/);
    await expect(
      buildEvalNodeScenario(
        variablesOf({ asset: "oracle", keys: 0 }),
        optionsOf(),
      ),
    ).rejects.toThrow(/buildEvalNodeScenario: KEYS must be >= 1/);
    await expect(
      buildEvalNodeScenario(variablesOf({ contracts: 0 }), optionsOf()),
    ).rejects.toThrow(/buildEvalNodeScenario: CONTRACTS must be >= 1/);
    await expect(
      buildEvalNodeScenario(variablesOf({ committeeSize: 0 }), optionsOf()),
    ).rejects.toThrow(/buildEvalNodeScenario: N must be >= 1/);
    await expect(
      buildEvalNodeScenario(variablesOf({ quorumSize: 4 }), optionsOf()),
    ).rejects.toThrow(/buildEvalNodeScenario: QUORUM must not exceed N/);
  });

  test("a cell whose creation code is missing, a buffer that is not a depth, and a pause that is not a length", async () => {
    const {
      tokenCreationCode: _token,
      kvStoreCreationCode: _kv,
      ...rest
    } = optionsOf();
    await expect(buildEvalNodeScenario(variablesOf(), rest)).rejects.toThrow(
      /no creation code of AresMigrationToken was given/,
    );
    await expect(
      buildEvalNodeScenario(variablesOf({ asset: "oracle", keys: 3 }), rest),
    ).rejects.toThrow(/no creation code of AresKVStore was given/);
    await expect(
      buildEvalNodeScenario(
        variablesOf(),
        optionsOf({ confirmationBufferDepth: -1 }),
      ),
    ).rejects.toThrow(
      /the confirmation buffer is a non-negative number of blocks/,
    );
    await expect(
      buildEvalNodeScenario(
        variablesOf(),
        optionsOf({ confirmationBufferDepth: 1.5 }),
      ),
    ).rejects.toThrow(
      /the confirmation buffer is a non-negative number of blocks/,
    );
    await expect(
      buildEvalNodeScenario(variablesOf(), optionsOf({ receiptPauseMs: 0 })),
    ).rejects.toThrow(
      /the pause between two readings of a receipt is a positive number/,
    );
  });
});

describe("what the two builders share", () => {
  test("the members, the adversary and the quorum policy of the ABORT_AT knob", () => {
    expect(evalMemberIdsOf(3)).toEqual(["M1", "M2", "M3"]);
    expect(evalMemberIdsOf(1)).toEqual(["M1"]);
    expect(evalAdversaryOf(1)).toEqual({
      adversaryModel: "crash",
      maxFaults: 0,
    });
    expect(evalAdversaryOf(2)).toEqual({
      adversaryModel: "crash",
      maxFaults: 0,
    });
    expect(evalAdversaryOf(3)).toEqual({
      adversaryModel: "byzantine",
      maxFaults: 0,
    });
    expect(evalAdversaryOf(4)).toEqual({
      adversaryModel: "byzantine",
      maxFaults: 1,
    });
    expect(evalRoundsPolicyOf(variablesOf())).toBeUndefined();
    expect(evalRoundsPolicyOf(variablesOf({ abortAt: "agree" }))).toEqual({
      configEndorsers: ["M1"],
    });
    expect(
      evalRoundsPolicyOf(variablesOf({ abortAt: "consolidation" })),
    ).toEqual({ cStarEndorsers: ["M1"] });
    expect(
      evalRoundsPolicyOf(variablesOf({ abortAt: "agree", quorumSize: 1 })),
    ).toEqual({ configEndorsers: [] });
  });

  test("the scope of the tokens: the address of the holder alone for one token, qualified by the token otherwise", () => {
    const one = tokenNamespaceNames(1).map((namespace) => ({
      namespace,
      contractId: tokenContractId(namespace),
      address: "0x1",
      holders: tokenHoldersOf(namespace, 3),
    }));
    const scope: string[] = [];
    const state: Record<string, string> = {};
    expect(recordTokenScope(one, scope, state)).toBe(3);
    expect(scope).toEqual(
      one[0]?.holders.map((holder) => holder.address).sort(),
    );
    for (const holder of one[0]?.holders ?? []) {
      expect(state[holder.address]).toBe(holder.balance.toString());
    }

    const two = tokenNamespaceNames(2).map((namespace) => ({
      namespace,
      contractId: tokenContractId(namespace),
      address: "0x1",
      holders: tokenHoldersOf(namespace, 2),
    }));
    const qualified: string[] = [];
    expect(recordTokenScope(two, qualified, state)).toBe(4);
    expect(qualified).toEqual(
      two
        .flatMap((token) =>
          token.holders.map((holder) => `${token.namespace}/${holder.address}`),
        )
        .sort(),
    );
  });

  test("the grid of the oracle: the records round robin over the namespaces, content-addressed, and a nonce per namespace counting its records", () => {
    const scope: string[] = [];
    const state: Record<string, string> = {};
    const grid = oracleGridOf(5, 2, scope, state);
    expect(grid.names).toEqual(oracleNamespaceNames(2));
    expect(scope).toHaveLength(7);
    expect(scope).toEqual([...scope].sort());
    for (const namespace of grid.names) {
      const keys = grid.recordKeys.filter((key) =>
        key.startsWith(`${namespace}/`),
      );
      const expected = [0, 1, 2, 3, 4].filter(
        (index) => oracleNamespaceNames(2)[index % 2] === namespace,
      );
      expect(keys).toEqual(
        expected
          .map((index) =>
            namespacedKey(namespace, oracleRecordId(oracleObservation(index))),
          )
          .sort(),
      );
      const nonce = namespacedKey(namespace, ORACLE_NONCE_KEY);
      expect(grid.nonceKeys).toContain(nonce);
      expect(state[nonce]).toBe(oracleNonceValue(expected.length));
      for (const key of keys) {
        const index = expected.find(
          (candidate) =>
            namespacedKey(
              namespace,
              oracleRecordId(oracleObservation(candidate)),
            ) === key,
        );
        expect(state[key]).toBe(oracleObservation(index ?? -1));
      }
    }
    expect(grid.recordKeys).toHaveLength(5);
    expect(grid.nonceKeys).toHaveLength(2);
  });
});

describe("the cost figures of a run on a node", () => {
  /** A receipt as the node gives it: what the cost of a run reads is the hash, the outcome and the gas. */
  function receipt(
    hash: string,
    gasUsed: bigint,
    status: "success" | "reverted" = "success",
  ): EvmReceipt {
    return {
      transactionHash: hash,
      status,
      blockNumber: 1n,
      blockHash: `0x${"11".repeat(32)}`,
      gasUsed,
      gasPrice: 1n,
      fee: gasUsed,
      contractAddress: null,
    };
  }

  /** The calldata of the transactions the fake node holds, by hash. */
  const calldataOf: Record<string, string> = {
    "0x01": `0x${"ab".repeat(100)}`,
    "0x02": `0x${"cd".repeat(148)}`,
    "0x03": "0x",
    "0x04": `0x${"ef".repeat(4)}`,
  };

  /** A fetch that answers as a node holding the transactions above. */
  function nodeFetch(requested: string[]): FetchLike {
    return async (_url, init) => {
      const request = JSON.parse(init.body) as {
        id: number;
        method: string;
        params: string[];
      };
      let result: unknown = null;
      if (request.method === "eth_getTransactionByHash") {
        const hash = request.params[0] ?? "";
        requested.push(hash);
        const input = calldataOf[hash];
        result = input === undefined ? null : { input };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ jsonrpc: "2.0", id: request.id, result }),
      };
    };
  }

  /** The ledger of a node whose entry point costs are given; the calls it answers are none. */
  function ledgerWithCosts(
    costs: ReturnType<JsonRpcTargetLedger["entryPointCosts"]>,
  ): JsonRpcTargetLedger {
    return { entryPointCosts: () => costs } as unknown as JsonRpcTargetLedger;
  }

  /** What a run on the node sent to its escrow, as its ledger keeps it. */
  const costsOfARun = (): ReturnType<
    JsonRpcTargetLedger["entryPointCosts"]
  > => [
    { entryPoint: "prepare", receipt: receipt("0x01", 100_000n) },
    { entryPoint: "stage", receipt: receipt("0x02", 200_000n) },
    { entryPoint: "stage", receipt: receipt("0x03", 210_000n, "reverted") },
    { entryPoint: "commit", receipt: receipt("0x04", 80_000n) },
  ];

  test("the gas, off the costs the ledger keeps, without asking the node: every transaction in all, a reverted one included, and by entry point", () => {
    // A reverted transaction is a transaction too: its gas is spent.
    expect(nodeGasOf(costsOfARun())).toEqual({
      txCount: 4,
      gasTotal: 590_000,
      gasByMethod: { prepare: 100_000, stage: 410_000, commit: 80_000 },
    });
    // An entry point no transaction reached is left out; nothing sent is
    // nothing spent.
    expect(nodeGasOf([])).toEqual({
      txCount: 0,
      gasTotal: 0,
      gasByMethod: {},
    });
    expect(
      nodeGasOf([{ entryPoint: "claim", receipt: receipt("0x05", 2n ** 33n) }]),
    ).toEqual({
      txCount: 1,
      gasTotal: 2 ** 33,
      gasByMethod: { claim: 2 ** 33 },
    });
  });

  test("count every transaction of the escrow with the gas of its receipt, in all and by entry point, and the bytes of their calldata as the node holds them", async () => {
    const requested: string[] = [];
    const figures = await nodeTargetCostsOf(
      {
        kind: "node",
        url: URL,
        chainId: CHAIN_ID,
        node: ledgerWithCosts(costsOfARun()),
        blockNumber: async () => 9n,
      },
      { fetchImpl: nodeFetch(requested) },
    );
    // A reverted transaction is a transaction too: its gas is spent.
    expect(figures).toEqual({
      targetTxCount: 4,
      targetWrittenBytes: 100 + 148 + 0 + 4,
      targetGasTotal: 590_000,
      targetGasByMethod: { prepare: 100_000, stage: 410_000, commit: 80_000 },
    });
    expect(requested).toEqual(["0x01", "0x02", "0x03", "0x04"]);
  });

  /** The ledger of a node that keeps the bytes of calldata of what it sent, by hash, for the transactions the record names. */
  function ledgerKeepingCalldata(
    kept: Readonly<Record<string, number>>,
    costs: ReturnType<JsonRpcTargetLedger["entryPointCosts"]>,
  ): JsonRpcTargetLedger {
    return {
      entryPointCosts: () => costs,
      calldataBytesOf: (hash: string) => kept[hash] ?? null,
    } as unknown as JsonRpcTargetLedger;
  }

  test("the bytes of their calldata come off the ledger that keeps what it sent, and the node is asked for nothing", async () => {
    const asking = jest.fn(async (): Promise<never> => {
      throw new Error("the node was asked");
    });
    const figures = await nodeTargetCostsOf(
      {
        kind: "node",
        url: URL,
        chainId: CHAIN_ID,
        node: ledgerKeepingCalldata(
          { "0x01": 100, "0x02": 148, "0x03": 0, "0x04": 4 },
          costsOfARun(),
        ),
        blockNumber: async () => 9n,
      },
      { fetchImpl: asking },
    );
    expect(figures).toEqual({
      targetTxCount: 4,
      targetWrittenBytes: 100 + 148 + 0 + 4,
      targetGasTotal: 590_000,
      targetGasByMethod: { prepare: 100_000, stage: 410_000, commit: 80_000 },
    });
    expect(asking).not.toHaveBeenCalled();
  });

  test("a ledger that keeps not every transaction has the node read what it holds for all of them", async () => {
    const requested: string[] = [];
    const figures = await nodeTargetCostsOf(
      {
        kind: "node",
        url: URL,
        chainId: CHAIN_ID,
        node: ledgerKeepingCalldata({ "0x01": 7 }, costsOfARun()),
        blockNumber: async () => 9n,
      },
      { fetchImpl: nodeFetch(requested) },
    );
    // What the node holds, for the transaction the ledger knows too.
    expect(figures.targetWrittenBytes).toBe(100 + 148 + 0 + 4);
    expect(requested).toEqual(["0x01", "0x02", "0x03", "0x04"]);
  });

  test("of an escrow no transaction reached, are none", async () => {
    const requested: string[] = [];
    expect(
      await nodeTargetCostsOf(
        {
          kind: "node",
          url: URL,
          chainId: CHAIN_ID,
          node: ledgerWithCosts([]),
          blockNumber: async () => 0n,
        },
        { fetchImpl: nodeFetch(requested) },
      ),
    ).toEqual({
      targetTxCount: 0,
      targetWrittenBytes: 0,
      targetGasTotal: 0,
      targetGasByMethod: {},
    });
    expect(requested).toEqual([]);
  });

  test("cannot be read off a ledger that holds no escrow, nor off a node that lost a transaction", async () => {
    const requested: string[] = [];
    await expect(
      nodeTargetCostsOf(
        {
          kind: "node",
          url: URL,
          chainId: CHAIN_ID,
          blockNumber: async () => 0n,
        },
        { fetchImpl: nodeFetch(requested) },
      ),
    ).rejects.toThrow(/the ledger at .* holds no escrow/);
    await expect(
      nodeTargetCostsOf(
        {
          kind: "node",
          url: URL,
          chainId: CHAIN_ID,
          node: ledgerWithCosts([
            { entryPoint: "approve", receipt: receipt("0x99", 50_000n) },
          ]),
          blockNumber: async () => 0n,
        },
        { fetchImpl: nodeFetch(requested) },
      ),
    ).rejects.toThrow(/the node holds no transaction 0x99/);
  });
});

describe("the final state of the escrow, read once the run is over", () => {
  /** A scenario whose escrow is read through its port, and, when told, through the reading of the ledger for a reader outside a run. */
  function scenarioOf(
    settled: ReadonlyMap<string, string> | null,
    portState: ReadonlyMap<string, string> = new Map([["k", "the port"]]),
  ) {
    const port = {
      finalState: jest.fn(function (this: unknown) {
        // The reading of the port is a method of its ledger: called apart
        // from it, there is no ledger to read.
        if (this === undefined || this === globalThis) {
          throw new Error("the port was read apart from its ledger");
        }
        return Promise.resolve(portState);
      }),
    };
    return {
      scenario: {
        ...(settled === null
          ? {}
          : { settledFinalState: jest.fn().mockResolvedValue(settled) }),
        target: { target: port },
      } as unknown as BuiltEvalScenario,
      settled,
      portState,
    };
  }

  test("is the reading of the ledger for a reader outside a run where the scenario has one, and the port's where it has none", async () => {
    const ofANode = scenarioOf(new Map([["k", "the reader"]]));
    expect(await finalStateAfterTheRun(ofANode.scenario)).toEqual(
      new Map([["k", "the reader"]]),
    );
    expect(ofANode.scenario.settledFinalState).toHaveBeenCalledTimes(1);
    expect(ofANode.scenario.target.target.finalState).not.toHaveBeenCalled();
    // A scenario on a simulated ledger, or built before: the port, as ever.
    const ofAnotherLedger = scenarioOf(null);
    expect(await finalStateAfterTheRun(ofAnotherLedger.scenario)).toBe(
      ofAnotherLedger.portState,
    );
    expect(
      ofAnotherLedger.scenario.target.target.finalState,
    ).toHaveBeenCalledTimes(1);
  });

  test("is what the check of the liveness of a token reads the balances from: through that reading where there is one, and through the port where there is none", async () => {
    const state = new Map([
      ["holder:1", "10"],
      ["holder:2", "20"],
      ["holder:3", "30"],
      ["holder:4", "40"],
    ]);
    const token = {
      tokens: [],
      holdersPerContract: 4,
      entries: 4,
    };
    const livenessOf = (
      settled: ReadonlyMap<string, string> | null,
      portState: ReadonlyMap<string, string> = state,
    ) => {
      const built = scenarioOf(settled, portState);
      return {
        ...built,
        report: checkTokenLiveness({
          ...built.scenario,
          token,
          config: { scope: [...state.keys()] },
          expectedFinalState: Object.fromEntries(state),
        } as unknown as BuiltEvalScenario),
      };
    };
    const ofANode = livenessOf(state);
    expect((await ofANode.report).balancesServeSource).toBe(true);
    expect(ofANode.scenario.settledFinalState).toHaveBeenCalledTimes(1);
    expect(ofANode.scenario.target.target.finalState).not.toHaveBeenCalled();
    const ofAnotherLedger = livenessOf(null);
    expect((await ofAnotherLedger.report).balancesServeSource).toBe(true);
    expect(
      ofAnotherLedger.scenario.target.target.finalState,
    ).toHaveBeenCalledTimes(1);
    // A reading that answers not every balance of the sample fails the check.
    const wrong = livenessOf(new Map([["holder:1", "10"]]));
    expect((await wrong.report).balancesServeSource).toBe(false);
    const portWrong = livenessOf(null, new Map([["holder:1", "10"]]));
    expect((await portWrong.report).balancesServeSource).toBe(false);
  });
});
