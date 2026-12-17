import { buildEvalScenario } from "../experiments/scenarios/eval-scenario";
import {
  AresMigrationRun,
  AresRunError,
} from "../../../main/typescript/protocol/run";
import type { IMigratorInspection } from "../../../main/typescript/migration/target-ledger";
import { planGeneratorCodeDigest } from "../../../main/typescript/protocol/code-digests";
import { signEndorsement } from "../../../main/typescript/cryptography/crypto";
import { judgeReport } from "../../../main/typescript/evidence/judge";

async function setup(
  direction: "besu-to-fabric" | "fabric-to-besu" = "besu-to-fabric",
  bindingMembers?: readonly string[],
) {
  const scene = await buildEvalScenario(
    {
      direction,
      keys: 1,
      contracts: 1,
      committeeSize: 4,
      quorumSize: 3,
      conflicts: 0,
      abortAt: undefined,
    },
    { bindingMembers },
  );
  return {
    config: scene.config,
    sourceAnchor: scene.source.anchor,
    targetLedger: scene.target.target,
    members: scene.members,
    pubKeyring: scene.pubKeyring,
  };
}

describe("Agreement migrator verification", () => {
  it("deploys for just the quorum of returned bindings; a member with no binding does not sign", async () => {
    const returns = ["M1", "M3", "M4"];
    const opts = await setup("fabric-to-besu", returns);
    const result = await new AresMigrationRun(opts).execute();
    expect(result.status).toBe("committed");
    expect(result.evidence.configEndorsements.map((e) => e.memberId)).toEqual(
      returns,
    );
    expect(result.evidence.migratorRefusals).toEqual({
      M2: "config-signer-without-binding",
    });
    expect(await opts.targetLedger.approvals()).toEqual(returns);
    const outsider = opts.members[1];
    const digest = result.evidence.cfgDigest;
    const invitation = outsider.expectedInstance;
    if (!invitation) throw new Error("Missing test invitation");
    const evidence = {
      ...result.evidence,
      configEndorsements: [
        ...result.evidence.configEndorsements,
        {
          memberId: outsider.memberId,
          signature: signEndorsement(
            digest,
            digest,
            outsider.keyPair.privateKey,
          ),
        },
      ],
    };
    expect(
      judgeReport(evidence, opts.pubKeyring, undefined, {
        bindings: {
          invitation,
          inspection: await opts.targetLedger.inspectMigrator(),
        },
      }).checks.B1,
    ).toEqual({ status: "violation", members: ["M2"] });
  });
  it("does not deploy when the pre-provisioned returns cannot reach quorum", async () => {
    const opts = await setup("besu-to-fabric", ["M1", "M2"]);
    const deploy = jest.spyOn(opts.targetLedger, "deployMigrator");
    const result = await new AresMigrationRun(opts).execute();
    expect(result).toMatchObject({
      status: "aborted",
      phase: "agreement",
      reason: "insufficient returned bindings",
    });
    expect(deploy).not.toHaveBeenCalled();
    expect(result.evidence.configEndorsements).toHaveLength(0);
    expect(result.evidence.protocolRecords.at(-1)?.kind).toBe("abort");
  });
  it.each(["besu-to-fabric", "fabric-to-besu"] as const)(
    "deploys in Agreement, inspects for every signer: %s",
    async (direction) => {
      const opts = await setup(direction);
      await expect(opts.targetLedger.inspectMigrator()).rejects.toThrow();
      const result = await new AresMigrationRun(opts).execute();
      expect(result.status).toBe("committed");
      const reads = Object.entries(result.evidence.migratorInspections ?? {});
      expect(reads.map(([id]) => id)).toEqual(opts.config.committee);
      for (const [, read] of reads)
        expect(read).toMatchObject({
          approverKeys: opts.config.targetKeyBindings?.map((b) => b.targetKey),
          threshold: 3,
          migratorAddress: opts.config.migratorAddress,
          runtimeCodeDigest: opts.config.escrowCodeDigest,
          fresh: true,
        });
      expect(opts.config.planGeneratorDigest).toBe(planGeneratorCodeDigest());
      expect((await opts.targetLedger.inspectMigrator()).fresh).toBe(false);
    },
  );

  it.each([
    ["wrong-threshold", { threshold: 1 }],
    ["wrong-controllers", { approverKeys: [] }],
    ["unexpected-migrator", { migratorAddress: "substituted" }],
    ["migrator-not-fresh", { fresh: false }],
    ["unexpected-runtime-digest", { runtimeCodeDigest: "substituted" }],
  ] as const)(
    "member refuses %s while unaffected members proceed",
    async (reason, mismatch) => {
      const opts = await setup();
      const port = new Proxy(opts.targetLedger, {
        get(target, key, receiver) {
          return key === "inspectMigrator"
            ? async (): Promise<IMigratorInspection> => ({
                ...(await target.inspectMigrator()),
                ...mismatch,
              })
            : Reflect.get(target, key, receiver);
        },
      });
      const result = await new AresMigrationRun({
        ...opts,
        members: opts.members.map((member, i) =>
          i === 1 ? { ...member, targetLedger: port } : member,
        ),
      }).execute();
      expect(result.status).toBe("committed");
      expect(result.evidence.migratorRefusals).toEqual({ M2: reason });
      expect(result.evidence.configEndorsements.map((e) => e.memberId)).toEqual(
        ["M1", "M3", "M4"],
      );
    },
  );

  it.each(["generator", "instance", "binding", "unsigned"] as const)(
    "refuses %s before the config signature, with signed no-quorum abort",
    async (fault) => {
      const opts = await setup();
      const config = { ...opts.config };
      if (fault === "generator") config.planGeneratorDigest = "0".repeat(64);
      if (fault === "instance") config.cutoffHeight++;
      if (fault === "binding")
        config.targetKeyBindings = config.targetKeyBindings?.slice(1);
      if (fault === "unsigned") {
        delete config.targetKeyBindings;
        delete config.migratorAddress;
        delete config.planGeneratorDigest;
      }
      const result = await new AresMigrationRun({ ...opts, config }).execute();
      expect(result).toMatchObject({ status: "aborted", phase: "agreement" });
      expect(result.evidence.configEndorsements).toHaveLength(0);
      expect(result.evidence.protocolRecords.at(-1)?.kind).toBe("abort");
    },
  );

  it("keeps a failed member RPC distinct from a definite protocol mismatch", async () => {
    const opts = await setup();
    jest
      .spyOn(opts.targetLedger, "inspectMigrator")
      .mockRejectedValue(new Error("RPC unavailable"));
    await expect(new AresMigrationRun(opts).execute()).rejects.toThrow(
      AresRunError,
    );
  });
});
