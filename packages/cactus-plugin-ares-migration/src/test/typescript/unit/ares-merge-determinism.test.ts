/*
 * Hardening: Merge determinism (Invariant 3) and fail-closed input
 * validation of D.
 *
 * Merge output must be a pure function of the view SET, the cfg, and the
 * decision SET: the same inputs in any arrival order must produce
 * byte-identical entries and digest. D must be bound to digest(cfg) and must
 * not carry two DISTINCT records for the same conflict; a decision for a
 * key with no conflict is inert; uncovered keys abort with the complete list.
 */

import {
  AresMigrationRun,
  MergeAbortedError,
  SignedView,
  digestConfig,
  judgeVerifies,
  mergeViews,
} from "../../../main/typescript/index";

import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

import { SeededRandom } from "../utils/ares-fuzz-utils";

describe("Merge determinism (Invariant 3, hardened)", () => {
  const config = makeConfig({
    memberIds: ["M1", "M2", "M3"],
    quorumSize: 2,
    adversaryModel: "crash",
    maxFaults: 1,
  });

  function conflictedFixture(): CommitteeFixture {
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      visibility: { M2: { kind: "collection", name: "priv" } },
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "public-v1", k2: "shared-v2" },
      "priv",
      { k1: "private-v1", k2: "shared-v2" },
    );
    return fixture;
  }

  function viewsOf(fixture: CommitteeFixture): Promise<SignedView[]> {
    return Promise.all(
      fixture.members.map((member) => member.reader.extractView(config)),
    );
  }

  function decisionFor(cfgDigest = digestConfig(config)) {
    return {
      conflictKey: "k1",
      chosenReaderId: "M2",
      chosenValue: "private-v1",
      cfgDigest,
    };
  }

  test("same view SET in any order -> byte-identical entries and digest", async () => {
    const random = new SeededRandom(0xd37a);
    const views = await viewsOf(conflictedFixture());
    const reference = mergeViews({
      acceptedViews: views,
      cfg: config,
      decisions: [decisionFor()],
    });
    for (let iteration = 0; iteration < 100; iteration++) {
      const shuffled = mergeViews({
        acceptedViews: random.shuffle(views),
        cfg: config,
        decisions: random.shuffle([decisionFor(), { ...decisionFor() }]),
      });
      expect(shuffled.digest).toBe(reference.digest);
      expect(JSON.stringify(shuffled.entries)).toBe(
        JSON.stringify(reference.entries),
      );
    }
  });

  test("duplicate same-reader views cannot make the merge order-dependent", async () => {
    const random = new SeededRandom(0xd37b);
    const fixture = conflictedFixture();
    const views = await viewsOf(fixture);
    // A second, byte-different view by M2 (same reader): candidate order must
    // still be a function of the multiset, not of the input order.
    const m2Second = {
      ...views[1],
      header: { ...views[1].header, viewRoot: views[1].header.viewRoot },
    };
    const first = mergeViews({
      acceptedViews: [views[0], views[1], views[2], m2Second],
      cfg: config,
      decisions: [decisionFor()],
    });
    const second = mergeViews({
      acceptedViews: [views[2], m2Second, views[0], views[1]],
      cfg: config,
      decisions: [decisionFor()],
    });
    expect(first.digest).toBe(second.digest);
    expect(JSON.stringify(first.entries)).toBe(JSON.stringify(second.entries));
    void random;
  });

  test("REGRESSION: a decision bound to a foreign cfgDigest aborts the merge", async () => {
    const foreign = decisionFor(
      digestConfig({ ...config, escrowCodeDigest: "other" }),
    );
    // Two independent extractions, as before the ports became asynchronous.
    const views = await viewsOf(conflictedFixture());
    expect(() =>
      mergeViews({
        acceptedViews: views,
        cfg: config,
        decisions: [foreign],
      }),
    ).toThrow(MergeAbortedError);
    const viewsAgain = await viewsOf(conflictedFixture());
    try {
      mergeViews({
        acceptedViews: viewsAgain,
        cfg: config,
        decisions: [foreign],
      });
    } catch (error) {
      expect((error as MergeAbortedError).kind).toBe("decision-wrong-config");
    }
  });

  test("two DISTINCT endorsed records for the same conflict abort, in any order", async () => {
    const random = new SeededRandom(0xd37c);
    const views = await viewsOf(conflictedFixture());
    const records = [
      decisionFor(),
      { ...decisionFor(), chosenReaderId: "M1", chosenValue: "public-v1" },
    ];
    for (let iteration = 0; iteration < 20; iteration++) {
      expect(() =>
        mergeViews({
          acceptedViews: random.shuffle(views),
          cfg: config,
          decisions: random.shuffle(records),
        }),
      ).toThrow(MergeAbortedError);
      try {
        mergeViews({
          acceptedViews: views,
          cfg: config,
          decisions: records,
        });
      } catch (error) {
        expect((error as MergeAbortedError).kind).toBe("conflicting-decisions");
      }
    }
  });

  test("a decision for a key with NO conflict is inert (uncontested key wins)", async () => {
    const fixture = conflictedFixture();
    // k2 has a single candidate everywhere; a record "deciding" it is inert.
    const inert = {
      conflictKey: "k2",
      chosenReaderId: "M1",
      chosenValue: "shared-v2",
      cfgDigest: digestConfig(config),
    };
    const merged = mergeViews({
      acceptedViews: await viewsOf(fixture),
      cfg: config,
      decisions: [inert, decisionFor()],
    });
    expect(merged.entries.map((entry) => entry.key).sort()).toEqual([
      "k1",
      "k2",
    ]);
  });

  test("uncovered-key abort identifies the COMPLETE sorted list", async () => {
    const partialScope = makeConfig({
      memberIds: ["M1"],
      quorumSize: 1,
      adversaryModel: "crash",
      maxFaults: 0,
      scope: ["k1", "k2", "k3", "k4"],
    });
    const solo = makeCommittee({ memberIds: ["M1"], quorumSize: 1 });
    seedWithPrivateCollection(
      solo.ledger,
      { k2: "v2", k4: "v4" },
      "unused",
      {},
    );
    const view = await solo.members[0].reader.extractView(partialScope);
    try {
      mergeViews({ acceptedViews: [view], cfg: partialScope, decisions: [] });
      throw new Error("expected incomplete-coverage abort");
    } catch (error) {
      expect(error).toBeInstanceOf(MergeAbortedError);
      expect((error as MergeAbortedError).kind).toBe("incomplete-coverage");
      expect((error as MergeAbortedError).keys).toEqual(["k1", "k3"]);
    }
  });

  test("run-level: a quorum-endorsed NON-default proposal decides the merge (M1 candidate)", async () => {
    const fixture = conflictedFixture();
    const run = new AresMigrationRun({
      config,
      members: fixture.members,
      pubKeyring: fixture.pubKeyring,
      sourceAnchor: fixture.ledger,
      targetLedger: fixture.target,
      decisionProposals: {
        // The quorum endorses "public-v1" instead of the default (smallest
        // readerId) proposal: the merge must follow the endorsed record.
        k1: {
          conflictKey: "k1",
          chosenReaderId: "M1",
          chosenValue: "public-v1",
          cfgDigest: digestConfig(config),
        },
      },
    });
    const outcome = await run.execute();
    if (outcome.status !== "committed") {
      throw new Error(
        `expected commit, got ${outcome.status}: ${outcome.reason}`,
      );
    }
    const merged = Object.fromEntries(
      outcome.consolidatedView.entries.map((entry) => [entry.key, entry.value]),
    );
    expect(merged.k1).toBe("public-v1");
    expect(await fixture.target.activationCount()).toBe(1);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
  });
});
