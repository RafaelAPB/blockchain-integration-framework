import {
  generateMemberKeyPair,
  signPayload,
} from "../../../main/typescript/cryptography/crypto";
import {
  bindTargetKey,
  evaluateB1Bindings,
  controllerAddress,
  migrationInvitation,
} from "../../../main/typescript/evidence/judge-bindings";

describe("B1: source-authorized controllers of this instance", () => {
  const committee = ["alice", "bob"];
  const input = {
    migrationId: "invitation-1",
    sourceLedgerId: "source",
    targetLedgerId: "target",
    migratorAddress: "migrator-1",
    application: { contracts: ["app"], domains: ["d"] },
    scope: ["d/k"],
    cutoffHeight: 1,
    confirmationBufferDepth: 0,
    identityMap: {},
    committee,
    endorsementQuorumSize: 2,
  };
  const instance = migrationInvitation(input);
  const sources = committee.map(generateMemberKeyPair);
  const ring = Object.fromEntries(
    sources.map((s) => [s.memberId, s.publicKey]),
  );
  const keys = committee.map((id) =>
    controllerAddress(generateMemberKeyPair(id).publicKey),
  );
  const bindings = sources.map((s, i) => bindTargetKey(instance, s, keys[i]));
  const cfg = {
    ...input,
    committee,
    endorsementQuorumSize: 2,
    targetKeyBindings: bindings,
  };
  const read = {
    migratorAddress: instance.migratorAddress,
    approverKeys: keys,
    threshold: 2,
  };
  it("uses the observed set, not its ordering", () => {
    expect(
      evaluateB1Bindings(cfg, instance, ring, {
        ...read,
        approverKeys: [...keys].reverse(),
      }),
    ).toEqual({ ok: true, reasons: [] });
  });
  it("accepts Q returns from four invitees, not an unbound config signer or invalid fourth binding", () => {
    const all = [
      ...sources,
      generateMemberKeyPair("carol"),
      generateMemberKeyPair("dan"),
    ];
    const proposal = {
      ...input,
      committee: all.map((s) => s.memberId),
      endorsementQuorumSize: 3,
    };
    const expected = migrationInvitation(proposal);
    const returned = all
      .slice(0, 3)
      .map((s) =>
        bindTargetKey(
          expected,
          s,
          controllerAddress(generateMemberKeyPair(s.memberId).publicKey),
        ),
      );
    const config = { ...proposal, targetKeyBindings: returned };
    const sourceKeys = Object.fromEntries(
      all.map((s) => [s.memberId, s.publicKey]),
    );
    const observation = {
      ...read,
      threshold: 3,
      approverKeys: returned.map((b) => b.targetKey),
    };
    expect(
      evaluateB1Bindings(config, expected, sourceKeys, observation, [
        "alice",
        "bob",
        "carol",
      ]).ok,
    ).toBe(true);
    expect(
      evaluateB1Bindings(config, expected, sourceKeys, observation, [
        "alice",
        "dan",
      ]).unboundSigners,
    ).toEqual(["dan"]);
    expect(
      evaluateB1Bindings(
        { ...config, targetKeyBindings: returned.slice(0, 2) },
        expected,
        sourceKeys,
        observation,
      ).ok,
    ).toBe(false);
    const invalid = {
      ...returned[0],
      memberId: "dan",
      targetKey: controllerAddress(generateMemberKeyPair("another").publicKey),
    };
    expect(
      evaluateB1Bindings(
        { ...config, targetKeyBindings: [...returned, invalid] },
        expected,
        sourceKeys,
        {
          ...observation,
          approverKeys: [...observation.approverKeys, invalid.targetKey],
        },
      ).reasons,
    ).toContain("invalid-binding-signature");
  });
  it("rejects foreign instances, another act, and duplicate or missing key assignments", () => {
    for (const bad of [
      { ...cfg, migrationId: "other" },
      { ...cfg, targetKeyBindings: bindings.slice(1) },
      { ...cfg, targetKeyBindings: [bindings[0], bindings[0]] },
      {
        ...cfg,
        targetKeyBindings: [
          bindings[0],
          bindTargetKey(instance, sources[1], keys[0]),
        ],
      },
      {
        ...cfg,
        targetKeyBindings: [
          bindings[0],
          bindTargetKey(
            instance,
            sources[1],
            controllerAddress(sources[0].publicKey),
          ),
        ],
      },
      {
        ...cfg,
        targetKeyBindings: [
          bindings[0],
          {
            ...bindings[1],
            signature: Buffer.from(
              signPayload(
                { ...instance, targetKey: keys[1] },
                sources[1].privateKey,
              ),
            ).toString("hex"),
          },
        ],
      },
    ]) {
      expect(evaluateB1Bindings(bad, instance, ring, read).ok).toBe(false);
    }
    const other = { ...instance, migratorAddress: "different" };
    expect(
      evaluateB1Bindings({ ...cfg, ...other }, other, ring, {
        ...read,
        ...other,
      }).ok,
    ).toBe(false);
  });
  it("requires independently read address, exact controller set and threshold", () => {
    for (const observation of [
      { ...read, migratorAddress: "other" },
      { ...read, approverKeys: keys.slice(1) },
      { ...read, approverKeys: [keys[0], keys[0]] },
      {
        ...read,
        approverKeys: [...keys, controllerAddress(sources[0].publicKey)],
      },
      { ...read, threshold: 1 },
    ]) {
      expect(evaluateB1Bindings(cfg, instance, ring, observation).ok).toBe(
        false,
      );
    }
  });
  it("does not replay at another cutoff of the same migration ID and address", () => {
    const changed = { ...cfg, cutoffHeight: 2 };
    expect(evaluateB1Bindings(changed, instance, ring, read).reasons).toContain(
      "unexpected-instance-digest",
    );
    const newInvitation = migrationInvitation(changed);
    expect(
      evaluateB1Bindings(changed, newInvitation, ring, read).reasons,
    ).toContain("invalid-binding-signature");
  });
  it("binds the application's contracts, domains, scope, identity map, policy and level", () => {
    for (const change of [
      { application: { ...input.application, contracts: ["another"] } },
      { application: { ...input.application, domains: ["another"] } },
      { scope: ["d/another"] },
      { identityMap: { user: "other" } },
      { referencePolicy: { d: "referenced" as const } },
      { migrationGranularity: "digest" as const },
    ]) {
      const changed = { ...cfg, ...change };
      expect(
        evaluateB1Bindings(changed, migrationInvitation(changed), ring, read)
          .reasons,
      ).toContain("invalid-binding-signature");
    }
  });
});
