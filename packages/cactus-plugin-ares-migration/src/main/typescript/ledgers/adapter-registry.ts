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
 * The migration escrow is deployed on the target with the committee and the
 * quorum of the configuration (the `escrow` option): the simulated facades
 * deploy it with them. The contract and the chaincode take arm from a
 * member, so the escrow target arms through the first member of that
 * committee; approvals name their member on every call.
 *
 * TODO-MVP: when no facade is injected, the registry constructs an
 * in-process SIMULATED ledger (SimulatedBesuLedger / SimulatedFabricLedger)
 * with deterministic addresses/chaincode ids derived from the descriptor.
 * The committee stays in-process (documented deviation): default n=3, f=1,
 * Q_e=2 (the paper's worked example); n=1 for smoke runs.
 */

import { ILedgerReader, ISourceLedgerAnchor } from "../ledger-reader";
import { EscrowDeployment, ITargetLedger } from "../target-ledger";
import { MemberKeyPair } from "../crypto";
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
   * The facade the adapters talk to. Simulated by default; a real
   * connector-backed facade can be injected via resolveLedgerAdapters.
   */
  readonly facade: LedgerFacadeHandle;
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
    };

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
   * The deployment of the migration escrow on the target: its committee and
   * its quorum (the committee and the endorsement quorum of the
   * configuration), and the migration detail it stores the plan's records
   * at (that of the configuration). The simulated facades deploy the escrow
   * with it; an injected facade fronts an escrow that is deployed already,
   * and only the arming member (the first of the committee) is read off it.
   * Without it the target holds no escrow, and every escrow call on it is
   * refused.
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

/** Besu descriptor with every deployment's address made concrete. */
interface NormalizedBesuDescriptor {
  readonly kv: readonly KvContractDeployment[];
  readonly escrow: EscrowContractDeployment;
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
 * per KV namespace (deterministic addresses when the descriptor omits them)
 * plus one AresEscrow deployment, deployed with `escrow` when given.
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
    escrow,
  });
}
