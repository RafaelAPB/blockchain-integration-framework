/*
 * The example token as the source of a migration from besu to fabric, over
 * the simulated adapters of the pair. The scenario seeds the token, it takes
 * a snapshot, the members read the balances against the root of that
 * snapshot, the escrow on the Fabric side delivers them, and the token is
 * closed by its decommission.
 *
 * One token is the whole source, with the addresses of its holders as the
 * keys of the scope. Several tokens form one source as well: their keys are
 * qualified by the name of the token, and the anchor publishes one root over
 * all of them. Every level of granularity runs on the same path: at pack
 * the Fabric namespace holds the balances, at digest the digest of each,
 * and at packed digest nothing until the holders claim them after the
 * commit.
 */

import {
  AresConfig,
  AresMigrationRun,
  AresRunOutcome,
  CapabilityReader,
  MigrationGranularity,
  SimulatedBesuLedger,
  StagedPlanTransaction,
  buildPlanWithDigest,
  checkInvariants,
  escrowLabelOf,
  generateMemberKeyPair,
  judgeBlame,
  judgeVerifiesBundle,
  resolveLedgerAdapters,
  sourceCommitmentView,
} from "../../../main/typescript/index";
import {
  BuiltEvalScenario,
  EvalScenarioVariables,
  buildEvalScenario,
} from "../experiments/scenarios/eval-scenario";
import {
  TOKEN_ISSUER,
  checkTokenLiveness,
} from "../../../main/typescript/ledgers/token-scenario";
import { buildMerkleTree } from "../../../main/typescript/cryptography/merkle";

type Committed = Extract<AresRunOutcome, { status: "committed" }>;

/** The variables of one token scenario, with a committee of three and a quorum of three. */
function variablesOf(
  overrides: Partial<EvalScenarioVariables> = {},
): EvalScenarioVariables {
  return {
    direction: "besu-to-fabric",
    asset: "token",
    keys: 0,
    contracts: 1,
    holdersPerContract: 6,
    committeeSize: 3,
    quorumSize: 3,
    conflicts: 0,
    abortAt: undefined,
    ...overrides,
  };
}

/** Runs the scenario and returns its committed outcome; anything else fails the test. */
async function committedRunOf(scenario: BuiltEvalScenario): Promise<Committed> {
  const outcome = await new AresMigrationRun({
    config: scenario.config,
    members: scenario.members,
    pubKeyring: scenario.pubKeyring,
    sourceAnchor: scenario.source.anchor,
    targetLedger: scenario.target.target,
    invariantObserver: (state) => checkInvariants(state),
  }).execute();
  if (outcome.status !== "committed") {
    throw new Error(
      `expected a committed run, got ${outcome.status}: ${outcome.reason}`,
    );
  }
  return outcome;
}

/** What the target holds, as a plain object. */
async function finalStateOf(
  scenario: BuiltEvalScenario,
): Promise<Record<string, string>> {
  return Object.fromEntries((await scenario.target.target.finalState()) ?? []);
}

/** The transactions of the plan a committed run staged, with their proofs. */
function transactionsOf(
  outcome: Committed,
  cfg: AresConfig,
): readonly StagedPlanTransaction[] {
  return buildPlanWithDigest(outcome.consolidatedView, cfg).tree.transactions;
}

/** The simulated Besu ledger that holds the tokens of the scenario. */
function sourceLedgerOf(scenario: BuiltEvalScenario): SimulatedBesuLedger {
  const facade = scenario.source.facade;
  if (facade.kind !== "besu" || !(facade.besu instanceof SimulatedBesuLedger)) {
    throw new Error(
      "the source of the scenario is not a simulated Besu ledger",
    );
  }
  return facade.besu;
}

describe("the example token as the source of besu to fabric", () => {
  test("the scenario seeds the token: one mint per holder, in the issuer's name, then the snapshot the cut-off reads", async () => {
    const scenario = await buildEvalScenario(variablesOf());
    const token = scenario.token;
    if (token === null) {
      throw new Error("the scenario holds no token");
    }
    expect(scenario.asset).toBe("token");
    expect(token.holdersPerContract).toBe(6);
    expect(token.entries).toBe(6);
    expect(token.tokens).toHaveLength(1);
    const seeded = token.tokens[0];
    if (seeded === undefined) {
      throw new Error("the scenario seeds no token");
    }
    expect(seeded.namespace).toBe("ares-token");
    expect(seeded.contractId).toBe("AresMigrationToken-ares-token");
    expect(seeded.address).toMatch(/^0x[0-9a-f]{40}$/);
    expect(seeded.holders).toHaveLength(6);
    for (const holder of seeded.holders) {
      expect(holder.address).toMatch(/^0x[0-9a-f]{40}$/);
      expect(holder.balance).toBeGreaterThan(0n);
    }

    // One token is the whole source: the keys of the scope are the
    // addresses of its holders, and the state the target holds is their
    // balances.
    expect([...scenario.config.scope]).toEqual(
      seeded.holders.map((holder) => holder.address).sort(),
    );
    for (const holder of seeded.holders) {
      expect(scenario.expectedFinalState[holder.address]).toBe(
        holder.balance.toString(),
      );
    }
    // Six mints and one snapshot: the cut-off is the height of the snapshot.
    expect(scenario.sourceSeedTxCount).toBe(7);
    expect(scenario.config.cutoffHeight).toBe(7);
    expect(scenario.oracle).toEqual({
      records: 0,
      recordKeys: [],
      nonceKeys: [],
    });
    expect(scenario.sourceDescriptor.contracts.kv).toEqual([]);
    expect(scenario.sourceDescriptor.contracts.tokens).toHaveLength(1);
    // The oracle's operator is not a user of this scenario.
    expect(Object.keys(scenario.config.identityMap)).not.toContain(
      "satp-oracle-operator",
    );

    // Deterministic: the same variables seed the same source.
    const again = await buildEvalScenario(variablesOf());
    expect([...again.config.scope]).toEqual([...scenario.config.scope]);
    expect(again.expectedFinalState).toEqual(scenario.expectedFinalState);
  });

  test("the run commits over the pair: the Fabric namespace holds the balances, the judge verifies, and the token is closed by its decommission", async () => {
    const scenario = await buildEvalScenario(variablesOf());
    const ledger = sourceLedgerOf(scenario);
    const seeded = scenario.token?.tokens[0];
    if (seeded === undefined) {
      throw new Error("the scenario seeds no token");
    }
    const call = (methodName: string, params: readonly string[] = []) =>
      ledger.invokeContract({
        contractName: seeded.contractId,
        contractAddress: seeded.address,
        invocationType: "CALL",
        methodName,
        params,
      });
    expect((await call("isDecommissioned")).callOutput).toBe("false");

    const outcome = await committedRunOf(scenario);
    expect(judgeVerifiesBundle(outcome.evidence, scenario.pubKeyring)).toBe(
      true,
    );
    expect(judgeBlame(outcome.evidence, scenario.pubKeyring).size).toBe(0);
    expect(await finalStateOf(scenario)).toEqual(scenario.expectedFinalState);
    expect(await checkTokenLiveness(scenario, { sampleSize: 6 })).toMatchObject(
      { ok: true, balancesServeSource: true },
    );

    // Closed by its decommission: the token is one namespace of the record,
    // and the transfer that proves the closure was refused.
    expect(outcome.sourceDecommission).toMatchObject({
      complete: true,
      failure: null,
      namespaces: [
        {
          namespace: "ares-token",
          frozen: true,
          furtherWriteRefused: true,
        },
      ],
    });
    expect((await call("isDecommissioned")).callOutput).toBe("true");
    const holder = seeded.holders[0];
    if (holder === undefined) {
      throw new Error("the token has no holder");
    }
    await expect(
      ledger.invokeContract({
        contractName: seeded.contractId,
        contractAddress: seeded.address,
        invocationType: "SEND",
        methodName: "transfer",
        params: [TOKEN_ISSUER, "1"],
        signer: holder.address,
      }),
    ).rejects.toMatchObject({ reason: "write-after-decommission" });
    // The snapshot still reads at the cut-off height.
    expect(
      JSON.parse((await call("snapshotState")).callOutput ?? "{}"),
    ).toMatchObject({ entryCount: 6, height: scenario.config.cutoffHeight });
  }, 30_000);

  test.each(["packed", "digest", "packed-digest"] as const)(
    "at %s the pair delivers what the level stores",
    async (level: MigrationGranularity) => {
      const scenario = await buildEvalScenario(
        variablesOf({ migrationGranularity: level }),
      );
      const outcome = await committedRunOf(scenario);
      expect(outcome.migrationGranularity).toBe(level);
      expect(judgeVerifiesBundle(outcome.evidence, scenario.pubKeyring)).toBe(
        true,
      );
      const transactions = transactionsOf(outcome, scenario.config);
      const target = scenario.target.target;
      if (level === "packed") {
        expect(await finalStateOf(scenario)).toEqual(
          scenario.expectedFinalState,
        );
        expect(await target.claimedCount()).toBe(0);
      } else if (level === "digest") {
        expect(await finalStateOf(scenario)).toEqual(
          Object.fromEntries(
            transactions.map((transaction) => [
              transaction.key,
              transaction.leaf,
            ]),
          ),
        );
      } else {
        // Nothing until the holders claim their balances after the commit,
        // with the proof of their leaf.
        expect(await finalStateOf(scenario)).toEqual({});
        const cStar = escrowLabelOf(outcome.cStarDigest);
        const dStar = escrowLabelOf(outcome.dStarDigest);
        for (const transaction of transactions) {
          await target.claim(cStar, dStar, transaction);
        }
        expect(await target.claimedCount()).toBe(6);
        expect(await finalStateOf(scenario)).toEqual(
          scenario.expectedFinalState,
        );
      }
    },
    30_000,
  );

  test("several tokens form one source: the keys are qualified by the token, the anchor publishes one root over all of them, and each token is closed in its own right", async () => {
    const scenario = await buildEvalScenario(
      variablesOf({ contracts: 2, holdersPerContract: 3 }),
    );
    const token = scenario.token;
    if (token === null) {
      throw new Error("the scenario holds no token");
    }
    expect(token.tokens.map((entry) => entry.namespace)).toEqual([
      "ares-token",
      "ares-token-2",
    ]);
    // An address may hold several tokens: the key names both.
    expect(scenario.config.scope).toHaveLength(6);
    expect(scenario.config.scope).toEqual([...scenario.config.scope].sort());
    for (const key of scenario.config.scope) {
      expect(key).toMatch(/^ares-token(-2)?\/0x[0-9a-f]{40}$/);
    }
    for (const entry of token.tokens) {
      for (const holder of entry.holders) {
        expect(
          scenario.expectedFinalState[`${entry.namespace}/${holder.address}`],
        ).toBe(holder.balance.toString());
      }
    }
    // Six mints and two snapshots.
    expect(scenario.sourceSeedTxCount).toBe(8);
    expect(scenario.config.cutoffHeight).toBe(8);

    // One root over the qualified entries of both tokens; none at the
    // height before the last snapshot was taken.
    const all = Object.entries(scenario.expectedFinalState).map(
      ([key, value]) => ({ key, value }),
    );
    const root = buildMerkleTree(all).root;
    expect(
      await sourceCommitmentView(
        scenario.source.anchor,
        scenario.config.cutoffHeight,
      ),
    ).toEqual({
      ledgerId: "sim-besu-source",
      height: 8,
      committedStateRoots: [root],
    });
    expect(await scenario.source.anchor.committedStateRootsAt(7)).toEqual([]);
    // And that root is the one the view of a member commits to.
    const reader = scenario.members[0]?.reader;
    if (reader === undefined) {
      throw new Error("the committee has no member");
    }
    const view = await reader.extractView(scenario.config);
    expect(view.header.stateRoot).toBe(root);
    expect(view.entries).toHaveLength(6);

    const outcome = await committedRunOf(scenario);
    expect(await finalStateOf(scenario)).toEqual(scenario.expectedFinalState);
    expect(
      outcome.sourceDecommission?.namespaces.map((freeze) => freeze.namespace),
    ).toEqual(["ares-token", "ares-token-2"]);
    expect(
      outcome.sourceDecommission?.namespaces.every(
        (freeze) => freeze.frozen && freeze.furtherWriteRefused,
      ),
    ).toBe(true);
  }, 30_000);

  test("an altered balance cannot open the published header and leaves the target uncommitted", async () => {
    const scenario = await buildEvalScenario(
      variablesOf({ committeeSize: 4, quorumSize: 3, conflicts: 1 }),
    );
    const outcome = await new AresMigrationRun({
      config: scenario.config,
      members: scenario.members,
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: scenario.target.target,
    }).execute();
    expect(outcome).toMatchObject({
      status: "aborted",
      reason: "view-unavailable",
      members: ["M4"],
    });
    expect(judgeBlame(outcome.evidence, scenario.pubKeyring).size).toBe(0);
    expect(await scenario.target.target.isCommitted()).toBe(false);
  }, 30_000);

  test("the token is the source on the Besu side only, a holder count of nothing is refused, and the oracle's keys are still checked", async () => {
    await expect(
      buildEvalScenario(variablesOf({ direction: "fabric-to-besu" })),
    ).rejects.toThrow(/besu-to-fabric direction/);
    await expect(
      buildEvalScenario(variablesOf({ holdersPerContract: 0 })),
    ).rejects.toThrow(/HOLDERS must be >= 1/);
    await expect(
      buildEvalScenario(variablesOf({ asset: "oracle", keys: 0 })),
    ).rejects.toThrow(/KEYS must be >= 1/);
  });

  test("the Fabric side hands out no capability, nor does a facade that fronts a real ledger", async () => {
    const scenario = await buildEvalScenario(variablesOf());
    expect(() => scenario.target.capability("kv0", "operator")).toThrow(
      /Fabric ledger/,
    );
    expect(() =>
      scenario.source.capability("no-such-contract", "operator"),
    ).toThrow(/deploys no contract named/);

    const fronted = resolveLedgerAdapters({
      source: scenario.sourceDescriptor,
      target: scenario.targetDescriptor,
      facades: {
        besu: {
          ledgerId: "real-besu",
          invokeContract: async () => ({ success: true }),
          getBlock: async () => null,
          committedRootsAtHeight: async () => [],
        },
      },
      escrow: {
        committee: ["M1", "M2", "M3"],
        quorum: 2,
        migrationGranularity: "packed",
      },
    });
    expect(() => fronted.source.capability("ares-token", "operator")).toThrow(
      /fronts its contracts through a connector/,
    );
  });

  test("a reader of several contracts refuses a source that names none, a domain that names two contracts, and contracts on two ledgers", async () => {
    const scenario = await buildEvalScenario(
      variablesOf({ contracts: 2, holdersPerContract: 2 }),
    );
    const keyPair = generateMemberKeyPair("M1");
    const first = scenario.source.capability("ares-token", TOKEN_ISSUER);
    const second = scenario.source.capability("ares-token-2", TOKEN_ISSUER);
    expect(
      () => new CapabilityReader({ readerId: "M1", keyPair, contracts: [] }),
    ).toThrow(/names none/);
    expect(
      () =>
        new CapabilityReader({
          readerId: "M1",
          keyPair,
          contracts: [
            { domain: "token", contract: first },
            { domain: "token", contract: second },
          ],
        }),
    ).toThrow(/names two contracts/);

    const deployment = {
      namespaceName: "ares-token",
      issuer: TOKEN_ISSUER,
    };
    const capabilityOn = (ledgerId: string) =>
      new SimulatedBesuLedger({
        ledgerId,
        kvDeployments: [],
        tokenDeployments: [{ ...deployment, address: `0x${"12".repeat(20)}` }],
        escrowAddress: `0x${"15".repeat(20)}`,
      }).capability({
        contractAddress: `0x${"12".repeat(20)}`,
        operator: TOKEN_ISSUER,
        probe: {
          methodName: "transfer",
          params: [`0x${"0".repeat(39)}1`, "1"],
          refusal: "write-after-decommission",
        },
      });
    expect(
      () =>
        new CapabilityReader({
          readerId: "M1",
          keyPair,
          contracts: [
            { domain: "a", contract: capabilityOn("besu-a") },
            { domain: "b", contract: capabilityOn("besu-b") },
          ],
        }),
    ).toThrow(/on one ledger/);
    // Two contracts of one ledger, under two domains, are a source.
    expect(
      () =>
        new CapabilityReader({
          readerId: "M1",
          keyPair,
          contracts: [
            { domain: "ares-token", contract: first },
            { domain: "ares-token-2", contract: second },
          ],
        }),
    ).not.toThrow();
  });
});
