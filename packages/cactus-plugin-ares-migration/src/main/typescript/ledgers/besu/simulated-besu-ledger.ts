/*
 * Simulated Besu ledger: an IBesuLedgerFacade whose contract state lives
 * in-process (SimulatedKvLedgerCore). Method names and routing mirror the
 * Solidity contracts (src/main/typescript/contracts/): one deployment per
 * contract address, of three kinds.
 *
 *  - AresKVStore, one deployment per namespace: a put refreshes the root of
 *    the namespace on every write;
 *  - AresMigrationToken, the example ERC-20: a write costs a constant number
 *    of writes, and the root of its namespace is computed when it is asked
 *    for. The namespace of a token follows the wire format of the KV store:
 *    the key of a holder is its address as text, lowercase and 0x-prefixed,
 *    and its value is its balance as decimal text; a holder whose balance
 *    reaches zero leaves the namespace;
 *  - AresEscrow, one deployment.
 *
 * The KV store and the token implement IMigrationCapable: a snapshot commits
 * the root of their entries and their number at the height of the
 * transaction, the decommission closes them for good, and both are read back
 * at a height (snapshotState, isDecommissioned, decommissionHeight). The
 * capability() method hands out the MigrationCapableContract of capability.ts
 * over either, for the reader and the anchor of a run.
 *
 * A refusal is a SimulatedRevert: nothing of the transaction is applied, and
 * its reason names the refusal (the contract on a node reverts with its own
 * error). The caller of a transaction is the signer of the request: for the
 * escrow a member of the committee, for a token an account.
 *
 * The escrow deployment is given at construction: its committee, its quorum
 * and the migration granularity it stores, the constructor arguments of the
 * contract. Its entry points take the contract's arguments (numbers as
 * decimal strings, arrays as JSON); prepare and approve name the member
 * that calls. The facade holds no escrow logic of its own: it hands every
 * escrow call, transaction or view, to the protocol core's escrow (the
 * rules of escrow-rules.ts through InMemoryTargetLedger), so a refusal
 * arrives as an EscrowDisciplineError that carries the name of the
 * violation the contract reverts with.
 * finalGetAll and stagedGetAll are facade conveniences over the contract's
 * finalCount, finalKeyAt, finalGet and stagedEntry.
 *
 * Gas model (documented approximation, EIP-2029-flavoured):
 *   21_000 base per transaction
 *   + 16 per non-zero calldata byte
 *   + 20_000 per storage slot written (stage: the entry's slots, written
 *     once, at staging; commit: a fixed three slots, whatever the plan)
 * CALL (eth_call) costs no gas. TODO-MVP: replace with real receipts'
 * gasUsed once the contracts are compiled and deployed.
 *
 * TODO-MVP: simulation only, including the block stateRoot: the simulated
 * chain reports the KV namespace root as the block state root instead of a
 * full EVM state trie root. Image pin chosen for the eval CI:
 * ghcr.io/hyperledger/cacti/besu-all-in-one:v3.0.1.
 */

import {
  KvNamespaceStatus,
  SimulatedKvLedgerCore,
  SimulatedRevert,
  SimulatedTxRecord,
} from "../simulated/simulated-kv-core";
import {
  CapabilityReceipt,
  CapabilitySnapshot,
  CapabilityState,
  MigrationCapableContract,
} from "../capability";
import {
  GRANULARITY_CODES,
  PrepareTuple,
  finalHas,
  finalVerify,
  isStaged,
  stagedGet,
} from "../../migration/escrow-rules";
import { keccak256Hashing } from "../../cryptography/hashing";
import {
  EscrowDeployment,
  EscrowDisciplineError,
} from "../../migration/target-ledger";
import {
  BesuBlockInfo,
  BesuInvokeRequest,
  BesuInvokeResponse,
  IBesuLedgerFacade,
} from "./besu-client";

/** One simulated AresKVStore deployment. */
export interface SimulatedBesuKvDeployment {
  /** Contract address used to route invokeContract() calls. */
  readonly address: string;
  /** Namespace name the deployment's entries are namespaced under. */
  readonly namespaceName: string;
}

/** One simulated AresMigrationToken deployment. */
export interface SimulatedBesuTokenDeployment {
  /** Contract address used to route invokeContract() calls. */
  readonly address: string;
  /** The name of the token among the ledger's instances: the namespace of its holders. */
  readonly namespaceName: string;
  /** The account that mints: the issuer the constructor takes. */
  readonly issuer: string;
}

export interface SimulatedBesuLedgerOptions {
  readonly ledgerId: string;
  readonly kvDeployments: readonly SimulatedBesuKvDeployment[];
  /** The tokens deployed on the ledger; none when omitted. */
  readonly tokenDeployments?: readonly SimulatedBesuTokenDeployment[];
  readonly escrowAddress: string;
  /**
   * The escrow deployed at escrowAddress: its committee and its quorum.
   * Without it the ledger holds no escrow, and every escrow call is refused.
   */
  readonly escrow?: EscrowDeployment;
}

/** Gas model constants (see file header). */
const GAS_BASE_TX = 21_000;
const GAS_CALLDATA_NON_ZERO_BYTE = 16;
const GAS_STORAGE_WRITE = 20_000;

/** The constants the token declares (AresMigrationToken.sol). */
const TOKEN_NAME = "Ares Migration Token";
const TOKEN_SYMBOL = "AMT";
const TOKEN_DECIMALS = "18";

/** The address no holder has. */
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;

/** One more than the greatest uint256: an amount at or beyond it does not decode. */
const BEYOND_UINT256 = 1n << 256n;

/** The greatest uint256: an allowance of that size is never spent down. */
const MAX_UINT256 = BEYOND_UINT256 - 1n;

/** The route of a token: the contract's name and the instance of its holders. */
function routeOf(token: TokenState): Route {
  return {
    contractName: "AresMigrationToken",
    instanceName: token.deployment.namespaceName,
    token,
  };
}

/** The key order of the tree of the protocol core: byte-wise. */
function byKey(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** An address as the token keys its holders: lowercase text, 0x-prefixed. */
function addressOf(text: string, field: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) {
    throw new Error(`invalid-entry: ${field} is not an address`);
  }
  return text.toLowerCase();
}

/** A uint256 given as a decimal string (the wire form of an amount). */
function parseAmount(text: string, field: string): bigint {
  if (!/^\d+$/.test(text)) {
    throw new Error(`invalid-entry: ${field} is not a non-negative integer`);
  }
  const amount = BigInt(text);
  if (amount >= BEYOND_UINT256) {
    throw new Error(`invalid-entry: ${field} does not fit a uint256`);
  }
  return amount;
}

/** What the token keeps beside its balances, which are the entries of its instance. */
interface TokenState {
  readonly deployment: SimulatedBesuTokenDeployment;
  /** The holders, in the order they came to hold. */
  readonly holders: string[];
  /** The position of each holder in `holders` (1-based); absent when the address holds nothing. */
  readonly holderIndex: Map<string, number>;
  /** The allowance of a spender, by owner. */
  readonly allowances: Map<string, Map<string, bigint>>;
  /** What was minted; a transfer does not change it. */
  totalSupply: bigint;
}

/** What an entry point of the token leaves in its namespace. */
interface BalanceChange {
  /** The balances written, by holder. */
  readonly writes: ReadonlyMap<string, bigint>;
  /** The holders that leave the namespace. */
  readonly leaves: readonly string[];
}

/** Where a contract address routes: the instance that holds its state, and the token when the contract is one. */
interface Route {
  /** The name of the contract, as a request names it. */
  readonly contractName: string;
  /** The instance holding the state of the contract. */
  readonly instanceName: string;
  /** The token, when the contract is one; null for a KV store. */
  readonly token: TokenState | null;
}

function estimateGas(
  request: BesuInvokeRequest,
  tx: SimulatedTxRecord,
): number {
  const calldataBytes = request.params.join("").length;
  return (
    GAS_BASE_TX +
    calldataBytes * GAS_CALLDATA_NON_ZERO_BYTE +
    tx.storageWrites * GAS_STORAGE_WRITE
  );
}

/** A non-negative integer given as a decimal string (the wire form of a number). */
function parseCount(text: string, field: string): number {
  if (!/^\d+$/.test(text)) {
    throw new Error(`invalid-entry: ${field} is not a non-negative integer`);
  }
  return Number(text);
}

/** A JSON array of strings (the wire form of a proof, or of a list of members). */
function parseStringArray(json: string, field: string): readonly string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(`invalid-entry: ${field} is not JSON (${String(error)})`);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some((item: unknown) => typeof item !== "string")
  ) {
    throw new Error(`invalid-entry: ${field} is not a JSON string array`);
  }
  return parsed as readonly string[];
}

export class SimulatedBesuLedger implements IBesuLedgerFacade {
  public readonly ledgerId: string;
  private readonly core: SimulatedKvLedgerCore;
  private readonly routes = new Map<string, Route>();
  private readonly escrowAddress: string;
  /** Gas per executed SEND transaction, newest last. */
  private readonly gasByTxId = new Map<string, number>();

  constructor(options: SimulatedBesuLedgerOptions) {
    this.ledgerId = options.ledgerId;
    const tokens = options.tokenDeployments ?? [];
    const instanceNames = [
      ...options.kvDeployments.map((deployment) => deployment.namespaceName),
      ...tokens.map((deployment) => deployment.namespaceName),
    ];
    if (new Set(instanceNames).size !== instanceNames.length) {
      throw new Error(
        `SimulatedBesuLedger(${options.ledgerId}): two deployments share a namespace`,
      );
    }
    this.core = new SimulatedKvLedgerCore({
      ledgerId: options.ledgerId,
      kvInstanceNames: instanceNames,
      escrow: options.escrow && {
        ...options.escrow,
        migratorAddress: options.escrowAddress,
      },
    });
    for (const deployment of options.kvDeployments) {
      this.addRoute(deployment.address, {
        contractName: "AresKVStore",
        instanceName: deployment.namespaceName,
        token: null,
      });
    }
    for (const deployment of tokens) {
      this.addRoute(deployment.address, {
        contractName: "AresMigrationToken",
        instanceName: deployment.namespaceName,
        token: {
          deployment,
          holders: [],
          holderIndex: new Map(),
          allowances: new Map(),
          totalSupply: 0n,
        },
      });
    }
    this.escrowAddress = options.escrowAddress;
    if (this.routes.has(this.escrowAddress)) {
      throw new Error(
        `SimulatedBesuLedger(${options.ledgerId}): the escrow and another contract share the address ${this.escrowAddress}`,
      );
    }
  }

  private addRoute(address: string, route: Route): void {
    if (this.routes.has(address)) {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): duplicate contract address ${address}`,
      );
    }
    this.routes.set(address, route);
  }

  /** The underlying simulated ledger core (metrics / seeding access). */
  public get simulatedCore(): SimulatedKvLedgerCore {
    return this.core;
  }

  /** Total gas used by all SEND transactions so far. */
  public get totalGasUsed(): number {
    let total = 0;
    for (const gas of this.gasByTxId.values()) {
      total += gas;
    }
    return total;
  }

  /** Gas used grouped by contract method (cost breakdown input). */
  public gasByMethod(): Readonly<Record<string, number>> {
    const byMethod: Record<string, number> = {};
    for (const tx of this.core.transactions()) {
      const gas = this.gasByTxId.get(tx.txId) ?? 0;
      byMethod[tx.method] = (byMethod[tx.method] ?? 0) + gas;
    }
    return byMethod;
  }

  public async getBlock(
    blockNumber: number | "latest",
  ): Promise<BesuBlockInfo | null> {
    const height =
      blockNumber === "latest" ? this.core.currentHeight : blockNumber;
    if (height < 0 || height > this.core.currentHeight) {
      return null;
    }
    return {
      number: height,
      hash: `0x${this.core.namespaceRootAt(height)}`,
      // TODO-MVP: the simulated chain reports the KV namespace root as the
      // block state root instead of a full EVM state trie root.
      stateRoot: `0x${this.core.namespaceRootAt(height)}`,
    };
  }

  public async committedRootsAtHeight(
    height: number,
  ): Promise<readonly string[]> {
    if (height < 0 || height > this.core.currentHeight) {
      return [];
    }
    const block = await this.getBlock(height);
    if (block === null) {
      return [];
    }
    return [block.stateRoot, ...this.core.committedRootsAt(height)];
  }

  public async invokeContract(
    request: BesuInvokeRequest,
  ): Promise<BesuInvokeResponse> {
    const { contractAddress, invocationType, methodName, params } = request;
    if (contractAddress === this.escrowAddress) {
      return this.invokeEscrow(request, invocationType, methodName, params);
    }
    const route = this.routes.get(contractAddress);
    if (route === undefined) {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): no contract at ${contractAddress}`,
      );
    }
    return route.token === null
      ? this.invokeKv(request, route, invocationType, methodName, params)
      : this.invokeToken(
          request,
          route.token,
          invocationType,
          methodName,
          params,
        );
  }

  /**
   * The capability of one deployed KV store or token, as the reader and the
   * anchor of a run use it (capability.ts): its state, its snapshot and its
   * decommission, read at a height and sent through invokeContract.
   */
  public capability(
    options: SimulatedBesuCapabilityOptions,
  ): SimulatedBesuCapability {
    const route = this.routes.get(options.contractAddress);
    if (route === undefined) {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): no contract at ${options.contractAddress}`,
      );
    }
    return new SimulatedBesuCapability({
      ledgerId: this.ledgerId,
      core: this.core,
      contractName: route.contractName,
      contractAddress: options.contractAddress,
      instanceName: route.instanceName,
      operator: options.operator,
      probe: options.probe,
      invoke: (request) => this.invokeContract(request),
    });
  }

  /** The entry points and views of the KV store, with the contract's names and arguments. */
  private async invokeKv(
    request: BesuInvokeRequest,
    route: Route,
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<BesuInvokeResponse> {
    const namespace = route.instanceName;
    const height = request.atHeight ?? this.core.currentHeight;
    switch (methodName) {
      case "put":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        return this.send(
          request,
          await this.core.putBatch(namespace, { [params[0]]: params[1] }),
        );
      case "get":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 1, methodName);
        return this.call(
          this.core.instanceEntriesAt(namespace, height).get(params[0]) ?? "",
        );
      case "getAll":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(
          JSON.stringify({
            entries: Object.fromEntries(
              this.core.instanceEntriesAt(namespace, height),
            ),
            root: this.core.instanceRootAt(namespace, height),
          }),
        );
      case "root":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(this.core.instanceRootAt(namespace, height));
      case "status":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(this.core.status(namespace, height));
      // The calls of IMigratable (and IMigrationCapable), as AresKVStore answers them.
      case "freeze":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        this.expectNotDecommissioned(route, methodName);
        return this.send(request, await this.core.freezeInstance(namespace));
      case "unfreeze":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        this.expectNotDecommissioned(route, methodName);
        return this.send(request, await this.core.unfreezeInstance(namespace));
      case "isFrozen":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(String(this.core.instanceFrozenAt(namespace, height)));
      case "freezeHeight":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(
          String(this.core.instanceFreezeAt(namespace, height) ?? 0),
        );
      case "snapshot":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        this.expectNotDecommissioned(route, methodName);
        return this.send(request, await this.core.recordSnapshot(namespace));
      case "snapshotState":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(this.snapshotOf(namespace, height)));
      case "decommission":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.send(request, await this.core.close(namespace));
      case "isDecommissioned":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(String(this.core.instanceClosedAt(namespace, height)));
      case "decommissionHeight":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(
          String(this.core.instanceClosureAt(namespace, height) ?? 0),
        );
      default:
        throw new Error(
          `SimulatedBesuLedger(${this.ledgerId}): unknown AresKVStore method ${methodName}`,
        );
    }
  }

  /** The calls of IMigratable and of the ERC-20, as AresMigrationToken answers them. */
  private async invokeToken(
    request: BesuInvokeRequest,
    token: TokenState,
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<BesuInvokeResponse> {
    const namespace = token.deployment.namespaceName;
    const height = request.atHeight ?? this.core.currentHeight;
    const target: Route = {
      contractName: "AresMigrationToken",
      instanceName: namespace,
      token,
    };
    switch (methodName) {
      case "mint": {
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        const caller = this.accountOf(request, methodName);
        // The issuer is asked before the state: another account is refused
        // as such, on a closed token too.
        if (caller !== token.deployment.issuer) {
          throw this.refusalOf(
            target,
            methodName,
            "not-the-issuer",
            `${caller} is not the issuer of the token`,
          );
        }
        this.expectWritable(target, methodName);
        const to = addressOf(params[0] ?? "", "to");
        if (to === ZERO_ADDRESS) {
          throw this.refusalOf(
            target,
            methodName,
            "zero-address",
            "the zero address holds nothing",
          );
        }
        const amount = parseAmount(params[1] ?? "", "amount");
        // A mint adds its holder, whatever it mints (the contract's _addHolder).
        const record = await this.writeBalances(
          token,
          methodName,
          {
            writes: new Map([[to, this.balanceOf(token, to) + amount]]),
            leaves: [],
          },
          1,
        );
        token.totalSupply += amount;
        return this.send(request, record);
      }
      case "transfer": {
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        return this.send(
          request,
          await this.transferred(token, methodName, {
            from: this.accountOf(request, methodName),
            to: params[0] ?? "",
            amount: params[1] ?? "",
          }),
        );
      }
      case "approve": {
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        const owner = this.accountOf(request, methodName);
        this.expectWritable(target, methodName);
        const spender = addressOf(params[0] ?? "", "spender");
        const amount = parseAmount(params[1] ?? "", "amount");
        this.setAllowance(token, owner, spender, amount);
        // An allowance is not an entry of the namespace: the transaction is
        // recorded, and every namespace is carried forward unchanged.
        return this.send(
          request,
          await this.core.recordTransaction(
            `token:${namespace}`,
            methodName,
            Buffer.byteLength(owner) + Buffer.byteLength(spender),
            1,
          ),
        );
      }
      case "transferFrom": {
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 3, methodName);
        const spender = this.accountOf(request, methodName);
        this.expectWritable(target, methodName);
        const from = addressOf(params[0] ?? "", "from");
        const allowed = token.allowances.get(from)?.get(spender) ?? 0n;
        const amount = parseAmount(params[2] ?? "", "amount");
        const endless = allowed === MAX_UINT256;
        if (!endless && allowed < amount) {
          throw this.refusalOf(
            target,
            methodName,
            "insufficient-allowance",
            `${spender} may spend ${allowed} of the balance of ${from}, not ${amount}`,
          );
        }
        // The transfer is computed before anything is written: its refusal
        // leaves the allowance as it was, as a revert does.
        const moved = this.transferBalances(token, methodName, {
          from,
          to: params[1] ?? "",
          amount: params[2] ?? "",
        });
        if (!endless) {
          this.setAllowance(token, from, spender, allowed - amount);
        }
        return this.send(
          request,
          await this.writeBalances(token, methodName, moved, endless ? 0 : 1),
        );
      }
      case "freeze":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        this.expectNotDecommissioned(target, methodName);
        return this.send(request, await this.core.freezeInstance(namespace));
      case "unfreeze":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        this.expectNotDecommissioned(target, methodName);
        return this.send(request, await this.core.unfreezeInstance(namespace));
      case "snapshot":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        this.expectNotDecommissioned(target, methodName);
        return this.send(request, await this.core.recordSnapshot(namespace));
      case "decommission":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.send(request, await this.core.close(namespace));
      case "name":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(TOKEN_NAME);
      case "symbol":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(TOKEN_SYMBOL);
      case "decimals":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(TOKEN_DECIMALS);
      case "totalSupply":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(token.totalSupply.toString());
      case "balanceOf": {
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 1, methodName);
        const holder = addressOf(params[0] ?? "", "holder");
        return this.call(this.balanceAt(token, holder, height).toString());
      }
      case "allowance": {
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        const owner = addressOf(params[0] ?? "", "owner");
        const spender = addressOf(params[1] ?? "", "spender");
        return this.call(
          (token.allowances.get(owner)?.get(spender) ?? 0n).toString(),
        );
      }
      case "holderCount":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(String(token.holders.length));
      case "holders":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(token.holders));
      case "getAll": {
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        const entries = this.core.instanceEntriesAt(namespace, height);
        const keys = [...entries.keys()].sort(byKey);
        return this.call(
          JSON.stringify({
            entries: Object.fromEntries(
              keys.map((key) => [key, entries.get(key) ?? ""]),
            ),
            root: this.core.instanceRootAt(namespace, height),
          }),
        );
      }
      case "root":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(this.core.instanceRootAt(namespace, height));
      case "snapshotState":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(this.snapshotOf(namespace, height)));
      case "isFrozen":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(String(this.core.instanceFrozenAt(namespace, height)));
      case "freezeHeight":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(
          String(this.core.instanceFreezeAt(namespace, height) ?? 0),
        );
      case "isDecommissioned":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(String(this.core.instanceClosedAt(namespace, height)));
      case "decommissionHeight":
        this.expectCall(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.call(
          String(this.core.instanceClosureAt(namespace, height) ?? 0),
        );
      default:
        throw new Error(
          `SimulatedBesuLedger(${this.ledgerId}): unknown AresMigrationToken method ${methodName}`,
        );
    }
  }

  /** A transfer of the caller, as the contract's transfer: written unless it is refused. */
  private async transferred(
    token: TokenState,
    methodName: string,
    move: {
      readonly from: string;
      readonly to: string;
      readonly amount: string;
    },
  ): Promise<SimulatedTxRecord> {
    this.expectWritable(routeOf(token), methodName);
    return this.writeBalances(
      token,
      methodName,
      this.transferBalances(token, methodName, move),
    );
  }

  /**
   * The change a transfer leaves, as the contract's _transfer computes it.
   * The recipient is written whatever it receives: a transfer of nothing to
   * a new holder adds it, with nothing. The sender leaves the namespace
   * when it is spent, and it leaves before the recipient joins. Refuses what
   * the contract refuses, and writes nothing then.
   */
  private transferBalances(
    token: TokenState,
    methodName: string,
    move: {
      readonly from: string;
      readonly to: string;
      readonly amount: string;
    },
  ): BalanceChange {
    const to = addressOf(move.to, "to");
    if (move.from === ZERO_ADDRESS || to === ZERO_ADDRESS) {
      throw this.refusalOf(
        routeOf(token),
        methodName,
        "zero-address",
        "the sender or the recipient is the zero address",
      );
    }
    const amount = parseAmount(move.amount, "amount");
    const balance = this.balanceOf(token, move.from);
    if (balance < amount) {
      throw this.refusalOf(
        routeOf(token),
        methodName,
        "insufficient-balance",
        `${move.from} holds ${balance}, not ${amount}`,
      );
    }
    const spent = move.from !== to && balance === amount;
    const writes = new Map<string, bigint>();
    if (!spent) {
      writes.set(move.from, balance - amount);
    }
    writes.set(to, (writes.get(to) ?? this.balanceOf(token, to)) + amount);
    return { writes, leaves: spent ? [move.from] : [] };
  }

  /**
   * Writes the change an entry point leaves, as one transaction: a holder
   * written joins the namespace when it is new, a holder that leaves is
   * removed. extraWrites counts the slots written beside the balances and
   * the list of holders.
   */
  private async writeBalances(
    token: TokenState,
    method: string,
    change: BalanceChange,
    extraWrites = 0,
  ): Promise<SimulatedTxRecord> {
    const set: Record<string, string> = {};
    let writtenBytes = 0;
    let storageWrites = extraWrites;
    // The ones that leave go first, as in the contract.
    for (const holder of change.leaves) {
      writtenBytes += Buffer.byteLength(holder);
      storageWrites += this.removeHolder(token, holder);
    }
    for (const [holder, balance] of change.writes) {
      const value = balance.toString();
      set[holder] = value;
      writtenBytes += Buffer.byteLength(holder) + Buffer.byteLength(value);
      storageWrites += 1 + this.addHolder(token, holder);
    }
    return this.core.writeEntries(token.deployment.namespaceName, {
      method,
      set,
      delete: [...change.leaves],
      writtenBytes,
      storageWrites,
    });
  }

  private balanceOf(token: TokenState, holder: string): bigint {
    return this.balanceAt(token, holder, this.core.currentHeight);
  }

  /** The balance of a holder at a height, read off the entries of the token. */
  private balanceAt(token: TokenState, holder: string, height: number): bigint {
    const value = this.core
      .instanceEntriesAt(token.deployment.namespaceName, height)
      .get(holder);
    return BigInt(value ?? "0");
  }

  private setAllowance(
    token: TokenState,
    owner: string,
    spender: string,
    amount: bigint,
  ): void {
    const allowances = token.allowances.get(owner) ?? new Map<string, bigint>();
    allowances.set(spender, amount);
    token.allowances.set(owner, allowances);
  }

  /** Adds a holder at the end of the list; returns the slots the list took. */
  private addHolder(token: TokenState, holder: string): number {
    if (token.holderIndex.has(holder)) {
      return 0;
    }
    token.holderIndex.set(holder, token.holders.length + 1);
    token.holders.push(holder);
    return 2;
  }

  /** Removes a holder, the last one taking its place; returns the slots the list took. */
  private removeHolder(token: TokenState, holder: string): number {
    const index = token.holderIndex.get(holder);
    if (index === undefined) {
      return 0;
    }
    const at = index - 1;
    const last = token.holders[token.holders.length - 1];
    if (last !== undefined && last !== holder) {
      token.holders[at] = last;
      token.holderIndex.set(last, at + 1);
    }
    token.holders.pop();
    token.holderIndex.delete(holder);
    return 3;
  }

  /** The snapshot of an instance as a CALL returns it: zeros when none was taken. */
  private snapshotOf(
    namespace: string,
    height: number,
  ): {
    readonly root: string;
    readonly entryCount: number;
    readonly height: number;
  } {
    const snapshot = this.core.instanceSnapshotAt(namespace, height);
    return snapshot === null
      ? { root: `0x${"0".repeat(64)}`, entryCount: 0, height: 0 }
      : {
          root: `0x${snapshot.root}`,
          entryCount: snapshot.entryCount,
          height: snapshot.height,
        };
  }

  /** The account that signs a transaction of a token (msg.sender on a node). */
  private accountOf(request: BesuInvokeRequest, methodName: string): string {
    const signer = request.signer;
    if (signer === undefined) {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): ${methodName} is a transaction of an account, and the request names no signer`,
      );
    }
    return addressOf(signer, "signer");
  }

  /** Refuses a write or lifecycle transition on a decommissioned contract. */
  private expectNotDecommissioned(target: Route, methodName: string): void {
    if (
      this.core.instanceClosedAt(target.instanceName, this.core.currentHeight)
    ) {
      throw this.refusalOf(
        target,
        methodName,
        "write-after-decommission",
        "the contract is decommissioned",
      );
    }
  }

  /** Refuses an application write on a decommissioned or frozen contract. */
  private expectWritable(target: Route, methodName: string): void {
    this.expectNotDecommissioned(target, methodName);
    if (
      this.core.instanceFrozenAt(target.instanceName, this.core.currentHeight)
    ) {
      throw this.refusalOf(
        target,
        methodName,
        "write-while-frozen",
        "the contract is frozen",
      );
    }
  }

  /** The revert of a simulated contract: nothing of the transaction is applied. */
  private refusalOf(
    target: Route,
    methodName: string,
    reason: string,
    detail: string,
  ): SimulatedRevert {
    return new SimulatedRevert(
      reason,
      `SimulatedBesuLedger(${this.ledgerId}): ${target.contractName} ${target.instanceName}: ${methodName}: ${detail} (${reason})`,
    );
  }

  /** The escrow's entry points and views, with the contract's names and arguments. */
  private async invokeEscrow(
    request: BesuInvokeRequest,
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<BesuInvokeResponse> {
    switch (methodName) {
      case "prepare":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 4, methodName);
        return this.send(
          request,
          await this.core.escrowPrepare(
            this.caller(request, methodName),
            params[0],
            params[1],
            parseCount(params[2], "leafCount"),
            parseCount(params[3], "depth"),
          ),
        );
      case "storeBatch": {
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 7, methodName);
        return this.send(
          request,
          await this.core.escrowStoreBatch(params[0], params[1], {
            firstIndex: parseCount(params[2], "firstIndex"),
            blockSize: parseCount(params[3], "blockSize"),
            blockRoot: params[4],
            entries: parseStringArray(params[5], "entries"),
            proof: parseStringArray(params[6], "proof"),
          }),
        );
      }
      case "claim": {
        // The claim takes what the stage does: one transaction with the
        // proof of its leaf. It is the users' call, after the commit.
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 7, methodName);
        const layer = parseCount(params[3], "layer");
        const key = params[4];
        const value = params[5];
        return this.send(
          request,
          await this.core.escrowClaim(params[0], params[1], {
            layer,
            key,
            value,
            index: parseCount(params[2], "leafIndex"),
            proof: parseStringArray(params[6], "proof"),
          }),
        );
      }
      case "approve":
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 2, methodName);
        return this.send(
          request,
          await this.core.escrowApprove(
            this.caller(request, methodName),
            params[0],
            params[1],
          ),
        );
      case "commit":
        // The commit takes no argument: the escrow verifies nothing it
        // could not read itself.
        this.expectSend(invocationType, methodName);
        this.expectArity(params, 0, methodName);
        return this.send(request, await this.core.escrowCommit());
      default:
        return this.invokeEscrowView(invocationType, methodName, params);
    }
  }

  /** The arguments of a tuple view: c*, d*, leafCount and depth. */
  private tupleOf(params: readonly string[]): PrepareTuple {
    return {
      cStar: params[0] ?? "",
      dStar: params[1] ?? "",
      leafCount: parseCount(params[2] ?? "", "leafCount"),
      depth: parseCount(params[3] ?? "", "depth"),
    };
  }

  /** The escrow's views; every one is read off the protocol core's escrow. */
  private async invokeEscrowView(
    invocationType: string,
    methodName: string,
    params: readonly string[],
  ): Promise<BesuInvokeResponse> {
    const escrow = this.core.deployedEscrow();
    this.expectCall(invocationType, methodName);
    const state = escrow.escrowState();
    switch (methodName) {
      case "phase":
        this.expectArity(params, 0, methodName);
        return this.call(state.phase);
      case "preparedTuple": {
        this.expectArity(params, 0, methodName);
        const prepared = await escrow.preparedPair();
        return this.call(
          JSON.stringify({
            cStar: prepared.cStar,
            dStar: prepared.dStar,
            leafCount: await escrow.leafCount(),
            depth: await escrow.depth(),
          }),
        );
      }
      case "preparers": {
        this.expectArity(params, 4, methodName);
        const tuple = this.tupleOf(params);
        return this.call(
          JSON.stringify(
            await escrow.preparers(
              tuple.cStar,
              tuple.dStar,
              tuple.leafCount,
              tuple.depth,
            ),
          ),
        );
      }
      case "approvalQuorum":
        this.expectArity(params, 0, methodName);
        return this.call(String(state.quorum));
      case "committee":
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(state.members));
      case "isPrepared":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.isPrepared()));
      case "isCommitted":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.isCommitted()));
      case "isStaged":
        this.expectArity(params, 1, methodName);
        return this.call(
          String(isStaged(state, parseCount(params[0] ?? "", "leafIndex"))),
        );
      case "granularity":
        this.expectArity(params, 0, methodName);
        return this.call(String(GRANULARITY_CODES[state.migrationGranularity]));
      case "globalTimeout":
        this.expectArity(params, 0, methodName);
        return this.call(String(state.globalTimeoutHeight));
      case "claimedCount":
        this.expectArity(params, 0, methodName);
        return this.call(String(Object.keys(state.claimed).length));
      case "isClaimed":
        this.expectArity(params, 1, methodName);
        return this.call(
          String(
            state.claimed[parseCount(params[0] ?? "", "leafIndex")] !==
              undefined,
          ),
        );
      case "stagedCount":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.stagedCount()));
      case "fullyStaged":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.fullyStaged()));
      case "approvalCount":
        this.expectArity(params, 0, methodName);
        return this.call(String(state.approvals.length));
      case "approvers":
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(await escrow.approvals()));
      case "stagedEntry": {
        this.expectArity(params, 1, methodName);
        const entry = state.staged[parseCount(params[0] ?? "", "leafIndex")];
        return this.call(entry === undefined ? "" : JSON.stringify(entry));
      }
      case "stagedGet":
        this.expectArity(params, 1, methodName);
        return this.call(
          stagedGet(keccak256Hashing, state, params[0] ?? "") ?? "",
        );
      case "commitRecord": {
        this.expectArity(params, 0, methodName);
        const record = await escrow.commitRecord();
        return this.call(record === null ? "" : JSON.stringify(record));
      }
      case "activationCount":
        this.expectArity(params, 0, methodName);
        return this.call(String(await escrow.activationCount()));
      // The final entries are what the escrow holds once committed: every
      // entry of the plan at packed and digest, the claimed ones at packed
      // digest. The enumeration is read once a height, whatever the number
      // of positions asked for.
      case "finalCount":
        this.expectArity(params, 0, methodName);
        return this.call(
          String(
            state.phase === "COMMITTED"
              ? this.core.escrowEntriesInDeliveryOrder().length
              : 0,
          ),
        );
      case "finalKeyAt": {
        this.expectArity(params, 1, methodName);
        const position = parseCount(params[0] ?? "", "position");
        const entries = this.core.escrowEntriesInDeliveryOrder();
        if (state.phase !== "COMMITTED" || position >= entries.length) {
          throw new Error("escrow: no final entry at that position");
        }
        return this.call(entries[position]?.key ?? "");
      }
      case "finalGet":
        this.expectArity(params, 1, methodName);
        return this.call(
          state.phase === "COMMITTED"
            ? stagedGet(keccak256Hashing, state, params[0] ?? "") ?? ""
            : "",
        );
      case "finalHas":
        this.expectArity(params, 1, methodName);
        return this.call(
          String(finalHas(keccak256Hashing, state, params[0] ?? "")),
        );
      case "finalVerify":
        this.expectArity(params, 3, methodName);
        return this.call(
          String(
            finalVerify(
              keccak256Hashing,
              state,
              params[0] ?? "",
              parseCount(params[1] ?? "0", "layer"),
              params[2] ?? "",
            ),
          ),
        );
      // Facade conveniences: the final state and the staged entries at once.
      case "finalGetAll": {
        this.expectArity(params, 0, methodName);
        const final = await escrow.finalState();
        return this.call(
          final === null ? "" : JSON.stringify(Object.fromEntries(final)),
        );
      }
      case "stagedGetAll":
        this.expectArity(params, 0, methodName);
        return this.call(JSON.stringify(await escrow.stagedEntries()));
      default:
        throw new Error(
          `SimulatedBesuLedger(${this.ledgerId}): unknown AresEscrow method ${methodName}`,
        );
    }
  }

  /**
   * The member that calls an entry point the contract reserves to members
   * (msg.sender on a real node): a caller that is not a member of the
   * escrow's committee is refused before the escrow sees the call.
   */
  private caller(request: BesuInvokeRequest, methodName: string): string {
    const signer = request.signer;
    const members = this.core.deployedEscrow().escrowState().members;
    if (signer === undefined || !members.includes(signer)) {
      throw new EscrowDisciplineError(
        "not-a-member",
        `SimulatedBesuLedger(${this.ledgerId}): ${methodName} is called by ${
          signer ?? "<no signer>"
        }, who is not a member of the escrow's committee`,
      );
    }
    return signer;
  }

  private send(
    request: BesuInvokeRequest,
    tx: SimulatedTxRecord,
  ): BesuInvokeResponse {
    const gasUsed = estimateGas(request, tx);
    this.gasByTxId.set(tx.txId, gasUsed);
    if (this.core.migrationGranularity !== null) {
      this.core.deployedEscrow().setTargetHeight(this.core.currentHeight);
    }
    return {
      success: true,
      gasUsed,
      transactionHash: tx.txId,
      ...(tx.changed === undefined ? {} : { callOutput: String(tx.changed) }),
    };
  }

  private call(output: string): BesuInvokeResponse {
    return { success: true, callOutput: output };
  }

  private expectSend(
    invocationType: string,
    method: string,
  ): asserts invocationType is "SEND" {
    if (invocationType !== "SEND") {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): ${method} must be invoked with SEND`,
      );
    }
  }

  private expectCall(
    invocationType: string,
    method: string,
  ): asserts invocationType is "CALL" {
    if (invocationType !== "CALL") {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): ${method} must be invoked with CALL`,
      );
    }
  }

  private expectArity(
    params: readonly string[],
    arity: number,
    method: string,
  ): void {
    if (params.length !== arity) {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): ${method} expects ${arity} params, got ${params.length}`,
      );
    }
  }

  /** Burn-on-source status helper for post-condition checks. */
  public kvStatus(namespaceName: string): KvNamespaceStatus {
    return this.core.status(namespaceName);
  }
}

/** The write that must be refused once a simulated contract is decommissioned. */
export interface SimulatedProbe {
  readonly methodName: string;
  readonly params: readonly string[];
  /** The refusal, as the simulated contracts name it. */
  readonly refusal: string;
}

export interface SimulatedBesuCapabilityOptions {
  /** The address of the deployed KV store or token. */
  readonly contractAddress: string;
  /** The account that signs the snapshot, the decommission and the probe write. */
  readonly operator: string;
  readonly probe: SimulatedProbe;
}

/** A capability hands the ledger the calls it sends, through invokeContract like those of any other caller. */
type Invoker = (request: BesuInvokeRequest) => Promise<BesuInvokeResponse>;

/**
 * A deployed KV store or token of the simulated ledger as the reader and the
 * anchor of a run see it (the MigrationCapableContract of capability.ts):
 * its calls go through invokeContract, and its state is read at a height off
 * the simulation.
 */
export class SimulatedBesuCapability implements MigrationCapableContract {
  readonly ledgerId: string;
  readonly contractId: string;
  private readonly core: SimulatedKvLedgerCore;
  private readonly contractName: string;
  private readonly instanceName: string;
  private readonly operator: string;
  private readonly probe: SimulatedProbe;
  private readonly invoke: Invoker;

  constructor(options: {
    readonly ledgerId: string;
    readonly core: SimulatedKvLedgerCore;
    readonly contractName: string;
    readonly contractAddress: string;
    readonly instanceName: string;
    readonly operator: string;
    readonly probe: SimulatedProbe;
    readonly invoke: Invoker;
  }) {
    this.ledgerId = options.ledgerId;
    this.core = options.core;
    this.contractName = options.contractName;
    this.contractId = options.contractAddress;
    this.instanceName = options.instanceName;
    this.operator = options.operator;
    this.probe = options.probe;
    this.invoke = options.invoke;
  }

  /** The number of the latest block. */
  blockNumber(): Promise<bigint> {
    return Promise.resolve(BigInt(this.core.currentHeight));
  }

  /** The state the contract holds at a height; at the latest block when no height is given. */
  async state(height?: number): Promise<CapabilityState> {
    const at = height ?? this.core.currentHeight;
    const entries = this.core.instanceEntriesAt(this.instanceName, at);
    // The entries come in the order of the sorted keys, as getAll answers.
    const keys = [...entries.keys()].sort(byKey);
    const values = keys.map((key) => entries.get(key) ?? "");
    return {
      keys,
      values,
      root: this.core.instanceRootAt(this.instanceName, at),
      entries: new Map(
        keys.map((key, index) => [key, values[index] as string]),
      ),
    };
  }

  /** The snapshot the contract committed at a height; at the latest block when no height is given. */
  async snapshotState(height?: number): Promise<CapabilitySnapshot> {
    const snapshot = this.core.instanceSnapshotAt(
      this.instanceName,
      height ?? this.core.currentHeight,
    );
    return snapshot === null
      ? { taken: false, root: null, entryCount: 0, height: 0 }
      : {
          taken: true,
          root: `0x${snapshot.root}`,
          entryCount: snapshot.entryCount,
          height: snapshot.height,
        };
  }

  /** Whether the contract is frozen, at a height or at the latest block. */
  async isFrozen(height?: number): Promise<boolean> {
    return this.core.instanceFrozenAt(
      this.instanceName,
      height ?? this.core.currentHeight,
    );
  }

  /** Whether the contract is decommissioned, at a height or at the latest block. */
  async isDecommissioned(height?: number): Promise<boolean> {
    return this.core.instanceClosedAt(
      this.instanceName,
      height ?? this.core.currentHeight,
    );
  }

  /** Freezes the contract, in the operator's name. */
  freeze(): Promise<CapabilityReceipt> {
    return this.send("freeze", []);
  }

  /** Unfreezes the contract, in the operator's name. */
  unfreeze(): Promise<CapabilityReceipt> {
    return this.send("unfreeze", []);
  }

  /** Takes the snapshot, in the operator's name. */
  snapshot(): Promise<CapabilityReceipt> {
    return this.send("snapshot", []);
  }

  /** Decommissions the contract, in the operator's name. */
  decommission(): Promise<CapabilityReceipt> {
    return this.send("decommission", []);
  }

  /** Sends the probe write, in the operator's name: the contract refuses it once it is frozen or decommissioned. */
  probeWrite(): Promise<CapabilityReceipt> {
    return this.send(this.probe.methodName, this.probe.params);
  }

  /** Whether an error is the refusal the probe expects after decommission: the reason of the closure, and nothing else. */
  isRefusal(error: unknown): boolean {
    return (
      error instanceof SimulatedRevert && error.reason === this.probe.refusal
    );
  }

  /** Whether an error is the refusal of a write while frozen, and nothing else. */
  isFrozenRefusal(error: unknown): boolean {
    return (
      error instanceof SimulatedRevert && error.reason === "write-while-frozen"
    );
  }

  private async send(
    methodName: string,
    params: readonly string[],
  ): Promise<CapabilityReceipt> {
    const response = await this.invoke({
      contractName: this.contractName,
      contractAddress: this.contractId,
      invocationType: "SEND",
      methodName,
      params,
      signer: this.operator,
    });
    const transactionHash = response.transactionHash;
    if (transactionHash === undefined) {
      throw new Error(
        `SimulatedBesuLedger(${this.ledgerId}): ${methodName} on ${this.contractId} returned no transaction`,
      );
    }
    return { transactionHash };
  }
}
