/*
 * An evaluation scenario on an EVM node. eval-scenario.ts builds the
 * simulated one and holds what the two share; here the source contracts and
 * the escrow of the target are deployed on one node through its JSON-RPC
 * interface, the source is seeded with signed transactions, and the
 * committee, configuration, and readers are assembled as the protocol core
 * needs. Nothing is simulated: every write is a transaction the node mined,
 * and the gas of a run over the scenario is the gas its receipts carry.
 *
 * Two assets (ASSET), as in the simulation:
 *  - "token": CONTRACTS example tokens (AresMigrationToken), each with
 *    HOLDERS holders. The holders are the ones the simulated token derives,
 *    the balances are minted to them (one transaction per holder), and every
 *    token takes one snapshot at the end of its seeding.
 *  - "oracle": CONTRACTS key-value stores (AresKVStore), the namespaces of
 *    the SATP oracle, written one record per transaction and snapshotted.
 *
 * Determinism: the holders derive from the token and the index as they do in
 * the simulation, and the accounts derive from their name alone (the issuer,
 * the writer, and every member), so that the same variables build the same
 * source under the same committee addresses. These are keys of a test node:
 * they are public here, and must never hold anything of value.
 *
 * Seeding a token of many holders is a pipeline. The mints are signed under
 * the consecutive nonces of the issuer and sent with a bound on those in
 * flight, so that none waits for the receipt of another to be sent. A mint
 * takes fresh slots whatever the holder, and the first one takes the most;
 * so one estimate of its gas, taken while the token holds nothing, serves
 * every mint of that token.
 *
 * The cut-off is the block of the last snapshot: the height at which every
 * contract committed the state the members read. A confirmation buffer asks
 * that the source lies that many blocks past the cut-off before a reader
 * extracts; the builder has the node mine what is missing, as a local node
 * mines on request, so that a run over the scenario starts confirmed.
 *
 * The client of the node reads a receipt every couple of milliseconds, not
 * every fifty: a local node answers the send of a transaction before the
 * receipt can be read and has it a millisecond or two later, and the run
 * awaits the receipt of every transaction it sends to the escrow. It keeps
 * reading for as long as the options let it (receiptWaitMs): ten seconds
 * unless a scenario asks for longer, as the factory of a cell of the
 * evaluation does, so that a machine busy with other work fails no cell on
 * a transaction that is slow. How a scenario waits is one value
 * (nodeReceiptWaitingOf), and every client of the scenario takes it: the
 * seeding, the escrow, the deployment of the source contracts, and the
 * capabilities a run writes through, the decommission and the probe write.
 * The facade of the node carries it, for whatever is timed beside the runs.
 *
 * The seeding of a token has one mint in flight at a time (seedConcurrency):
 * the next goes out once the node gave the receipt of the one before, so
 * that each lands in a block of its own. Several in flight land several in
 * one block, and on a machine whose processors are all busy the pool of the
 * node then leaves the mints that follow behind nonces it mined already:
 * nothing mines them from then on, and the build waits out its whole wait.
 *
 * How the requests reach the node is told in two parts. Those that no
 * measured number passes through, the seeding's, take the transport of the
 * options (transport), the global fetch when they name none: the
 * connections the http module of Node keeps open cost about a third of it
 * for the same request to a local node. Those a reported number passes
 * through, the escrow of the run and what is timed beside it, take the
 * transport of the options for what is measured (measuredTransport), which
 * is the other one when they name none: every figure of a campaign so far
 * was measured through the global fetch, and the run is left to measure
 * the same way. The factory of a cell names the two (eval-node-factory.ts).
 * The capabilities the registry builds over the source contracts are not
 * built here, and keep the global fetch.
 *
 * What enumerates the escrow is read a view an entry, a request a view, as
 * the run always read it, unless the options batch it (readBatchSize): the
 * final state and the entries the escrow holds are views that depend on
 * nothing but the count of the entries and the block they read at. The
 * local node answers a batch together, so a batch carries reads only,
 * never a write nor what follows one. A reader outside a run has no such
 * reservation: once the run is over the harness reads the final state
 * through the reading of the ledger for a reader (settledFinalState), a
 * twentieth of the requests, and reads the store of the baseline back the
 * same way (NODE_READ_BATCH_SIZE).
 */

import secp256k1 from "secp256k1";
import { randomUUID } from "node:crypto";
import {
  migrationInvitation,
  bindTargetKey,
} from "../../../../main/typescript/evidence/judge-bindings";
import { planGeneratorCodeDigest } from "../../../../main/typescript/protocol/code-digests";
import { expectedEscrowRuntimeDigest } from "../../../../main/typescript/ledgers/evm/escrow-runtime";
import {
  contractAddress,
  signLegacyTransaction,
} from "../../../../main/typescript/ledgers/evm/legacy-transaction";

import {
  AresConfig,
  MigrationGranularity,
} from "../../../../main/typescript/protocol/ares-cfg";
import { keccak256Bytes } from "../../../../main/typescript/cryptography/canonical";
import { MemberKeyPair } from "../../../../main/typescript/cryptography/crypto";
import {
  QuorumRoundPolicy,
  MemberRuntime,
} from "../../../../main/typescript/protocol/run";
import {
  ORACLE_OPERATOR_IDENTITY,
  OracleScenarioMetadata,
} from "../../../../main/typescript/ledgers/oracle-scenario";
import {
  DEFAULT_TOKEN_HOLDERS,
  TokenScenarioMetadata,
  TokenScenarioToken,
  tokenContractId,
  tokenNamespaceNames,
} from "../../../../main/typescript/ledgers/token-scenario";
import {
  BuiltEvalScenario,
  ConflictInjectingReader,
  EvalAsset,
  EvalScenarioVariables,
  agreementMembersOf,
  returnedBindingMembers,
  checkEvalVariables,
  evalMemberIdsOf,
  evalRoundsPolicyOf,
  oracleGridOf,
  recordTokenScope,
  tokenHoldersOf,
} from "./eval-scenario";
import {
  KvContractDeployment,
  LedgerDescriptor,
  NodeLedgerBinding,
  NodeLedgerFacade,
  TokenContractDeployment,
  nodeAdapterSetFor,
} from "../../../../main/typescript/ledgers/adapter-registry";
import {
  EvmReceipt,
  EvmSigner,
  IEvmTransactionSigner,
  JsonRpcEscrow,
  signerFromKey,
} from "../../../../main/typescript/ledgers/evm/json-rpc-escrow";
import {
  FetchLike,
  JsonRpcClient,
  JsonRpcTransport,
  quantityOf,
} from "../../../../main/typescript/ledgers/evm/json-rpc-client";
import {
  JsonRpcKvNamespace,
  JsonRpcMigrationToken,
} from "../../../../main/typescript/ledgers/evm/json-rpc-capable";
import {
  EntryPointCost,
  JsonRpcTargetLedger,
} from "../../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import {
  ReceiptWaiting,
  receiptAttemptsOf,
} from "../../../../main/typescript/ledgers/evm/json-rpc-kv-store";
import {
  encodeCall,
  functionSelector,
} from "../../../../main/typescript/ledgers/evm/abi";
import { ESCROW_SIGNATURES } from "../../../../main/typescript/ledgers/evm/escrow-calls";
import {
  bytesToHex,
  hexToBytes,
  normalizeAddress,
} from "../../../../main/typescript/ledgers/evm/hex";

/** The name of the builder in the messages of its refusals. */
const BUILDER = "buildEvalNodeScenario";

/**
 * How the node is named in the two roles a scenario gives it, as the
 * configuration of the run carries them: the ledger of the source contracts,
 * and the ledger of the escrow. On one node both are the same chain.
 */
export const NODE_SOURCE_LEDGER_ID = "node-source";
export const NODE_TARGET_LEDGER_ID = "node-target";

/** The contract ids of the deployed contracts, as the descriptors of the Besu side name them. */
const ESCROW_CONTRACT_ID = "AresEscrow";
const kvContractId = (namespace: string): string => `AresKVStore-${namespace}`;

/**
 * How many transactions the seeding of a token has in flight at once, at
 * most, when the options name no number: one. A mint is in flight from its
 * send to its receipt, so with one in flight the next goes out only once
 * the node mined the one before, and each lands in a block of its own.
 * Several in flight reach the node closer together than it mines them, and
 * several land in one block. On a machine whose processors are all busy the
 * pool of the node (anvil 1.5.1) then leaves the mints that follow queued
 * behind nonces it has already mined: nothing mines them from then on, and
 * the build waits out the whole wait for a receipt (receiptWaitMs) before
 * it fails. That was seen with a token of a hundred holders, in many of
 * the scenarios built under that load, and in none with one in flight. The
 * seeding is outside what a run measures, so nothing is gained by sending
 * faster.
 */
const DEFAULT_SEED_CONCURRENCY = 1;

/**
 * The pause between two readings of a receipt on the node, in milliseconds.
 * A local node mines a transaction as it takes it, but answers the send
 * before the receipt can be read: on anvil the receipt is readable a
 * millisecond or two after the answer. A reader that pauses 50 ms between
 * two readings (the default of the ledger, a fit for a chain whose blocks
 * take seconds) then waits the pause out for a receipt that was there almost
 * at once, once for every transaction that is awaited.
 */
const DEFAULT_RECEIPT_PAUSE_MS = 2;

/**
 * How long the readings of a receipt go on, in milliseconds, when the
 * options of a scenario name no other wait: as long as the ledger allows by
 * default (200 readings of 50 ms).
 */
const RECEIPT_WAIT_MS = 10_000;

/** How many transactions the report of a run reads at once, at most, from a ledger that keeps not what it sent. */
const DEFAULT_COST_READ_CONCURRENCY = 64;

/**
 * How many views one request to the node carries when something of the
 * evaluation reads a node outside a run, the store of the baseline when
 * its state is read back, and what an option of the scenario names when it
 * lets the run itself batch its reads. The local node answers a batch
 * together, and a hundred views cost it a fraction of what a hundred
 * requests cost; the client cuts a longer batch anyway.
 */
export const NODE_READ_BATCH_SIZE = 100;

/** The roles of the accounts a scenario acts through on the node, beside the members of its committee. */
export type NodeAccountRole = "issuer" | "writer";

/**
 * A key derived from a name: the 32 bytes of a keccak-256 digest, checked
 * to be a key the curve takes (the chance that a digest is not one is too
 * small to be told apart from zero, and a refusal is better than a signature
 * that cannot be made).
 */
function keyOf(kind: string, name: string): Uint8Array {
  const privateKey = keccak256Bytes({ kind, name });
  if (!secp256k1.privateKeyVerify(privateKey)) {
    throw new Error(
      `eval node scenario: the key derived for the ${kind} ${name} is not one secp256k1 takes`,
    );
  }
  return new Uint8Array(privateKey);
}

/**
 * An account of a scenario on the node, by role, whose key derives from the
 * role alone. The issuer mints the tokens, writes the namespaces, and signs
 * the snapshot and the decommission of each contract. The writer is used
 * by the separate baseline and as probe recipient. Escrow transactions
 * use the target keys of the members, with the leader relaying.
 */
export function nodeAccount(role: NodeAccountRole): EvmSigner {
  return signerFromKey(keyOf("ares-node-account", role));
}

/**
 * The scenario source key, distinct from the funded controller on the node.
 */
export function nodeMemberKeyPair(memberId: string): MemberKeyPair {
  const privateKey = Buffer.from(keyOf("ares-node-source-member", memberId));
  return {
    memberId,
    privateKey,
    publicKey: new Uint8Array(secp256k1.publicKeyCreate(privateKey)),
  };
}

/** Funded target controller used exclusively in the local evaluation. */
export function nodeMemberSigner(memberId: string): EvmSigner {
  return signerFromKey(keyOf("ares-node-member", memberId));
}

/** The cut-off of a scenario on a node, and what it still asks of the chain. */
export interface NodeCutOff {
  /** The height the members read at: the block of the last snapshot. */
  readonly cutoffHeight: number;
  /** The blocks the node must still produce above the cut-off before a reader may extract. */
  readonly unconfirmedBlocks: number;
}

/**
 * The cut-off of a scenario from the block of its last snapshot, the tip of
 * the node and the confirmation buffer of the configuration. The cut-off
 * height is that block, the highest at which every contract committed the
 * state it holds. The buffer is honoured the way the readers check it: a
 * reader extracts only once the source lies `confirmationBufferDepth` blocks
 * past the cut-off, so what is missing is the difference, and nothing once
 * the node lies deep enough. The simulation needs none of this: every
 * transaction of a simulated ledger is a block, and its cut-off is the tip.
 */
export function nodeCutOffOf(
  snapshotBlock: number,
  tip: number,
  confirmationBufferDepth: number,
): NodeCutOff {
  return {
    cutoffHeight: snapshotBlock,
    unconfirmedBlocks: Math.max(
      0,
      confirmationBufferDepth - (tip - snapshotBlock),
    ),
  };
}

/** One transaction of the seeding: the contract it calls, its calldata, and the gas limit it is signed with. */
interface NodeCall {
  readonly to: string;
  readonly data: Uint8Array;
  readonly gasLimit: bigint;
}

/**
 * Runs `worker` over `items`, at most `limit` at a time. The results come
 * back in the order of the items, and a worker that fails stops the others
 * from taking another item: what failed once is not to be sent again.
 */
async function inFlight<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let stopped = false;
  const runners: Promise<void>[] = [];
  const slots = Math.min(Math.max(1, limit), items.length);
  for (let slot = 0; slot < slots; slot += 1) {
    runners.push(
      (async () => {
        while (!stopped && next < items.length) {
          const index = next;
          next += 1;
          try {
            results[index] = await worker(items[index], index);
          } catch (error) {
            stopped = true;
            throw error;
          }
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

/**
 * Sends transactions under the consecutive nonces of `signer`, at most
 * `concurrency` of them in flight, and returns their receipts, in the order
 * their sends completed. A transaction is in flight from its send to its
 * receipt: each is held until the node gave that receipt, and only then
 * does a runner take the next call. The first is sent alone: it is the one
 * through which the client reads the nonce and the price of gas of the
 * signer, which it then keeps, so that those that follow take their nonces
 * from one counter and no two are signed alike. A transaction that reverted
 * is the error the client raises for it.
 */
async function sendInFlight(
  client: JsonRpcEscrow,
  signer: EvmSigner,
  calls: readonly NodeCall[],
  concurrency: number,
): Promise<readonly EvmReceipt[]> {
  const receipts: Promise<EvmReceipt>[] = [];
  const send = async (call: NodeCall): Promise<void> => {
    const { receipt } = await client.submit(
      signer,
      call.to,
      call.data,
      call.gasLimit,
    );
    receipts.push(receipt);
    await receipt;
  };
  const [first, ...rest] = calls;
  if (first !== undefined) {
    await send(first);
    await inFlight(rest, concurrency, send);
  }
  return Promise.all(receipts);
}

/** The estimate the node gives a call, as a count of gas. */
async function estimateGasOf(
  rpc: JsonRpcClient,
  from: string,
  to: string,
  data: Uint8Array,
): Promise<bigint> {
  const estimate = await rpc.call<unknown>("eth_estimateGas", [
    {
      from: normalizeAddress(from),
      to: normalizeAddress(to),
      data: bytesToHex(data),
    },
  ]);
  return quantityOf(estimate, "the estimate of gas");
}

/**
 * The gas limit the client of the node gives a transaction whose estimate
 * is `estimate`: a fifth more than the estimate, and the base cost of a
 * transaction on top (json-rpc-escrow.ts takes the same).
 */
function gasLimitOfEstimate(estimate: bigint): bigint {
  return (estimate * 12n) / 10n + 21_000n;
}

/** The UTF-8 bytes of a text, as the ABI takes a string. */
function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

/** What the seeding sends through: one client for the account that signs, so that its nonces follow one another. */
interface Seeding {
  readonly client: JsonRpcEscrow;
  readonly rpc: JsonRpcClient;
  readonly issuer: EvmSigner;
  readonly concurrency: number;
}

/**
 * Mints the balance of every holder of a token, in the issuer's name. The
 * mints are in flight up to the bound of the seeding, one unless the caller
 * raises it; each is signed with the gas limit of the first mint of the
 * token, estimated while the token holds nothing: the first mint writes the
 * most, as it turns the supply, the list of holders and their indexes from
 * zero.
 */
async function mintsInFlight(
  seeding: Seeding,
  token: TokenScenarioToken,
): Promise<readonly EvmReceipt[]> {
  const holder = token.holders[0];
  if (holder === undefined) {
    throw new Error(`${BUILDER}: the token ${token.namespace} has no holder`);
  }
  const mintOf = (to: string, amount: bigint): Uint8Array =>
    encodeCall("mint(address,uint256)", [to, amount]);
  const gasLimit = gasLimitOfEstimate(
    await estimateGasOf(
      seeding.rpc,
      seeding.issuer.address,
      token.address,
      mintOf(holder.address, holder.balance),
    ),
  );
  return sendInFlight(
    seeding.client,
    seeding.issuer,
    token.holders.map((entry) => ({
      to: token.address,
      data: mintOf(entry.address, entry.balance),
      gasLimit,
    })),
    seeding.concurrency,
  );
}

/** What the seeding of a source leaves: the contracts it deployed, and the block of its last snapshot. */
interface SeededSource {
  readonly transactions: number;
  readonly lastSnapshotBlock: number;
}

/**
 * Deploys the tokens of the source and seeds them: every holder is minted
 * their balance, then the token takes its snapshot. Fills the scope and the
 * state the target is expected to hold, as the simulation does.
 */
async function seedTokensOnNode(
  seeding: Seeding,
  url: string,
  chainId: number,
  receiptWaiting: ReceiptWaiting,
  creationCode: Uint8Array,
  probeRecipient: string,
  contracts: number,
  holdersPerContract: number,
  scope: string[],
  expectedFinalState: Record<string, string>,
): Promise<
  SeededSource & {
    readonly deployments: readonly TokenContractDeployment[];
    readonly tokens: readonly TokenScenarioToken[];
    readonly entries: number;
  }
> {
  const addresses: string[] = [];
  // One deployment after another: each reads the issuer's nonce off the node,
  // and the address of the contract follows from it. Each waits for its
  // receipt as the scenario waits, and so does the token it deploys.
  for (let index = 0; index < contracts; index += 1) {
    const deployed = await JsonRpcMigrationToken.deploy(
      {
        ledgerId: NODE_SOURCE_LEDGER_ID,
        url,
        chainId,
        issuer: seeding.issuer,
        probeRecipient,
        deployer: seeding.issuer,
        receiptWaiting,
      },
      creationCode,
    );
    addresses.push(deployed.token.contractAddress);
  }
  const tokens: TokenScenarioToken[] = tokenNamespaceNames(contracts).map(
    (namespace, index) => ({
      namespace,
      contractId: tokenContractId(namespace),
      address: addresses[index] as string,
      holders: tokenHoldersOf(namespace, holdersPerContract),
    }),
  );
  const entries = recordTokenScope(tokens, scope, expectedFinalState);
  let transactions = 0;
  let lastSnapshotBlock = 0;
  for (const token of tokens) {
    transactions += (await mintsInFlight(seeding, token)).length;
    // The snapshot of the token: the commitment the members read against.
    const snapshot = await seeding.client.send(
      seeding.issuer,
      token.address,
      encodeCall("snapshot()", []),
    );
    transactions += 1;
    lastSnapshotBlock = Number(snapshot.blockNumber);
  }
  return {
    transactions,
    lastSnapshotBlock,
    tokens,
    entries,
    deployments: tokens.map((token) => ({
      name: token.namespace,
      contractId: token.contractId,
      address: token.address,
      issuer: seeding.issuer.address,
    })),
  };
}

/**
 * Deploys the namespaces of the oracle and seeds them: one record per
 * transaction, in the order of the sorted keys of the scope, then the
 * snapshot of each store.
 */
async function seedOracleOnNode(
  seeding: Seeding,
  url: string,
  chainId: number,
  receiptWaiting: ReceiptWaiting,
  creationCode: Uint8Array,
  namespaces: readonly string[],
  scope: readonly string[],
  expectedFinalState: Readonly<Record<string, string>>,
): Promise<
  SeededSource & {
    readonly deployments: readonly KvContractDeployment[];
  }
> {
  const deployments: KvContractDeployment[] = [];
  for (const namespace of namespaces) {
    // The deployment, and the namespace it deploys, wait for their receipts
    // as the scenario waits.
    const deployed = await JsonRpcKvNamespace.deploy(
      {
        ledgerId: NODE_SOURCE_LEDGER_ID,
        url,
        chainId,
        operator: seeding.issuer,
        deployer: seeding.issuer,
        receiptWaiting,
      },
      creationCode,
    );
    deployments.push({
      name: namespace,
      contractId: kvContractId(namespace),
      address: deployed.store.contractAddress,
    });
  }
  const addressOf = new Map(
    deployments.map((deployment) => [deployment.name, deployment.address]),
  );
  let transactions = 0;
  for (const namespaced of scope) {
    const separator = namespaced.indexOf("/");
    const address = addressOf.get(namespaced.slice(0, separator));
    if (address === undefined) {
      throw new Error(
        `${BUILDER}: the key ${namespaced} names no deployed namespace`,
      );
    }
    await seeding.client.send(
      seeding.issuer,
      address,
      encodeCall("put(string,string)", [
        utf8(namespaced.slice(separator + 1)),
        utf8(expectedFinalState[namespaced] as string),
      ]),
    );
    transactions += 1;
  }
  let lastSnapshotBlock = 0;
  for (const deployment of deployments) {
    const snapshot = await seeding.client.send(
      seeding.issuer,
      deployment.address as string,
      encodeCall("snapshot()", []),
    );
    transactions += 1;
    lastSnapshotBlock = Number(snapshot.blockNumber);
  }
  return { transactions, lastSnapshotBlock, deployments };
}

export interface EvalNodeScenarioOptions {
  /** Pre-provisioned binding returns; all invitees when absent. */
  readonly bindingMembers?: readonly string[];
  /** Trusted build pin, for deployments not using the package's Foundry artifact. */
  readonly expectedRuntimeCodeDigest?: string;
  /** The URL of the JSON-RPC interface of the node. */
  readonly url: string;
  /** The identifier of the chain, as its transactions are signed for it (EIP-155); the node must serve it. */
  readonly chainId: number;
  /** The creation code of the migration escrow (AresEscrow), as the compiler emitted it. */
  readonly escrowCreationCode: Uint8Array;
  /** The creation code of the example token (AresMigrationToken); it is needed when the asset is the token. */
  readonly tokenCreationCode?: Uint8Array;
  /** The creation code of the key-value store (AresKVStore); it is needed when the asset is the oracle. */
  readonly kvStoreCreationCode?: Uint8Array;
  /**
   * The confirmation buffer of the configuration (d in the paper): the
   * blocks a reader asks the source to lie above the cut-off height before
   * it extracts. None when omitted, as in the simulation.
   */
  readonly confirmationBufferDepth?: number;
  /**
   * How many transactions the seeding of a token has in flight at once, at
   * most: one when omitted. A transaction is in flight from its send to its
   * receipt, so with one the next mint goes out only once the node mined
   * the one before, and each lands in a block of its own. With several in
   * flight several land in one block, and on a machine whose processors are
   * busy the pool of the node then wedges behind the nonces it has already
   * mined: the mints that follow are never mined, and the build waits out
   * the whole wait for a receipt (receiptWaitMs) before it fails. That is
   * why the default is one. A caller may raise it on a machine at rest; the
   * seeding is outside the timed window of a run, so nothing measured is
   * gained by it.
   */
  readonly seedConcurrency?: number;
  /**
   * The pause between two readings of a receipt on the node, in
   * milliseconds; 2 when omitted. A local node answers the send of a
   * transaction before its receipt can be read, and has it a millisecond or
   * two later: the pause of 50 ms the ledger takes by default, a fit for a
   * chain whose blocks take seconds, would be waited out once per
   * transaction the run awaits. Every client of the scenario takes the
   * pause, the capabilities of the source included.
   */
  readonly receiptPauseMs?: number;
  /**
   * How long the readings of a receipt go on, in milliseconds, before the
   * transaction is reported lost; 10,000 when omitted. On a machine busy
   * with other work a transaction of the node can take longer than that: a
   * scenario that may run on one asks for a longer wait, as the factory of
   * a cell of the evaluation does. Every client of the scenario takes the
   * wait.
   */
  readonly receiptWaitMs?: number;
  /**
   * How the requests that no measured number passes through reach the
   * node: through the global fetch ("fetch", the default), or over the
   * connections the http module of Node keeps open ("http"). The seeding
   * takes it: the same request to a local node costs about a third over a
   * kept connection, and nothing else changes, not what is sent, nor the
   * waiting.
   */
  readonly transport?: JsonRpcTransport;
  /**
   * How the requests that a reported number passes through reach the node,
   * those of the escrow of the run and of what is timed beside it: the
   * same transports as `transport`, and `transport` itself when omitted.
   * A figure measured over a cheaper client is not the figure the reports
   * hold so far.
   */
  readonly measuredTransport?: JsonRpcTransport;
  /**
   * How many views one request to the node carries when the escrow of the
   * run reads many that depend on nothing, its final state and the entries
   * it holds; one when omitted, a request a view, as the run always read
   * them. The reads are then shorter inside the timed window of a run too.
   * The node must answer a batch of requests, as the local node does.
   */
  readonly readBatchSize?: number;
  /**
   * Expected config endorsers, not the immutable controller set of the
   * deployment. B1 requires that set to match the returned bindings.
   */
  readonly agreementMembers?: readonly string[];
}

/** How a scenario on a node waits for the receipt of a transaction: the pause and the wait its options name, and the readings the wait holds. */
export interface NodeReceiptWaiting extends ReceiptWaiting {
  /** How many readings of a receipt the wait holds: what the client of the node takes. */
  readonly receiptAttempts: number;
}

/**
 * How a scenario on a node waits for the receipt of a transaction, from its
 * options: the pause between two readings (2 ms when omitted), how long the
 * readings go on (ten seconds when omitted), and the number of readings
 * the wait holds, which is what the client of the node takes. One value
 * for every client of the scenario, so that all of them, and whatever is
 * timed beside the scenario, wait alike. A pause or a wait that is not a
 * positive number of milliseconds is refused.
 */
export function nodeReceiptWaitingOf(
  options: Pick<EvalNodeScenarioOptions, "receiptPauseMs" | "receiptWaitMs">,
): NodeReceiptWaiting {
  const receiptPauseMs = options.receiptPauseMs ?? DEFAULT_RECEIPT_PAUSE_MS;
  if (!Number.isFinite(receiptPauseMs) || receiptPauseMs <= 0) {
    throw new Error(
      `${BUILDER}: the pause between two readings of a receipt is a positive number of milliseconds`,
    );
  }
  const receiptWaitMs = options.receiptWaitMs ?? RECEIPT_WAIT_MS;
  if (!Number.isFinite(receiptWaitMs) || receiptWaitMs <= 0) {
    throw new Error(
      `${BUILDER}: the wait for a receipt is a positive number of milliseconds`,
    );
  }
  return {
    receiptPauseMs,
    receiptWaitMs,
    // The count every adapter makes of the same pause and wait.
    receiptAttempts: receiptAttemptsOf({ receiptPauseMs, receiptWaitMs }),
  };
}

/**
 * Builds a complete evaluation scenario on an EVM node. Fresh per call: a
 * completed migration closes its source for writes, and every call deploys
 * new contracts, so every run rebuilds.
 *
 * The accounts of the scenario pay for what they send (nodeAccount,
 * nodeMemberSigner): the node must hold funds for them. The `direction` of
 * the variables names the cell and nothing more: on a node both sides are
 * the node, and the token is a source whichever pair the cell is named for.
 *
 * The transactions of the seeding (the mints and the snapshots, the records
 * and the snapshots) are the seed count of the scenario, as they are in the
 * simulation; the deployments are not, as they are none there.
 */
export async function buildEvalNodeScenario(
  variables: EvalScenarioVariables,
  options: EvalNodeScenarioOptions,
): Promise<BuiltEvalScenario> {
  const asset: EvalAsset = variables.asset ?? "oracle";
  const holdersPerContract =
    variables.holdersPerContract ?? DEFAULT_TOKEN_HOLDERS;
  checkEvalVariables(variables, BUILDER);
  const confirmationBufferDepth = options.confirmationBufferDepth ?? 0;
  if (
    !Number.isInteger(confirmationBufferDepth) ||
    confirmationBufferDepth < 0
  ) {
    throw new Error(
      `${BUILDER}: the confirmation buffer is a non-negative number of blocks`,
    );
  }
  const migrationGranularity: MigrationGranularity =
    variables.migrationGranularity ?? "packed";
  // How every client of the scenario waits for the receipt of a transaction
  // it sends: one value, in the two forms its takers read it. The pause and
  // the readings, for the clients of the node, the seeding and the escrow;
  // the pause and the wait, for what takes a waiting: the deployment of the
  // source contracts, the capabilities of the source, and the facade of the
  // node, for whatever is timed beside the runs.
  const waiting = nodeReceiptWaitingOf(options);
  const receiptReadings = {
    receiptPauseMs: waiting.receiptPauseMs,
    receiptAttempts: waiting.receiptAttempts,
  };
  const receiptWaiting: ReceiptWaiting = {
    receiptPauseMs: waiting.receiptPauseMs,
    receiptWaitMs: waiting.receiptWaitMs,
  };
  const memberIds = evalMemberIdsOf(variables.committeeSize);
  const issuer = nodeAccount("issuer");
  const probeRecipient = nodeAccount("writer").address;
  const { url, chainId } = options;
  // How the requests reach the node: those nothing measured passes through
  // take the transport of the options; those a reported number passes
  // through take the transport named for what is measured. The escrow of
  // the run reads a view a request unless told to batch them.
  const transport = options.transport ?? "fetch";
  const measuredTransport = options.measuredTransport ?? transport;
  const readBatchSize = options.readBatchSize ?? 1;

  // ---- Deploy and seed the source -------------------------------------------
  const scope: string[] = [];
  const expectedFinalState: Record<string, string> = {};
  const seeding: Seeding = {
    client: new JsonRpcEscrow({ url, chainId, transport, ...receiptReadings }),
    rpc: new JsonRpcClient({ url, transport }),
    issuer,
    concurrency: options.seedConcurrency ?? DEFAULT_SEED_CONCURRENCY,
  };
  let seeded: SeededSource;
  let sourceContracts: Pick<LedgerDescriptor["contracts"], "kv" | "tokens">;
  let oracle: OracleScenarioMetadata = {
    records: 0,
    recordKeys: [],
    nonceKeys: [],
  };
  let token: TokenScenarioMetadata | null = null;
  if (asset === "token") {
    const creationCode = options.tokenCreationCode;
    if (creationCode === undefined) {
      throw new Error(
        `${BUILDER}: ASSET=token deploys the example token, and no creation code of AresMigrationToken was given`,
      );
    }
    const seededTokens = await seedTokensOnNode(
      seeding,
      url,
      chainId,
      receiptWaiting,
      creationCode,
      probeRecipient,
      variables.contracts,
      holdersPerContract,
      scope,
      expectedFinalState,
    );
    seeded = seededTokens;
    sourceContracts = { kv: [], tokens: seededTokens.deployments };
    token = {
      holdersPerContract,
      tokens: seededTokens.tokens,
      entries: seededTokens.entries,
    };
  } else {
    const creationCode = options.kvStoreCreationCode;
    if (creationCode === undefined) {
      throw new Error(
        `${BUILDER}: ASSET=oracle deploys the key-value store, and no creation code of AresKVStore was given`,
      );
    }
    const grid = oracleGridOf(
      variables.keys,
      variables.contracts,
      scope,
      expectedFinalState,
    );
    const seededOracle = await seedOracleOnNode(
      seeding,
      url,
      chainId,
      receiptWaiting,
      creationCode,
      grid.names,
      scope,
      expectedFinalState,
    );
    seeded = seededOracle;
    sourceContracts = { kv: seededOracle.deployments };
    oracle = {
      records: variables.keys,
      recordKeys: grid.recordKeys,
      nonceKeys: grid.nonceKeys,
    };
  }

  // ---- Cut-off ---------------------------------------------------------------
  // The block of the last snapshot, confirmed as deep as the buffer asks: the
  // local node mines a block on request, so the source lies deep enough by
  // the time the scenario is returned, and a reader extracts at once.
  const cutOff = nodeCutOffOf(
    seeded.lastSnapshotBlock,
    Number(await seeding.client.blockNumber()),
    confirmationBufferDepth,
  );
  for (let block = 0; block < cutOff.unconfirmedBlocks; block += 1) {
    await seeding.rpc.call("evm_mine", []);
  }
  const confirmed = Number(await seeding.client.blockNumber());
  if (
    nodeCutOffOf(cutOff.cutoffHeight, confirmed, confirmationBufferDepth)
      .unconfirmedBlocks > 0
  ) {
    throw new Error(
      `${BUILDER}: the node lies ${confirmed - cutOff.cutoffHeight} block(s) above the cut-off height ${cutOff.cutoffHeight}, and the confirmation buffer asks for ${confirmationBufferDepth}`,
    );
  }

  // ---- The escrow of the target ---------------------------------------------
  // Compute the CREATE address but do not deploy. The controllers do not
  // depend on who will return an endorsement after inspecting the instance.
  const participants = returnedBindingMembers(
    memberIds,
    options.bindingMembers,
  );
  const agreementMembers =
    options.agreementMembers === undefined
      ? participants
      : agreementMembersOf(variables, options.agreementMembers, BUILDER);
  const leader = nodeMemberSigner(memberIds[0]);
  const migratorAddress = contractAddress(
    leader.address,
    await seeding.client.nonceOf(leader.address),
  );
  if (migrationGranularity === "full")
    throw new Error("No escrow implementation for full granularity");
  const expectedCode =
    options.expectedRuntimeCodeDigest ??
    expectedEscrowRuntimeDigest(
      migrationGranularity,
      variables.globalTimeoutHeight,
    );
  const voteSelectors = new Set(
    [ESCROW_SIGNATURES.prepare, ESCROW_SIGNATURES.approve].map((s) =>
      bytesToHex(functionSelector(s)),
    ),
  );
  const targetSigner = (id: string): IEvmTransactionSigner => {
    const account = nodeMemberSigner(id);
    return {
      address: account.address,
      sign: (transaction, chain) => {
        if (
          chain !== chainId ||
          transaction.to !== migratorAddress ||
          transaction.value !== 0n ||
          !voteSelectors.has(bytesToHex(transaction.data.subarray(0, 4)))
        ) {
          throw new Error(
            "Member signer only authorizes votes at its migrator",
          );
        }
        return signLegacyTransaction(transaction, chain, account.privateKey);
      },
    };
  };
  const escrow = JsonRpcTargetLedger.reserve(
    {
      escrowAddress: migratorAddress,
      expectedCodeDigest: expectedCode,
      ledgerId: NODE_TARGET_LEDGER_ID,
      url,
      chainId,
      committee: participants,
      quorum: variables.quorumSize,
      migrationGranularity,
      ...(variables.globalTimeoutHeight === undefined
        ? {}
        : { globalTimeoutHeight: variables.globalTimeoutHeight }),
      signers: Object.fromEntries(
        participants.map((id) => [id, targetSigner(id)]),
      ),
      extraSigners: Object.fromEntries(
        participants.map((id) => [id, nodeMemberSigner(id)]),
      ),
      writer: leader,
      transport: measuredTransport,
      readBatchSize,
      ...receiptReadings,
    },
    options.escrowCreationCode,
  );

  // ---- Descriptors and adapters ---------------------------------------------
  // The binding carries the waiting: the capabilities the registry builds
  // over the source wait that way for the decommission and the probe write.
  const binding: NodeLedgerBinding = {
    url,
    chainId,
    operator: issuer,
    probeRecipient,
    receiptWaiting,
  };
  const sourceDescriptor: LedgerDescriptor = {
    kind: "besu",
    ledgerId: NODE_SOURCE_LEDGER_ID,
    endpoints: [url],
    contracts: {
      ...sourceContracts,
      // The source holds no escrow: every escrow call on it is refused.
      escrow: { contractId: ESCROW_CONTRACT_ID },
    },
  };
  const targetDescriptor: LedgerDescriptor = {
    kind: "besu",
    ledgerId: NODE_TARGET_LEDGER_ID,
    endpoints: [url],
    contracts: {
      kv: [],
      escrow: {
        contractId: ESCROW_CONTRACT_ID,
        address: escrow.escrowAddress(),
      },
    },
  };
  const source = nodeAdapterSetFor(sourceDescriptor, binding);
  const target = nodeAdapterSetFor(targetDescriptor, binding, escrow);

  // ---- Committee, configuration, readers ------------------------------------
  const keyPairs: Record<string, MemberKeyPair> = {};
  const pubKeyring: Record<string, Uint8Array> = {};
  for (const id of memberIds) {
    keyPairs[id] = nodeMemberKeyPair(id);
    pubKeyring[id] = keyPairs[id].publicKey;
  }
  const byzantine =
    variables.conflicts > 0 ? memberIds[memberIds.length - 1] : undefined;
  const members: MemberRuntime[] = memberIds.map((id) => {
    const reader = source.createReader({ readerId: id, keyPair: keyPairs[id] });
    return {
      memberId: id,
      keyPair: keyPairs[id],
      reader:
        byzantine === id
          ? new ConflictInjectingReader(
              reader,
              scope.slice(0, variables.conflicts),
            )
          : reader,
    };
  });

  const proposal = {
    migrationId: `ares-eval-node-${randomUUID()}`,
    migratorAddress,
    sourceLedgerId: NODE_SOURCE_LEDGER_ID,
    targetLedgerId: NODE_TARGET_LEDGER_ID,
    committee: memberIds,
    scope,
    cutoffHeight: cutOff.cutoffHeight,
    confirmationBufferDepth,
    endorsementQuorumSize: variables.quorumSize,
    // The identity map of the simulation: source users equal target users,
    // the holders keep their addresses, and the operator of the oracle is
    // mapped too, for the re-grant of its role.
    identityMap: {
      "ares-eval-user": "ares-eval-user",
      ...(asset === "oracle" && {
        [ORACLE_OPERATOR_IDENTITY]: ORACLE_OPERATOR_IDENTITY,
      }),
    },
    escrowCodeDigest: expectedCode,
    planGeneratorDigest: planGeneratorCodeDigest(),
    migrationGranularity,
    ...((variables.batchSize ?? variables.stageBatchSize) === undefined
      ? {}
      : { batchSize: variables.batchSize ?? variables.stageBatchSize }),
    ...(variables.viewCheck === undefined
      ? {}
      : { viewCheck: variables.viewCheck }),
    ...(variables.globalTimeoutHeight === undefined
      ? {}
      : { timeouts: { deltaGHeight: variables.globalTimeoutHeight } }),
  } satisfies AresConfig;
  const invitation = migrationInvitation(proposal);
  const config: AresConfig = {
    ...proposal,
    targetKeyBindings: participants.map((id) =>
      bindTargetKey(invitation, keyPairs[id], nodeMemberSigner(id).address),
    ),
  };
  const roundsPolicy: QuorumRoundPolicy | undefined =
    evalRoundsPolicyOf(variables);

  return {
    variables,
    agreementMembers,
    config,
    members: members.map((member) => ({
      ...member,
      expectedInstance: { ...invitation },
      expectedRuntimeCodeDigest: expectedCode,
    })),
    keyPairs,
    pubKeyring,
    source,
    target,
    sourceDescriptor,
    targetDescriptor,
    expectedFinalState,
    sourceSeedTxCount: seeded.transactions,
    roundsPolicy,
    conflictKeys:
      variables.conflicts > 0 ? scope.slice(0, variables.conflicts) : [],
    asset,
    oracle,
    token,
    // What is timed beside the runs, the baseline of the single operator,
    // reaches the node as the escrow of the run does.
    measuredTransport,
    // What the harness reads once a run is over: the final state of the
    // escrow through the reading of a reader outside a run.
    settledFinalState: () => escrow.settledFinalState(),
  };
}

/**
 * The final state of the escrow of a scenario, for what the harness reads
 * once its run is over: its post-conditions and its checks of liveness. On
 * a node it is the reading of the ledger for a reader outside a run
 * (settledFinalState of the scenario): the same views at the same block,
 * several to a request, where the reading of the run is a request a view.
 * A scenario that has no such reading is read through its port, as every
 * scenario was.
 */
export async function finalStateAfterTheRun(
  scenario: BuiltEvalScenario,
): Promise<ReadonlyMap<string, string> | null> {
  const settled = scenario.settledFinalState;
  return settled === undefined
    ? scenario.target.target.finalState()
    : settled();
}

/** The cost of a run on the target of a scenario on a node, as the node measured it. */
export interface NodeTargetCosts {
  /** The transactions sent to the escrow: one per call of an entry point, a reverted one included. */
  readonly targetTxCount: number;
  /**
   * The bytes of the calldata of those transactions, as the node holds them.
   * A receipt counts gas, not bytes of state: what the escrow was given is
   * what crossed the wire to it, the four bytes of its selector included.
   */
  readonly targetWrittenBytes: number;
  /** The gas the transactions used. */
  readonly targetGasTotal: number;
  /** The gas by entry point of the escrow, in the names of the entry points; an entry point no transaction reached is left out. */
  readonly targetGasByMethod: Readonly<Record<string, number>>;
}

/** The gas of what was sent to an escrow on a node, as its ledger keeps it. */
export interface NodeGas {
  /** The transactions the ledger sent to the escrow, a reverted one included. */
  readonly txCount: number;
  /** The gas they used, in all. */
  readonly gasTotal: number;
  /** The gas by entry point of the escrow; an entry point no transaction reached is left out. */
  readonly gasByMethod: Readonly<Record<string, number>>;
}

/**
 * The gas of what was sent to an escrow on a node, over the costs its ledger
 * keeps (entryPointCosts): the transactions in all, and the gas of their
 * receipts in all and by entry point. Nothing here asks the node, as the
 * ledger holds the receipt of every transaction it sent. What a report
 * counts as the cost of a run is the whole of it over a ledger the scenario
 * deployed for that run, read once the run is over.
 */
export function nodeGasOf(costs: readonly EntryPointCost[]): NodeGas {
  const gasByMethod: Record<string, number> = {};
  let gasTotal = 0;
  for (const cost of costs) {
    const gas = Number(cost.receipt.gasUsed);
    gasTotal += gas;
    gasByMethod[cost.entryPoint] = (gasByMethod[cost.entryPoint] ?? 0) + gas;
  }
  return { txCount: costs.length, gasTotal, gasByMethod };
}

/** A transaction as the node holds it: the fields the cost of a run reads. */
interface NodeTransaction {
  readonly input?: unknown;
}

/** What the cost of a run reads off the ledger of the escrow: the costs it keeps, and the calldata it keeps when it does. */
type CostLedger = Pick<JsonRpcTargetLedger, "entryPointCosts"> &
  Partial<Pick<JsonRpcTargetLedger, "calldataBytesOf">>;

/**
 * The bytes of calldata of the transactions of the costs. The ledger keeps
 * what it sent (calldataBytesOf): when it knows every transaction, the
 * bytes are counted where they are and the node is asked for nothing. A
 * ledger that knows none, or not all, has the node read: what it holds for
 * each transaction, as many at once as the options say.
 */
async function calldataBytesOf(
  ledger: CostLedger,
  costs: readonly EntryPointCost[],
  url: string,
  options: {
    readonly fetchImpl?: FetchLike;
    readonly concurrency?: number;
  },
): Promise<number> {
  const kept = costs.map((cost) =>
    ledger.calldataBytesOf?.(cost.receipt.transactionHash),
  );
  if (
    kept.every(
      (bytes): bytes is number => bytes !== null && bytes !== undefined,
    )
  ) {
    return kept.reduce((sum, bytes) => sum + bytes, 0);
  }
  const rpc = new JsonRpcClient({
    url,
    fetchImpl: options.fetchImpl,
  });
  const calldataBytes = await inFlight(
    costs,
    options.concurrency ?? DEFAULT_COST_READ_CONCURRENCY,
    async (cost) => {
      const transaction = await rpc.call<NodeTransaction | null>(
        "eth_getTransactionByHash",
        [cost.receipt.transactionHash],
      );
      const input = transaction?.input;
      if (transaction === null || typeof input !== "string") {
        throw new Error(
          `nodeTargetCostsOf: the node holds no transaction ${cost.receipt.transactionHash}`,
        );
      }
      return hexToBytes(input).length;
    },
  );
  return calldataBytes.reduce((sum, bytes) => sum + bytes, 0);
}

/**
 * The cost of what was sent to the escrow of a ledger on a node so far, for
 * the cost figures of a report: the transactions, their calldata bytes and
 * their gas, in all and by entry point. Every transaction the ledger sent is
 * counted, with the gas of its receipt and with the bytes of the calldata
 * the ledger sent, which are what the node holds. Called after a run, it
 * gives the cost of the run; called again after the claims at packed
 * digest, it gives theirs too. Nothing is asked of the node whose ledger
 * keeps what it sent.
 */
export async function nodeTargetCostsOf(
  facade: NodeLedgerFacade,
  options: {
    /**
     * The fetch the reads of the transactions go through when the ledger
     * keeps not what it sent; the global one when omitted.
     */
    readonly fetchImpl?: FetchLike;
    /**
     * How many transactions are read at once, at most, from a ledger that
     * keeps not what it sent; 64 when omitted.
     */
    readonly concurrency?: number;
  } = {},
): Promise<NodeTargetCosts> {
  const ledger: CostLedger | undefined = facade.node;
  if (ledger === undefined) {
    throw new Error(
      `nodeTargetCostsOf: the ledger at ${facade.url} holds no escrow`,
    );
  }
  const costs = ledger.entryPointCosts();
  const gas = nodeGasOf(costs);
  return {
    targetTxCount: gas.txCount,
    targetWrittenBytes: await calldataBytesOf(
      ledger,
      costs,
      facade.url,
      options,
    ),
    targetGasTotal: gas.gasTotal,
    targetGasByMethod: gas.gasByMethod,
  };
}
