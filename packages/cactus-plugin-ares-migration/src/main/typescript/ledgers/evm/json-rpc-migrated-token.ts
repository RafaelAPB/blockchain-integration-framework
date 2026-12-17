/*
 * JSON-RPC adapter and transfer-liveness benchmark for `AresMigratedToken.sol`
 * over a committed `IMigratedState` (`AresEscrow`) instance on an EVM node
 * (Part G).
 */

import { decodeOutput, encodeArguments, encodeCall } from "./abi";
import { normalizeAddress } from "./hex";
import {
  EvmReceipt,
  EvmSigner,
  JsonRpcEscrow,
  JsonRpcEscrowOptions,
} from "./json-rpc-escrow";

const SIGNATURES = {
  constructor: "constructor(address,string,uint256)",
  totalSupply: "totalSupply()",
  balanceOf: "balanceOf(address)",
  isImported: "isImported(address)",
  isHydrated: "isHydrated(address)",
  importBalance: "importBalance(address)",
  activateDigestBalance: "activateDigestBalance(address,uint32,bytes)",
  transfer: "transfer(address,uint256)",
  approve: "approve(address,uint256)",
  transferFrom: "transferFrom(address,address,uint256)",
} as const;

export interface MigratedTokenTransferMetrics {
  readonly deploymentGas: number;
  readonly digestActivationGas: number | null;
  readonly firstTransferGas: number;
  readonly warmTransferGas: number;
  readonly balancesMatchAfterTransfer: boolean;
}

export class JsonRpcMigratedToken {
  private constructor(
    private readonly node: JsonRpcEscrow,
    public readonly address: string,
  ) {}

  public static async deploy(
    options: JsonRpcEscrowOptions & {
      readonly deployer: EvmSigner;
      readonly escrowAddress: string;
      readonly namespacePrefix?: string;
      readonly initialTotalSupply?: bigint;
    },
    creationCode: Uint8Array,
  ): Promise<{
    readonly token: JsonRpcMigratedToken;
    readonly receipt: EvmReceipt;
  }> {
    const node = new JsonRpcEscrow(options);
    const args = encodeArguments(SIGNATURES.constructor, [
      normalizeAddress(options.escrowAddress),
      options.namespacePrefix ?? "",
      options.initialTotalSupply ?? 0n,
    ]);
    const deployData = new Uint8Array(creationCode.length + args.length);
    deployData.set(creationCode);
    deployData.set(args, creationCode.length);
    const deployed = await node.deployCode(options.deployer, deployData);
    return {
      token: new JsonRpcMigratedToken(node, deployed.address),
      receipt: deployed.receipt,
    };
  }

  public async totalSupply(): Promise<bigint> {
    const raw = await this.node.call(
      this.address,
      encodeCall(SIGNATURES.totalSupply, []),
    );
    const [val] = decodeOutput("uint256", raw);
    if (typeof val !== "bigint") {
      throw new Error("AresMigratedToken.totalSupply: expected uint256");
    }
    return val;
  }

  public async balanceOf(holder: string): Promise<bigint> {
    const raw = await this.node.call(
      this.address,
      encodeCall(SIGNATURES.balanceOf, [normalizeAddress(holder)]),
    );
    const [val] = decodeOutput("uint256", raw);
    if (typeof val !== "bigint") {
      throw new Error("AresMigratedToken.balanceOf: expected uint256");
    }
    return val;
  }

  public async isHydrated(holder: string): Promise<boolean> {
    const raw = await this.node.call(
      this.address,
      encodeCall(SIGNATURES.isHydrated, [normalizeAddress(holder)]),
    );
    const [val] = decodeOutput("bool", raw);
    return val === true;
  }

  public async activateDigestBalance(
    caller: EvmSigner,
    holder: string,
    layer: number,
    rawDecimalBalance: string,
  ): Promise<EvmReceipt> {
    const sent = await this.node.submit(
      caller,
      this.address,
      encodeCall(SIGNATURES.activateDigestBalance, [
        normalizeAddress(holder),
        BigInt(layer),
        new Uint8Array(Buffer.from(rawDecimalBalance, "utf8")),
      ]),
    );
    return sent.receipt;
  }

  public async transfer(
    sender: EvmSigner,
    to: string,
    amount: bigint,
  ): Promise<EvmReceipt> {
    const sent = await this.node.submit(
      sender,
      this.address,
      encodeCall(SIGNATURES.transfer, [normalizeAddress(to), amount]),
    );
    return sent.receipt;
  }
}

/**
 * Benchmarks post-migration ERC-20 transfer liveness and gas on a committed
 * `AresEscrow` (`IMigratedState`): deploys `AresMigratedToken`, optionally
 * activates a `Digest` balance via `finalVerify`, executes a first transfer
 * (hydrating storage) and a warm second transfer, and checks resulting
 * balances.
 */
export async function measureMigratedTokenTransfers(args: {
  readonly rpcOptions: JsonRpcEscrowOptions;
  readonly deployer: EvmSigner;
  readonly holderSigner: EvmSigner;
  readonly recipientAddress: string;
  readonly escrowAddress: string;
  readonly migratedTokenCreationCode: Uint8Array;
  readonly namespacePrefix?: string;
  readonly initialBalance: bigint;
  readonly digestOpening?: {
    readonly layer: number;
    readonly rawDecimalBalance: string;
  };
}): Promise<MigratedTokenTransferMetrics> {
  const { token, receipt: deployReceipt } = await JsonRpcMigratedToken.deploy(
    {
      ...args.rpcOptions,
      deployer: args.deployer,
      escrowAddress: args.escrowAddress,
      namespacePrefix: args.namespacePrefix,
    },
    args.migratedTokenCreationCode,
  );
  let digestActivationGas: number | null = null;
  if (args.digestOpening !== undefined) {
    const actReceipt = await token.activateDigestBalance(
      args.deployer,
      args.holderSigner.address,
      args.digestOpening.layer,
      args.digestOpening.rawDecimalBalance,
    );
    digestActivationGas = Number(actReceipt.gasUsed);
  }
  const firstReceipt = await token.transfer(
    args.holderSigner,
    args.recipientAddress,
    1n,
  );
  const warmReceipt = await token.transfer(
    args.holderSigner,
    args.recipientAddress,
    1n,
  );
  const senderAfter = await token.balanceOf(args.holderSigner.address);
  const recipientAfter = await token.balanceOf(args.recipientAddress);
  return {
    deploymentGas: Number(deployReceipt.gasUsed),
    digestActivationGas,
    firstTransferGas: Number(firstReceipt.gasUsed),
    warmTransferGas: Number(warmReceipt.gasUsed),
    balancesMatchAfterTransfer:
      senderAfter === args.initialBalance - 2n && recipientAfter >= 2n,
  };
}
