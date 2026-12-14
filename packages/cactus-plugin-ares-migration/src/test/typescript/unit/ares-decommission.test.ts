/*
 * Decommissioning belongs to the protocol: once the target has committed,
 * the run itself burns the source - the last step of Migration - through the
 * source port's decommission method, and reports what it did in the outcome.
 * A run that aborts never reaches that step, and a failure there can neither
 * abort the committed run nor escape as an exception.
 */

import {
  AresMigrationRun,
  ISourceLedgerAnchor,
  QuorumRoundPolicy,
  SimulatedBesuLedger,
  SimulatedFabricLedger,
  checkInvariants,
} from "../../../main/typescript/index";
import {
  BuiltEvalScenario,
  EvalDirection,
  buildEvalScenario,
} from "../experiments/scenarios/eval-scenario";
import { KvNamespaceStatus } from "../../../main/typescript/ledgers/simulated/simulated-kv-core";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

/** A run outcome, awaited. */
type RunOutcome = Awaited<ReturnType<AresMigrationRun["execute"]>>;

const DIRECTIONS: readonly EvalDirection[] = [
  "besu-to-fabric",
  "fabric-to-besu",
];

/** A 3-member committee over a source whose public state and a private
 * collection disagree on k1 (the decision record resolves the conflict). */
function conflictedCommittee(): {
  readonly config: ReturnType<typeof makeConfig>;
  readonly fixture: CommitteeFixture;
} {
  const config = makeConfig({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 3,
  });
  const fixture = makeCommittee({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 3,
    visibility: { M2: { kind: "collection", name: "priv" } },
  });
  seedWithPrivateCollection(
    fixture.ledger,
    { k1: "public-v1", k2: "shared-v2" },
    "priv",
    { k1: "private-v1", k2: "shared-v2" },
  );
  return { config, fixture };
}

/** A guarded run over the fixture, with optional seam overrides. */
function runOver(
  config: ReturnType<typeof makeConfig>,
  fixture: CommitteeFixture,
  overrides: {
    readonly sourceAnchor?: ISourceLedgerAnchor;
    readonly rounds?: QuorumRoundPolicy;
  } = {},
): AresMigrationRun {
  return new AresMigrationRun({
    config,
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    invariantObserver: (state) => checkInvariants(state),
    ...overrides,
  });
}

/** Requires a committed outcome and narrows it accordingly. */
function committed(
  outcome: RunOutcome,
): Extract<RunOutcome, { status: "committed" }> {
  if (outcome.status !== "committed") {
    throw new Error(
      `expected committed run, got ${outcome.status}: ${outcome.reason} (${outcome.detail})`,
    );
  }
  return outcome;
}

/** Requires an aborted outcome and narrows it accordingly. */
function aborted(
  outcome: RunOutcome,
): Extract<RunOutcome, { status: "aborted" }> {
  if (outcome.status !== "aborted") {
    throw new Error(`expected aborted run, got ${outcome.status}`);
  }
  return outcome;
}

/** The simulated source ledger behind an evaluation scenario. */
function simulatedSource(
  scenario: BuiltEvalScenario,
): SimulatedBesuLedger | SimulatedFabricLedger {
  const facade = scenario.source.facade;
  if (
    facade.kind === "fabric" &&
    facade.fabric instanceof SimulatedFabricLedger
  ) {
    return facade.fabric;
  }
  if (facade.kind === "besu" && facade.besu instanceof SimulatedBesuLedger) {
    return facade.besu;
  }
  throw new Error("expected a simulated source ledger");
}

function sourceStatus(
  scenario: BuiltEvalScenario,
  namespace: string,
): KvNamespaceStatus {
  return simulatedSource(scenario).kvStatus(namespace);
}

/** Writes one key of a source namespace straight through the facade. */
function putThroughSource(
  scenario: BuiltEvalScenario,
  namespace: string,
  key: string,
  value: string,
): Promise<unknown> {
  const deployment = scenario.sourceDescriptor.contracts.kv.find(
    (kv) => kv.name === namespace,
  );
  if (deployment === undefined) {
    throw new Error(`no KV deployment for namespace ${namespace}`);
  }
  const facade = scenario.source.facade;
  if (facade.kind === "fabric") {
    return facade.fabric.transact({
      channelName: deployment.channelName ?? "mychannel",
      contractName: deployment.contractId,
      invocationType: "SEND",
      methodName: "Put",
      params: [key, value],
    });
  }
  if (facade.kind !== "besu") {
    throw new Error("expected a simulated source ledger");
  }
  return facade.besu.invokeContract({
    contractName: deployment.contractId,
    contractAddress: deployment.address ?? "",
    invocationType: "SEND",
    methodName: "put",
    params: [key, value],
  });
}

describe("Decommissioning is the last step of Migration", () => {
  test("a committed run decommissions the source: every namespace is frozen and refuses further writes", async () => {
    const { config, fixture } = conflictedCommittee();
    expect(fixture.ledger.isFrozen).toBe(false);

    const outcome = committed(await runOver(config, fixture).execute());

    // One namespace per visibility tree of the source, all frozen; the mock
    // records no transactions, so no freeze carries an id.
    expect(outcome.sourceDecommission).toEqual({
      ledgerId: "mock-source",
      namespaces: [
        {
          namespace: "public",
          frozen: true,
          freezeTxId: null,
          furtherWriteRefused: true,
        },
        {
          namespace: "priv",
          frozen: true,
          freezeTxId: null,
          furtherWriteRefused: true,
        },
      ],
      complete: true,
      failure: null,
    });
    expect(fixture.ledger.isFrozen).toBe(true);
    // Burn-on-source is irreversible for the run: a later block is refused
    // and leaves the height untouched.
    const height = fixture.ledger.currentHeight;
    expect(() => fixture.ledger.appendBlock({ k1: "late-write" })).toThrow(
      /MIGRATED/,
    );
    expect(fixture.ledger.currentHeight).toBe(height);
  });

  test("an aborted run leaves the source live and writable", async () => {
    const { config, fixture } = conflictedCommittee();
    const run = runOver(config, fixture, {
      // Only M1 endorses the decision record: the run aborts in
      // consolidation and never reaches the source.
      rounds: { decisionEndorsers: { k1: ["M1"] } },
    });

    const outcome = aborted(await run.execute());

    expect(outcome.reason).toBe("no-quorum-for-conflict");
    expect("sourceDecommission" in outcome).toBe(false);
    expect(fixture.ledger.isFrozen).toBe(false);
    const heightBefore = fixture.ledger.currentHeight;
    fixture.ledger.appendBlock({ k1: "still-writable" });
    expect(fixture.ledger.currentHeight).toBe(heightBefore + 1);
  });

  test("an abort inside Migration, after the escrow was prepared, still leaves the source live", async () => {
    const { config, fixture } = conflictedCommittee();
    // The writer leaves one transaction of the plan out: the staged-set
    // root the escrow exposes never equals d*, and the run aborts in
    // Migration after the escrow was prepared.
    const aborting = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
      writer: (transaction) => (transaction.key === "k2" ? null : transaction),
    });

    const outcome = aborted(await aborting.execute());

    expect(outcome.phase).toBe("migration");
    expect(outcome.reason).toBe("plan-not-fully-staged");
    expect(await fixture.target.isPrepared()).toBe(true);
    expect(await fixture.target.isCommitted()).toBe(false);
    expect(fixture.ledger.isFrozen).toBe(false);
  });
});

describe("Decommissioning fails safe once the target has committed", () => {
  test("a source port that cannot decommission commits with a null record; the source stays live", async () => {
    const { config, fixture } = conflictedCommittee();
    const anchorWithoutDecommission: ISourceLedgerAnchor = {
      ledgerId: fixture.ledger.ledgerId,
      committedStateRootsAt: (height) =>
        fixture.ledger.committedStateRootsAt(height),
    };

    const outcome = committed(
      await runOver(config, fixture, {
        sourceAnchor: anchorWithoutDecommission,
      }).execute(),
    );

    expect(outcome.sourceDecommission).toBeNull();
    expect(fixture.ledger.isFrozen).toBe(false);
    expect(await fixture.target.activationCount()).toBe(1);
  });

  test("a failing decommission is recorded and never escapes: the committed run stays committed", async () => {
    const { config, fixture } = conflictedCommittee();
    const failingAnchor: ISourceLedgerAnchor = {
      ledgerId: fixture.ledger.ledgerId,
      committedStateRootsAt: (height) =>
        fixture.ledger.committedStateRootsAt(height),
      decommission: () =>
        Promise.reject(new Error("freeze reverted (injected)")),
    };

    const outcome = committed(
      await runOver(config, fixture, { sourceAnchor: failingAnchor }).execute(),
    );

    expect(outcome.sourceDecommission).toEqual({
      ledgerId: "mock-source",
      namespaces: [],
      complete: false,
      failure:
        "source mock-source could not be decommissioned: freeze reverted (injected)",
    });
    // The target did commit; the source is untouched; no exception escaped.
    expect(await fixture.target.activationCount()).toBe(1);
    expect(await fixture.target.isCommitted()).toBe(true);
    expect(fixture.ledger.isFrozen).toBe(false);
  });
});

describe("The ledger adapters implement decommissioning", () => {
  test.each(DIRECTIONS)(
    "the source anchor of a %s scenario freezes every namespace, proves it, and tolerates a repeat",
    async (direction) => {
      const scenario = await buildEvalScenario({
        direction,
        keys: 3,
        contracts: 2,
        committeeSize: 1,
        quorumSize: 1,
        conflicts: 0,
        abortAt: undefined,
      });
      const namespaces = scenario.sourceDescriptor.contracts.kv.map(
        (deployment) => deployment.name,
      );
      expect(namespaces).toEqual(["satp-oracle", "satp-oracle-2"]);
      const decommission = scenario.source.anchor.decommission;
      if (decommission === undefined) {
        throw new Error(`${direction}: the source anchor must decommission`);
      }

      const record = await decommission.call(scenario.source.anchor);

      expect(record).toEqual({
        ledgerId: scenario.source.ledgerId,
        namespaces: namespaces.map((namespace) => ({
          namespace,
          frozen: true,
          freezeTxId: expect.stringMatching(
            direction === "besu-to-fabric"
              ? /^tx-\d{8}-decommission$/
              : /^tx-\d{8}-freeze$/,
          ),
          furtherWriteRefused: true,
        })),
        complete: true,
        failure: null,
      });
      for (const namespace of namespaces) {
        expect(sourceStatus(scenario, namespace)).toBe("MIGRATED");
        await expect(
          putThroughSource(
            scenario,
            namespace,
            "post-freeze-probe",
            "must-be-refused",
          ),
        ).rejects.toThrow(/MIGRATED/);
      }

      // A repeated call is harmless: namespaces already burned are skipped,
      // so no second freeze transaction is sent.
      const repeated = await decommission.call(scenario.source.anchor);
      expect(repeated.complete).toBe(true);
      expect(repeated.namespaces.map((freeze) => freeze.freezeTxId)).toEqual(
        namespaces.map(() => null),
      );
    },
  );

  test.each(DIRECTIONS)(
    "a committed run over the %s adapters freezes the source namespaces; an aborted one does not",
    async (direction) => {
      const variables = {
        direction,
        keys: 3,
        contracts: 2,
        committeeSize: 1,
        quorumSize: 1,
        conflicts: 0,
        abortAt: undefined,
      } as const;
      const namespaces = ["satp-oracle", "satp-oracle-2"];

      const committedScenario = await buildEvalScenario(variables);
      const outcome = committed(
        await new AresMigrationRun({
          config: committedScenario.config,
          members: committedScenario.members,
          pubKeyring: committedScenario.pubKeyring,
          sourceAnchor: committedScenario.source.anchor,
          targetLedger: committedScenario.target.target,
          invariantObserver: (state) => checkInvariants(state),
        }).execute(),
      );
      expect(outcome.sourceDecommission?.complete).toBe(true);
      expect(
        outcome.sourceDecommission?.namespaces.map(
          (freeze) => freeze.namespace,
        ),
      ).toEqual(namespaces);
      for (const namespace of namespaces) {
        expect(sourceStatus(committedScenario, namespace)).toBe("MIGRATED");
      }

      const abortedScenario = await buildEvalScenario({
        ...variables,
        abortAt: "agree",
      });
      const abortedOutcome = await new AresMigrationRun({
        config: abortedScenario.config,
        members: abortedScenario.members,
        pubKeyring: abortedScenario.pubKeyring,
        sourceAnchor: abortedScenario.source.anchor,
        targetLedger: abortedScenario.target.target,
        rounds: abortedScenario.roundsPolicy,
        invariantObserver: (state) => checkInvariants(state),
      }).execute();
      aborted(abortedOutcome);
      for (const namespace of namespaces) {
        expect(sourceStatus(abortedScenario, namespace)).toBe("OPEN");
      }
    },
  );
});
