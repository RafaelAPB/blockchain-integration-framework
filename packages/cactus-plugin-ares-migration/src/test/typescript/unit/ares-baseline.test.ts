/*
 * The single-operator baseline: one read of the source, one write per key
 * to the target, and nothing else - no view, no proof, no signature, no
 * quorum, no escrow. Over the same source, it delivers the state that a
 * run of Ares delivers.
 */

import {
  AresMigrationRun,
  InMemoryLedger,
  MemoryDirectWriteTarget,
  checkInvariants,
  judgeVerifiesBundle,
  runBaselineMigration,
} from "../../../main/typescript/index";

import {
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

const STATE = { k1: "value-1", k2: "value-2", k3: "value-3" };

function source(): { ledger: InMemoryLedger; height: number } {
  const ledger = new InMemoryLedger({ ledgerId: "mock-source" });
  const height = seedPublicState(ledger, { ...STATE });
  return { ledger, height };
}

describe("Single-operator baseline", () => {
  test("one read, one write per key in sorted order, four events in order", async () => {
    const { ledger, height } = source();
    const target = new MemoryDirectWriteTarget("mock-target");
    const events: string[] = [];
    let reads = 0;
    const result = await runBaselineMigration({
      source: {
        ledgerId: ledger.ledgerId,
        readState: async (at) => {
          reads += 1;
          return new Map(Object.entries(ledger.publicStateAt(at)));
        },
      },
      target,
      height,
      observer: (event) => {
        events.push(event.type);
      },
    });
    expect(reads).toBe(1);
    expect(events).toEqual([
      "read-started",
      "read-finished",
      "write-started",
      "write-finished",
    ]);
    expect(target.writes.map((write) => write.key)).toEqual(["k1", "k2", "k3"]);
    expect(Object.fromEntries(result.state)).toEqual(STATE);
    expect(Object.fromEntries(target.readState())).toEqual(STATE);
  });

  test("over the same source, the baseline and a run of Ares deliver the same state", async () => {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 3,
      scope: Object.keys(STATE),
    });
    const height = seedPublicState(fixture.ledger, { ...STATE });
    const target = new MemoryDirectWriteTarget("mock-target");
    await runBaselineMigration({
      source: {
        ledgerId: fixture.ledger.ledgerId,
        readState: async (at) =>
          new Map(Object.entries(fixture.ledger.publicStateAt(at))),
      },
      target,
      height,
    });
    const outcome = await new AresMigrationRun({
      config: makeConfig({
        memberIds: ["M1", "M2", "M3"],
        quorumSize: 3,
        scope: Object.keys(STATE),
      }),
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      invariantObserver: (state) => checkInvariants(state),
    }).execute();
    if (outcome.status !== "committed") {
      throw new Error(`expected a committed run, got ${outcome.reason}`);
    }
    const aresState = Object.fromEntries(
      (await fixture.target.finalState())?.entries() ?? [],
    );
    expect(Object.fromEntries(target.readState())).toEqual(aresState);
    expect(aresState).toEqual(STATE);
    expect(judgeVerifiesBundle(outcome.evidence, fixture.pubKeyring)).toBe(
      true,
    );
    // The baseline used one write per key; the run of Ares staged as many
    // transactions, after its agreement, its views and its endorsements.
    expect(target.writes).toHaveLength(3);
    expect(await fixture.target.stagedCount()).toBe(3);
  });

  test("an empty source writes nothing", async () => {
    const ledger = new InMemoryLedger({ ledgerId: "mock-source" });
    const target = new MemoryDirectWriteTarget("mock-target");
    const result = await runBaselineMigration({
      source: {
        ledgerId: ledger.ledgerId,
        readState: async () => new Map(),
      },
      target,
      height: ledger.currentHeight,
    });
    expect(result.state.size).toBe(0);
    expect(target.writes).toEqual([]);
  });
});
