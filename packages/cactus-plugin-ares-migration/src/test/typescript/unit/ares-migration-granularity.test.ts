/*
 * The migration granularity of a configuration: what the target holds for
 * each migrated entry. The protocol has four levels - full, packed, digest
 * and packed digest. Three are implemented; full, which replays the history
 * of each key, is a level of the configuration that no plan is built for.
 *
 * The level is read off the run's configuration and named in the run's
 * report and its evidence. It is handed to the escrow when the escrow is
 * deployed, with its committee and its quorum, where the simulated ledger
 * and the in-memory escrow record it. It fixes the form of the staging: one
 * transaction per entry at packed; one block of entries per transaction,
 * with one proof, at digest and packed digest, where the users claim the
 * entries after the commit.
 */

import {
  AresConfig,
  AresConfigError,
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  AresRunOutcome,
  EscrowDisciplineError,
  LedgerAdapterSet,
  MigrationGranularity,
  migrationInvitation,
  SimulatedBesuLedger,
  SimulatedFabricLedger,
  StagedPlanBatch,
  StagedPlanTransaction,
  buildPlanWithDigest,
  checkInvariants,
  deliveredValueOf,
  digestConfig,
  digestOfValue,
  escrowLabelOf,
  judgeVerifiesBundle,
  keccak256Hex,
  DEFAULT_RUN_BUDGETS,
  stagingUnitsOf,
  validateAresConfig,
} from "../../../main/typescript/index";
import {
  BuiltEvalScenario,
  EvalDirection,
  buildEvalScenario,
} from "../experiments/scenarios/eval-scenario";
import { keccak256Hashing } from "../../../main/typescript/cryptography/hashing";
import {
  planBodyHex,
  planLeafHash,
  readPlanBody,
} from "../../../main/typescript/migration/plan-digest";
import { SimulatedKvLedgerCore } from "../../../main/typescript/ledgers/simulated/simulated-kv-core";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  makeTarget,
  seedPublicState,
} from "../utils/ares-test-harness";

const MEMBER_IDS: readonly string[] = ["M1", "M2", "M3"];

/** The source state every scenario migrates: five keys, so blocks differ in size. */
const SOURCE_STATE: Readonly<Record<string, string>> = {
  k1: "value-1",
  k2: "value-2",
  k3: "value-3",
  k4: "value-4",
  k5: "value-5",
};
const KEY_COUNT = Object.keys(SOURCE_STATE).length;

/** The levels a plan is built for. */
const IMPLEMENTED: readonly MigrationGranularity[] = [
  "packed",
  "digest",
  "packed-digest",
];

/** The configuration every scenario runs under (Q_e = 3), at the migration granularity given; none named is packed. */
function config(
  migrationGranularity?: MigrationGranularity,
  extra: Pick<AresConfig, "stageBatchSize"> = {},
): AresConfig {
  return makeConfig({
    memberIds: MEMBER_IDS,
    quorumSize: 3,
    scope: Object.keys(SOURCE_STATE),
    migrationGranularity,
    ...extra,
  });
}

/** A committee over the seeded source, its mock escrow deployed with the migration granularity given. */
function committee(
  migrationGranularity?: MigrationGranularity,
): CommitteeFixture {
  const fixture = makeCommittee({
    memberIds: MEMBER_IDS,
    quorumSize: 3,
    scope: Object.keys(SOURCE_STATE),
    migrationGranularity,
  });
  seedPublicState(fixture.ledger, SOURCE_STATE);
  return fixture;
}

/** The options of a run of a committee, the invariants checked at every transition. */
function runOptions(
  fixture: CommitteeFixture,
  cfg: AresConfig,
  events?: AresRunEvent[],
): AresRunOptions {
  return {
    config: cfg,
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    invariantObserver: (state) => checkInvariants(state),
    ...(events === undefined
      ? {}
      : { observer: (event) => events.push(event) }),
  };
}

/** Runs a committee under a configuration, keeping its events. */
async function run(
  fixture: CommitteeFixture,
  cfg: AresConfig,
  options: Partial<AresRunOptions> = {},
): Promise<{
  readonly outcome: AresRunOutcome;
  readonly events: AresRunEvent[];
}> {
  const events: AresRunEvent[] = [];
  const outcome = await new AresMigrationRun({
    ...runOptions(fixture, cfg, events),
    ...options,
  }).execute();
  return { outcome, events };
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

/** The transactions of the plan a committed run staged, with their proofs. */
function transactionsOf(
  outcome: Extract<AresRunOutcome, { status: "committed" }>,
  cfg: AresConfig,
): readonly StagedPlanTransaction[] {
  return buildPlanWithDigest(outcome.consolidatedView, cfg).tree.transactions;
}

/** The final state of an escrow as a plain object. */
async function finalStateOf(
  target: Extract<AresRunOutcome, { status: "committed" }>["targetLedger"],
): Promise<Record<string, string>> {
  return Object.fromEntries((await target.finalState()) ?? []);
}

/** The checkpoints the run recorded, in order. */
function checkpointsOf(events: readonly AresRunEvent[]) {
  return events.flatMap((event) =>
    event.type === "checkpoint-recorded" ? [event.checkpoint] : [],
  );
}

/** The blocks the run staged, as (first index, size), in order. */
function blocksOf(
  events: readonly AresRunEvent[],
): readonly (readonly [number, number])[] {
  return events.flatMap((event) =>
    event.type === "batch-staged"
      ? [[event.batch.firstIndex, event.batch.blockSize] as const]
      : [],
  );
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

describe("The migration granularity of a configuration", () => {
  test.each(IMPLEMENTED)(
    "a run at %s commits, and its report and its evidence name the level",
    async (level) => {
      const fixture = committee(level);
      const { outcome } = await run(fixture, config(level));
      const committed = expectCommitted(outcome);
      expect(committed.migrationGranularity).toBe(level);
      expect(committed.evidence.migrationGranularity).toBe(level);
      expect(await committed.targetLedger.migrationGranularity()).toBe(level);
      expect(judgeVerifiesBundle(committed.evidence, fixture.pubKeyring)).toBe(
        true,
      );

      // A configuration that names no level runs at the default one.
      const unnamed = expectCommitted(
        (await run(committee(), config())).outcome,
      );
      expect(unnamed.migrationGranularity).toBe("packed");
      expect(unnamed.evidence.migrationGranularity).toBe("packed");
      expect(await unnamed.targetLedger.migrationGranularity()).toBe("packed");

      // An aborted run reports the level as a committed one does.
      const aborted = expectAborted(
        (
          await run(committee(level), config(level), {
            rounds: { configEndorsers: [] },
          })
        ).outcome,
      );
      expect(aborted.reason).toBe("insufficient valid config endorsements");
      expect(aborted.migrationGranularity).toBe(level);
      expect(aborted.evidence.migrationGranularity).toBe(level);
    },
  );

  test("full is a level of the configuration that no plan is built for: the run aborts with evidence, and no escrow stores it", async () => {
    expect(() => validateAresConfig(config("full"))).not.toThrow();
    const fixture = committee("packed");
    const cfg = config("full");
    const { outcome } = await run(fixture, cfg, {
      members: fixture.members.map((member) => ({
        ...member,
        expectedInstance: migrationInvitation({
          ...cfg,
          migratorAddress: "mock-target/escrow",
        }),
      })),
    });
    const aborted = expectAborted(outcome);
    // No plan means no d* to endorse: the run stops before Migration.
    expect(aborted.phase).toBe("consolidation");
    expect(aborted.reason).toBe("plan-failed");
    expect(aborted.migrationGranularity).toBe("full");
    expect(aborted.evidence.migrationGranularity).toBe("full");
    expect(aborted.evidence.dStarDigest).toBeNull();
    expect(await fixture.target.isPrepared()).toBe(false);

    // An escrow deployed for it would record a level it does not store.
    expect(() => makeTarget(MEMBER_IDS, 2, "full")).toThrow(
      EscrowDisciplineError,
    );
    expect(
      () =>
        new SimulatedKvLedgerCore({
          ledgerId: "sim",
          kvInstanceNames: ["ns"],
          escrow: {
            committee: MEMBER_IDS,
            quorum: 2,
            migrationGranularity: "full",
          },
        }),
    ).toThrow(EscrowDisciplineError);
    expect(() => makeTarget(MEMBER_IDS, 2, "full")).toThrow(
      /invalid-granularity/,
    );
  });

  test("a value outside the levels is refused", async () => {
    const foreign = {
      ...config(),
      migrationGranularity: "summary",
    } as unknown as AresConfig;
    expect(() => validateAresConfig(foreign)).toThrow(AresConfigError);
    expect(() => validateAresConfig(foreign)).toThrow(
      /migrationGranularity must be one of full, packed, digest, packed-digest/,
    );
    await expect(
      new AresMigrationRun(runOptions(committee(), foreign)).execute(),
    ).rejects.toThrow(AresConfigError);
    // A value that is not even a level name.
    expect(() =>
      validateAresConfig({
        ...config(),
        migrationGranularity: 7,
      } as unknown as AresConfig),
    ).toThrow(
      /migrationGranularity must be one of .* \(got a value of type number\)/,
    );
  });

  test("the size of the blocks is a power of two; the default names nothing", () => {
    expect(() =>
      validateAresConfig(config("digest", { stageBatchSize: 16 })),
    ).not.toThrow();
    for (const stageBatchSize of [0, 3, 12, 1.5, -2]) {
      expect(() =>
        validateAresConfig({ ...config("digest"), stageBatchSize }),
      ).toThrow(/stageBatchSize must be a power of two/);
    }
    // A configuration that names the default and one that names none are one.
    expect(digestConfig(config("digest", { stageBatchSize: 16 }))).toBe(
      digestConfig(config("digest")),
    );
    expect(digestConfig(config("digest", { stageBatchSize: 32 }))).not.toBe(
      digestConfig(config("digest")),
    );
  });

  test("an absent field and packed give the same digest of the configuration; another level is another configuration", () => {
    const absent = config();
    expect(absent).not.toHaveProperty("migrationGranularity");
    expect(digestConfig(config("packed"))).toBe(digestConfig(absent));
    expect(digestConfig(absent)).toBe(
      keccak256Hex({ ...absent, budgets: DEFAULT_RUN_BUDGETS }),
    );
    // A field set to nothing is an absent one.
    expect(digestConfig({ ...absent, migrationGranularity: undefined })).toBe(
      digestConfig(absent),
    );
    // The level is bound into digest(cfg), which every member endorses.
    for (const level of ["full", "digest", "packed-digest"] as const) {
      expect(digestConfig(config(level))).not.toBe(digestConfig(absent));
    }
  });

  test("the simulated escrow records the level of its deployment, and packed when it names none", async () => {
    for (const level of IMPLEMENTED) {
      expect(
        await makeTarget(MEMBER_IDS, 2, level).migrationGranularity(),
      ).toBe(level);
      const deployed = new SimulatedKvLedgerCore({
        ledgerId: "sim",
        kvInstanceNames: ["ns"],
        escrow: {
          committee: MEMBER_IDS,
          quorum: 2,
          migrationGranularity: level,
        },
      });
      expect(deployed.migrationGranularity).toBe(level);
      expect(await deployed.deployedEscrow().migrationGranularity()).toBe(
        level,
      );
    }
    expect(await makeTarget(MEMBER_IDS, 2).migrationGranularity()).toBe(
      "packed",
    );
    const unnamed = new SimulatedKvLedgerCore({
      ledgerId: "sim",
      kvInstanceNames: ["ns"],
      escrow: { committee: MEMBER_IDS, quorum: 2 },
    });
    expect(unnamed.migrationGranularity).toBe("packed");
    // A ledger that holds no escrow records none.
    expect(
      new SimulatedKvLedgerCore({ ledgerId: "sim", kvInstanceNames: ["ns"] })
        .migrationGranularity,
    ).toBeNull();
  });

  test("at packed the target holds the value of each key, one transaction per entry and a checkpoint per layer", async () => {
    const fixture = committee("packed");
    const cfg = config("packed");
    const { outcome, events } = await run(fixture, cfg);
    const committed = expectCommitted(outcome);
    expect(await finalStateOf(committed.targetLedger)).toEqual(SOURCE_STATE);
    const staged = events.filter((event) => event.type === "layer-staged");
    expect(staged).toHaveLength(KEY_COUNT);
    expect(blocksOf(events)).toEqual([]);
    expect(checkpointsOf(events)).toHaveLength(KEY_COUNT);
    // A checkpoint closes one layer and names its digest.
    const layers = buildPlanWithDigest(committed.consolidatedView, cfg).layers;
    expect(
      checkpointsOf(events).map((checkpoint) => checkpoint.layerDigest),
    ).toEqual(layers.map((layer) => layer.layerDigest));
    expect(await committed.targetLedger.claimedCount()).toBe(0);
    // An entry is claimed at packed digest only.
    const tx = transactionsOf(committed, cfg)[0];
    if (tx === undefined) {
      throw new Error("the plan has transactions");
    }
    await expect(
      committed.targetLedger.claim(
        escrowLabelOf(committed.cStarDigest),
        escrowLabelOf(committed.dStarDigest),
        tx,
      ),
    ).rejects.toMatchObject({ violation: "stage-form-not-allowed" });
  });

  test("at digest the target holds the key and the digest of the value, staged by blocks with one proof each", async () => {
    const fixture = committee("digest");
    const cfg = config("digest", { stageBatchSize: 2 });
    const { outcome, events } = await run(fixture, cfg);
    const committed = expectCommitted(outcome);
    const plan = buildPlanWithDigest(committed.consolidatedView, cfg);
    // Five entries in blocks of two: two blocks of two and one of one.
    const blocks = stagingUnitsOf(plan, cfg);
    expect(
      blocks.map((unit) =>
        unit.kind === "block"
          ? [unit.batch.firstIndex, unit.batch.blockSize]
          : null,
      ),
    ).toEqual([
      [0, 2],
      [2, 2],
      [4, 1],
    ]);
    expect(blocksOf(events)).toEqual([
      [0, 2],
      [2, 2],
      [4, 1],
    ]);
    expect(events.filter((event) => event.type === "layer-staged")).toEqual([]);
    // A checkpoint follows each block and names its root.
    const checkpoints = checkpointsOf(events);
    expect(checkpoints).toHaveLength(3);
    expect(checkpoints.map((checkpoint) => checkpoint.index)).toEqual([
      0, 1, 2,
    ]);
    expect(checkpoints.map((checkpoint) => checkpoint.layerDigest)).toEqual(
      blocks.map((unit) => unit.digest),
    );
    // What the target holds: the identifier of each key and the digest of its entry.
    const digests = Object.fromEntries(
      plan.tree.transactions.map((tx) => [tx.key, tx.leaf]),
    );
    expect(await finalStateOf(committed.targetLedger)).toEqual(digests);
    // Each entry is held under its identifier beside the leaf of its body.
    // The layer is bound by the proof and is not recorded at this level: an
    // entry holds zero, whatever the layer of its transaction.
    expect(await committed.targetLedger.stagedEntries()).toEqual(
      expect.arrayContaining(
        plan.tree.transactions.map((tx) =>
          expect.objectContaining({
            layer: 0,
            key: tx.key,
            value: tx.leaf,
          }),
        ),
      ),
    );
    expect(await committed.targetLedger.claimedCount()).toBe(0);
  });

  test("at packed digest the target holds one bit per entry until the users claim them after the commit", async () => {
    const fixture = committee("packed-digest");
    const cfg = config("packed-digest");
    const { outcome, events } = await run(fixture, cfg);
    const committed = expectCommitted(outcome);
    const target = committed.targetLedger;
    const transactions = transactionsOf(committed, cfg);
    expect(await target.stagedCount()).toBe(KEY_COUNT);
    expect(await target.stagedEntries()).toEqual([]);
    // The commit delivers nothing per entry yet: the plan's digest and the bits.
    expect(await finalStateOf(target)).toEqual({});
    // Five entries in blocks of at most sixteen: one block of four and one of one.
    expect(blocksOf(events)).toEqual([
      [0, 4],
      [4, 1],
    ]);
    // The judge verifies the run as it ended, before any claim.
    expect(judgeVerifiesBundle(committed.evidence, fixture.pubKeyring)).toBe(
      true,
    );

    const cStar = escrowLabelOf(committed.cStarDigest);
    const dStar = escrowLabelOf(committed.dStarDigest);
    const [first, second] = transactions;
    if (first === undefined || second === undefined) {
      throw new Error("the plan has two transactions");
    }
    // A claim verifies like a stage: its value, its index and its proof.
    await expect(
      target.claim(cStar, dStar, { ...first, value: "forged" }),
    ).rejects.toMatchObject({ violation: "proof-invalid" });
    await expect(
      target.claim(cStar, dStar, { ...first, key: "k-not-in-plan" }),
    ).rejects.toMatchObject({ violation: "proof-invalid" });
    await expect(
      target.claim(cStar, dStar, {
        ...first,
        index: second.index,
        proof: second.proof,
      }),
    ).rejects.toMatchObject({ violation: "proof-invalid" });
    expect(await target.claimedCount()).toBe(0);

    // The users claim their entries, in any order.
    for (const tx of [...transactions].reverse()) {
      await target.claim(cStar, dStar, tx);
    }
    expect(await target.claimedCount()).toBe(KEY_COUNT);
    expect(await target.isClaimed(first.index)).toBe(true);
    expect(await finalStateOf(target)).toEqual(SOURCE_STATE);
    await expect(target.claim(cStar, dStar, first)).rejects.toMatchObject({
      violation: "already-claimed",
    });
    await expect(
      target.claim(cStar, dStar, { ...first, value: "another" }),
    ).rejects.toMatchObject({ violation: "already-claimed" });
    expect(await finalStateOf(target)).toEqual(SOURCE_STATE);
  });

  test("no entry is claimed before the commit", async () => {
    const fixture = committee("packed-digest");
    const cfg = config("packed-digest");
    // The plan is staged, and nobody approves: the run aborts before the commit.
    const { outcome } = await run(fixture, cfg, {
      rounds: { approvers: [] },
    });
    const aborted = expectAborted(outcome);
    expect(aborted.reason).toBe("insufficient-approvals");
    expect(await fixture.target.stagedCount()).toBe(KEY_COUNT);
    const tx = buildPlanWithDigest(
      aborted.evidence.consolidatedView as never,
      cfg,
    ).tree.transactions[0];
    if (tx === undefined) {
      throw new Error("the plan has transactions");
    }
    await expect(
      fixture.target.claim(
        escrowLabelOf(aborted.evidence.cStarDigest ?? ""),
        escrowLabelOf(aborted.evidence.dStarDigest ?? ""),
        tx,
      ),
    ).rejects.toMatchObject({ violation: "claim-before-commit" });
  });

  test("a writer that tampers with a block, or omits one, aborts the run and is named by what it left out", async () => {
    const tampered = await run(committee("digest"), config("digest"), {
      batchWriter: (batch) =>
        batch.firstIndex === 0
          ? { ...batch, blockRoot: batch.proof[0] ?? batch.blockRoot }
          : batch,
    });
    const refused = expectAborted(tampered.outcome);
    expect(refused.reason).toBe("staging-refused:proof-invalid");
    expect(refused.members).toEqual(["M1"]);

    const omitted = await run(
      committee("packed-digest"),
      config("packed-digest", { stageBatchSize: 2 }),
      {
        batchWriter: (batch) => (batch.firstIndex === 2 ? null : batch),
      },
    );
    const missing = expectAborted(omitted.outcome);
    expect(missing.reason).toBe("plan-not-fully-staged");
    expect(missing.detail).toMatch(
      /after the block at leaf index 2 of 2 entries was written/,
    );
    expect(missing.keys).toHaveLength(2);
    // The checkpoints stop at the last confirmed block.
    expect(checkpointsOf(omitted.events)).toHaveLength(1);
    expect(missing.evidence.checkpoints).toHaveLength(1);
  });

  test("at digest a writer that exchanges the identifiers of a block is refused by the escrow before the commit: the run aborts, names the writer, and stages nothing of the block", async () => {
    const cfg = config("digest", { stageBatchSize: 2 });
    const fixture = committee("digest");
    // The first block, of two entries: each body keeps its layer and its
    // value, and takes the key of the other.
    const exchanged = (batch: StagedPlanBatch): StagedPlanBatch => {
      if (batch.firstIndex !== 0) {
        return batch;
      }
      const bodies = batch.entries.map((entry) =>
        readPlanBody(keccak256Hashing, entry),
      );
      const [first, second] = bodies;
      if (first === undefined || second === undefined || bodies.length !== 2) {
        throw new Error("the plan takes a first block of two entries");
      }
      return {
        ...batch,
        entries: [
          planBodyHex({
            layer: first.layer,
            key: second.key,
            value: first.value,
          }),
          planBodyHex({
            layer: second.layer,
            key: first.key,
            value: second.value,
          }),
        ],
      };
    };
    const { outcome, events } = await run(fixture, cfg, {
      batchWriter: exchanged,
    });
    const refused = expectAborted(outcome);
    expect(refused.phase).toBe("migration");
    // The body is the bytes its leaf hashes: under another key it is another
    // leaf, and the block no longer builds the root its proof names.
    expect(refused.reason).toBe("staging-refused:proof-invalid");
    expect(refused.detail).toMatch(/^the block at leaf index 0 of 2 entries: /);
    expect(refused.keys).toHaveLength(2);
    expect(refused.members).toEqual(["M1"]);
    // No block is confirmed, no checkpoint is recorded, and the escrow of
    // the target holds no entry.
    expect(blocksOf(events)).toEqual([]);
    expect(checkpointsOf(events)).toEqual([]);
    expect(await refused.targetLedger.stagedCount()).toBe(0);
    expect(await refused.targetLedger.isCommitted()).toBe(false);
    // The evidence of the abort is complete: the verifier confirms it.
    expect(judgeVerifiesBundle(refused.evidence, fixture.pubKeyring)).toBe(
      true,
    );
  });

  test("at digest the plan holds the digest of each value, and a block carries the body of each entry: the leaf the escrow stores is the leaf of the plan", async () => {
    const cfg = config("digest", { stageBatchSize: 2 });
    const fixture = committee("digest");
    const committed = expectCommitted((await run(fixture, cfg)).outcome);
    const plan = buildPlanWithDigest(committed.consolidatedView, cfg);
    const transactions = plan.tree.transactions;
    expect(transactions.length).toBe(KEY_COUNT);
    for (const tx of transactions) {
      // The plan names no value at this level: its digest, as text.
      expect(tx.value).toMatch(/^0x[0-9a-f]{64}$/);
      expect(tx.value).toBe(
        digestOfValue(keccak256Hashing, SOURCE_STATE[tx.key]),
      );
      // The leaf is the hash of the body, which the escrow recomputes.
      expect(tx.leaf).toBe(planLeafHash(keccak256Hashing, tx));
      // What the verifier expects the escrow to hold for the entry of the
      // view is that leaf: the form is read through the value the source holds.
      expect(
        deliveredValueOf(
          { layer: tx.layer, key: tx.key, value: SOURCE_STATE[tx.key] },
          "digest",
        ),
      ).toBe(tx.leaf);
      // The same transaction at another level would be another leaf.
      expect(tx.leaf).not.toBe(
        planLeafHash(keccak256Hashing, {
          layer: tx.layer,
          key: tx.key,
          value: SOURCE_STATE[tx.key],
        }),
      );
    }
    // Each unit of the staging carries the bodies of its entries.
    const units = stagingUnitsOf(plan, cfg);
    expect(units.length).toBeGreaterThan(0);
    for (const unit of units) {
      if (unit.kind !== "block") {
        throw new Error("at digest a unit is a block");
      }
      expect(unit.batch.entries).toHaveLength(unit.batch.blockSize);
      unit.batch.entries.forEach((entry, at) => {
        const tx = transactions[unit.batch.firstIndex + at];
        if (tx === undefined) {
          throw new Error("the block names a transaction of the plan");
        }
        expect(entry).toBe(planBodyHex(tx));
        expect(readPlanBody(keccak256Hashing, entry)).toMatchObject({
          layer: tx.layer,
          key: tx.key,
          value: tx.value,
          leaf: tx.leaf,
        });
      });
    }
    // The state the escrow delivers is the plan's.
    expect(await finalStateOf(committed.targetLedger)).toEqual(
      Object.fromEntries(transactions.map((tx) => [tx.key, tx.leaf] as const)),
    );
    expect(judgeVerifiesBundle(committed.evidence, fixture.pubKeyring)).toBe(
      true,
    );
  });

  test("a migration through the evaluation wiring hands the level down, in both directions", async () => {
    const directions: readonly EvalDirection[] = [
      "besu-to-fabric",
      "fabric-to-besu",
    ];
    for (const direction of directions) {
      for (const level of IMPLEMENTED) {
        const scenario: BuiltEvalScenario = await buildEvalScenario({
          direction,
          keys: 3,
          contracts: 1,
          committeeSize: 3,
          quorumSize: 3,
          conflicts: 0,
          abortAt: undefined,
          migrationGranularity: level,
        });
        // The escrow on the target is deployed with the configuration's level.
        const core = simulatedCore(scenario.target);
        expect(core.migrationGranularity).toBeNull();

        const events: AresRunEvent[] = [];
        const outcome = expectCommitted(
          await new AresMigrationRun({
            config: scenario.config,
            members: scenario.members,
            pubKeyring: scenario.pubKeyring,
            sourceAnchor: scenario.source.anchor,
            targetLedger: scenario.target.target,
            invariantObserver: (state) => checkInvariants(state),
            observer: (event) => events.push(event),
          }).execute(),
        );
        expect(outcome.migrationGranularity).toBe(level);
        expect(core.migrationGranularity).toBe(level);
        expect(await outcome.targetLedger.migrationGranularity()).toBe(level);
        expect(judgeVerifiesBundle(outcome.evidence, scenario.pubKeyring)).toBe(
          true,
        );
        // One transaction per entry at packed; one per block at the others:
        // the entries of the scenario (its records and its nonce key) take
        // as many blocks as the configuration cuts.
        const transactions = transactionsOf(outcome, scenario.config);
        const plan = buildPlanWithDigest(
          outcome.consolidatedView,
          scenario.config,
        );
        const batches = stagingUnitsOf(plan, scenario.config).length;
        const writes =
          level === "packed"
            ? events.filter((event) => event.type === "layer-staged").length
            : blocksOf(events).length;
        expect(writes).toBe(batches);
        if (level !== "packed") {
          expect(batches).toBeLessThan(transactions.length);
        }
        expect(checkpointsOf(events)).toHaveLength(batches);

        // What the escrow delivered before any claim.
        const target = scenario.target.target;
        if (level === "packed") {
          expect(
            await Object.fromEntries((await target.finalState()) ?? []),
          ).toEqual(scenario.expectedFinalState);
        } else if (level === "digest") {
          expect(
            await Object.fromEntries((await target.finalState()) ?? []),
          ).toEqual(
            Object.fromEntries(transactions.map((tx) => [tx.key, tx.leaf])),
          );
        } else {
          expect([...((await target.finalState()) ?? [])]).toEqual([]);
          const cStar = escrowLabelOf(outcome.cStarDigest);
          const dStar = escrowLabelOf(outcome.dStarDigest);
          for (const tx of transactions) {
            await target.claim(cStar, dStar, tx);
          }
          expect(
            await Object.fromEntries((await target.finalState()) ?? []),
          ).toEqual(scenario.expectedFinalState);
        }
      }
    }
  });
});
