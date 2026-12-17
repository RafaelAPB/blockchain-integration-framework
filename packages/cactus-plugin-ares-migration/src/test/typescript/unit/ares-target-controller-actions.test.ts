import { BesuEscrowTarget } from "../../../main/typescript/ledgers/besu/BesuEscrowTarget";
import { SimulatedBesuLedger } from "../../../main/typescript/ledgers/besu/simulated-besu-ledger";
import { FabricEscrowTarget } from "../../../main/typescript/ledgers/fabric/FabricEscrowTarget";
import { SimulatedFabricLedger } from "../../../main/typescript/ledgers/fabric/simulated-fabric-ledger";
import {
  InMemoryTargetLedger,
  singleEntryBatchOf,
} from "../../../main/typescript/migration/target-ledger";
import { buildEscrowFixture } from "../utils/escrow-fixture";

const keys = {
  Alice: `0x${"11".repeat(20)}`,
  Bob: `0x${"22".repeat(20)}`,
  Carol: `0x${"33".repeat(20)}`,
};
const escrow = {
  committee: Object.keys(keys),
  quorum: 2,
  controllerKeys: keys,
};

function targetOf(
  ledgerId: "memory" | "besu" | "fabric",
  deferDeployment = false,
) {
  const address = `0x${"44".repeat(20)}`;
  if (ledgerId === "memory")
    return new InMemoryTargetLedger({
      ledgerId,
      migratorAddress: address,
      ...escrow,
    });
  if (ledgerId === "besu")
    return new BesuEscrowTarget({
      controllerKeys: keys,
      deployment: { name: "target", contractId: "AresEscrow", address },
      facade: new SimulatedBesuLedger({
        ledgerId,
        escrow: { ...escrow, deferDeployment },
        escrowAddress: address,
        kvDeployments: [
          { namespaceName: "kv", address: `0x${"55".repeat(20)}` },
        ],
      }),
    });
  return new FabricEscrowTarget({
    controllerKeys: keys,
    deployment: { name: "target", contractId: "escrow" },
    facade: new SimulatedFabricLedger({
      ledgerId,
      escrow: { ...escrow, deferDeployment },
      escrowContractId: "escrow",
      kvDeployments: [{ namespaceName: "kv", contractId: "kv" }],
    }),
  });
}

describe("target controller observations", () => {
  it.each(["besu", "fabric"] as const)(
    "%s distinguishes a reserved but missing migrator from a failed read",
    async (ledgerId) => {
      const target = targetOf(ledgerId, true);
      const refusal = {
        name: "MigratorInspectionRefusal",
        reason: "missing-migrator",
      };
      await expect(target.inspectMigrator()).rejects.toMatchObject(refusal);
      await expect(target.readControllerActions()).rejects.toMatchObject(
        refusal,
      );
    },
  );
  it.each(["memory", "besu", "fabric"] as const)(
    "%s reports accepted tuples and approvals under raw controller identities",
    async (ledgerId) => {
      const target = targetOf(ledgerId);
      const { cStar, dStar, transactions } = buildEscrowFixture().cases[0];
      const winning = { cStar, dStar, leafCount: 1, depth: 0 };
      // The same pair can occur in two prepares with different plan sizes.
      const losing = { cStar, dStar, leafCount: 2, depth: 1 };
      const instance = {
        ledgerId,
        migratorAddress:
          ledgerId === "fabric" ? "mychannel/escrow" : `0x${"44".repeat(20)}`,
      };
      expect(await target.readControllerActions()).toEqual({
        ...instance,
        prepares: [],
        approvals: null,
        commit: null,
      });
      await target.prepare("Carol", cStar, dStar, 2, 1);
      const partial = await target.readControllerActions();
      expect(partial.prepares).toEqual([
        { ...losing, controllers: [keys.Carol] },
      ]);
      expect(partial.approvals).toBeNull();
      await target.prepare("Alice", cStar, dStar, 1, 0);
      await target.prepare("Bob", cStar, dStar, 1, 0);
      await expect(target.approve("Carol", dStar, cStar)).rejects.toThrow();
      expect((await target.readControllerActions()).approvals).toEqual({
        cStar,
        dStar,
        controllers: [],
      });
      await target.storeBatch(
        cStar,
        dStar,
        singleEntryBatchOf(transactions[0]),
      );
      await target.approve("Bob", cStar, dStar);
      await target.approve("Alice", cStar, dStar);
      await target.commit({
        cStar,
        dStar,
        cStarEndorsements: [],
        dStarEndorsements: [],
        finalCheckpoint: "",
      });
      const committed = await target.readControllerActions();
      expect(committed).toMatchObject({
        ...instance,
        prepares: [
          { ...losing, controllers: [keys.Carol] },
          { ...winning, controllers: [keys.Alice, keys.Bob] },
        ],
        approvals: { cStar, dStar, controllers: [keys.Bob, keys.Alice] },
        commit: {
          cStar,
          dStar,
          approvers: [keys.Bob, keys.Alice],
          transactionCount: 1,
        },
      });
      expect(await target.approvals()).toEqual(["Bob", "Alice"]);
      await expect(target.approve("Carol", cStar, dStar)).rejects.toThrow();
      expect(await target.readControllerActions()).toEqual(committed);
      expect(await target.readControllerCommit()).toEqual({
        ...instance,
        commit: committed.commit,
      });
    },
  );
});
