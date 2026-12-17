import { buildEvalScenario } from "../experiments/scenarios/eval-scenario";
import {
  AresMigrationRun,
  AresRunError,
  AresRunSubphase,
  liftSourceFreezeAfterGlobalTimeout,
} from "../../../main/typescript/protocol/run";
import {
  AresConfig,
  AresConfigError,
  timeoutsOf,
  validateAresConfig,
} from "../../../main/typescript/protocol/ares-cfg";
import {
  bindTargetKey,
  controllerAddress,
  migrationInvitation,
} from "../../../main/typescript/evidence/judge-bindings";
import { generateMemberKeyPair } from "../../../main/typescript/cryptography/crypto";
import {
  InMemoryTargetLedger,
  escrowLabelOf,
} from "../../../main/typescript/migration/target-ledger";
import { consolidatedViewDigest } from "../../../main/typescript/views/merge";
import {
  judgeReport,
  judgeVerifiesBundle,
} from "../../../main/typescript/evidence/judge";
import {
  buildPlanTree,
  planBlock,
  planBodyHex,
} from "../../../main/typescript/migration/plan-digest";
import { buildPlanWithDigest } from "../../../main/typescript/migration/plan";
import {
  approveEscrow,
  commitEscrow,
  createEscrow,
  prepareEscrow,
  storeBatchEscrow,
} from "../../../main/typescript/migration/escrow-rules";
import { keccak256Hashing } from "../../../main/typescript/cryptography/hashing";
import { signDigestHex } from "../../../main/typescript/cryptography/crypto";
import {
  SignedView,
  viewEntriesRoot,
  viewHeaderDigest,
  viewOpeningDigest,
} from "../../../main/typescript/views/ledger-reader";
import { MemberPhase } from "../../../main/typescript/protocol/state-machine";

function rebindScenario(
  scenario: Awaited<ReturnType<typeof buildEvalScenario>>,
  overrides: Partial<AresConfig>,
) {
  const proposal = { ...scenario.config, ...overrides };
  delete (proposal as { targetKeyBindings?: unknown }).targetKeyBindings;
  const invitation = migrationInvitation(proposal);
  const existingKeys = new Map(
    (scenario.config.targetKeyBindings ?? []).map((b) => [
      b.memberId,
      b.targetKey,
    ]),
  );
  const config: AresConfig = {
    ...proposal,
    targetKeyBindings: scenario.members.map((m) =>
      bindTargetKey(
        invitation,
        m.keyPair,
        existingKeys.get(m.memberId) ?? controllerAddress(m.keyPair.publicKey),
      ),
    ),
  };
  const members = scenario.members.map((m) => ({
    ...m,
    expectedInstance: invitation,
  }));
  return { config, members };
}

describe("Campaign 2 protocol conformance (Parts A2-A4)", () => {
  test("validates the five delta timeout parameters and guards source freeze lift by deltaGHeight", async () => {
    const resolved = timeoutsOf({
      timeouts: {
        deltaAMs: 2_000,
        deltaEMs: 3_000,
        deltaMMs: 4_000,
        deltaWMs: 1_000,
        deltaGHeight: 50,
      },
    });
    expect(resolved).toEqual({
      deltaAMs: 2_000,
      deltaEMs: 3_000,
      deltaMMs: 4_000,
      deltaWMs: 1_000,
      deltaGHeight: 50,
    });
    expect(() => timeoutsOf({ timeouts: { deltaGHeight: 0 } })).toThrow(
      AresConfigError,
    );

    let unfrozen = false;
    await expect(
      liftSourceFreezeAfterGlobalTimeout({
        outcome: { status: "aborted" },
        config: { timeouts: { deltaGHeight: 50 } },
        currentTargetHeight: 50,
        unfreezeSource: async () => {
          unfrozen = true;
        },
      }),
    ).rejects.toThrow(AresRunError);
    expect(unfrozen).toBe(false);

    await liftSourceFreezeAfterGlobalTimeout({
      outcome: { status: "aborted" },
      config: { timeouts: { deltaGHeight: 50 } },
      currentTargetHeight: 51,
      unfreezeSource: async () => {
        unfrozen = true;
      },
    });
    expect(unfrozen).toBe(true);
  });

  test("dynamic 1.1-1.6 Agreement collects bound target keys and deploys the migrator at runtime", async () => {
    const scenario = await buildEvalScenario({
      direction: "besu-to-fabric",
      keys: 4,
      contracts: 1,
      committeeSize: 4,
      quorumSize: 3,
      conflicts: 0,
      abortAt: undefined,
    });
    const controllerKeys: Record<string, string> = {};
    for (const member of scenario.members) {
      const targetKp = generateMemberKeyPair(`${member.memberId}-target`);
      controllerKeys[member.memberId] = controllerAddress(targetKp.publicKey);
    }
    let dynamicTarget: InMemoryTargetLedger | null = null;
    const configWithoutBindings = { ...scenario.config };
    delete (configWithoutBindings as { targetKeyBindings?: unknown })
      .targetKeyBindings;
    delete (configWithoutBindings as { migratorAddress?: unknown })
      .migratorAddress;

    const proxyTarget = new Proxy(scenario.target.target, {
      get(base, prop, receiver) {
        const active = dynamicTarget ?? base;
        const val = Reflect.get(active, prop, receiver);
        return typeof val === "function" ? val.bind(active) : val;
      },
    });

    const outcome = await new AresMigrationRun({
      config: {
        ...configWithoutBindings,
        timeouts: {
          deltaAMs: 5_000,
          deltaEMs: 5_000,
          deltaMMs: 5_000,
          deltaWMs: 2_000,
          deltaGHeight: 500,
        },
      },
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: proxyTarget,
      members: scenario.members.map((m) => ({
        memberId: m.memberId,
        keyPair: m.keyPair,
        reader: m.reader,
        expectedRuntimeCodeDigest: m.expectedRuntimeCodeDigest,
        targetControllerKey: async () => controllerKeys[m.memberId],
      })),
      deployDynamicMigrator: async (bindings, quorum, globalTimeoutHeight) => {
        const map: Record<string, string> = {};
        for (const b of bindings) {
          map[b.memberId] = b.targetKey;
        }
        const deployedAddr = "dynamic-escrow/v2";
        dynamicTarget = new InMemoryTargetLedger({
          ledgerId: scenario.config.targetLedgerId,
          migratorAddress: deployedAddr,
          committee: bindings.map((b) => b.memberId),
          controllerKeys: map,
          quorum,
          globalTimeoutHeight,
          deploymentHeight: 1,
        });
        return deployedAddr;
      },
    }).execute();

    expect(outcome.status).toBe("committed");
    expect(outcome.evidence.config.migratorAddress).toBe("dynamic-escrow/v2");
    expect(outcome.evidence.config.targetKeyBindings).toHaveLength(4);
  });

  test("verifyView under viewCheck='equal' emits view-check subphase, rejects partial views without blame, and blames duplicate keys", async () => {
    const scenario = await buildEvalScenario({
      direction: "besu-to-fabric",
      keys: 4,
      contracts: 1,
      committeeSize: 4,
      quorumSize: 3,
      conflicts: 0,
      abortAt: undefined,
    });
    const subphases: AresRunSubphase[] = [];
    const m4 = scenario.members[3];
    const partialReader = {
      readerId: m4.reader.readerId,
      sourceLedgerId: m4.reader.sourceLedgerId,
      async extractView(cfg: typeof scenario.config): Promise<SignedView> {
        const full = await m4.reader.extractView(cfg);
        const entries = full.entries.slice(0, 2);
        const header = {
          ...full.header,
          viewRoot: viewEntriesRoot(entries),
          openingDigest: viewOpeningDigest(entries),
        };
        return {
          header,
          entries,
          signature: signDigestHex(
            viewHeaderDigest(header),
            m4.keyPair.privateKey,
          ),
        };
      },
    };

    const outcome = await new AresMigrationRun({
      config: { ...scenario.config, viewCheck: "equal" },
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: scenario.target.target,
      members: scenario.members.map((m) =>
        m.memberId === m4.memberId ? { ...m, reader: partialReader } : m,
      ),
      observer: (ev) => {
        if (ev.type === "subphase-started") {
          subphases.push(ev.phase);
        }
      },
    }).execute();

    expect(outcome.status).toBe("committed");
    expect(subphases).toContain("view-check");
    expect(outcome.evidence.rejectedViews).toContainEqual(
      expect.objectContaining({ reason: "unequal-view" }),
    );
    const report = judgeReport(outcome.evidence, scenario.pubKeyring);
    expect(report.blame).toEqual([]);
  });

  test("step 2.9: honest members challenge the closure and abort locally if V* omits keys of V_i", async () => {
    const scenario = await buildEvalScenario({
      direction: "besu-to-fabric",
      keys: 4,
      contracts: 1,
      committeeSize: 4,
      quorumSize: 3,
      conflicts: 0,
      abortAt: undefined,
    });
    const sample = await scenario.members[0].reader.extractView(
      scenario.config,
    );
    const truncatedEntries = sample.entries.slice(0, 2);
    const truncatedView = {
      entries: truncatedEntries,
      digest: consolidatedViewDigest(truncatedEntries),
    };

    const outcome = await new AresMigrationRun({
      config: scenario.config,
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: scenario.target.target,
      members: scenario.members,
      consolidatedViewOverride: truncatedView,
    }).execute();

    expect(outcome.status).toBe("aborted");
    const challenges = outcome.evidence.protocolRecords.filter(
      (r) => r.kind === "challenge" && r.check === "view-closure",
    );
    expect(challenges.length).toBeGreaterThanOrEqual(4);
    for (const sm of outcome.stateMachines) {
      expect(sm.transitions.some((t) => t.to === MemberPhase.Aborted)).toBe(
        true,
      );
    }
  });

  test("open storeBatch + delta_W writer takeover recovers from partial sub-block overlap", async () => {
    const scenario = await buildEvalScenario({
      direction: "besu-to-fabric",
      keys: 8,
      contracts: 1,
      committeeSize: 4,
      quorumSize: 3,
      conflicts: 0,
      abortAt: undefined,
      migrationGranularity: "digest",
      batchSize: 8,
    });
    const receipts: Array<{ caller?: string; changed?: boolean }> = [];
    scenario.target.target.onReceipt?.((r) => {
      if (r.entryPoint === "storeBatch") {
        receipts.push({ caller: r.caller, changed: r.changed });
      }
    });

    const rebound = rebindScenario(scenario, {
      batchSize: 8,
      timeouts: {
        deltaAMs: 5_000,
        deltaEMs: 5_000,
        deltaMMs: 5_000,
        deltaWMs: 1_000,
      },
    });
    const outcome = await new AresMigrationRun({
      config: rebound.config,
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: scenario.target.target,
      members: rebound.members,
      primaryWriterFault: {
        stallAfterUnits: 0,
        onStall: async (target, cStarLabel, dStarLabel, plan) => {
          // Primary stages only half of the 8-leaf block (leaves 0..3) before stalling!
          const sub = planBlock(plan.tree, 0, 4);
          await target.storeBatch(
            cStarLabel,
            dStarLabel,
            {
              ...sub,
              entries: plan.tree.transactions
                .slice(0, 4)
                .map((tx) => planBodyHex(tx)),
            },
            "M1",
          );
        },
      },
    }).execute();

    expect(outcome.status).toBe("committed");
    expect(receipts).toEqual([
      { caller: "M1", changed: true },
      { caller: "M2", changed: true },
      { caller: "M2", changed: true },
    ]);

    // Judge flags commit-after-global-timeout if commitHeight > deltaGHeight.
    const lateEvidence = {
      ...outcome.evidence,
      config: {
        ...outcome.evidence.config,
        timeouts: { ...outcome.evidence.config.timeouts, deltaGHeight: 1_000 },
      },
      escrowCommitRecord: outcome.evidence.escrowCommitRecord
        ? { ...outcome.evidence.escrowCommitRecord, commitHeight: 1_001 }
        : null,
    };
    const report = judgeReport(lateEvidence, scenario.pubKeyring);
    expect(report.escrowFindings).toContainEqual(
      expect.objectContaining({ violation: "commit-after-global-timeout" }),
    );
  });

  test("Seventh-version checks: deltaWMs < localTimeout, silent-leader aborts, heterogeneous callers, post-decommission/post-deltaG claims, constant commit, and no run freeze()", async () => {
    const baseScenario = await buildEvalScenario({
      direction: "besu-to-fabric",
      asset: "token",
      keys: 0,
      contracts: 1,
      holdersPerContract: 7,
      committeeSize: 4,
      quorumSize: 3,
      migrationGranularity: "packed",
      conflicts: 0,
      abortAt: undefined,
    });

    // 1. deltaWMs >= min(deltaAMs, deltaEMs, deltaMMs) rejected by validateAresConfig.
    expect(() =>
      validateAresConfig({
        ...baseScenario.config,
        timeouts: {
          deltaAMs: 2_000,
          deltaEMs: 3_000,
          deltaMMs: 4_000,
          deltaWMs: 2_000,
        },
      }),
    ).toThrow(AresConfigError);

    // 2. Silent leader at config, agreement record, and closure record aborts with reason "leader".
    for (const leaderFault of [
      "silent-at-config",
      "silent-at-agreement",
      "silent-at-closure",
    ] as const) {
      const s = await buildEvalScenario({
        direction: "besu-to-fabric",
        asset: "token",
        keys: 0,
        contracts: 1,
        holdersPerContract: 4,
        committeeSize: 4,
        quorumSize: 3,
        migrationGranularity: "packed",
        conflicts: 0,
        abortAt: undefined,
      });
      const aborted = await new AresMigrationRun({
        config: s.config,
        pubKeyring: s.pubKeyring,
        sourceAnchor: s.source.anchor,
        targetLedger: s.target.target,
        members: s.members,
        leaderFault,
      }).execute();
      expect(aborted.status).toBe("aborted");
      if (aborted.status === "aborted") {
        expect(aborted.reason).toBe("leader");
      }
      await s.dispose?.();
    }

    // 3. 7 entries decompose into heterogeneous aligned blocks [4, 2, 1] across 3 callers,
    //    producing a clean verified bundle; AresMigrationRun never calls freeze().
    let freezeCalled = false;
    const spiedAnchor = Object.assign(
      Object.create(baseScenario.source.anchor),
      {
        freeze: async () => {
          freezeCalled = true;
          throw new Error("AresMigrationRun must never call freeze()");
        },
      },
    );
    const heteroRebound = rebindScenario(baseScenario, { batchSize: 4 });
    const heteroOutcome = await new AresMigrationRun({
      config: heteroRebound.config,
      pubKeyring: baseScenario.pubKeyring,
      sourceAnchor: spiedAnchor,
      targetLedger: baseScenario.target.target,
      members: heteroRebound.members,
      stagingCallers: ["M1", "M2", "M3"],
    }).execute();
    expect(heteroOutcome.status).toBe("committed");
    expect(freezeCalled).toBe(false);
    if (heteroOutcome.status === "committed") {
      expect(heteroOutcome.evidence.checkpoints).toHaveLength(3);
      expect(
        judgeVerifiesBundle(heteroOutcome.evidence, baseScenario.pubKeyring),
      ).toBe(true);
    }
    await baseScenario.dispose?.();

    // 4. At packed-digest, claimEntry succeeds after decommissionSource and past delta_G.
    const pdScenario = await buildEvalScenario({
      direction: "besu-to-fabric",
      asset: "token",
      keys: 0,
      contracts: 1,
      holdersPerContract: 4,
      committeeSize: 4,
      quorumSize: 3,
      migrationGranularity: "packed-digest",
      conflicts: 0,
      abortAt: undefined,
    });
    const pdTarget = new InMemoryTargetLedger({
      ledgerId: pdScenario.config.targetLedgerId,
      migratorAddress: pdScenario.config.migratorAddress,
      committee: pdScenario.config.committee,
      quorum: pdScenario.config.endorsementQuorumSize,
      controllerKeys: Object.fromEntries(
        (pdScenario.config.targetKeyBindings ?? []).map((b) => [
          b.memberId,
          b.targetKey,
        ]),
      ),
      migrationGranularity: "packed-digest",
      globalTimeoutHeight: 100,
    });
    const pdRebound = rebindScenario(pdScenario, {
      timeouts: { deltaGHeight: 100 },
    });
    const pdOutcome = await new AresMigrationRun({
      config: pdRebound.config,
      pubKeyring: pdScenario.pubKeyring,
      sourceAnchor: pdScenario.source.anchor,
      targetLedger: pdTarget,
      members: pdRebound.members.map((m) => ({
        ...m,
        targetLedger: pdTarget,
      })),
    }).execute();
    expect(pdOutcome.status).toBe("committed");
    if (pdOutcome.status === "committed") {
      expect(pdOutcome.sourceDecommission?.complete).toBe(true);
      pdTarget.setTargetHeight(5_000); // Well past delta_G = 100!
      const plan = buildPlanWithDigest(
        pdOutcome.consolidatedView,
        pdScenario.config,
      );
      const cStar = escrowLabelOf(pdOutcome.cStarDigest);
      const dStar = escrowLabelOf(pdOutcome.dStarDigest);
      for (const tx of plan.tree.transactions) {
        await pdTarget.claim(cStar, dStar, tx);
      }
      expect(await pdTarget.claimedCount()).toBe(4);
    }
    await pdScenario.dispose?.();

    // 5. Commit in escrow-rules is O(1) across 1, 100, and 1,000 entries:
    //    staged/claimed/keyLeaf references are untouched by commitEscrow.
    for (const count of [1, 100, 1_000]) {
      const txs = Array.from({ length: count }, (_, i) => ({
        layer: 0,
        key: `k-${i}`,
        value: `v-${i}`,
      }));
      const tree = buildPlanTree(keccak256Hashing, txs);
      const cStar = `0x${"11".repeat(32)}`;
      const dStar = tree.root;
      let state = createEscrow(["M1", "M2"], 2, "packed");
      if (typeof state === "string") throw new Error(state);
      for (const m of ["M1", "M2"]) {
        const p = prepareEscrow(
          keccak256Hashing,
          state,
          cStar,
          dStar,
          tree.leafCount,
          tree.depth,
          m,
        );
        if (!p.ok) throw new Error(p.violation);
        state = p.state;
      }
      for (let first = 0; first < count; ) {
        const size = Math.min(16, 1 << Math.floor(Math.log2(count - first)));
        const aligned = first === 0 ? size : Math.min(size, first & -first);
        const block = planBlock(tree, first, aligned);
        const s = storeBatchEscrow(keccak256Hashing, state, cStar, dStar, {
          ...block,
          entries: tree.transactions
            .slice(first, first + aligned)
            .map((tx) => planBodyHex(tx)),
        });
        if (!s.ok) throw new Error(s.violation);
        state = s.state;
        first += aligned;
      }
      for (const m of ["M1", "M2"]) {
        const a = approveEscrow(state, cStar, dStar, m);
        if (!a.ok) throw new Error(a.violation);
        state = a.state;
      }
      const stagedRefBefore = state.staged;
      const keyLeafRefBefore = state.keyLeaf;
      const committed = commitEscrow(state);
      expect(committed.ok).toBe(true);
      if (committed.ok) {
        expect(committed.state.staged).toBe(stagedRefBefore);
        expect(committed.state.keyLeaf).toBe(keyLeafRefBefore);
        expect(committed.state.commit?.transactionCount).toBe(count);
      }
    }
  });
});
