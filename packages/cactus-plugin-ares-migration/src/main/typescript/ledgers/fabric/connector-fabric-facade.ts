/*
 * Connector-backed IFabricLedgerFacade over @hyperledger-cacti/cactus-plugin-ledger-connector-fabric.
 *
 * Bridges Ares ledger adapters (`FabricLedgerReader`, `FabricStateAnchor`,
 * `FabricEscrowTarget`) to a single multi-tenant `ares-kv` chaincode deployed
 * once per block on `FabricTestLedgerV1`:
 * - Prepends `<runNamespacePrefix>:<request.contractName>` as the chaincode
 *   `namespace` argument so every KV store and escrow across all runs in a
 *   block is strictly isolated without redeploying chaincode.
 * - Maps `<violation>:` chaincode errors into `EscrowDisciplineError` so the
 *   protocol core's fail-closed discipline path works identically to EVM.
 * - Verifies historical `atHeight` `GetAll` reads and `committedRootsAtHeight`
 *   via `Snapshot` / `GetSnapshot` + `qscc.GetBlockByTxID` (`connector.getBlock`),
 *   preserving the height-pinned BUNGEE view-projection invariant.
 * - Tracks transaction counts, UTF-8 payload bytes, and submit/evaluate
 *   latencies (Fabric meters no gas).
 */

import { merkleRootOf } from "../../cryptography/merkle";
import {
  DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
  ESCROW_VIOLATIONS,
  EscrowViolationName,
} from "../../migration/escrow-rules";
import {
  EscrowDeployment,
  EscrowDisciplineError,
  TargetControllers,
} from "../../migration/target-ledger";
import { DEFAULT_MIGRATION_GRANULARITY } from "../../protocol/ares-cfg";
import { fabricChaincodeRuntimeDigest } from "../../protocol/code-digests";
import { AresExtractionError } from "../../views/ledger-reader";
import { namespacedKey } from "../simulated/simulated-kv-core";
import {
  FabricFacadeCostMetrics,
  FabricTransactRequest,
  FabricTransactResponse,
  IFabricLedgerFacade,
  parseFabricGetAllOutput,
} from "./fabric-client";

export interface FabricConnectorCredential {
  readonly keychainId: string;
  readonly keychainRef: string;
}

/** Structural subset of `PluginLedgerConnectorFabric` used by `ConnectorFabricLedgerFacade`. */
export interface IFabricConnectorLike {
  transact(req: {
    readonly channelName: string;
    readonly contractName: string;
    readonly invocationType:
      | "FabricContractInvocationType.SEND"
      | "FabricContractInvocationType.CALL";
    readonly methodName: string;
    readonly params: string[];
    readonly signingCredential: FabricConnectorCredential;
  }): Promise<{
    readonly functionOutput: string;
    readonly transactionId: string;
  }>;
  getChainInfo(req: {
    readonly channelName: string;
    readonly gatewayOptions: {
      readonly identity: string;
      readonly wallet: {
        readonly keychain: FabricConnectorCredential;
      };
    };
  }): Promise<{
    readonly height: number;
    readonly currentBlockHash?: string;
    readonly previousBlockHash?: string;
  }>;
  getBlock(req: {
    readonly channelName: string;
    readonly query: {
      readonly transactionId?: string;
      readonly blockNumber?: string;
    };
    readonly responseType: "cacti:full-block";
    readonly gatewayOptions: {
      readonly identity: string;
      readonly wallet: {
        readonly keychain: FabricConnectorCredential;
      };
    };
  }): Promise<unknown>;
}

export interface ConnectorKvDeployment {
  readonly contractId: string;
  readonly namespaceName: string;
}

export interface ConnectorFabricLedgerFacadeOptions {
  readonly ledgerId: string;
  readonly connector: IFabricConnectorLike;
  /** Actual chaincode name committed on `channelName` (e.g. `ares-kv-<block>`). */
  readonly deployedContractName: string;
  readonly channelName?: string;
  /** Unique per-run prefix (`<block>:e<epoch>:<slot>`) isolating state across runs. */
  readonly runNamespacePrefix: string;
  readonly kvDeployments: readonly ConnectorKvDeployment[];
  readonly escrowContractId: string;
  readonly defaultCredential: FabricConnectorCredential;
  /** Maps member IDs (`M1`) and/or Fabric client identities (`x509::...`) to credentials. */
  readonly memberCredentials?: Readonly<
    Record<string, FabricConnectorCredential>
  >;
  readonly escrow?: EscrowDeployment;
  readonly codeDigest?: string;
}

interface ParsedSnapshot {
  readonly root: string;
  readonly entryCount: number;
  readonly txId: string;
}

function parseChaincodeSnapshot(raw: string): ParsedSnapshot | null {
  if (raw === "") {
    return null;
  }
  const parsed = JSON.parse(raw) as Partial<ParsedSnapshot>;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    typeof parsed.root !== "string" ||
    typeof parsed.entryCount !== "number" ||
    typeof parsed.txId !== "string" ||
    parsed.txId.length === 0
  ) {
    throw new Error(
      `ConnectorFabricLedgerFacade: malformed GetSnapshot payload: ${raw.slice(0, 120)}`,
    );
  }
  return {
    root: parsed.root,
    entryCount: parsed.entryCount,
    txId: parsed.txId,
  };
}

function matchEscrowViolation(message: string): {
  readonly violation: EscrowViolationName;
  readonly detail: string;
} | null {
  for (const violation of ESCROW_VIOLATIONS) {
    const marker = `${violation}:`;
    const idx = message.indexOf(marker);
    if (idx >= 0) {
      return {
        violation,
        detail: message.slice(idx).trim(),
      };
    }
  }
  return null;
}

export class ConnectorFabricLedgerFacade implements IFabricLedgerFacade {
  public readonly ledgerId: string;
  private readonly connector: IFabricConnectorLike;
  private readonly deployedContractName: string;
  private readonly defaultChannelName: string;
  private readonly runNamespacePrefix: string;
  private readonly kvDeployments: readonly ConnectorKvDeployment[];
  private readonly kvByContractId = new Map<string, string>();
  private readonly escrowContractId: string;
  private readonly defaultCredential: FabricConnectorCredential;
  private readonly memberCredentials: Readonly<
    Record<string, FabricConnectorCredential>
  >;
  private readonly escrowConfig?: EscrowDeployment;
  private readonly codeDigestValue: string;

  private escrowDeployed = false;
  private deployingEscrow: Promise<void> | null = null;
  private readonly txBlockNumberCache = new Map<string, number>();

  private totalTxCount = 0;
  private totalWrittenBytes = 0;
  private targetEscrowTxCount = 0;
  private targetEscrowWrittenBytes = 0;
  private readonly submitLatencies: number[] = [];
  private readonly evaluateLatencies: number[] = [];

  constructor(options: ConnectorFabricLedgerFacadeOptions) {
    this.ledgerId = options.ledgerId;
    this.connector = options.connector;
    this.deployedContractName = options.deployedContractName;
    this.defaultChannelName = options.channelName ?? "mychannel";
    this.runNamespacePrefix = options.runNamespacePrefix;
    this.kvDeployments = options.kvDeployments;
    for (const kv of options.kvDeployments) {
      if (this.kvByContractId.has(kv.contractId)) {
        throw new Error(
          `ConnectorFabricLedgerFacade(${options.ledgerId}): duplicate KV contractId ${kv.contractId}`,
        );
      }
      this.kvByContractId.set(kv.contractId, kv.namespaceName);
    }
    this.escrowContractId = options.escrowContractId;
    this.defaultCredential = options.defaultCredential;
    this.memberCredentials = options.memberCredentials ?? {};
    this.escrowConfig = options.escrow;
    this.codeDigestValue = options.codeDigest ?? fabricChaincodeRuntimeDigest();
  }

  public runtimeCodeDigest(): string {
    return this.codeDigestValue;
  }

  public costMetrics(): FabricFacadeCostMetrics {
    return {
      txCount: this.totalTxCount,
      writtenBytes: this.totalWrittenBytes,
      escrowTxCount: this.targetEscrowTxCount,
      escrowWrittenBytes: this.targetEscrowWrittenBytes,
      submitDurationsMs: [...this.submitLatencies],
      evaluateDurationsMs: [...this.evaluateLatencies],
    };
  }

  /** Latest 0-based committed block number on the channel (`BlockchainInfo.height - 1`). */
  public async getLedgerHeight(): Promise<number> {
    const info = await this.connector.getChainInfo({
      channelName: this.defaultChannelName,
      gatewayOptions: {
        identity: this.defaultCredential.keychainRef,
        wallet: { keychain: this.defaultCredential },
      },
    });
    return Math.max(0, info.height - 1);
  }

  /** Resolves the 0-based Fabric block number in which `txId` committed via `qscc.GetBlockByTxID`. */
  public async blockNumberOfTx(txId: string): Promise<number> {
    const cached = this.txBlockNumberCache.get(txId);
    if (cached !== undefined) {
      return cached;
    }
    const block = (await this.connector.getBlock({
      channelName: this.defaultChannelName,
      query: { transactionId: txId },
      responseType: "cacti:full-block",
      gatewayOptions: {
        identity: this.defaultCredential.keychainRef,
        wallet: { keychain: this.defaultCredential },
      },
    })) as { readonly cactiFullEvents?: { readonly blockNumber?: number } };
    const blockNumber = block.cactiFullEvents?.blockNumber;
    if (
      blockNumber === undefined ||
      !Number.isInteger(blockNumber) ||
      blockNumber < 0
    ) {
      throw new Error(
        `ConnectorFabricLedgerFacade(${this.ledgerId}): qscc.GetBlockByTxID returned no valid blockNumber for ${txId}`,
      );
    }
    this.txBlockNumberCache.set(txId, blockNumber);
    return blockNumber;
  }

  /** Deploys (initializes via `InitEscrow`) the run's escrow namespace once. */
  public async deployEscrow(): Promise<void> {
    if (this.escrowDeployed) {
      return;
    }
    if (this.deployingEscrow !== null) {
      await this.deployingEscrow;
      return;
    }
    const cfg = this.escrowConfig;
    if (cfg === undefined) {
      throw new Error(
        `ConnectorFabricLedgerFacade(${this.ledgerId}): no escrow deployment reserved`,
      );
    }
    this.deployingEscrow = (async () => {
      const controllers = new TargetControllers(cfg.controllerKeys);
      const members = cfg.committee.map((id) => controllers.key(id));
      if (members.length === 0 || cfg.quorum > members.length) {
        throw new EscrowDisciplineError(
          "invalid-entry",
          `ConnectorFabricLedgerFacade(${this.ledgerId}): cannot initialize escrow with ${members.length} members and quorum ${cfg.quorum}`,
        );
      }
      const granularity =
        cfg.migrationGranularity ?? DEFAULT_MIGRATION_GRANULARITY;
      const globalTimeout =
        cfg.globalTimeoutHeight ?? DEFAULT_GLOBAL_TIMEOUT_HEIGHT;
      await this.rawInvoke(
        this.defaultChannelName,
        this.namespaceFor(this.escrowContractId),
        "SEND",
        "InitEscrow",
        [
          JSON.stringify(members),
          String(cfg.quorum),
          granularity,
          String(globalTimeout),
        ],
        this.defaultCredential,
        false,
      );
      this.escrowDeployed = true;
    })();
    try {
      await this.deployingEscrow;
    } finally {
      this.deployingEscrow = null;
    }
  }

  public async transact(
    request: FabricTransactRequest,
  ): Promise<FabricTransactResponse> {
    const channelName = request.channelName || this.defaultChannelName;
    const isEscrow = request.contractName === this.escrowContractId;
    if (!isEscrow && !this.kvByContractId.has(request.contractName)) {
      throw new Error(
        `ConnectorFabricLedgerFacade(${this.ledgerId}): unknown contract ${request.contractName}`,
      );
    }
    if (
      isEscrow &&
      !this.escrowDeployed &&
      this.escrowConfig !== undefined &&
      !this.escrowConfig.deferDeployment
    ) {
      await this.deployEscrow();
    }

    const ns = this.namespaceFor(request.contractName);
    const credential = this.credentialFor(request.signer);

    if (
      !isEscrow &&
      request.methodName === "GetAll" &&
      request.atHeight !== undefined
    ) {
      return this.verifiedGetAllAtHeight(channelName, ns, request.atHeight);
    }

    return this.rawInvoke(
      channelName,
      ns,
      request.invocationType,
      request.methodName,
      request.params,
      credential,
      isEscrow,
    );
  }

  /**
   * Verifies every in-scope KV namespace was snapshotted (`FROZEN` or
   * `MIGRATED`) at a Fabric block `<= height`, verifies each namespace's
   * entries against its `Snapshot.root`, and returns `[namespaceRoot, ...instanceRoots]`.
   */
  public async committedRootsAtHeight(
    height: number,
  ): Promise<readonly string[]> {
    const resolved = await this.resolveVerifiedSnapshotsAt(height);
    if (resolved === null) {
      return [];
    }
    return [resolved.namespaceRoot, ...resolved.instanceRoots];
  }

  public async canonicalRootAtHeight(height: number): Promise<string | null> {
    const resolved = await this.resolveVerifiedSnapshotsAt(height);
    return resolved === null ? null : resolved.namespaceRoot;
  }

  private async resolveVerifiedSnapshotsAt(height: number): Promise<{
    readonly namespaceRoot: string;
    readonly instanceRoots: readonly string[];
  } | null> {
    if (!Number.isInteger(height) || height < 0) {
      return null;
    }
    const latestHeight = await this.getLedgerHeight();
    if (height > latestHeight) {
      return null;
    }
    const allLeaves: Array<{ key: string; value: string }> = [];
    const instanceRoots: string[] = [];
    for (const kv of this.kvDeployments) {
      const ns = this.namespaceFor(kv.contractId);
      const verified = await this.readFrozenNamespaceAt(
        this.defaultChannelName,
        ns,
        height,
      );
      if (verified === null) {
        return null;
      }
      instanceRoots.push(verified.root);
      for (const [plainKey, value] of Object.entries(verified.entries)) {
        allLeaves.push({
          key: namespacedKey(kv.namespaceName, plainKey),
          value,
        });
      }
    }
    return {
      namespaceRoot: merkleRootOf(allLeaves),
      instanceRoots,
    };
  }

  private async verifiedGetAllAtHeight(
    channelName: string,
    ns: string,
    atHeight: number,
  ): Promise<FabricTransactResponse> {
    const latestHeight = await this.getLedgerHeight();
    if (atHeight < 0 || atHeight > latestHeight) {
      throw new AresExtractionError(
        `ConnectorFabricLedgerFacade(${this.ledgerId}): requested height ${atHeight} outside [0, ${latestHeight}]`,
      );
    }
    const verified = await this.readFrozenNamespaceAt(
      channelName,
      ns,
      atHeight,
    );
    if (verified === null) {
      throw new AresExtractionError(
        `ConnectorFabricLedgerFacade(${this.ledgerId}): namespace ${ns} has no frozen Snapshot committed at or before block ${atHeight}`,
      );
    }
    return {
      functionOutput: verified.rawGetAll,
      transactionId: "",
    };
  }

  private async readFrozenNamespaceAt(
    channelName: string,
    ns: string,
    maxHeight: number,
  ): Promise<{
    readonly entries: Readonly<Record<string, string>>;
    readonly root: string;
    readonly rawGetAll: string;
  } | null> {
    const [statusRes, snapRes, allRes] = await Promise.all([
      this.rawInvoke(
        channelName,
        ns,
        "CALL",
        "Status",
        [],
        this.defaultCredential,
        false,
      ),
      this.rawInvoke(
        channelName,
        ns,
        "CALL",
        "GetSnapshot",
        [],
        this.defaultCredential,
        false,
      ),
      this.rawInvoke(
        channelName,
        ns,
        "CALL",
        "GetAll",
        [],
        this.defaultCredential,
        false,
      ),
    ]);
    const status = statusRes.functionOutput;
    if (status !== "FROZEN" && status !== "MIGRATED") {
      return null;
    }
    const snapshot = parseChaincodeSnapshot(snapRes.functionOutput);
    if (snapshot === null) {
      return null;
    }
    const snapBlock = await this.blockNumberOfTx(snapshot.txId);
    if (snapBlock > maxHeight) {
      return null;
    }
    const parsedAll = parseFabricGetAllOutput(allRes.functionOutput);
    const recomputed = merkleRootOf(
      Object.entries(parsedAll.entries).map(([key, value]) => ({
        key,
        value,
      })),
    );
    if (parsedAll.root !== snapshot.root || recomputed !== snapshot.root) {
      return null;
    }
    return {
      entries: parsedAll.entries,
      root: snapshot.root,
      rawGetAll: allRes.functionOutput,
    };
  }

  private namespaceFor(contractId: string): string {
    return `${this.runNamespacePrefix}:${contractId}`;
  }

  private credentialFor(signer?: string): FabricConnectorCredential {
    if (signer === undefined) {
      return this.defaultCredential;
    }
    const found = this.memberCredentials[signer];
    if (found === undefined) {
      throw new EscrowDisciplineError(
        "not-a-member",
        `ConnectorFabricLedgerFacade(${this.ledgerId}): no Fabric X.509 credential registered for signer ${signer}`,
      );
    }
    return found;
  }

  private async rawInvoke(
    channelName: string,
    ns: string,
    invocationType: "CALL" | "SEND",
    methodName: string,
    params: readonly string[],
    credential: FabricConnectorCredential,
    countAsEscrow: boolean,
  ): Promise<FabricTransactResponse> {
    const fullParams = [ns, ...params];
    const startedNs = process.hrtime.bigint();
    try {
      const response = await this.connector.transact({
        channelName,
        contractName: this.deployedContractName,
        invocationType:
          invocationType === "SEND"
            ? "FabricContractInvocationType.SEND"
            : "FabricContractInvocationType.CALL",
        methodName,
        params: fullParams,
        signingCredential: credential,
      });
      const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
      if (invocationType === "SEND") {
        this.submitLatencies.push(elapsedMs);
        const bytes =
          Buffer.byteLength(methodName, "utf8") +
          params.reduce(
            (sum, item) => sum + Buffer.byteLength(item, "utf8"),
            0,
          );
        this.totalTxCount += 1;
        this.totalWrittenBytes += bytes;
        if (countAsEscrow) {
          this.targetEscrowTxCount += 1;
          this.targetEscrowWrittenBytes += bytes;
        }
      } else {
        this.evaluateLatencies.push(elapsedMs);
      }
      return {
        functionOutput: response.functionOutput,
        transactionId: response.transactionId,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const matched = matchEscrowViolation(message);
      if (matched !== null) {
        throw new EscrowDisciplineError(matched.violation, matched.detail);
      }
      throw error;
    }
  }
}
