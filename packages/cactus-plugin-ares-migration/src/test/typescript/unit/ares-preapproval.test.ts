import { buildEvalScenario } from "../experiments/scenarios/eval-scenario";
import { AresMigrationRun } from "../../../main/typescript/protocol/run";
import { protocolRecordDigest } from "../../../main/typescript/evidence/protocol-record";
import { verifyDigestHex } from "../../../main/typescript/cryptography/crypto";

describe("verification precedes each member's approval", () => {
  test.each(["migrator-address", "prepared-pair", "staged-leaves"] as const)(
    "a member that observes a wrong %s complains while the quorum can commit",
    async (check) => {
      const scenario = await buildEvalScenario({
        direction: "besu-to-fabric",
        keys: 1,
        contracts: 1,
        committeeSize: 4,
        quorumSize: 3,
        conflicts: 0,
        abortAt: undefined,
      });
      const target = scenario.target.target;
      const member = scenario.members[3];
      let inspections = 0;
      const localRead = new Proxy(target, {
        get(port, property, receiver) {
          if (property === "inspectMigrator" && check === "migrator-address") {
            return async () => {
              const info = await port.inspectMigrator();
              return ++inspections === 1
                ? info
                : { ...info, migratorAddress: "other-account" };
            };
          }
          if (property === "preparedPair" && check === "prepared-pair") {
            return async () => ({
              ...(await port.preparedPair()),
              dStar: "other-pair",
            });
          }
          if (property === "isStaged" && check === "staged-leaves") {
            return async () => false;
          }
          if (property === "isStagedBatch" && check === "staged-leaves") {
            return async (_first: number, count: number) =>
              Array(count).fill(false);
          }
          return Reflect.get(port, property, receiver);
        },
      });
      const outcome = await new AresMigrationRun({
        config: scenario.config,
        sourceAnchor: scenario.source.anchor,
        targetLedger: target,
        pubKeyring: scenario.pubKeyring,
        members: scenario.members.map((m) =>
          m === member ? { ...m, targetLedger: localRead } : m,
        ),
      }).execute();
      expect(outcome.status).toBe("committed");
      expect(outcome.vetted).toBe(false);
      expect(await target.approvals()).not.toContain(member.memberId);
      const records = outcome.evidence.protocolRecords;
      const challenge = records.find((r) => r.kind === "challenge");
      if (!challenge) throw new Error("no authenticated challenge");
      expect(challenge).toMatchObject({ memberId: member.memberId, check });
      expect(
        verifyDigestHex(
          protocolRecordDigest(outcome.evidence.cfgDigest, challenge),
          challenge.signature,
          scenario.pubKeyring[member.memberId],
        ),
      ).toBe(true);
      expect(records.at(-1)).toMatchObject({
        kind: "commit",
        memberId: scenario.config.committee[0],
      });
    },
  );
});
