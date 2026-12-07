/**
 * The read-only ledger checks of the bridge execution layer, against a
 * stand-in for a leaf's wrapper contract.
 */
import { LedgerType } from "@hyperledger-cacti/cactus-core-api";
import type { BridgeLeaf } from "../../../main/typescript/cross-chain-mechanisms/bridge/bridge-leaf";
import type {
  Amount,
  FungibleAsset,
  NonFungibleAsset,
  UniqueTokenID,
} from "../../../main/typescript/cross-chain-mechanisms/bridge/ontology/assets/asset";
import { SATPBridgeExecutionLayerImpl } from "../../../main/typescript/cross-chain-mechanisms/bridge/satp-bridge-execution-layer-implementation";
import {
  ClaimFormat,
  ERCTokenStandard,
  TokenType,
} from "../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import { MonitorService } from "../../../main/typescript/services/monitoring/monitor";

const monitorService = MonitorService.createOrGetMonitorService({
  logLevel: "silent",
  enabled: false,
});
monitorService.init();

const base = {
  referenceId: "reference",
  owner: "owner",
  contractName: "token-contract",
  network: { id: "network", ledgerType: LedgerType.Besu2X },
  ercTokenStandard: ERCTokenStandard.ERC_TOKEN_STANDARD_UNSPECIFIED,
};
const fungible = (amount: number): FungibleAsset => ({
  ...base,
  id: "erc20",
  type: TokenType.NONSTANDARD_FUNGIBLE,
  amount: amount as Amount,
});
const nft = (descriptor: bigint): NonFungibleAsset => ({
  ...base,
  id: "erc721",
  type: TokenType.NONSTANDARD_NONFUNGIBLE,
  uniqueDescriptor: descriptor as UniqueTokenID,
});

/**
 * The wrapper contract as the leaves expose it: a balance per wrapped
 * fungible asset, a set of held descriptors per wrapped NFT collection, and
 * an error for an asset that is not wrapped.
 */
function executionLayerOver(wrapper: {
  balances?: Record<string, number>;
  heldNfts?: Record<string, bigint[]>;
  unreachable?: boolean;
}) {
  const balances = wrapper.balances ?? {};
  const heldNfts = wrapper.heldNfts ?? {};
  const reach = () => {
    if (wrapper.unreachable) {
      throw new Error("ledger unreachable");
    }
  };
  const leaf = {
    getSupportedClaimFormats: () => [ClaimFormat.DEFAULT],
    getAssets: async () => {
      reach();
      return [...Object.keys(balances), ...Object.keys(heldNfts)];
    },
    getAsset: async (assetId: string, uniqueDescriptor?: bigint) => {
      reach();
      if (assetId in balances) {
        return { ...fungible(balances[assetId]), id: assetId };
      }
      if (assetId in heldNfts) {
        const held = heldNfts[assetId].includes(uniqueDescriptor ?? BigInt(0));
        return nft(held ? uniqueDescriptor! : BigInt(0));
      }
      throw new Error("Unexpected Token Type");
    },
  } as unknown as BridgeLeaf;
  return new SATPBridgeExecutionLayerImpl({
    leafBridge: leaf,
    logLevel: "silent" as never,
    monitorService,
  });
}

describe("SATPBridgeExecutionLayerImpl ledger checks", () => {
  it("tells a wrapped asset from one the bridge does not know", async () => {
    const layer = executionLayerOver({ balances: { erc20: 0 } });

    expect(await layer.verifyAssetExistence(fungible(1))).toBe(true);
    expect(await layer.verifyAssetExistence(nft(BigInt(7)))).toBe(false);
  });

  it.each([
    [100, 100, true],
    [150, 100, true],
    [99, 100, false],
    [0, 100, false],
  ])(
    "with %i held, an amount of %i is held: %s",
    async (balance, amount, expected) => {
      const layer = executionLayerOver({ balances: { erc20: balance } });

      expect(await layer.verifyLockAsset(fungible(amount))).toBe(expected);
    },
  );

  it("holds an NFT only when the bridge holds that descriptor", async () => {
    const layer = executionLayerOver({ heldNfts: { erc721: [BigInt(7)] } });

    expect(await layer.verifyLockAsset(nft(BigInt(7)))).toBe(true);
    expect(await layer.verifyLockAsset(nft(BigInt(8)))).toBe(false);
  });

  it("reports an asset that is not wrapped as not held, instead of failing", async () => {
    const layer = executionLayerOver({});

    expect(await layer.verifyLockAsset(fungible(100))).toBe(false);
    expect(await layer.verifyLockAsset(nft(BigInt(7)))).toBe(false);
  });

  it("fails, rather than answer, when the ledger cannot be read", async () => {
    const layer = executionLayerOver({
      balances: { erc20: 100 },
      unreachable: true,
    });

    await expect(layer.verifyLockAsset(fungible(100))).rejects.toThrow(
      "ledger unreachable",
    );
    await expect(layer.verifyAssetExistence(fungible(100))).rejects.toThrow(
      "ledger unreachable",
    );
  });
});
