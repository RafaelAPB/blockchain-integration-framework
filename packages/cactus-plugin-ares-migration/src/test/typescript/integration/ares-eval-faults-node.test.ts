/*
 * The fault catalogue on a local EVM node (anvil): the forms of every fault
 * of eval-faults.ts on the scenario eval-node-scenario.ts deploys, run by
 * AresMigrationRun over what the node holds.
 *
 * Seven members with two at fault (Q_e = 5), and the token for the source:
 * two contracts of four holders. What is checked is what the unit tier
 * checks on the simulated ledgers (ares-eval-faults.test.ts): the outcome
 * the catalogue prescribes and its reason, the members the verifier names,
 * an escrow left uncommitted by an abort or holding the scope by a commit,
 * the invariants at every transition, and the time read against the wait
 * where a call never answers. The node adds what a run costs: every
 * transaction it sent to the escrow is a receipt in its operation log, also
 * through the escrow a silent member or a delaying writer fronts, which
 * hands the receipts on.
 *
 * Changed on 2026-12-05. Before, a call that never answered ended the run
 * on the budget of its round, and the time to abort was read against the
 * wait for each of the three silent faults. Now a silent call costs its
 * budget and no more: a reader is recorded absent and the run does without
 * its view when the coverage passes, and a round of the escrow ends once
 * its quorum is in, before the members at fault, the last of the committee,
 * are called. The three faults commit, and cost a wait for the view alone.
 *
 * The faults run in two groups. The faults that leave signed evidence and
 * the three that stay silent are what this tier is for. The member left out
 * of its round and the writer that leaves a transaction out, or answers for
 * it late, run here too, as a group of their own: nothing is pending for
 * them, so their outcome is settled on the simulated ledgers, but the ledger
 * of the node is the one the evaluation measures. The group stands and falls
 * alone.
 *
 * Two things are the node's own. The ledger sends a staging transaction
 * without waiting for its receipt, so the refusal of a transaction outside
 * the plan comes at the read that follows the staging: the run guards that
 * read as it guards the staging call, and the refusal ends the run in an
 * abort with evidence. And every transaction is a cost, the refused one too,
 * with the status of its receipt: its gas is spent. A transaction the writer
 * delayed lands after a run that gave it up; each attempt waits for the
 * fault to say it has landed (`landed`), as a report of a cell must before
 * it reads the costs and the state of the escrow.
 *
 * The suite needs anvil (Foundry) and the compiled contracts
 * (`yarn run build:contracts`); without either it is skipped.
 */

import { existsSync } from "fs";

import {
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  AresRunOutcome,
  BuiltEvalScenario,
  EvalScenarioVariables,
  ITargetLedger,
  checkInvariants,
  inMemoryOperationLog,
  judgeBlame,
  judgeVerifies,
} from "../../../main/typescript/index";
import { AresOperation } from "../../../main/typescript/operation-log";
import { JsonRpcEscrow } from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import {
  bytesToHex,
  normalizeAddress,
} from "../../../main/typescript/ledgers/evm/hex";
import {
  EvalNodeScenarioOptions,
  buildEvalNodeScenario,
  nodeAccount,
  nodeGasOf,
  nodeMemberSigner,
} from "../../../main/typescript/ledgers/eval-node-scenario";
import { NodeLedgerFacade } from "../../../main/typescript/ledgers/adapter-registry";
import { JsonRpcClient } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import {
  ESCROW_ARTIFACT_PATH,
  LOCAL_CHAIN_ID,
  LocalEvmNode,
  contractCreationCode,
  escrowCreationCode,
  findAnvil,
  fund,
  startLocalEvmNode,
} from "../utils/local-evm-node";
import {
  BuiltEvalFault,
  EVAL_FAULT_VARIANTS,
  EvalFault,
  EvalFaultObservation,
  EvalFaultOptions,
  agreementMembersUnder,
  buildEvalFault,
  evalFaultDeviationsOf,
  resolveEvalFault,
  withEvalFault,
} from "../utils/eval-faults";

const describeWithNode =
  findAnvil() !== null && existsSync(ESCROW_ARTIFACT_PATH)
    ? describe
    : describe.skip;

/** The names of the forms of the faults a condition selects, in the order of the catalogue. */
const refsOf = (holds: (fault: EvalFault) => boolean): readonly string[] =>
  EVAL_FAULT_VARIANTS.filter(({ fault }) => holds(fault)).map(
    ({ variant }) => variant.ref,
  );

/** The forms this tier is for, each held to what the catalogue prescribes: the faults that leave signed evidence, and the three that stay silent. */
const SIGNED_AND_SILENT: readonly string[] = refsOf(
  (fault) => fault.family === "evidence" || fault.omission === "silent",
);

/** The forms of the other group: the member left out of its round, and the writer that leaves a transaction out, or answers for it late. */
const WITHHELD_AND_WRITER: readonly string[] = refsOf(
  (fault) => fault.family === "omission" && fault.omission !== "silent",
);

/** The committee of the suite: seven members and a quorum of five, two of them at fault. */
const COMMITTEE_SIZE = 7;
const QUORUM = 5;
const FAULTY = 2;

/** The source of the suite: two tokens of four holders, eight entries for the plan. */
const CONTRACTS = 2;
const HOLDERS = 4;
const ENTRIES = CONTRACTS * HOLDERS;

/** The wait the faults it applies to are built with: short, as on the simulated ledgers. The calls it must leave room for take a few milliseconds each on the node. */
const SHORT_WAIT_MS = 200;

/** A wait a run on the node stays far within, where the delay must be shorter than the wait. */
const ROOMY_WAIT_MS = 10_000;

/** How long the writer delays the transaction when the run must commit under the delay. */
const SHORT_DELAY_MS = 150;

/** How long the writer delays the transaction when the wait must end the run first. */
const LONG_DELAY_MS = 1_500;

/** What a time read against a wait may fall short of it by: the run dates its round with the clock of the wall, and this suite reads the monotonic clock. */
const CLOCK_SLACK_MS = 25;

/** The most a run may take to abort once a call stopped answering: far past the short wait, far below the long delay. */
const MOST_TO_ABORT_MS = 1_200;

/** The variables of the scenario: the token on the node, the committee of the suite, no stretch knob. */
function variablesOf(): EvalScenarioVariables {
  return {
    direction: "besu-to-fabric",
    asset: "token",
    keys: 0,
    contracts: CONTRACTS,
    holdersPerContract: HOLDERS,
    committeeSize: COMMITTEE_SIZE,
    quorumSize: QUORUM,
    conflicts: 0,
    abortAt: undefined,
  };
}

/** Nanoseconds as fractional milliseconds. */
const msOf = (nanoseconds: bigint): number => Number(nanoseconds) / 1_000_000;

/** What an attempted run hands to the checks. */
interface Attempt {
  readonly scenario: BuiltEvalScenario;
  readonly built: BuiltEvalFault;
  /** The outcome of the run; null when the run ended in an error instead. */
  readonly outcome: AresRunOutcome | null;
  /** The error the run ended with; null when it ended in an outcome. */
  readonly escaped: unknown;
  readonly events: readonly AresRunEvent[];
  readonly operations: readonly AresOperation[];
  /** Milliseconds of the monotonic clock from before the run to after it. */
  readonly elapsedMs: number;
  /** Milliseconds from before the run to its `aborted` event; null when it did not abort. */
  readonly abortedAfterMs: number | null;
  /** What the ledger had recorded as costs when the run ended, each transaction by its entry point and the status of its receipt. */
  readonly costsAtTheEnd: readonly string[];
}

/** The ids of the members of the committee: M1, ..., M7. */
const MEMBER_IDS: readonly string[] = Array.from(
  { length: COMMITTEE_SIZE },
  (_, index) => `M${index + 1}`,
);

/** An attempted run that ended in an outcome. */
interface Played extends Attempt {
  readonly outcome: AresRunOutcome;
}

describeWithNode("the fault catalogue on a local EVM node", () => {
  let node: LocalEvmNode;

  beforeAll(async () => {
    node = await startLocalEvmNode(LOCAL_CHAIN_ID);
    const rpc = new JsonRpcClient({ url: node.url });
    for (const signer of [
      nodeAccount("issuer"),
      nodeAccount("writer"),
      ...MEMBER_IDS.map(nodeMemberSigner),
    ]) {
      // A local node of the test funds the accounts of the scenario; no key of a real network is involved.
      await fund(rpc, signer.address, 1_000n);
    }
  }, 60_000);

  afterAll(async () => {
    await node.stop();
  });

  /** The node as the builder of the scenario takes it: the compiled contracts of Foundry. */
  function nodeOptions(): EvalNodeScenarioOptions {
    return {
      url: node.url,
      chainId: LOCAL_CHAIN_ID,
      escrowCreationCode: escrowCreationCode(),
      tokenCreationCode: contractCreationCode("AresMigrationToken"),
      kvStoreCreationCode: contractCreationCode("AresKVStore"),
    };
  }

  /**
   * Deploys the scenario on the node, builds a fault on it with the two last
   * members at fault, and runs the protocol with the fault merged into the
   * options of the run: the invariants checked at every transition, every
   * operation kept, and an error that escapes the run kept too.
   *
   * The scenario of a fault on the configuration is deployed for the members
   * of the record the run will have, the committee without the members at
   * fault: its escrow takes them alone for approvers.
   */
  async function attemptOf(
    ref: string,
    options: Omit<EvalFaultOptions, "faultyCount">,
  ): Promise<Attempt> {
    const agreementMembers = agreementMembersUnder(COMMITTEE_SIZE, {
      id: ref,
      faultyMembers: FAULTY,
    });
    const scenario = await buildEvalNodeScenario(
      variablesOf(),
      agreementMembers === undefined
        ? nodeOptions()
        : { ...nodeOptions(), agreementMembers },
    );
    const built = await buildEvalFault(ref, scenario, {
      faultyCount: FAULTY,
      ...options,
    });
    const events: AresRunEvent[] = [];
    const stamps: bigint[] = [];
    const { log, operations } = inMemoryOperationLog(`fault/${ref}`);
    const startedNs = process.hrtime.bigint();
    const base: AresRunOptions = {
      config: scenario.config,
      members: scenario.members,
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: scenario.target.target,
      invariantObserver: (state) => checkInvariants(state),
      operationLog: log,
      observer: (event) => {
        stamps.push(process.hrtime.bigint());
        events.push(event);
      },
    };
    let outcome: AresRunOutcome | null = null;
    let escaped: unknown = null;
    try {
      outcome = await new AresMigrationRun(
        withEvalFault(base, built),
      ).execute();
    } catch (error) {
      escaped = error;
    }
    const finishedNs = process.hrtime.bigint();
    const lastStamp = stamps[stamps.length - 1];
    const costsAtTheEnd = costLabelsOf(scenario);
    // Nothing of the fault stays pending once the test goes on: a transaction the run gave up lands here, while the node is still up.
    await built.landed;
    return {
      scenario,
      built,
      outcome,
      escaped,
      events,
      operations,
      elapsedMs: msOf(finishedNs - startedNs),
      abortedAfterMs:
        events.at(-1)?.type === "aborted" && lastStamp !== undefined
          ? msOf(lastStamp - startedNs)
          : null,
      costsAtTheEnd,
    };
  }

  /** The attempted run as one that ended in an outcome; a run that ended in an error fails the test, with the error. */
  function endedOf(attempt: Attempt): Played {
    expect(attempt.escaped).toBeNull();
    if (attempt.outcome === null) {
      throw new Error("the run ended neither in an outcome nor in an error");
    }
    return { ...attempt, outcome: attempt.outcome };
  }

  /** The ledger of the escrow on the node: the one that keeps what the transactions cost. */
  function ledgerOf(
    scenario: BuiltEvalScenario,
  ): NonNullable<NodeLedgerFacade["node"]> {
    const facade = scenario.target.facade;
    if (facade.kind !== "node" || facade.node === undefined) {
      throw new Error("the target of the scenario holds no escrow on a node");
    }
    return facade.node;
  }

  /** The cost of the escrow so far, each transaction by its entry point and the status of its receipt, in the order of the transactions. */
  const costLabelsOf = (scenario: BuiltEvalScenario): readonly string[] =>
    ledgerOf(scenario)
      .entryPointCosts()
      .map((cost) => `${cost.entryPoint}:${cost.receipt.status}`);

  /** What the run showed, read as the catalogue reads it: the verifier over the evidence, and the escrow. */
  async function observedOf(played: Played): Promise<EvalFaultObservation> {
    const { outcome, scenario } = played;
    const escrow = scenario.target.target;
    return {
      outcome,
      blamed: judgeBlame(outcome.evidence, scenario.pubKeyring),
      verified: judgeVerifies(outcome.evidence, scenario.pubKeyring),
      events: played.events,
      operations: played.operations,
      finalState: await escrow.finalState(),
      activationCount: await escrow.activationCount(),
      committed: await escrow.isCommitted(),
      stagedCount: await escrow.stagedCount(),
    };
  }

  /** The entry point named, as many times as there are members. */
  const perMember = (entryPoint: string, members: number): readonly string[] =>
    Array.from({ length: members }, () => entryPoint);

  /** What a run must show on the node, beyond what the simulated ledgers check: its transactions are the receipts of its log, and it cost the escrow what its fault says. */
  function expectTheCostOnTheNode(played: Played): void {
    const costs = ledgerOf(played.scenario).entryPointCosts();
    const receipts = played.operations.filter(
      (operation) => operation.kind === "escrow-receipt",
    );
    // Every transaction the run sent is a receipt its log holds, with the same hash and the same gas: also through the escrow a silent member or a delaying writer fronts, and also the transaction that landed after the run.
    expect(
      costs.map((cost) => [
        cost.entryPoint,
        cost.receipt.transactionHash,
        Number(cost.receipt.gasUsed),
      ]),
    ).toEqual(
      receipts.map((receipt) => [
        receipt.entryPoint,
        receipt.transactionHash,
        receipt.gasUsed,
      ]),
    );
    for (const cost of costs) {
      // A transaction to the escrow does more than pay for its own base cost, a refused one too.
      expect(Number(cost.receipt.gasUsed)).toBeGreaterThan(21_000);
    }
    // Every transaction was mined but the one the writer staged outside the plan, which the escrow refused: its gas is spent, and it is a cost all the same, the last of that run.
    const refused = costs.filter((cost) => cost.receipt.status !== "success");
    expect(
      refused.map((cost) => [cost.entryPoint, cost.receipt.status]),
    ).toEqual(
      played.built.fault.id === "off-plan-staging"
        ? [["stage", "reverted"]]
        : [],
    );
    if (played.built.fault.id === "off-plan-staging") {
      expect(costs.at(-1)).toBe(refused[0]);
    }
    // Nothing reaches the escrow after the run, but the transaction a run gave up at its budget: it lands late, and it is paid for.
    expect(
      costs.map((cost) => `${cost.entryPoint}:${cost.receipt.status}`),
    ).toEqual(
      played.outcome.status === "aborted" &&
        played.built.fault.id === "delayed-transaction"
        ? [...played.costsAtTheEnd, "stage:success"]
        : played.costsAtTheEnd,
    );
    // What the fault cost the escrow, in the entry points the transactions called: a commit is the last transaction of a run that committed, and none of a run that aborted.
    const entryPoints = costs.map((cost) => cost.entryPoint);
    if (played.outcome.status === "committed") {
      expect(entryPoints.at(-1)).toBe("commit");
    } else {
      expect(entryPoints).not.toContain("commit");
    }
    // Changed on 2026-12-05. Before, a run under a silent view ended while
    // the views were extracted and nothing reached the escrow, a run under a
    // silent prepare stopped at the five prepares of the correct members,
    // and a run under a silent approve had everyone prepare before the round
    // ended on its budget. Now each of the three commits: the quorum
    // prepared, the plan was staged whole, the quorum approved, and the
    // commit is the last transaction. For a silent prepare or approve the
    // members at fault are after the quorum of their round and sent nothing;
    // for a silent view the reader was given up at its budget.
    const stagedAndCommitted = [
      ...perMember("prepare", QUORUM),
      ...perMember("stage", ENTRIES),
      ...perMember("approve", QUORUM),
      "commit",
    ];
    switch (played.built.fault.id) {
      case "silent-view":
      case "silent-prepare":
      case "silent-approve":
        expect(entryPoints).toEqual(stagedAndCommitted);
        break;
      case "foreign-digest":
        if (played.built.variant.injectionPoint === "d-star") {
          // An endorsement of another plan digest lets its signer neither prepare nor approve.
          expect(entryPoints).toEqual([
            ...perMember("prepare", QUORUM),
            ...perMember("stage", ENTRIES),
            ...perMember("approve", QUORUM),
            "commit",
          ]);
        }
        break;
      case "off-plan-staging":
        // Changed on 2026-12-05: before, everyone prepared; now the prepare
        // round ends at its quorum, before the members at fault. Three
        // transactions were sent before the read: two of the plan, the third
        // outside it, refused.
        expect(entryPoints).toEqual([
          ...perMember("prepare", QUORUM),
          "stage",
          "stage",
          "stage",
        ]);
        break;
      case "delayed-transaction":
        if (played.outcome.status === "aborted") {
          // Changed on 2026-12-05: before, everyone prepared; now the quorum
          // does. Two transactions were staged when the run gave the delayed
          // one up; that one landed after the run, and was paid for.
          expect(entryPoints).toEqual([
            ...perMember("prepare", QUORUM),
            "stage",
            "stage",
            "stage",
          ]);
        }
        break;
      default:
        break;
    }
  }

  /** Runs a fault and holds the run to what the catalogue prescribes for every fault, and to what it cost the escrow on the node. */
  async function expectPrescribedOnNode(
    ref: string,
    options: Omit<EvalFaultOptions, "faultyCount">,
  ): Promise<Played> {
    const played = endedOf(await attemptOf(ref, options));
    expect(
      evalFaultDeviationsOf(played.built, await observedOf(played)),
    ).toEqual([]);
    expectTheCostOnTheNode(played);
    return played;
  }

  /** What each form must show on the node: the waits read where they apply. */
  async function expectTheFormOnNode(ref: string): Promise<void> {
    const { variant } = resolveEvalFault(ref);
    if (variant.prescribed === "by-the-wait") {
      // Under the wait the run commits, and took at least the delay.
      const under = await expectPrescribedOnNode(ref, {
        waitMs: ROOMY_WAIT_MS,
        delayMs: SHORT_DELAY_MS,
      });
      expect(under.elapsedMs).toBeGreaterThanOrEqual(
        SHORT_DELAY_MS - CLOCK_SLACK_MS,
      );
      // Past the wait the run aborts at the wait, long before the transaction is sent.
      const past = await expectPrescribedOnNode(ref, {
        waitMs: SHORT_WAIT_MS,
        delayMs: LONG_DELAY_MS,
      });
      expect(past.abortedAfterMs).toBeGreaterThanOrEqual(
        SHORT_WAIT_MS - CLOCK_SLACK_MS,
      );
      expect(past.abortedAfterMs).toBeLessThan(MOST_TO_ABORT_MS);
      return;
    }
    const played = await expectPrescribedOnNode(
      ref,
      variant.waitApplies ? { waitMs: SHORT_WAIT_MS } : {},
    );
    if (variant.waitApplies && variant.prescribed !== "without-the-member") {
      // A call that never answers ends the run about one wait after its round began.
      expect(played.abortedAfterMs).toBeGreaterThanOrEqual(
        SHORT_WAIT_MS - CLOCK_SLACK_MS,
      );
      expect(played.abortedAfterMs).toBeLessThan(MOST_TO_ABORT_MS);
    }
    // Changed on 2026-12-05: before, the three silent faults ended the run
    // about one wait after the round of the silent call began. Now a silent
    // view is the one whose call the wait is read against: the reader is
    // given up at its budget, and the run commits without its view, so it
    // took at least the wait and did not abort. A silent prepare or approve
    // is never called on the committee of the suite: the round of the member
    // at fault, the last of the committee, ends at its quorum before it.
    if (ref === "silent-view") {
      expect(played.outcome.status).toBe("committed");
      expect(played.abortedAfterMs).toBeNull();
      expect(played.elapsedMs).toBeGreaterThanOrEqual(
        SHORT_WAIT_MS - CLOCK_SLACK_MS,
      );
    }
    if (ref === "silent-prepare" || ref === "silent-approve") {
      expect(played.outcome.status).toBe("committed");
      expect(played.abortedAfterMs).toBeNull();
      expect(
        played.events.filter((event) => event.type === "member-absent"),
      ).toEqual([]);
    }
  }

  test.each(SIGNED_AND_SILENT)(
    "%s on seven members with two at fault",
    async (ref) => {
      await expectTheFormOnNode(ref);
    },
    30_000,
  );

  test.each(WITHHELD_AND_WRITER)(
    "%s, nothing pending, on seven members with two at fault",
    async (ref) => {
      await expectTheFormOnNode(ref);
    },
    30_000,
  );

  test("off-plan-staging: the refusal comes at the read after the staging, ends the run in the abort of a refused staging, and leaves the escrow prepared and never committed", async () => {
    const played = await expectPrescribedOnNode("off-plan-staging", {});
    // The ledger sent the staging transaction without waiting for its receipt: the run read the refusal at the read that follows the staging, which it guards as the staging call.
    expect(played.built.detection.firstIn(played.operations)).toMatchObject({
      kind: "escrow-call",
      method: "isStaged",
      outcome: "refused",
      refusal: "proof-invalid",
    });
    expect(played.events.at(-1)).toMatchObject({
      type: "aborted",
      reason: "staging-refused:proof-invalid",
      members: ["M1"],
    });
    expect(
      played.outcome.status === "aborted" ? played.outcome.detail : "",
    ).toContain("the escrow refused one of them");
    // The escrow was prepared by the quorum, holds the two transactions of the plan that were staged, and never committed.
    const escrow = played.scenario.target.target;
    expect(await escrow.isPrepared()).toBe(true);
    expect(await escrow.stagedCount()).toBe(2);
    expect(await escrow.isStaged(played.built.stagedLeaf as number)).toBe(
      false,
    );
    expect(await escrow.isCommitted()).toBe(false);
    expect(await escrow.activationCount()).toBe(0);
  }, 30_000);

  test("a transaction the escrow refused is a cost, with the status of its receipt and the gas it used", async () => {
    const played = await expectPrescribedOnNode("off-plan-staging", {});
    const costs = ledgerOf(played.scenario).entryPointCosts();
    const refused = costs.filter((cost) => cost.receipt.status === "reverted");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.entryPoint).toBe("stage");
    expect(Number(refused[0]?.receipt.gasUsed)).toBeGreaterThan(21_000);
    // It is the receipt the run logged as reverted, hash for hash and gas for gas.
    const logged = played.operations.filter(
      (operation) =>
        operation.kind === "escrow-receipt" && operation.status === "reverted",
    );
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      entryPoint: "stage",
      transactionHash: refused[0]?.receipt.transactionHash,
      gasUsed: Number(refused[0]?.receipt.gasUsed),
    });
    // The figure of a report is read off the costs, and counts it: the gas of the run is the gas of every transaction, the refused one included.
    const spent = played.operations.flatMap((operation) =>
      operation.kind === "escrow-receipt" && operation.gasUsed !== undefined
        ? [operation.gasUsed]
        : [],
    );
    expect(spent).toHaveLength(costs.length);
    const gas = nodeGasOf(costs);
    expect(gas.txCount).toBe(costs.length);
    expect(gas.gasTotal).toBe(spent.reduce((sum, gasUsed) => sum + gasUsed, 0));
  }, 30_000);

  test("the transaction the writer delayed lands after the run gave it up, and is paid for: its cost is read once the fault says it has landed", async () => {
    const past = await expectPrescribedOnNode("delayed-transaction", {
      waitMs: SHORT_WAIT_MS,
      delayMs: LONG_DELAY_MS,
    });
    expect(past.outcome.status).toBe("aborted");
    // When the run ended, the ledger held the transactions of the run alone: the quorum prepared (Changed on 2026-12-05: before, everyone prepared), and two transactions were staged.
    expect(past.costsAtTheEnd).toEqual([
      ...perMember("prepare:success", QUORUM),
      "stage:success",
      "stage:success",
    ]);
    // The delayed transaction landed since, and is the last cost: the escrow holds it, and never committed.
    const costs = ledgerOf(past.scenario).entryPointCosts();
    expect(costs).toHaveLength(past.costsAtTheEnd.length + 1);
    expect(costs.at(-1)).toMatchObject({
      entryPoint: "stage",
      receipt: { status: "success" },
    });
    const escrow = past.scenario.target.target;
    expect(await escrow.isStaged(past.built.stagedLeaf as number)).toBe(true);
    expect(await escrow.stagedCount()).toBe(3);
    expect(await escrow.isCommitted()).toBe(false);
  }, 30_000);

  test("a member excluded at the agreement round is no approver of the escrow deployed for the record: the contract refuses its prepare and its approve, and the run commits on that escrow with the members of the record alone", async () => {
    const fault = { id: "foreign-digest", faultyMembers: FAULTY };
    const agreementMembers = agreementMembersUnder(COMMITTEE_SIZE, fault);
    if (agreementMembers === undefined) {
      throw new Error("the fault on the configuration leaves members out");
    }
    const excluded = MEMBER_IDS.filter(
      (memberId) => !agreementMembers.includes(memberId),
    );
    expect(excluded).toEqual(["M6", "M7"]);
    const scenario = await buildEvalNodeScenario(variablesOf(), {
      ...nodeOptions(),
      agreementMembers,
    });
    // The builder of the fault accepts a scenario deployed for the record.
    await buildEvalFault(fault.id, scenario, { faultyCount: FAULTY });
    // The contract took the members of the record alone for approvers.
    const chain = new JsonRpcEscrow({ url: node.url, chainId: LOCAL_CHAIN_ID });
    const address = ledgerOf(scenario).escrowAddress();
    expect((await chain.committee(address)).map(normalizeAddress)).toEqual(
      agreementMembers.map((memberId) =>
        normalizeAddress(nodeMemberSigner(memberId).address),
      ),
    );
    const target = scenario.target.target;
    const cStar = new Uint8Array(32).fill(0xcd);
    const dStar = new Uint8Array(32).fill(0xef);
    // The transactions of an excluded member are sent to the contract
    // directly, signed with the key of the member: the ledger of the port
    // would name no key of its own for them.
    // While nothing is prepared, the prepare of an excluded member is
    // refused by the contract: its transaction reverts.
    for (const memberId of excluded) {
      await expect(
        chain.prepare(nodeMemberSigner(memberId), address, cStar, dStar, 2, 1),
      ).rejects.toMatchObject({ violation: "not-a-member" });
    }
    expect(await target.isPrepared()).toBe(false);
    // The members of the record prepare the escrow, each with a
    // transaction the contract accepts.
    for (const memberId of agreementMembers) {
      await target.prepare(
        memberId,
        bytesToHex(cStar),
        bytesToHex(dStar),
        2,
        1,
      );
    }
    expect(await target.isPrepared()).toBe(true);
    // Once the escrow is prepared, the approve of an excluded member is
    // refused the same way, and the approve of a member of the record counts.
    for (const memberId of excluded) {
      await expect(
        chain.approve(nodeMemberSigner(memberId), address, cStar, dStar),
      ).rejects.toMatchObject({ violation: "not-a-member" });
    }
    await target.approve("M1", bytesToHex(cStar), bytesToHex(dStar));
    expect(await target.approvals()).toEqual(["M1"]);
    // The run over an escrow deployed for the record, with the two last
    // members excluded at the agreement round: it commits with the members
    // of the record alone, the verifier names nobody, and the transactions
    // are those of the record.
    const played = endedOf(await attemptOf(fault.id, {}));
    expect(played.scenario.agreementMembers).toEqual(agreementMembers);
    expect(played.outcome.status).toBe("committed");
    expect(
      evalFaultDeviationsOf(played.built, await observedOf(played)),
    ).toEqual([]);
    expectTheCostOnTheNode(played);
    const receipts = played.operations.filter(
      (operation) => operation.kind === "escrow-receipt",
    );
    expect(receipts.length).toBeGreaterThan(0);
    expect(
      played.events
        .filter((event) => event.type === "member-prepared")
        .map((event) =>
          event.type === "member-prepared" ? event.memberId : "",
        ),
    ).toEqual(agreementMembers);
  }, 60_000);

  test("an approval the run gave up is sent after the commit: the contract refuses it, and the log holds the late answer as refused", async () => {
    const scenario = await buildEvalNodeScenario(variablesOf(), nodeOptions());
    const escrow = scenario.target.target;
    // The approval of M3 is held until the test lets it go.
    let letGo: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const slowToApprove = new Proxy(escrow, {
      get(ledger, property) {
        const value = Reflect.get(ledger, property);
        if (property !== "approve") {
          return typeof value === "function" ? value.bind(ledger) : value;
        }
        return async (
          memberId: string,
          cStar: string,
          dStar: string,
        ): Promise<void> => {
          if (memberId === "M3") {
            await held;
          }
          await escrow.approve(memberId, cStar, dStar);
        };
      },
    }) as ITargetLedger;
    const events: AresRunEvent[] = [];
    const { log, operations } = inMemoryOperationLog("late-approval");
    const outcome = await new AresMigrationRun({
      config: scenario.config,
      members: scenario.members,
      pubKeyring: scenario.pubKeyring,
      sourceAnchor: scenario.source.anchor,
      targetLedger: slowToApprove,
      invariantObserver: (state) => checkInvariants(state),
      operationLog: log,
      // The call of the approval is given up after the short wait; the
      // round has room for the approvals that follow.
      budgets: { portCallMs: SHORT_WAIT_MS, roundMs: ROOMY_WAIT_MS },
      observer: (event) => {
        events.push(event);
      },
    }).execute();
    expect(outcome.status).toBe("committed");
    // M3 is recorded absent at the line of its call; the round went on to
    // the next member and the quorum approved without it.
    expect(events.filter((event) => event.type === "member-absent")).toEqual([
      {
        type: "member-absent",
        round: "approval",
        memberId: "M3",
        budgetMs: SHORT_WAIT_MS,
      },
    ]);
    expect(await escrow.approvals()).toEqual(["M1", "M2", "M4", "M5", "M6"]);
    expect(judgeBlame(outcome.evidence, scenario.pubKeyring).size).toBe(0);
    expect(judgeVerifies(outcome.evidence, scenario.pubKeyring)).toBe(true);

    // Released after the commit, the approval is sent: the contract refuses
    // it, and the run logs the late answer as refused, naming the refusal.
    letGo();
    const deadline = Date.now() + 10_000;
    let late: AresOperation | undefined;
    while (late === undefined && Date.now() < deadline) {
      late = operations.find((operation) => operation.kind === "late-answer");
      if (late === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    expect(late).toMatchObject({
      kind: "late-answer",
      method: "approve",
      member: "M3",
      outcome: "refused",
      refusal: "staging-after-commit",
    });
    expect(
      operations.filter((operation) => operation.kind === "late-answer"),
    ).toHaveLength(1);
    // The approval changed nothing: the escrow holds the quorum it committed on.
    expect(await escrow.approvals()).toEqual(["M1", "M2", "M4", "M5", "M6"]);
    expect(await escrow.activationCount()).toBe(1);
  }, 60_000);
});
