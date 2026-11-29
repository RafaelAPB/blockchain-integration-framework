/*
 * The migration detail of a configuration: how much of each migrated record
 * the escrow stores. Four levels exist in the protocol - full, packed,
 * digest and packed-digest - and only the whole record is implemented: the
 * escrow as it is stores it.
 *
 * The level is read off the run's configuration and named in the run's
 * report and its evidence. It is handed to the escrow when the escrow is
 * deployed, with its committee and its quorum, where the simulated ledger
 * and the in-memory escrow record it.
 */

import {
  AresConfig,
  AresConfigError,
  AresMigrationRun,
  AresRunOptions,
  AresRunOutcome,
  BuiltEvalScenario,
  EvalDirection,
  LedgerAdapterSet,
  MigrationDetail,
  SimulatedBesuLedger,
  SimulatedFabricLedger,
  buildEvalScenario,
  checkInvariants,
  digestConfig,
  keccak256Hex,
  validateAresConfig,
} from "../../../main/typescript/index";
import { SimulatedKvLedgerCore } from "../../../main/typescript/ledgers/simulated/simulated-kv-core";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  makeTarget,
  seedPublicState,
} from "../utils/ares-test-harness";

const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3"];

/** The source state every scenario migrates. */
const SOURCE_STATE: Readonly<Record<string, string>> = {
  k1: "value-1",
  k2: "value-2",
};

/** The levels of the protocol that are not implemented. */
const UNIMPLEMENTED: readonly MigrationDetail[] = [
  "packed",
  "digest",
  "packed-digest",
];

/** The configuration every scenario runs under (crash-only, Q_e = 2), at the migration detail given; none named is the whole record. */
function config(migrationDetail?: MigrationDetail): AresConfig {
  return makeConfig({
    memberIds: MEMBER_IDS,
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 1,
    migrationDetail,
  });
}

/** A committee over the seeded source, its mock escrow deployed with the migration detail given. */
function committee(migrationDetail?: MigrationDetail): CommitteeFixture {
  const fixture = makeCommittee({
    memberIds: MEMBER_IDS,
    quorumSize: 2,
    migrationDetail,
  });
  seedPublicState(fixture.ledger, SOURCE_STATE);
  return fixture;
}

/** The options of a run of a committee, the invariants checked at every transition. */
function runOptions(
  fixture: CommitteeFixture,
  cfg: AresConfig,
): AresRunOptions {
  return {
    config: cfg,
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    invariantObserver: (state) => checkInvariants(state),
  };
}

function expectCommitted(
  outcome: AresRunOutcome,
): Extract<AresRunOutcome, { status: "committed" }> {
  if (outcome.status !== "committed") {
    throw new Error(
      `expected a committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
  return outcome;
}

function expectAborted(
  outcome: AresRunOutcome,
): Extract<AresRunOutcome, { status: "aborted" }> {
  if (outcome.status !== "aborted") {
    throw new Error(`expected an aborted run, got ${outcome.status}`);
  }
  return outcome;
}

/** The simulated ledger behind one side of an evaluation scenario. */
function simulatedCore(adapters: LedgerAdapterSet): SimulatedKvLedgerCore {
  const facade = adapters.facade;
  if (
    facade.kind === "fabric" &&
    facade.fabric instanceof SimulatedFabricLedger
  ) {
    return facade.fabric.simulatedCore;
  }
  if (facade.kind === "besu" && facade.besu instanceof SimulatedBesuLedger) {
    return facade.besu.simulatedCore;
  }
  throw new Error("expected a simulated ledger");
}

describe("The migration detail of a configuration", () => {
  test("full is accepted, and the report and the evidence of the run name it", async () => {
    expect(() => validateAresConfig(config("full"))).not.toThrow();
    const outcome = expectCommitted(
      await new AresMigrationRun(
        runOptions(committee("full"), config("full")),
      ).execute(),
    );
    expect(outcome.migrationDetail).toBe("full");
    expect(outcome.evidence.migrationDetail).toBe("full");

    // A configuration that names no level stores the whole record too: the
    // report names "full" for it.
    const unnamed = expectCommitted(
      await new AresMigrationRun(runOptions(committee(), config())).execute(),
    );
    expect(unnamed.migrationDetail).toBe("full");
    expect(unnamed.evidence.migrationDetail).toBe("full");

    // An aborted run reports the level as a committed one does.
    const aborted = expectAborted(
      await new AresMigrationRun({
        ...runOptions(committee(), config("full")),
        rounds: { configEndorsers: [] },
      }).execute(),
    );
    expect(aborted.reason).toBe("insufficient valid config endorsements");
    expect(aborted.migrationDetail).toBe("full");
    expect(aborted.evidence.migrationDetail).toBe("full");
  });

  test("each other level of the protocol is refused as not implemented: by the configuration, by the run, and by the deployment of an escrow", async () => {
    const fixture = committee();
    for (const level of UNIMPLEMENTED) {
      expect(() => validateAresConfig(config(level))).toThrow(AresConfigError);
      expect(() => validateAresConfig(config(level))).toThrow(
        new RegExp(`migrationDetail ${level} is not implemented`),
      );
      // The run refuses the same way, before any protocol state exists.
      await expect(
        new AresMigrationRun(runOptions(fixture, config(level))).execute(),
      ).rejects.toThrow(AresConfigError);
      // An escrow stores the whole record only: deployed for another level,
      // it would record a level it does not store, and is refused.
      expect(() => makeTarget(MEMBER_IDS, 2, level)).toThrow(AresConfigError);
      expect(
        () =>
          new SimulatedKvLedgerCore({
            ledgerId: "sim",
            kvInstanceNames: ["ns"],
            escrow: {
              committee: MEMBER_IDS,
              quorum: 2,
              migrationDetail: level,
            },
          }),
      ).toThrow(AresConfigError);
    }
    expect(await fixture.target.isArmed()).toBe(false);
  });

  test("a value outside the levels is refused", async () => {
    const foreign = {
      ...config(),
      migrationDetail: "summary",
    } as unknown as AresConfig;
    expect(() => validateAresConfig(foreign)).toThrow(AresConfigError);
    expect(() => validateAresConfig(foreign)).toThrow(
      /migrationDetail must be one of full, packed, digest, packed-digest/,
    );
    await expect(
      new AresMigrationRun(runOptions(committee(), foreign)).execute(),
    ).rejects.toThrow(AresConfigError);
    // A value that is not even a level name.
    expect(() =>
      validateAresConfig({
        ...config(),
        migrationDetail: 7,
      } as unknown as AresConfig),
    ).toThrow(
      /migrationDetail must be one of .* \(got a value of type number\)/,
    );
  });

  test("an absent field and full give the same digest of the configuration", () => {
    const absent = config();
    const full = config("full");
    expect(absent).not.toHaveProperty("migrationDetail");
    expect(digestConfig(full)).toBe(digestConfig(absent));
    // The digest of a configuration that names no level is what it was
    // before the field existed.
    expect(digestConfig(absent)).toBe(keccak256Hex(absent));
    // A field set to nothing is an absent one.
    expect(digestConfig({ ...absent, migrationDetail: undefined })).toBe(
      digestConfig(absent),
    );
    // Another level is another configuration: the level is bound into
    // digest(cfg), which every member endorses.
    for (const level of UNIMPLEMENTED) {
      expect(digestConfig(config(level))).not.toBe(digestConfig(absent));
    }
  });

  test("the simulated escrow records the level of its deployment, and the whole record when it names none", () => {
    // The in-memory escrow.
    expect(makeTarget(MEMBER_IDS, 2, "full").migrationDetail).toBe("full");
    expect(makeTarget(MEMBER_IDS, 2).migrationDetail).toBe("full");
    // The simulated ledger hands its deployment down to the escrow it
    // holds, and records the level with it.
    const deployed = new SimulatedKvLedgerCore({
      ledgerId: "sim",
      kvInstanceNames: ["ns"],
      escrow: { committee: MEMBER_IDS, quorum: 2, migrationDetail: "full" },
    });
    expect(deployed.migrationDetail).toBe("full");
    expect(deployed.deployedEscrow().migrationDetail).toBe("full");
    const unnamed = new SimulatedKvLedgerCore({
      ledgerId: "sim",
      kvInstanceNames: ["ns"],
      escrow: { committee: MEMBER_IDS, quorum: 2 },
    });
    expect(unnamed.migrationDetail).toBe("full");
    // A ledger that holds no escrow records none.
    expect(
      new SimulatedKvLedgerCore({ ledgerId: "sim", kvInstanceNames: ["ns"] })
        .migrationDetail,
    ).toBeNull();
  });

  test("a migration through the evaluation wiring hands the level down: the simulated escrow names it and stores the whole records", async () => {
    const directions: readonly EvalDirection[] = [
      "besu-to-fabric",
      "fabric-to-besu",
    ];
    for (const direction of directions) {
      const scenario: BuiltEvalScenario = await buildEvalScenario({
        direction,
        keys: 3,
        contracts: 1,
        committeeSize: 3,
        quorumSize: 2,
        conflicts: 0,
        abortAt: undefined,
      });
      // The escrow on the target is deployed with the configuration's level.
      const target = simulatedCore(scenario.target);
      expect(target.migrationDetail).toBe("full");
      expect(target.deployedEscrow().migrationDetail).toBe("full");

      const outcome = expectCommitted(
        await new AresMigrationRun({
          config: scenario.config,
          members: scenario.members,
          pubKeyring: scenario.pubKeyring,
          sourceAnchor: scenario.source.anchor,
          targetLedger: scenario.target.target,
          invariantObserver: (state) => checkInvariants(state),
        }).execute(),
      );
      expect(outcome.migrationDetail).toBe("full");
      expect(outcome.evidence.migrationDetail).toBe("full");
      // The whole record: every migrated key is staged with its value, and
      // the migration delivered exactly the source state.
      const staged = await scenario.target.target.stagedEntries();
      expect(staged).toHaveLength(scenario.config.scope.length);
      expect(staged).toEqual(
        expect.arrayContaining(
          Object.entries(scenario.expectedFinalState).map(([key, value]) =>
            expect.objectContaining({ key, value }),
          ),
        ),
      );
    }
  });
});
