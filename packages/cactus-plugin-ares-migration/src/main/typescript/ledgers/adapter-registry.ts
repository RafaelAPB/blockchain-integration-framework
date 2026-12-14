/*
 * Adapter registry: maps ledger descriptors to protocol-core seam
 * implementations (ILedgerReader / ISourceLedgerAnchor / ITargetLedger) for
 * the two supported ledger families, besu and fabric.
 *
 * A descriptor names the ledger endpoints, the deployed AresKVStore/KV
 * chaincode instances in scope, the escrow deployment, and (optionally)
 * keychain references for signing credentials. Facades are injectable so
 * real connector-backed implementations can replace the simulated ones
 * without touching the adapters.
 *
 * Every seam implementation the registry wires is asynchronous, like the
 * ports it implements: the adapters await the facade in front of them.
 *
 * The migration escrow is deployed on the target with the members of the
 * agreement record of the run and the quorum of the configuration (the
 * `escrow` option): the simulated facades deploy it with them. The record
 * is the committee of the configuration when no member's endorsement of it
 * is over another digest; a member outside the record is no approver of
 * the escrow. The contract and the chaincode take prepare from a member, so
 * the escrow target prepares through the first member of that record;
 * approvals name their member on every call.
 *
 * TODO-MVP: when no facade is injected, the registry constructs an
 * in-process SIMULATED ledger (SimulatedBesuLedger / SimulatedFabricLedger)
 * with deterministic addresses/chaincode ids derived from the descriptor.
 * The committee stays in-process (documented deviation): the demos use
 * n=3, Q_e=3; the smallest smoke run uses n=1, Q_e=1.
 *
 * A ledger that is an EVM node is the real path (nodeAdapterSetFor): the
 * descriptor names the contracts deployed on the node by their addresses,
 * and the adapters talk to the node over JSON-RPC (ledgers/evm). The node
 * deploys nothing here and seeds nothing: a scenario does both with signed
 * transactions before it resolves the descriptor. The reader and the anchor
 * of such a ledger are the ones of capability.ts over the contracts that
 * implement IMigrationCapable, and the escrow is a JsonRpcTargetLedger
 * deployed already.
 */

import {
  AresExtractionError,
  ILedgerReader,
  ISourceLedgerAnchor,
} from "../views/ledger-reader";
import {
  EscrowDeployment,
  EscrowDisciplineError,
  ITargetLedger,
} from "../migration/target-ledger";
import { MemberKeyPair } from "../cryptography/crypto";
import {
  CapabilityAnchor,
  CapabilityDomain,
  CapabilityReader,
  CapabilitySource,
  MigrationCapableContract,
} from "./capability";
import { IBesuLedgerFacade } from "./besu/besu-client";
import { SimulatedBesuLedger } from "./besu/simulated-besu-ledger";
import { BesuLedgerReader } from "./besu/BesuLedgerReader";
import { BesuStateAnchor } from "./besu/BesuStateAnchor";
import { BesuEscrowTarget } from "./besu/BesuEscrowTarget";
import { IFabricLedgerFacade } from "./fabric/fabric-client";
import { SimulatedFabricLedger } from "./fabric/simulated-fabric-ledger";
import { FabricLedgerReader } from "./fabric/FabricLedgerReader";
import { FabricStateAnchor } from "./fabric/FabricStateAnchor";
import { FabricEscrowTarget } from "./fabric/FabricEscrowTarget";
import {
  JsonRpcKvNamespace,
  JsonRpcMigrationToken,
} from "./evm/json-rpc-capable";
import { JsonRpcTargetLedger } from "./evm/json-rpc-target-ledger";
import { ReceiptWaiting } from "./evm/json-rpc-kv-store";
import { EvmSigner } from "./evm/json-rpc-escrow";
import { JsonRpcClient, quantityOf } from "./evm/json-rpc-client";
import { isAddress, normalizeAddress } from "./evm/hex";

/** The two ledger families of the besu<->fabric evaluation. */
export type LedgerKind = "besu" | "fabric";

/** One deployed KV contract instance (AresKVStore / ares-kv chaincode). */
export interface KvContractDeployment {
  /**
   * Namespace name of the instance: the key prefix that scopes its entries
   * inside the migration (e.g. "kv0" -> namespaced keys "kv0/<key>").
   */
  readonly name: string;
  /** Besu contract name / Fabric chaincode name used for routing. */
  readonly contractId: string;
  /** Besu: deployed contract address. */
  readonly address?: string;
  /** Fabric: channel the chaincode is deployed on. */
  readonly channelName?: string;
}

/** One deployed contract that implements IMigrationCapable as a token: the example AresMigrationToken. */
export interface TokenContractDeployment {
  /**
   * Name of the token: the namespace of its holders in the simulated ledger,
   * and the domain that qualifies its keys when a scope spans several.
   */
  readonly name: string;
  /** Besu contract name used for routing. */
  readonly contractId: string;
  /** Besu: deployed contract address. */
  readonly address?: string;
  /** The account that mints: the issuer the constructor takes. */
  readonly issuer: string;
}

/** The deployed migration escrow (AresEscrow / ares-kv escrow role). */
export interface EscrowContractDeployment {
  readonly contractId: string;
  readonly address?: string;
  readonly channelName?: string;
}

/** Reference to a signing credential held in a keychain plugin. */
export interface KeychainRef {
  readonly keychainId: string;
  readonly entryKey: string;
}

/** Declarative description of one ledger participating in a migration. */
export interface LedgerDescriptor {
  readonly kind: LedgerKind;
  readonly ledgerId: string;
  /** Reachable endpoints (RPC URLs / gateway URLs). */
  readonly endpoints: readonly string[];
  readonly contracts: {
    /** KV namespaces in the migration scope, in deployment order. */
    readonly kv: readonly KvContractDeployment[];
    /** The deployed tokens (Besu only: the Fabric side deploys none); none when omitted. */
    readonly tokens?: readonly TokenContractDeployment[];
    readonly escrow: EscrowContractDeployment;
  };
  /** Signing credential references (besu eth accounts / fabric identities). */
  readonly keychainRefs?: Readonly<Record<string, KeychainRef>>;
}

/** The seam implementations for one side (source or target) of a run. */
export interface LedgerAdapterSet {
  readonly ledgerId: string;
  /** The source-side port: committed roots, and the burn-on-source step. */
  readonly anchor: ISourceLedgerAnchor;
  readonly target: ITargetLedger;
  createReader(options: {
    readonly readerId: string;
    readonly keyPair: MemberKeyPair;
  }): ILedgerReader;
  /**
   * The capability of one deployed contract that implements
   * IMigrationCapable, by the name of its deployment: a KV namespace or a
   * token, in the operator's name. The simulated Besu ledger hands it out; a
   * ledger that is an EVM node hands out the contract deployed under that
   * name; an injected facade fronts its contracts through its connector, and
   * refuses, as does the Fabric side.
   */
  capability(contractName: string, operator: string): MigrationCapableContract;
  /**
   * The facade the adapters talk to. Simulated by default; a real
   * connector-backed facade can be injected via resolveLedgerAdapters, and a
   * ledger that is an EVM node is fronted by nodeAdapterSetFor.
   */
  readonly facade: LedgerFacadeHandle;
}

/**
 * The facade of a ledger that is an EVM node, reached over its JSON-RPC
 * interface: the contracts of its descriptor are deployed on the node, at
 * the addresses the descriptor names, and a call to one of them is a view or
 * a signed transaction (ledgers/evm). There is no facade object behind it:
 * the adapters hold the node's address and sign what they send.
 */
export interface NodeLedgerFacade {
  readonly kind: "node";
  /** The URL of the node's JSON-RPC interface. */
  readonly url: string;
  /** The identifier of the chain, as its transactions are signed for it (EIP-155). */
  readonly chainId: number;
  /**
   * The escrow of the ledger on the node, when it holds one: the target of a
   * run. It keeps the receipt of every transaction sent to it, so that a
   * report gives the cost of the run as the node measured it
   * (entryPointCosts). A ledger that holds no escrow, the source of a
   * scenario, leaves it out.
   */
  readonly node?: JsonRpcTargetLedger;
  /**
   * How the clients of the scenario wait for the receipt of a transaction
   * on that node: the pause between two readings of a receipt, and how
   * long the readings go on. A scenario that names it
   * (eval-node-scenario.ts) waits that way for every transaction it sends,
   * the escrow's included, and whatever is timed beside its runs, the
   * baseline of the single operator, waits the same way by reading it
   * here. Left out by a binding that names none.
   */
  readonly receiptWaiting?: ReceiptWaiting;
  /** The number of the latest block of the node. */
  blockNumber(): Promise<bigint>;
}

/** Type-erased handle over the concrete facade backing an adapter set. */
export type LedgerFacadeHandle =
  | {
      readonly kind: "besu";
      readonly besu: IBesuLedgerFacade;
      readonly simulated: boolean;
    }
  | {
      readonly kind: "fabric";
      readonly fabric: IFabricLedgerFacade;
      readonly simulated: boolean;
    }
  | NodeLedgerFacade;

/** Optional injected facades (real connector-backed implementations). */
export interface LedgerFacadeBundle {
  readonly besu?: IBesuLedgerFacade;
  readonly fabric?: IFabricLedgerFacade;
}

export interface ResolveLedgerAdaptersOptions {
  readonly source: LedgerDescriptor;
  readonly target: LedgerDescriptor;
  readonly facades?: LedgerFacadeBundle;
  /**
   * The deployment of the migration escrow on the target: the members of
   * the agreement record of the run, its quorum (the endorsement quorum of
   * the configuration), and the migration granularity it stores the plan's
   * records at (that of the configuration). The simulated facades deploy the
   * escrow with it; an injected facade fronts an escrow that is deployed
   * already, and only the preparing member (the first of the record) is
   * read off it. Without it the target holds no escrow, and every escrow
   * call on it is refused.
   */
  readonly escrow?: EscrowDeployment;
}

export interface ResolvedLedgerAdapters {
  readonly source: LedgerAdapterSet;
  readonly target: LedgerAdapterSet;
}

/**
 * Resolves the seam implementations for one migration from the two ledger
 * descriptors. Falls back to simulated facades for any family without an
 * injected one (TODO-MVP: swap for real connectors in CI deployments).
 */
export function resolveLedgerAdapters(
  options: ResolveLedgerAdaptersOptions,
): ResolvedLedgerAdapters {
  return {
    source: adapterSetFor(options.source, options.facades),
    target: adapterSetFor(options.target, options.facades, options.escrow),
  };
}

/** A deployment of the Besu side with its address made concrete. */
type Addressed<T> = T & { readonly address: string };

/** Besu descriptor with every deployment's address made concrete. */
interface NormalizedBesuDescriptor {
  readonly kv: readonly Addressed<KvContractDeployment>[];
  readonly tokens: readonly Addressed<TokenContractDeployment>[];
  readonly escrow: Addressed<EscrowContractDeployment>;
}

/** An account that holds nothing: the recipient of the transfer that proves a token closed. */
const PROBE_RECIPIENT = `0x${"0".repeat(39)}1`;

/**
 * The capability of one deployed KV namespace or token of a simulated Besu
 * ledger, with the write that proves its closure: a transfer for a token, a
 * put for a namespace.
 */
function capabilityOf(
  facade: IBesuLedgerFacade,
  descriptor: LedgerDescriptor,
  normalized: NormalizedBesuDescriptor,
  contractName: string,
  operator: string,
): MigrationCapableContract {
  if (!(facade instanceof SimulatedBesuLedger)) {
    throw new Error(
      `resolveLedgerAdapters: the facade of ${descriptor.ledgerId} fronts its contracts through a connector; the snapshot and the decommission of a contract go through it, and no capability is handed out here`,
    );
  }
  const token = normalized.tokens.find(
    (deployment) => deployment.name === contractName,
  );
  if (token !== undefined) {
    return facade.capability({
      contractAddress: token.address,
      operator,
      probe: {
        methodName: "transfer",
        params: [PROBE_RECIPIENT, "1"],
        refusal: "write-after-decommission",
      },
    });
  }
  const kv = normalized.kv.find(
    (deployment) => deployment.name === contractName,
  );
  if (kv !== undefined) {
    return facade.capability({
      contractAddress: kv.address,
      operator,
      probe: {
        methodName: "put",
        params: ["post-decommission-probe", "must-be-refused"],
        refusal: "namespace-migrated",
      },
    });
  }
  throw new Error(
    `resolveLedgerAdapters: ${descriptor.ledgerId} deploys no contract named ${contractName}`,
  );
}

/**
 * Fills in deterministic pseudo-addresses for Besu deployments that omit
 * them, so facade routing and adapter invocation agree on one address per
 * contract regardless of how the descriptor was authored.
 */
function normalizeBesuDescriptor(
  descriptor: LedgerDescriptor,
): NormalizedBesuDescriptor {
  if (descriptor.kind !== "besu") {
    throw new Error(
      `normalizeBesuDescriptor: descriptor ${descriptor.ledgerId} is not besu`,
    );
  }
  return {
    kv: descriptor.contracts.kv.map((deployment) => ({
      ...deployment,
      address: deployment.address ?? simulatedAddress(deployment.name),
    })),
    tokens: (descriptor.contracts.tokens ?? []).map((deployment) => ({
      ...deployment,
      address: deployment.address ?? simulatedAddress(deployment.name),
    })),
    escrow: {
      ...descriptor.contracts.escrow,
      address:
        descriptor.contracts.escrow.address ??
        simulatedAddress(descriptor.contracts.escrow.contractId),
    },
  };
}

function adapterSetFor(
  descriptor: LedgerDescriptor,
  facades?: LedgerFacadeBundle,
  escrow?: EscrowDeployment,
): LedgerAdapterSet {
  switch (descriptor.kind) {
    case "besu": {
      const normalized = normalizeBesuDescriptor(descriptor);
      const facade =
        facades?.besu ?? simulatedBesuFromDescriptor(descriptor, escrow);
      return {
        ledgerId: descriptor.ledgerId,
        facade: {
          kind: "besu",
          besu: facade,
          simulated: facades?.besu === undefined,
        },
        anchor: new BesuStateAnchor({ facade, deployments: normalized.kv }),
        target: new BesuEscrowTarget({
          facade,
          controllerKeys: escrow?.controllerKeys,
          deployment: {
            name: "escrow",
            contractId: normalized.escrow.contractId,
            address: normalized.escrow.address,
          },
        }),
        createReader: (options) =>
          new BesuLedgerReader({
            readerId: options.readerId,
            keyPair: options.keyPair,
            facade,
            deployments: normalized.kv,
          }),
        capability: (contractName, operator) =>
          capabilityOf(facade, descriptor, normalized, contractName, operator),
      };
    }
    case "fabric": {
      const facade =
        facades?.fabric ?? simulatedFabricFromDescriptor(descriptor, escrow);
      return {
        ledgerId: descriptor.ledgerId,
        facade: {
          kind: "fabric",
          fabric: facade,
          simulated: facades?.fabric === undefined,
        },
        anchor: new FabricStateAnchor({
          facade,
          deployments: descriptor.contracts.kv,
        }),
        target: new FabricEscrowTarget({
          facade,
          controllerKeys: escrow?.controllerKeys,
          deployment: {
            name: "escrow",
            contractId: descriptor.contracts.escrow.contractId,
            channelName: descriptor.contracts.escrow.channelName,
          },
        }),
        createReader: (options) =>
          new FabricLedgerReader({
            readerId: options.readerId,
            keyPair: options.keyPair,
            facade,
            deployments: descriptor.contracts.kv,
          }),
        capability: (contractName) => {
          throw new Error(
            `resolveLedgerAdapters: ${descriptor.ledgerId} is a Fabric ledger; the ares-kv chaincode takes no snapshot, and no capability is handed out for ${contractName}`,
          );
        },
      };
    }
    default: {
      const exhaustive: never = descriptor.kind;
      throw new Error(
        `resolveLedgerAdapters: unsupported ledger kind ${String(exhaustive)}`,
      );
    }
  }
}

/** Deterministic pseudo-address for a simulated Besu contract instance. */
function simulatedAddress(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return `0x${hash.toString(16).padStart(8, "0").repeat(5).slice(0, 40)}`;
}

/**
 * Builds a SimulatedBesuLedger from a descriptor: one AresKVStore deployment
 * per KV namespace and one AresMigrationToken deployment per token
 * (deterministic addresses when the descriptor omits them), plus one
 * AresEscrow deployment, deployed with `escrow` when given.
 *
 * TODO-MVP: simulation only; the descriptor's endpoints are recorded but not
 * dialed. A real resolution deploys/connects via the Besu connector.
 */
export function simulatedBesuFromDescriptor(
  descriptor: LedgerDescriptor,
  escrow?: EscrowDeployment,
): IBesuLedgerFacade {
  const normalized = normalizeBesuDescriptor(descriptor);
  return new SimulatedBesuLedger({
    ledgerId: descriptor.ledgerId,
    kvDeployments: normalized.kv.map((deployment) => ({
      address: deployment.address ?? "",
      namespaceName: deployment.name,
    })),
    tokenDeployments: normalized.tokens.map((deployment) => ({
      address: deployment.address ?? "",
      namespaceName: deployment.name,
      issuer: deployment.issuer,
    })),
    escrowAddress: normalized.escrow.address ?? "",
    escrow,
  });
}

/**
 * Builds a SimulatedFabricLedger from a descriptor: one ares-kv chaincode
 * per KV namespace plus one escrow chaincode, initialized with `escrow` when
 * given.
 *
 * TODO-MVP: simulation only; the descriptor's endpoints are recorded but not
 * dialed. A real resolution deploys via the fabric-cc-tools compiler
 * container and the Fabric connector's transact surface.
 */
export function simulatedFabricFromDescriptor(
  descriptor: LedgerDescriptor,
  escrow?: EscrowDeployment,
): IFabricLedgerFacade {
  if (descriptor.kind !== "fabric") {
    throw new Error(
      `simulatedFabricFromDescriptor: descriptor ${descriptor.ledgerId} is not fabric`,
    );
  }
  return new SimulatedFabricLedger({
    ledgerId: descriptor.ledgerId,
    kvDeployments: descriptor.contracts.kv.map((deployment) => ({
      contractId: deployment.contractId,
      namespaceName: deployment.name,
    })),
    escrowContractId: descriptor.contracts.escrow.contractId,
    escrowChannelName: descriptor.contracts.escrow.channelName,
    escrow,
  });
}

// ---- A ledger that is an EVM node --------------------------------------------

/**
 * How the contracts of a ledger stand as the source of a scope
 * (capability.ts). A token that is the whole source is read under its own
 * keys, the addresses of its holders, and is named by its namespace in the
 * record of the decommission; several contracts qualify their keys by the
 * name of each, since an address may hold several tokens; a KV namespace
 * qualifies its keys always, as the readers of the namespaces name them.
 * The root of the view is the root of the tree over the entries of every
 * contract, whichever way the keys are named.
 */
export function capabilitySourceOf(contracts: {
  /** The KV namespaces of the ledger, each with the domain that qualifies its keys. */
  readonly namespaces: readonly CapabilityDomain[];
  /** The tokens of the ledger, each with the domain that qualifies its keys. */
  readonly tokens: readonly CapabilityDomain[];
}): CapabilitySource & { readonly name?: string } {
  const only =
    contracts.namespaces.length === 0 ? contracts.tokens[0] : undefined;
  if (only !== undefined && contracts.tokens.length === 1) {
    return { contract: only.contract, name: only.domain };
  }
  return { contracts: [...contracts.namespaces, ...contracts.tokens] };
}

/** The contracts of a source as its readers take them: the `name` of the anchor is not theirs. */
function readerSourceOf(source: CapabilitySource): CapabilitySource {
  return "contract" in source
    ? { contract: source.contract }
    : { contracts: source.contracts };
}

/**
 * An EVM node behind a ledger descriptor of the besu kind: the node the
 * contracts of the descriptor are deployed on, and the account that acts
 * for the ledger on them.
 */
export interface NodeLedgerBinding {
  /** The URL of the node's JSON-RPC interface. */
  readonly url: string;
  /** The identifier of the chain, as its transactions are signed for it (EIP-155). */
  readonly chainId: number;
  /**
   * The account that signs the snapshot and the decommission of the
   * contracts of the ledger, and the write that proves each closure: the
   * issuer of a token, the operator of a KV namespace. A descriptor that
   * names another issuer for one of its tokens is refused.
   */
  readonly operator: EvmSigner;
  /** The account that receives the transfer that proves a token closed. */
  readonly probeRecipient: string;
  /**
   * How the transactions sent to the node wait for their receipt: the
   * capabilities built over the contracts of the descriptor take it, for
   * their decommission and their probe write, and the facade of the ledger
   * carries it. Left out, the capabilities wait as a client of the node
   * does by default, and the facade says none.
   */
  readonly receiptWaiting?: ReceiptWaiting;
}

/**
 * The escrow port of a ledger that holds no escrow: the source of a
 * scenario, on a node as in the simulation. Every entry point and every view
 * is refused, with the refusal the simulated source gives, so that a run
 * that mistakes its source for its target ends naming the mistake.
 */
class EscrowlessTarget implements ITargetLedger {
  constructor(readonly ledgerId: string) {}

  private refusal(): Promise<never> {
    return Promise.reject(
      new EscrowDisciplineError(
        "staging-before-prepared",
        `${this.ledgerId}: no escrow is deployed on this ledger`,
      ),
    );
  }

  prepare(): Promise<void> {
    return this.refusal();
  }
  inspectMigrator(): Promise<never> {
    return this.refusal();
  }
  stage(): Promise<void> {
    return this.refusal();
  }
  stageBatch(): Promise<void> {
    return this.refusal();
  }
  approve(): Promise<void> {
    return this.refusal();
  }
  commit(): Promise<void> {
    return this.refusal();
  }
  claim(): Promise<void> {
    return this.refusal();
  }
  preparedPair(): Promise<never> {
    return this.refusal();
  }
  preparers(): Promise<never> {
    return this.refusal();
  }
  leafCount(): Promise<never> {
    return this.refusal();
  }
  depth(): Promise<never> {
    return this.refusal();
  }
  migrationGranularity(): Promise<never> {
    return this.refusal();
  }
  stagedCount(): Promise<never> {
    return this.refusal();
  }
  isStaged(): Promise<never> {
    return this.refusal();
  }
  claimedCount(): Promise<never> {
    return this.refusal();
  }
  isClaimed(): Promise<never> {
    return this.refusal();
  }
  fullyStaged(): Promise<never> {
    return this.refusal();
  }
  approvals(): Promise<never> {
    return this.refusal();
  }
  commitRecord(): Promise<never> {
    return this.refusal();
  }
  finalState(): Promise<never> {
    return this.refusal();
  }
  stagedEntries(): Promise<never> {
    return this.refusal();
  }
  isPrepared(): Promise<never> {
    return this.refusal();
  }
  isCommitted(): Promise<never> {
    return this.refusal();
  }
  activationCount(): Promise<never> {
    return this.refusal();
  }
}

/**
 * The reading side of a ledger that deploys no contract implementing
 * IMigrationCapable, the target of a scenario: its anchor commits no root,
 * its readers sign nothing, and it hands out no capability. Each says so
 * when it is asked.
 */
function contractlessSource(
  ledgerId: string,
): Pick<LedgerAdapterSet, "anchor" | "createReader" | "capability"> {
  const reason = `${ledgerId} deploys no contract that implements IMigrationCapable`;
  return {
    anchor: {
      ledgerId,
      committedStateRootsAt: () => Promise.reject(new Error(reason)),
    },
    createReader: (options) => ({
      readerId: options.readerId,
      sourceLedgerId: ledgerId,
      extractView: () =>
        Promise.reject(
          new AresExtractionError(`reader ${options.readerId}: ${reason}`),
        ),
    }),
    capability: (contractName) => {
      throw new Error(
        `nodeAdapterSetFor: no capability is handed out for ${contractName}; ${reason}`,
      );
    },
  };
}

/**
 * The adapter set of a ledger descriptor over an EVM node: the contracts
 * the descriptor names are deployed on the node already, at the addresses
 * it gives, and the adapters reach them through its JSON-RPC interface.
 *
 * The reader and the anchor stand on the contracts that implement
 * IMigrationCapable, the KV namespaces and the tokens of the descriptor
 * (capability.ts). The escrow is the JsonRpcTargetLedger given as `escrow`,
 * deployed already at the address of the descriptor: the set fronts it, and
 * it reads the committee and the quorum of the escrow off the node before
 * its first send, as a facade that fronts an escrow does. Without one the
 * ledger holds no escrow, and every escrow call on the set is refused.
 *
 * The capabilities wait for the receipt of what they send as the binding
 * tells them (its `receiptWaiting`); a binding that tells them nothing
 * leaves them to wait as a client of the node does by default.
 *
 * Nothing is deployed and nothing is sent here: a scenario deploys the
 * contracts and the escrow with signed transactions, and resolves the
 * descriptor once their addresses are known.
 */
export function nodeAdapterSetFor(
  descriptor: LedgerDescriptor,
  node: NodeLedgerBinding,
  escrow?: JsonRpcTargetLedger,
): LedgerAdapterSet {
  if (descriptor.kind !== "besu") {
    throw new Error(
      `nodeAdapterSetFor: ${descriptor.ledgerId} is a ${descriptor.kind} ledger; an EVM node fronts a descriptor of the besu kind`,
    );
  }
  const escrowAddress = descriptor.contracts.escrow.address;
  if (
    escrow !== undefined &&
    (escrow.ledgerId !== descriptor.ledgerId ||
      escrowAddress === undefined ||
      normalizeAddress(escrowAddress) !== escrow.escrowAddress())
  ) {
    throw new Error(
      `nodeAdapterSetFor: the escrow of ${descriptor.ledgerId} is not the one deployed at ${escrow.escrowAddress()}`,
    );
  }
  const addressed = (deployment: {
    readonly name: string;
    readonly address?: string;
  }): string => {
    if (deployment.address === undefined) {
      throw new Error(
        `nodeAdapterSetFor: ${descriptor.ledgerId} names no address for the contract ${deployment.name}`,
      );
    }
    return deployment.address;
  };
  const operatorAddress = normalizeAddress(node.operator.address);
  // How the capabilities wait for a receipt when the binding tells them: as
  // the scenario of the ledger waits for every transaction it sends.
  const waiting =
    node.receiptWaiting === undefined
      ? {}
      : { receiptWaiting: node.receiptWaiting };
  const namespaces: readonly CapabilityDomain[] = descriptor.contracts.kv.map(
    (deployment) => ({
      domain: deployment.name,
      contract: new JsonRpcKvNamespace({
        ledgerId: descriptor.ledgerId,
        url: node.url,
        chainId: node.chainId,
        storeAddress: addressed(deployment),
        operator: node.operator,
        ...waiting,
      }),
    }),
  );
  const tokens: readonly CapabilityDomain[] = (
    descriptor.contracts.tokens ?? []
  ).map((deployment) => {
    if (normalizeAddress(deployment.issuer) !== operatorAddress) {
      throw new Error(
        `nodeAdapterSetFor: the token ${deployment.name} of ${descriptor.ledgerId} takes ${deployment.issuer} for its issuer, not ${operatorAddress}, the operator of the node`,
      );
    }
    return {
      domain: deployment.name,
      contract: new JsonRpcMigrationToken({
        ledgerId: descriptor.ledgerId,
        url: node.url,
        chainId: node.chainId,
        tokenAddress: addressed(deployment),
        issuer: node.operator,
        probeRecipient: node.probeRecipient,
        ...waiting,
      }),
    };
  });
  const contracts = new Map<string, MigrationCapableContract>(
    [...namespaces, ...tokens].map(({ domain, contract }) => [
      domain,
      contract,
    ]),
  );
  const source = capabilitySourceOf({ namespaces, tokens });

  const rpc = new JsonRpcClient({ url: node.url });
  const facade: NodeLedgerFacade = {
    kind: "node",
    url: node.url,
    chainId: node.chainId,
    ...(escrow === undefined ? {} : { node: escrow }),
    ...(node.receiptWaiting === undefined
      ? {}
      : { receiptWaiting: node.receiptWaiting }),
    blockNumber: async () =>
      quantityOf(await rpc.call<string>("eth_blockNumber"), "the block number"),
  };
  return {
    ledgerId: descriptor.ledgerId,
    facade,
    ...(contracts.size === 0
      ? contractlessSource(descriptor.ledgerId)
      : {
          anchor: new CapabilityAnchor(source),
          createReader: (options) =>
            new CapabilityReader({
              readerId: options.readerId,
              keyPair: options.keyPair,
              ...readerSourceOf(source),
            }),
          capability: (contractName, operator) => {
            const contract = contracts.get(contractName);
            if (contract === undefined) {
              throw new Error(
                `nodeAdapterSetFor: ${descriptor.ledgerId} deploys no contract named ${contractName}`,
              );
            }
            if (
              !isAddress(operator) ||
              normalizeAddress(operator) !== operatorAddress
            ) {
              throw new Error(
                `nodeAdapterSetFor: the contracts of ${descriptor.ledgerId} are held in the name of ${operatorAddress}, not of ${operator}`,
              );
            }
            return contract;
          },
        }),
    target: escrow ?? new EscrowlessTarget(descriptor.ledgerId),
  };
}
