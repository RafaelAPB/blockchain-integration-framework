/*
 * The fault catalogue on the simulated ledgers: every form of every fault of
 * eval-faults.ts on three committees, held to what the catalogue prescribes.
 *
 * The committees are four members with one at fault (Q_e = 3), and seven
 * with one and with two at fault (Q_e = 5): at most the number each
 * tolerates. Every form runs from the oracle taken from Besu to Fabric on
 * each of the three, and again on seven members with two at fault from the
 * oracle taken the other way and from the token: a fault is built over the
 * view a reader hands back, whichever ledger reads it.
 *
 * Every run must show what the catalogue states: the outcome and its
 * reason, the members the abort names, an escrow left uncommitted by an
 * abort or holding the scope by a commit, the verifier naming exactly the
 * members that deviated with a signature and nobody else, the invariants at
 * every transition, and the mark of the detection in what the run logged.
 * Each fault is then read in the evidence itself: which views were rejected
 * and why, who took part in which round, what the escrow was asked and what
 * it holds.
 *
 * The waits: the three silent faults and the delay are built with a short
 * wait, and the time to abort is read against it. The wait bounds a call
 * and a round, and leaves the staging of the plan the default budget of a
 * run: a staging call the writer delays expires at the wait, and an honest
 * staging that outlasts the wait, call by call, is not cut. A member left
 * out of a round is shown to cost no wait: under a wait as short the faults
 * it does not apply to end as they do under the default one, and no call
 * of theirs outlives its budget.
 *
 * The transaction the writer delays lands on the escrow after a run that
 * gave it up. The fault tells when it has landed, as a promise to await
 * once the run is over: the costs and the state of the escrow are read
 * after it.
 *
 * The trace of a member whose view was rejected holds no abort act: the
 * member did not abort, it went on. Its rejection stays in the evidence and
 * in the events, and the verifier, which reads none of the trace, gives
 * over it the verdict and the blame it gave while the trace held the act.
 */

import {
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  AresRunOutcome,
  DEFAULT_RUN_BUDGETS,
  EscrowDisciplineError,
  EscrowReceipt,
  ITargetLedger,
  MemberPhase,
  QuorumRoundPolicy,
  RunBudgets,
  TOKEN_ISSUER,
  TOKEN_NAMESPACE,
  checkInvariants,
  inMemoryOperationLog,
  judgeBlame,
  judgeReport,
  judgeVerifiesBundle,
  protocolRecordDigest,
  runEventFields,
  sourceCommitmentView,
  verifyDigestHex,
} from "../../../main/typescript/index";
import {
  BuiltEvalScenario,
  EvalAsset,
  EvalDirection,
  EvalScenarioVariables,
  agreementMembersOf,
  buildEvalScenario,
} from "./scenarios/eval-scenario";
import { AresOperation } from "../../../main/typescript/evidence/operation-log";
import {
  BuiltEvalFault,
  DEFAULT_FAULT_WAIT_MS,
  EVAL_FAULTS,
  EVAL_FAULT_REFS,
  EVAL_FAULT_VARIANTS,
  EvalFaultError,
  EvalFaultId,
  EvalFaultObservation,
  EvalFaultOptions,
  agreementMembersUnder,
  buildEvalFault,
  detectionOf,
  evalFaultAbortIsAsPrescribed,
  evalFaultBlameGap,
  evalFaultDeviationsOf,
  resolveEvalFault,
  waitsOf,
  withEvalFault,
} from "./utils/eval-faults";

/** A committee the faults run on, with its quorum and the members at fault: at most the number it tolerates. */
interface Committee {
  readonly label: string;
  readonly n: number;
  readonly quorum: number;
  readonly faulty: number;
}

const COMMITTEES: readonly Committee[] = [
  { label: "four members, one at fault", n: 4, quorum: 3, faulty: 1 },
  { label: "seven members, one at fault", n: 7, quorum: 5, faulty: 1 },
  { label: "seven members, two at fault", n: 7, quorum: 5, faulty: 2 },
];

/** The committee of seven with two members at fault: the one every source runs on. */
const SEVEN_WITH_TWO = COMMITTEES[2] as Committee;

/** A source of the simulation, and what it holds. */
interface Source {
  readonly label: string;
  readonly direction: EvalDirection;
  readonly asset: EvalAsset;
}

const SOURCES: readonly Source[] = [
  {
    label: "the oracle from Besu to Fabric",
    direction: "besu-to-fabric",
    asset: "oracle",
  },
  {
    label: "the oracle from Fabric to Besu",
    direction: "fabric-to-besu",
    asset: "oracle",
  },
  {
    label: "the token from Besu to Fabric",
    direction: "besu-to-fabric",
    asset: "token",
  },
];

/** The variables of a scenario: four records of the oracle or four balances of the token, in one contract, with no stretch knob. */
function variablesOf(
  source: Source,
  committee: Committee,
): EvalScenarioVariables {
  return {
    direction: source.direction,
    asset: source.asset,
    keys: source.asset === "oracle" ? 4 : 0,
    contracts: 1,
    ...(source.asset === "token" ? { holdersPerContract: 4 } : {}),
    committeeSize: committee.n,
    quorumSize: committee.quorum,
    conflicts: 0,
    abortAt: undefined,
  };
}

/** The wait the faults it applies to are built with: short, so that the suite stays fast. */
const SHORT_WAIT_MS = 200;

/** A longer wait, to read the time to abort against another wait than the short one. */
const LONGER_WAIT_MS = 700;

/** A wait far below the default budget of a run, under which the faults it does not apply to end as they do under the default one. */
const TIGHT_WAIT_MS = 1_000;

/** A wait a run under load stays well within, where the delay must be shorter than the wait. */
const ROOMY_WAIT_MS = 20_000;

/** How long the writer delays the transaction when the run must commit under the delay. */
const SHORT_DELAY_MS = 150;

/** How long the writer delays the transaction when the wait must end the run first: past the wait by far, short enough for the suite to wait the transaction out. */
const LONG_DELAY_MS = 1_500;

/** How long the writer delays the transaction in the tests of the landing: past the wait, and past the checks that follow the run. */
const LATE_DELAY_MS = 600;

/** How long a ledger with no fault takes to answer a staging call in the test of an honest staging that outlasts the wait. */
const STAGING_CALL_MS = 100;

/** How long a promise that should stay pending is given to settle in, for the test to find that it did not. */
const RACE_MS = 100;

/**
 * What a time read against a wait may fall short of it by: the run dates
 * its round with the clock of the wall and ends it with a timer, and this
 * suite reads the monotonic clock.
 */
const CLOCK_SLACK_MS = 25;

/** The most a run may take to abort once a call stopped answering: far past the short and the longer wait. */
const MOST_TO_ABORT_MS = 4_000;

/** A promise that settles once `ms` have passed. */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** What a run handed to the checks. */
interface Run {
  readonly scenario: BuiltEvalScenario;
  readonly outcome: AresRunOutcome;
  readonly events: readonly AresRunEvent[];
  readonly operations: readonly AresOperation[];
  /** Milliseconds of the monotonic clock from before the run to after it. */
  readonly elapsedMs: number;
  /** Milliseconds from before the run to its `aborted` event; null when it committed. */
  readonly abortedAfterMs: number | null;
  /** The escrow of the scenario, as the run left it. */
  readonly escrow: ITargetLedger;
}

/** A run with the fault that was built for it. */
interface Played extends Run {
  readonly built: BuiltEvalFault;
}

/** Nanoseconds as fractional milliseconds. */
const msOf = (nanoseconds: bigint): number => Number(nanoseconds) / 1_000_000;

/**
 * Runs the protocol over a scenario, with a fault merged into the options
 * of the run or with none, under the budgets of a run when they are given:
 * the invariants are checked at every transition and every operation is
 * kept.
 */
async function runWith(
  scenario: BuiltEvalScenario,
  fault: BuiltEvalFault | null,
  name: string,
  budgets?: Readonly<RunBudgets>,
): Promise<Run> {
  const events: AresRunEvent[] = [];
  const stamps: bigint[] = [];
  const { log, operations } = inMemoryOperationLog(name);
  const startedNs = process.hrtime.bigint();
  const base: AresRunOptions = {
    config:
      budgets === undefined ? scenario.config : { ...scenario.config, budgets },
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
  const outcome = await new AresMigrationRun(
    fault === null ? base : withEvalFault(base, fault),
  ).execute();
  const finishedNs = process.hrtime.bigint();
  const lastStamp = stamps[stamps.length - 1];
  return {
    scenario,
    outcome,
    events,
    operations,
    elapsedMs: msOf(finishedNs - startedNs),
    abortedAfterMs:
      events.at(-1)?.type === "aborted" && lastStamp !== undefined
        ? msOf(lastStamp - startedNs)
        : null,
    escrow: scenario.target.target,
  };
}

/** Builds a scenario and a fault on it, and runs the protocol with the fault merged into the options of the run. */
async function play(
  ref: string,
  variables: EvalScenarioVariables,
  options: EvalFaultOptions,
): Promise<Played> {
  // The escrow of the scenario is deployed for the agreement record the
  // fault leaves: without the members at fault under a fault on the
  // configuration.
  const agreementMembers = agreementMembersUnder(variables.committeeSize, {
    id: ref,
    faultyMembers: options.faultyCount,
  });
  const scenario = await buildEvalScenario(
    variables,
    agreementMembers === undefined ? {} : { agreementMembers },
  );
  const built = await buildEvalFault(ref, scenario, options);
  return { built, ...(await runWith(scenario, built, `fault/${ref}`)) };
}

/** Builds a scenario and runs the protocol over it with no fault. */
async function playHonest(variables: EvalScenarioVariables): Promise<Run> {
  const scenario = await buildEvalScenario(variables);
  return runWith(scenario, null, "honest");
}

/**
 * The escrow of the scenario behind a ledger that answers a staging call
 * only once `delayMs` have passed: slow at every call, and at fault in
 * nothing.
 */
function behindSlowStaging(
  escrow: ITargetLedger,
  delayMs: number,
): ITargetLedger {
  return new Proxy(escrow, {
    get(target, property, receiver) {
      if (property !== "stage" && property !== "stageBatch") {
        return Reflect.get(target, property, receiver);
      }
      return async (...args: unknown[]): Promise<unknown> => {
        await sleep(delayMs);
        return Reflect.apply(
          Reflect.get(target, property, target),
          target,
          args,
        );
      };
    },
  });
}

/** What the run showed, read as the catalogue reads it: the verifier over the evidence, and the escrow. */
async function observedOf(run: Run): Promise<EvalFaultObservation> {
  const { outcome, scenario, escrow } = run;
  const context = {
    sourceCommitment: await sourceCommitmentView(
      scenario.source.anchor,
      scenario.config.cutoffHeight,
    ),
  };
  return {
    outcome,
    blamed: judgeBlame(
      outcome.evidence,
      scenario.pubKeyring,
      undefined,
      context,
    ),
    verified: judgeVerifiesBundle(
      outcome.evidence,
      scenario.pubKeyring,
      undefined,
      context,
    ),
    events: run.events,
    operations: run.operations,
    finalState: await escrow.finalState(),
    activationCount: await escrow.activationCount(),
    committed: await escrow.isCommitted(),
    stagedCount: await escrow.stagedCount(),
  };
}

/** A list with its members sorted, to compare one that was built in another order. */
const sorted = <T>(items: readonly T[]): T[] => [...items].sort();

/** The members of the committee that are not at fault, in its order. */
const correctOf = (played: Played): readonly string[] =>
  played.scenario.config.committee.filter(
    (memberId) => !played.built.deviators.includes(memberId),
  );

/** The names of the members the escrow was called for, by entry point. */
function escrowCallsOf(played: Played, method: string): readonly string[] {
  return played.operations.flatMap((operation) =>
    operation.kind === "escrow-call" &&
    operation.method === method &&
    operation.member !== null
      ? [operation.member]
      : [],
  );
}

/** The members the evidence records as absent when `round` ended; an error when the round was not reached. */
function absentOf(played: Played, round: string): readonly string[] {
  return attendanceOf(played, round).absent;
}

/** The members the evidence records as still pending when `round` ended; an error when the round was not reached. */
function pendingOf(played: Played, round: string): readonly string[] {
  return attendanceOf(played, round).pending;
}

function attendanceOf(played: Played, round: string) {
  const record = played.outcome.evidence.attendance?.find(
    (entry) => entry.round === round,
  );
  if (record === undefined) {
    throw new Error(`the evidence records no ${round} round`);
  }
  return record;
}

/** The calls of the run that outlived their budget. */
function expiredCallsOf(run: Run): readonly AresOperation[] {
  return run.operations.filter(
    (operation) =>
      (operation.kind === "escrow-call" ||
        operation.kind === "reader-call" ||
        operation.kind === "anchor-call") &&
      operation.outcome === "expired",
  );
}

/**
 * The staging calls the escrow answered. At packed, where every call stages
 * one transaction, it is what the run staged: the escrow holds as many
 * leaves as it answered calls, and a refused, an omitted or a delayed
 * transaction is none of them.
 */
function answeredStagingCallsOf(played: Played): number {
  return played.operations.filter(
    (operation) =>
      operation.kind === "escrow-call" &&
      operation.method === "stage" &&
      operation.outcome === "answered",
  ).length;
}

/** The views of the evidence by reader: those accepted, and those rejected, with the reason of each. */
function viewsOf(played: Played): {
  readonly accepted: readonly string[];
  readonly rejected: readonly string[];
  readonly reasons: readonly string[];
} {
  const { acceptedViews, rejectedViews } = played.outcome.evidence;
  return {
    accepted: sorted(acceptedViews.map((view) => view.header.readerId)),
    rejected: sorted(
      rejectedViews.map((record) => record.view.header.readerId),
    ),
    reasons: rejectedViews.map((record) => record.reason),
  };
}

/** The detailed rejection reasons, distinct from W6's five blame labels. */
function expectLabelsOf(played: Played, pattern: RegExp): void {
  const report = judgeReport(
    played.outcome.evidence,
    played.scenario.pubKeyring,
  );
  for (const memberId of played.built.deviators) {
    const violations =
      report.artifactFindings.find((entry) => entry.memberId === memberId)
        ?.violations ?? [];
    if (!violations.some((label) => pattern.test(label))) {
      throw new Error(
        `the verifier gives ${memberId} ${JSON.stringify(violations)}, and no label matching ${String(pattern)}`,
      );
    }
  }
}

/** The detail of the abort of a run; a run that did not abort fails the test. */
function detailOfAbort(outcome: AresRunOutcome): string {
  if (outcome.status !== "aborted") {
    throw new Error(`expected an aborted run, and it ${outcome.status}`);
  }
  return outcome.detail;
}

/** The label the verifier gives a faulty view of each kind. */
const VIEW_LABELS: Readonly<Partial<Record<EvalFaultId, RegExp>>> = {
  "fabricated-value":
    /^submitted-invalid-view:(view-root-mismatch|merkle-proof-failure)$/,
  "foreign-proof":
    /^submitted-invalid-view:(merkle-proof-failure|view-root-mismatch)$/,
  "stale-record": /^submitted-invalid-view:wrong-height$/,
  "out-of-scope-key":
    /^submitted-invalid-view:(key-outside-scope|merkle-proof-failure|view-root-mismatch)$/,
};

/**
 * The fault read in the evidence and in what the run asked of the escrow:
 * what each fault leaves behind, beyond what the catalogue prescribes for
 * every one of them.
 */
async function expectTheFaultInEvidence(played: Played): Promise<void> {
  const { built, outcome, escrow, scenario } = played;
  const evidence = outcome.evidence;
  const committee = [...scenario.config.committee];
  const correct = sorted(correctOf(played));
  const deviators = sorted(built.deviators);
  const views = viewsOf(played);
  const rejectedFor = (reason: string): readonly string[] =>
    views.rejected.map(() => reason);
  const endorsersOf = (offers: readonly { readonly memberId: string }[]) =>
    sorted(offers.map((offer) => offer.memberId));
  switch (built.fault.id) {
    case "fabricated-value":
    case "foreign-proof":
    case "stale-record":
    case "out-of-scope-key": {
      // The faulty views are rejected at acceptance and kept; the correct ones are merged.
      expect(views.rejected).toEqual(deviators);
      expect(views.accepted).toEqual(correct);
      const marker = built.variant.detection;
      if (marker.kind !== "view-rejected") {
        throw new Error("a faulty view is marked by its rejection");
      }
      for (const reason of views.reasons) {
        expect(marker.reasons).toContain(reason);
      }
      expectLabelsOf(played, VIEW_LABELS[built.fault.id] as RegExp);
      break;
    }
    case "unsigned-view": {
      expect(views.rejected).toEqual(deviators);
      expect(views.reasons).toEqual(rejectedFor("invalid-signature"));
      expect(views.accepted).toEqual(correct);
      expect(judgeBlame(evidence, scenario.pubKeyring).size).toBe(0);
      break;
    }
    case "second-view": {
      // The first header of every member stands and is merged; the second is kept aside as evidence.
      expect(views.rejected).toEqual(deviators);
      expect(views.reasons).toEqual(rejectedFor("duplicate-reader-view"));
      expect(views.accepted).toEqual(sorted(committee));
      expectLabelsOf(played, /^member-equivocation$/);
      break;
    }
    case "forged-view": {
      // Each forged view names a correct member and is refused; the member named did not sign it.
      expect(views.rejected).toEqual(sorted(built.framed));
      expect(views.reasons).toEqual(rejectedFor("invalid-signature"));
      expect(views.accepted).toEqual(sorted(committee));
      expect(judgeBlame(evidence, scenario.pubKeyring).size).toBe(0);
      break;
    }
    case "foreign-digest": {
      if (built.variant.injectionPoint === "configuration") {
        // Changed on 2026-12-05. Every endorsement is in the evidence, and
        // the agreement record holds those that verify. Before, the member
        // outside the record stayed in the run until its reader was called,
        // and the view it signed was refused by the log. It is idle for the
        // whole run now: there is no view of it, refused or not, and no
        // call of it anywhere.
        expect(
          evidence.configEndorsements.map((offer) => offer.memberId),
        ).toEqual(committee);
        expect(views.rejected).toEqual([]);
        expect(views.accepted).toEqual(correct);
        expect(
          outcome.stateMachines
            .filter((machine) => deviators.includes(machine.memberId))
            .map((machine) => [machine.memberId, machine.phase]),
        ).toEqual(deviators.map((memberId) => [memberId, MemberPhase.Idle]));
        for (const memberId of deviators) {
          expect(
            played.operations.filter(
              (operation) =>
                "member" in operation &&
                operation.member === memberId &&
                !(
                  operation.kind === "escrow-call" &&
                  operation.method === "inspectMigrator"
                ),
            ),
          ).toEqual([]);
        }
      } else {
        // Every endorsement of d* is in the evidence, and only a member whose endorsement verifies prepares and approves.
        expect(
          evidence.dStarEndorsements.map((offer) => offer.memberId),
        ).toEqual(committee);
        expect(evidence.approvals.map((approval) => approval.memberId)).toEqual(
          correct,
        );
        expect(escrowCallsOf(played, "prepare")).toEqual(correct);
      }
      break;
    }
    case "off-plan-staging": {
      const leaf = built.stagedLeaf as number;
      // The escrow refused the call; it holds what the answered calls staged, prepared and never committed.
      expect(
        played.operations.find(
          (operation) =>
            operation.kind === "escrow-call" &&
            operation.method === "stage" &&
            operation.outcome === "refused",
        ),
      ).toMatchObject({ outcome: "refused", refusal: "proof-invalid" });
      expect(detailOfAbort(outcome)).toContain(`leaf index ${leaf}`);
      expect(await escrow.isPrepared()).toBe(true);
      expect(await escrow.stagedCount()).toBe(answeredStagingCallsOf(played));
      expect(await escrow.isStaged(leaf)).toBe(false);
      break;
    }
    case "withheld-signature": {
      const round = built.variant.injectionPoint;
      if (round === "configuration") {
        expect(endorsersOf(evidence.configEndorsements)).toEqual(correct);
        // Left out of the agreement, the member takes no further part in the run.
        for (const memberId of built.deviators) {
          expect(
            outcome.stateMachines.find(
              (machine) => machine.memberId === memberId,
            )?.phase,
          ).toBe(MemberPhase.Idle);
        }
      } else if (round === "c-star") {
        expect(endorsersOf(evidence.cStarEndorsements)).toEqual(correct);
      } else {
        expect(endorsersOf(evidence.dStarEndorsements)).toEqual(correct);
      }
      break;
    }
    case "withheld-prepare":
      expect(escrowCallsOf(played, "prepare")).toEqual(correct);
      break;
    case "withheld-approval":
      expect(escrowCallsOf(played, "approve")).toEqual(correct);
      expect(await escrow.approvals()).toEqual(correct);
      break;
    case "omitted-transaction": {
      const leaf = built.stagedLeaf as number;
      // The escrow holds what the answered calls staged, was asked whether it holds the leaf, and does not.
      expect(await escrow.stagedCount()).toBe(answeredStagingCallsOf(played));
      expect(await escrow.isPrepared()).toBe(true);
      expect(await escrow.isStaged(leaf)).toBe(false);
      expect(
        played.operations.some(
          (operation) =>
            operation.kind === "escrow-call" && operation.method === "isStaged",
        ),
      ).toBe(true);
      expect(detailOfAbort(outcome)).toContain(`leaf ${leaf} (`);
      break;
    }
    case "silent-view":
      // Changed on 2026-12-05. Before, the reader of the first member at
      // fault was the call that outlived its budget and ended the run. The
      // extraction calls every member of the record, so the call is still
      // made, and still outlives its budget; it costs the budget and no
      // more: each member at fault is recorded as absent, and the run does
      // without its view.
      // Under a wait as short as the wait of a call, the first silent
      // reader spends the budget of the whole round, and the second is not
      // reached: absent or pending, every member at fault is on the record.
      const extraction = attendanceOf(played, "extraction");
      expect([...extraction.absent, ...extraction.pending]).toEqual(deviators);
      expect(expiredCallsOf(played)).toEqual(
        extraction.absent.map((memberId) =>
          expect.objectContaining({
            kind: "reader-call",
            method: "extractView",
            member: memberId,
          }),
        ),
      );
      expect(views.accepted).toEqual(correct);
      break;
    case "silent-prepare":
    case "silent-approve": {
      const round =
        built.fault.id === "silent-prepare" ? "prepare" : "approval";
      const absent = absentOf(played, round);
      expect(absent.length).toBeGreaterThan(0);
      expect([...absent, ...pendingOf(played, round)]).toEqual(deviators);
      expect(expiredCallsOf(played)).toEqual(
        absent.map((member) =>
          expect.objectContaining({
            kind: "escrow-call",
            method: round === "approval" ? "approve" : "prepare",
            member,
          }),
        ),
      );
      expect(judgeBlame(evidence, scenario.pubKeyring).size).toBe(0);
      break;
    }
    case "delayed-transaction":
      // Read against the wait by the test that builds it.
      break;
  }
}

/**
 * Runs a fault and holds the run to what the catalogue prescribes for every
 * fault and to what this fault leaves in the evidence. The detection is
 * marked before the run ended, by a line that is not the last.
 */
async function expectPrescribed(
  ref: string,
  variables: EvalScenarioVariables,
  options: EvalFaultOptions,
): Promise<Played> {
  const played = await play(ref, variables, options);
  expect(evalFaultDeviationsOf(played.built, await observedOf(played))).toEqual(
    [],
  );
  await expectTheFaultInEvidence(played);
  const { variant } = played.built;
  const detectionExpected =
    played.outcome.status === "aborted" || variant.prescribed !== "by-the-wait";
  const mark = detectionExpected
    ? played.built.detection.firstIn(played.operations)
    : null;
  if (mark !== null) {
    // The mark precedes the end of the run, unless it is the abort itself: a plan found not fully staged has no earlier mark.
    const isTheAbort = variant.detection.kind === "abort";
    expect(played.operations.indexOf(mark) < played.operations.length - 1).toBe(
      !isTheAbort,
    );
    const markedEvents = played.events.filter((event) =>
      played.built.detection.marks(event),
    );
    if (
      mark.kind === "escrow-call" ||
      mark.kind === "reader-call" ||
      mark.kind === "anchor-call"
    ) {
      // What the call marked, an event marks again when the run keeps no
      // log. Changed on 2026-12-05: the event was the abort that followed
      // the call, which ended the run. The run records the member absent
      // now (`member-absent`), and aborts only when it cannot do without it.
      expect(markedEvents.length).toBeGreaterThan(0);
      for (const event of markedEvents) {
        expect(["member-absent", "aborted"]).toContain(event.type);
      }
    } else {
      expect(markedEvents[0]?.type).toBe(mark.kind);
    }
  }
  return played;
}

// ---- The catalogue as data ----------------------------------------------------

describe("The fault catalogue as data", () => {
  test("holds the fourteen faults of the appendix and the three silent ones that extend them, each under a name of its own", () => {
    expect(EVAL_FAULTS.map((fault) => fault.ordinal)).toEqual(
      EVAL_FAULTS.map((_fault, index) => index + 1),
    );
    expect(EVAL_FAULTS).toHaveLength(17);
    expect(
      EVAL_FAULTS.filter((fault) => fault.origin === "appendix"),
    ).toHaveLength(14);
    expect(
      EVAL_FAULTS.filter((fault) => fault.origin === "extension").map(
        (fault) => fault.id,
      ),
    ).toEqual(["silent-view", "silent-prepare", "silent-approve"]);
    expect(new Set(EVAL_FAULTS.map((fault) => fault.id)).size).toBe(17);
    expect(new Set(EVAL_FAULT_REFS).size).toBe(EVAL_FAULT_REFS.length);
    // The first form of a fault carries the name of the fault.
    for (const fault of EVAL_FAULTS) {
      expect(fault.variants[0]?.ref).toBe(fault.id);
      expect(fault.description).not.toBe("");
      for (const variant of fault.variants) {
        expect(variant.description).not.toBe("");
      }
    }
    expect(EVAL_FAULT_VARIANTS.map(({ variant }) => variant.ref)).toEqual(
      EVAL_FAULT_REFS,
    );
  });

  test("splits its seventeen faults into nine with evidence and eight omissions, and the omissions into those the waits apply to and the others", () => {
    const idsOf = (pick: (fault: (typeof EVAL_FAULTS)[number]) => boolean) =>
      EVAL_FAULTS.filter(pick).map((fault) => fault.id);
    expect(idsOf((fault) => fault.family === "evidence")).toEqual([
      "fabricated-value",
      "foreign-proof",
      "stale-record",
      "out-of-scope-key",
      "unsigned-view",
      "second-view",
      "foreign-digest",
      "forged-view",
      "off-plan-staging",
    ]);
    expect(idsOf((fault) => fault.family === "omission")).toEqual([
      "withheld-signature",
      "withheld-prepare",
      "withheld-approval",
      "omitted-transaction",
      "delayed-transaction",
      "silent-view",
      "silent-prepare",
      "silent-approve",
    ]);
    // A fault with evidence leaves no omission, and an omission leaves the kind it is.
    for (const fault of EVAL_FAULTS) {
      expect(fault.omission === null).toBe(fault.family === "evidence");
    }
    expect(idsOf((fault) => fault.omission === "withheld")).toEqual([
      "withheld-signature",
      "withheld-prepare",
      "withheld-approval",
    ]);
    expect(idsOf((fault) => fault.omission === "silent")).toEqual([
      "silent-view",
      "silent-prepare",
      "silent-approve",
    ]);
    // All three silent faults cause an actual call, unlike a withheld vote.
    const everyFormApplies = (
      pick: (fault: (typeof EVAL_FAULTS)[number]) => boolean,
    ) =>
      EVAL_FAULTS.filter(pick).every((fault) =>
        fault.variants.every((variant) => variant.waitApplies),
      );
    expect(everyFormApplies((fault) => fault.omission === "silent")).toBe(true);
    expect(
      everyFormApplies((fault) => fault.id === "delayed-transaction"),
    ).toBe(true);
    expect(everyFormApplies((fault) => fault.omission === "withheld")).toBe(
      false,
    );
    expect(everyFormApplies((fault) => fault.family === "evidence")).toBe(
      false,
    );
    expect(
      EVAL_FAULTS.filter((fault) => fault.id === "omitted-transaction").every(
        (fault) => fault.variants.every((variant) => !variant.waitApplies),
      ),
    ).toBe(true);
  });

  test("prescribes to every fault the outcome the protocol gives it, and whom the verifier names", () => {
    const prescribed = (id: EvalFaultId, form = 0) =>
      EVAL_FAULTS.find((fault) => fault.id === id)?.variants[form];
    const committedAndBlamed: EvalFaultId[] = [
      "fabricated-value",
      "foreign-proof",
      "stale-record",
      "out-of-scope-key",
      "second-view",
    ];
    for (const id of committedAndBlamed) {
      expect(prescribed(id)).toMatchObject({
        prescribed: "committed",
        blame: "deviators",
      });
    }
    expect(prescribed("foreign-digest", 0)?.blame).toBe("nobody");
    expect(prescribed("foreign-digest", 1)?.blame).toBe("deviators");
    for (const id of [
      "forged-view",
      "withheld-signature",
      "withheld-prepare",
      "withheld-approval",
    ]) {
      for (const variant of EVAL_FAULTS.find((fault) => fault.id === id)
        ?.variants ?? []) {
        expect(variant).toMatchObject({
          prescribed: "committed",
          blame: "nobody",
        });
      }
    }
    for (const id of ["off-plan-staging", "omitted-transaction"] as const) {
      expect(prescribed(id)).toMatchObject({
        prescribed: "aborted",
        blame: "nobody",
      });
    }
    // Missing contributions cost a timeout only for the silent presets.
    for (const id of [
      "unsigned-view",
      "silent-view",
      "silent-prepare",
      "silent-approve",
    ] as const) {
      expect(prescribed(id)).toMatchObject({
        prescribed: "without-the-member",
        blame: "nobody",
        waitApplies: id !== "unsigned-view",
      });
    }
    expect(prescribed("delayed-transaction")).toMatchObject({
      prescribed: "by-the-wait",
      blame: "nobody",
    });
    // Every fault enters the run at one of the seven places there are.
    const places = new Set(
      EVAL_FAULT_VARIANTS.map(({ variant }) => variant.injectionPoint),
    );
    expect([...places].sort()).toEqual([
      "approve",
      "c-star",
      "configuration",
      "d-star",
      "prepare",
      "staging",
      "view",
    ]);
  });

  test("a name selects one form of one fault, and a name that is none is refused", () => {
    expect(resolveEvalFault("withheld-signature").variant.ref).toBe(
      "withheld-signature",
    );
    expect(resolveEvalFault("withheld-signature/on-d-star").fault.id).toBe(
      "withheld-signature",
    );
    expect(
      resolveEvalFault("withheld-signature/on-d-star").variant.injectionPoint,
    ).toBe("d-star");
    expect(() => resolveEvalFault("second-signature")).toThrow(EvalFaultError);
  });

  test("the waits set the budget of a call and the budget of a round to the wait, and leave the staging of the plan the default budget of a run; and refuse what is no wait", () => {
    expect(waitsOf(5_000)).toEqual({
      portCallMs: 5_000,
      roundMs: 5_000,
      stagingMs: DEFAULT_RUN_BUDGETS.stagingMs,
    });
    // Without a wait, the budgets are those of a run that names none.
    expect(waitsOf(DEFAULT_FAULT_WAIT_MS)).toEqual(DEFAULT_RUN_BUDGETS);
    for (const waitMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => waitsOf(waitMs)).toThrow(EvalFaultError);
    }
  });
});

// ---- What the builder refuses, and what it hands back --------------------------

describe("What the builder of a fault refuses, and what it hands back", () => {
  test.each([
    { n: 4, quorum: 3, faulty: 2 },
    { n: 7, quorum: 5, faulty: 3 },
    { n: 7, quorum: 5, faulty: 4 },
  ])(
    "withholding $faulty of $n c* endorsements leaves a signed abort, not a transfer",
    async ({ n, quorum, faulty }) => {
      const { built, outcome, scenario, escrow } = await play(
        "withheld-signature/on-c-star",
        {
          direction: "besu-to-fabric",
          asset: "token",
          contracts: 1,
          holdersPerContract: 2,
          keys: 0,
          committeeSize: n,
          quorumSize: quorum,
          conflicts: 0,
          abortAt: undefined,
        },
        { faultyCount: faulty },
      );
      const { evidence } = outcome;
      const members = evidence.config.committee;
      const remaining = members.slice(0, n - faulty);
      const absent = members.slice(n - faulty);
      const reason = "insufficient valid endorsements of c*";
      expect(evidence.config.endorsementQuorumSize).toBe(quorum);
      expect(
        evidence.cStarEndorsements.map(({ memberId }) => memberId),
      ).toEqual(remaining);
      expect(outcome).toMatchObject({
        status: "aborted",
        phase: "consolidation",
        reason,
        members: absent,
      });
      expect(built.detection.marker).toEqual({ kind: "abort", reason });
      const aborts = evidence.protocolRecords.filter((r) => r.kind === "abort");
      expect(aborts.map(({ memberId }) => memberId)).toEqual(remaining);
      for (const record of aborts) {
        expect(record).toMatchObject({
          cfgDigest: evidence.cfgDigest,
          cause: reason,
          waitedFor: absent,
        });
        expect(
          verifyDigestHex(
            protocolRecordDigest(evidence.cfgDigest, record),
            record.signature,
            scenario.pubKeyring[record.memberId],
          ),
        ).toBe(true);
      }
      const source = scenario.source.capability(TOKEN_NAMESPACE, TOKEN_ISSUER);
      expect(await source.isDecommissioned()).toBe(false);
      expect(Object.fromEntries((await source.state()).entries)).toEqual(
        scenario.expectedFinalState,
      );
      expect(await escrow.isCommitted()).toBe(false);
      expect(await escrow.activationCount()).toBe(0);
      expect(await escrow.stagedCount()).toBe(0);
    },
  );

  test("a scenario built with a stretch knob, which injects a fault of its own", async () => {
    const committee = SEVEN_WITH_TWO;
    for (const knob of [{ conflicts: 1 }, { abortAt: "agree" as const }]) {
      const scenario = await buildEvalScenario({
        ...variablesOf(SOURCES[0] as Source, committee),
        ...knob,
      });
      await expect(
        buildEvalFault("fabricated-value", scenario, { faultyCount: 2 }),
      ).rejects.toBeInstanceOf(EvalFaultError);
    }
  });

  test("more members at fault than the committee tolerates, or none at all", async () => {
    const scenario = await buildEvalScenario(
      variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
    );
    await expect(
      buildEvalFault("fabricated-value", scenario, { faultyCount: 3 }),
    ).rejects.toBeInstanceOf(EvalFaultError);
    await expect(
      buildEvalFault("fabricated-value", scenario, { faultyCount: 0 }),
    ).rejects.toBeInstanceOf(EvalFaultError);
    const four = await buildEvalScenario(
      variablesOf(SOURCES[0] as Source, COMMITTEES[0] as Committee),
    );
    await expect(
      buildEvalFault("fabricated-value", four, { faultyCount: 2 }),
    ).rejects.toBeInstanceOf(EvalFaultError);
    await expect(
      buildEvalFault("withheld-signature/on-d-star", four, { faultyCount: 2 }),
    ).rejects.toBeInstanceOf(EvalFaultError);
    await expect(
      buildEvalFault("withheld-signature/on-c-star", scenario, {
        faultyCount: 5,
      }),
    ).rejects.toBeInstanceOf(EvalFaultError);
  });

  test("a fault the source cannot carry", async () => {
    const oneBalance = variablesOf(SOURCES[2] as Source, SEVEN_WITH_TWO);
    const scenario = await buildEvalScenario({
      ...oneBalance,
      holdersPerContract: 1,
    });
    // A proof of another key needs an entry to lend it.
    await expect(
      buildEvalFault("foreign-proof", scenario, { faultyCount: 2 }),
    ).rejects.toBeInstanceOf(EvalFaultError);
    // A header below the cut-off needs a cut-off above the first height.
    await expect(
      buildEvalFault(
        "stale-record",
        { ...scenario, config: { ...scenario.config, cutoffHeight: 0 } },
        {
          faultyCount: 2,
        },
      ),
    ).rejects.toBeInstanceOf(EvalFaultError);
    // The key outside the scope must stay outside it.
    const oracle = await buildEvalScenario(
      variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
    );
    await expect(
      buildEvalFault(
        "out-of-scope-key",
        {
          ...oracle,
          config: {
            ...oracle.config,
            scope: [...oracle.config.scope, "ares/out-of-scope"],
          },
        },
        { faultyCount: 2 },
      ),
    ).rejects.toBeInstanceOf(EvalFaultError);
    await expect(
      buildEvalFault("delayed-transaction", oracle, {
        faultyCount: 2,
        delayMs: Number.NaN,
      }),
    ).rejects.toBeInstanceOf(EvalFaultError);
  });

  test("a plan of one transaction: the writer leaves that one out, the only leaf there is", async () => {
    const played = await expectPrescribed(
      "omitted-transaction",
      {
        ...variablesOf(SOURCES[2] as Source, SEVEN_WITH_TWO),
        holdersPerContract: 1,
      },
      { faultyCount: 2 },
    );
    expect(played.built.stagedLeaf).toBe(0);
    expect(detailOfAbort(played.outcome)).toContain(
      "holds 0 of its 1 transactions",
    );
  });

  test("hands back the bounded waits, the members at fault and only the fields the fault sets, and merging keeps the rest of the run", async () => {
    const scenario = await buildEvalScenario(
      variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
    );
    const built = await buildEvalFault("fabricated-value", scenario, {
      faultyCount: 2,
    });
    expect(built.deviators).toEqual(["M6", "M7"]);
    expect(built.framed).toEqual([]);
    expect(built.stagedLeaf).toBeNull();
    // Without a wait, the default budget of a run.
    expect(built.waits).toEqual(waitsOf(DEFAULT_FAULT_WAIT_MS));
    expect(built.options.config?.budgets).toEqual(built.waits);
    expect(Object.keys(built.options).sort()).toEqual(["config", "members"]);
    expect(built.expected).toEqual({
      outcome: "committed",
      reason: null,
      abortMembers: [],
      mustBlame: ["M6", "M7"],
      mustNotBlame: ["M1", "M2", "M3", "M4", "M5"],
      idle: [],
    });

    const rounds: QuorumRoundPolicy = { cStarEndorsers: ["M1"] };
    const merged = withEvalFault(
      {
        config: scenario.config,
        members: scenario.members,
        pubKeyring: scenario.pubKeyring,
        sourceAnchor: scenario.source.anchor,
        targetLedger: scenario.target.target,
        rounds,
      },
      built,
    );
    // The readers of the members at fault are replaced; the policy of the rounds is the run's own.
    expect(merged.members).toBe(built.options.members);
    expect(merged.members).toHaveLength(7);
    expect(merged.rounds).toBe(rounds);
    expect(merged.injectedViews).toBeUndefined();
    expect(merged.config.budgets).toEqual(built.waits);

    // The fields the other faults set. Changed on 2026-12-05: a fault on
    // the configuration is built on a scenario whose escrow is deployed for
    // the agreement record it leaves, without the members at fault; the
    // builder refuses one deployed for the whole committee.
    const sets = async (
      ref: string,
      on: BuiltEvalScenario = scenario,
    ): Promise<string[]> => {
      const fault = await buildEvalFault(ref, on, { faultyCount: 2 });
      return Object.keys(fault.options).sort();
    };
    const forTheRecord = await buildEvalScenario(
      variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
      { agreementMembers: ["M1", "M2", "M3", "M4", "M5"] },
    );
    expect(await sets("second-view")).toEqual(["config", "injectedViews"]);
    expect(await sets("foreign-digest", forTheRecord)).toEqual([
      "config",
      "configEndorsementDigests",
    ]);
    expect(await sets("foreign-digest/on-d-star")).toEqual([
      "config",
      "dStarEndorsementDigests",
    ]);
    expect(await sets("off-plan-staging")).toEqual([
      "batchWriter",
      "config",
      "writer",
    ]);
    expect(await sets("withheld-prepare")).toEqual(["config", "rounds"]);
    expect(await sets("delayed-transaction")).toEqual([
      "config",
      "targetLedger",
    ]);
    expect(await sets("silent-view")).toEqual(["config", "members"]);
    expect(await sets("silent-approve")).toEqual(["config", "targetLedger"]);
  });

  test("the escrow a fault fronts hands the run the receipts of its transactions: the listener the run registers reaches the escrow", async () => {
    // An escrow that reports its receipts, as the ledger on a node does; the simulated one leaves the method out.
    const scenario = await buildEvalScenario(
      variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
    );
    const listeners: ((receipt: EscrowReceipt) => void)[] = [];
    const reporting = new Proxy(scenario.target.target, {
      get(escrow, property, receiver) {
        return property === "onReceipt"
          ? (listener: (receipt: EscrowReceipt) => void) => {
              listeners.push(listener);
            }
          : Reflect.get(escrow, property, receiver);
      },
    });
    const built = await buildEvalFault(
      "silent-approve",
      { ...scenario, target: { ...scenario.target, target: reporting } },
      { faultyCount: 2, waitMs: SHORT_WAIT_MS },
    );
    const run = await runWith(scenario, built, "receipts");
    // The run registered the sink of its operation log once, through the escrow the fault fronts.
    expect(listeners).toHaveLength(1);
    listeners[0]?.({
      entryPoint: "approve",
      transactionHash: "0x1",
      status: "mined",
    });
    expect(run.operations.at(-1)).toMatchObject({
      kind: "escrow-receipt",
      entryPoint: "approve",
      transactionHash: "0x1",
    });
  });
});

// ---- The detection --------------------------------------------------------------

describe("The detection of a fault in what the run reports", () => {
  const context = { deviators: ["M6", "M7"], framed: ["M1", "M2"], quorum: 5 };

  test("nothing an honest run logs marks a faulty view, a refusal, a silence or an abort", async () => {
    const honest = await playHonest(
      variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
    );
    expect(honest.outcome.status).toBe("committed");
    expect(honest.operations.length).toBeGreaterThan(50);
    // The completion of a round is marked for a member left out of it, and an honest run completes its rounds too: those are read in the fault's own run.
    const completesARound = [
      "plan-endorsed",
      "escrow-prepared",
      "approval-quorum",
      "round-closed",
    ];
    for (const { variant } of EVAL_FAULT_VARIANTS) {
      if (completesARound.includes(variant.detection.kind)) {
        continue;
      }
      expect(
        detectionOf(variant.detection, context).firstIn(honest.operations),
      ).toBeNull();
    }
  });

  test("reads an event of the run and the line that logs it alike", () => {
    const detection = detectionOf(
      { kind: "view-rejected", reader: "deviator", reasons: ["wrong-height"] },
      context,
    );
    const event: AresRunEvent = {
      type: "view-rejected",
      readerId: "M7",
      reason: "wrong-height",
      detail: "",
    };
    const line: AresOperation = {
      kind: "view-rejected",
      ...runEventFields(event),
      seq: 1,
      timestamp: 0,
      run: "run",
    };
    expect(detection.marks(event)).toBe(true);
    expect(detection.marks(line)).toBe(true);
    // Another reader, or another reason, is another fault or a correct member.
    expect(detection.marks({ ...event, readerId: "M1" })).toBe(false);
    expect(detection.marks({ ...event, reason: "invalid-signature" })).toBe(
      false,
    );
  });

  test("without a log, the abort marks a refusal and a silence; the receipt of a transaction marks nothing", () => {
    const refused = detectionOf({ kind: "escrow-refused" }, context);
    const silent = detectionOf(
      { kind: "ledger-silent", methods: ["prepare"] },
      context,
    );
    const abort = (reason: string): AresRunEvent => ({
      type: "aborted",
      phase: "migration",
      reason,
      detail: "",
      keys: [],
      members: [],
    });
    expect(refused.marks(abort("staging-refused:proof-invalid"))).toBe(true);
    expect(refused.marks(abort("plan-not-fully-staged"))).toBe(false);
    expect(silent.marks(abort("budget-exhausted"))).toBe(true);
    expect(silent.marks(abort("plan-not-fully-staged"))).toBe(false);
    // The call itself, as its line logs it.
    expect(
      silent.marks({
        kind: "escrow-call",
        method: "prepare",
        member: "M6",
        durationMs: 200,
        outcome: "expired",
        failure: "",
        seq: 1,
        timestamp: 0,
        run: "run",
      }),
    ).toBe(true);
    expect(
      refused.marks({
        kind: "escrow-call",
        method: "stage",
        member: null,
        durationMs: 1,
        outcome: "refused",
        refusal: "proof-invalid",
        seq: 1,
        timestamp: 0,
        run: "run",
      }),
    ).toBe(true);
    expect(
      silent.marks({
        kind: "escrow-receipt",
        entryPoint: "prepare",
        transactionHash: "0x1",
        status: "mined",
        seq: 1,
        timestamp: 0,
        run: "run",
      }),
    ).toBe(false);
  });
});

// ---- What a run must show, against what it showed -------------------------------

describe("The check of what a run showed", () => {
  test("reads a run that ended otherwise than prescribed, or that the verifier reads otherwise", async () => {
    const variables = variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO);
    const honest = await playHonest(variables);
    const observed = await observedOf(honest);
    const abortedFault = await buildEvalFault(
      "omitted-transaction",
      honest.scenario,
      { faultyCount: 2 },
    );
    expect(evalFaultDeviationsOf(abortedFault, observed)).toEqual([
      "the run must abort, and committed; the abort must be plan-not-fully-staged",
    ]);
    const blamedFault = await buildEvalFault(
      "fabricated-value",
      honest.scenario,
      { faultyCount: 2 },
    );
    expect(evalFaultDeviationsOf(blamedFault, observed)).toEqual([
      "the verifier must name exactly [M6, M7], and does not name M6, M7",
      "nothing the run logged marks the detection of the fault (view-rejected)",
    ]);
    // A commit that delivers another state, or that the verifier does not accept.
    expect(
      evalFaultDeviationsOf(blamedFault, {
        ...observed,
        finalState: new Map([["k", "v"]]),
      }),
    ).toContain("the final state of the escrow is not the scope");
    expect(
      evalFaultDeviationsOf(blamedFault, {
        ...observed,
        verified: false,
      }),
    ).toContain("the verifier does not accept the evidence of the run");
    // The run that shows what it must shows no deviation.
    const played = await play("fabricated-value", variables, {
      faultyCount: 2,
    });
    expect(
      evalFaultDeviationsOf(played.built, await observedOf(played)),
    ).toEqual([]);
  });

  test("the blame and the abort are read on their own, by the readings the deviations are made of, whatever else the run showed", async () => {
    const variables = variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO);
    const honest = await playHonest(variables);
    const fault = await buildEvalFault("fabricated-value", honest.scenario, {
      faultyCount: 2,
    });
    // The fault says the verifier must name its two members and nobody
    // else: the gap says whom it misses and whom it names beyond them.
    expect(evalFaultBlameGap(fault, new Set())).toBe("does not name M6, M7");
    expect(evalFaultBlameGap(fault, new Set(["M6", "M7"]))).toBe("");
    expect(evalFaultBlameGap(fault, new Set(["M1", "M6", "M7", "M2"]))).toBe(
      "names M1, M2",
    );
    // One that must name nobody is exact with nobody named, and names
    // whoever it names.
    const omission = await buildEvalFault("silent-approve", honest.scenario, {
      faultyCount: 2,
    });
    expect(evalFaultBlameGap(omission, new Set())).toBe("");
    expect(evalFaultBlameGap(omission, new Set(["M6"]))).toBe("names M6");

    // An abort is as prescribed by its reason and by the members it names;
    // a commit is, whatever the fault prescribes. Changed on 2026-12-05: the
    // run read here was a silent approval, which ended the run before; it
    // commits now, so the abort is the one of a transaction staged outside
    // the plan.
    const aborted = await play("off-plan-staging", variables, {
      faultyCount: 2,
    });
    expect(aborted.outcome.status).toBe("aborted");
    expect(evalFaultAbortIsAsPrescribed(aborted.built, aborted.outcome)).toBe(
      true,
    );
    expect(evalFaultAbortIsAsPrescribed(fault, honest.outcome)).toBe(true);
    expect(evalFaultAbortIsAsPrescribed(omission, honest.outcome)).toBe(true);
    // Another abort is not: another reason, or other members.
    expect(evalFaultAbortIsAsPrescribed(fault, aborted.outcome)).toBe(false);
    const unsigned = await buildEvalFault("unsigned-view", honest.scenario, {
      faultyCount: 2,
    });
    expect(evalFaultAbortIsAsPrescribed(unsigned, aborted.outcome)).toBe(false);
    // The same abort, naming another member than the leader it names.
    const namingAnother =
      aborted.outcome.status === "aborted"
        ? { ...aborted.outcome, members: ["M2"] }
        : aborted.outcome;
    expect(evalFaultAbortIsAsPrescribed(aborted.built, namingAnother)).toBe(
      false,
    );

    // The deviations are made of the same readings: a run that ended as
    // prescribed says of a wrong abort and of a wrong blame what the two
    // readings say.
    expect(evalFaultAbortIsAsPrescribed(aborted.built, aborted.outcome)).toBe(
      true,
    );
    const observed = {
      ...(await observedOf(aborted)),
      blamed: new Set(["M1"]),
    };
    expect(evalFaultBlameGap(aborted.built, observed.blamed)).toBe("names M1");
    expect(evalFaultDeviationsOf(aborted.built, observed)).toEqual([
      "the verifier must name exactly [], and names M1",
    ]);
    // The abort of another fault is not this fault's, whatever fault it is.
    expect(evalFaultAbortIsAsPrescribed(omission, aborted.outcome)).toBe(false);
  });
});

// ---- Every form of every fault ---------------------------------------------------

/** What each form must show on a committee from a source: the waits read where they apply. */
async function expectTheForm(
  ref: string,
  source: Source,
  committee: Committee,
): Promise<void> {
  const { variant } = resolveEvalFault(ref);
  const variables = variablesOf(source, committee);
  const { faulty: faultyCount } = committee;
  if (variant.prescribed === "by-the-wait") {
    // Under the wait the run commits, and took at least the delay.
    const under = await expectPrescribed(ref, variables, {
      faultyCount,
      waitMs: ROOMY_WAIT_MS,
      delayMs: SHORT_DELAY_MS,
    });
    expect(under.built.expected.outcome).toBe("committed");
    expect(under.elapsedMs).toBeGreaterThanOrEqual(
      SHORT_DELAY_MS - CLOCK_SLACK_MS,
    );
    // A delay the run waited out leaves no mark.
    expect(under.built.detection.firstIn(under.operations)).toBeNull();
    // Past the wait the run aborts at the wait, long before the transaction lands.
    const past = await expectPrescribed(ref, variables, {
      faultyCount,
      waitMs: SHORT_WAIT_MS,
      delayMs: LONG_DELAY_MS,
    });
    expect(past.built.expected.outcome).toBe("aborted");
    expect(past.abortedAfterMs).toBeGreaterThanOrEqual(
      SHORT_WAIT_MS - CLOCK_SLACK_MS,
    );
    expect(past.abortedAfterMs).toBeLessThan(LONG_DELAY_MS);
    // The call outlived the budget of a call, which is the wait: the staging of the plan keeps the default budget, and did not end the run.
    expect(expiredCallsOf(past)).toMatchObject([
      { kind: "escrow-call", method: "stage", outcome: "expired" },
    ]);
    expect(detailOfAbort(past.outcome)).toContain("budget portCallMs");
    // The escrow holds what the answered calls staged, and not the delayed transaction while the run gave it up.
    const leaf = past.built.stagedLeaf as number;
    expect(await past.escrow.stagedCount()).toBe(answeredStagingCallsOf(past));
    expect(await past.escrow.isStaged(leaf)).toBe(false);
    // The fault tells when the late transaction has landed: the escrow holds it then, and the run never committed.
    await past.built.landed;
    expect(await past.escrow.isStaged(leaf)).toBe(true);
    expect(await past.escrow.stagedCount()).toBe(
      answeredStagingCallsOf(past) + 1,
    );
    expect(await past.escrow.isCommitted()).toBe(false);
    return;
  }
  const played = await expectPrescribed(
    ref,
    variables,
    variant.waitApplies
      ? { faultyCount, waitMs: SHORT_WAIT_MS }
      : { faultyCount },
  );
  if (played.built.fault.omission === "silent") {
    // Changed on 2026-12-05. A call that never answers ended the run about
    // one wait after its round began. It costs the budget of the call and no
    // more now: the run goes on, and commits without the member.
    expect(played.outcome.status).toBe("committed");
    expect(expiredCallsOf(played).length).toBeGreaterThanOrEqual(1);
    expect(played.elapsedMs).toBeGreaterThanOrEqual(
      SHORT_WAIT_MS - CLOCK_SLACK_MS,
    );
    return;
  }
  if (variant.waitApplies) {
    // A call that never answers ends the run about one wait after its round began.
    expect(played.abortedAfterMs).toBeGreaterThanOrEqual(
      SHORT_WAIT_MS - CLOCK_SLACK_MS,
    );
    expect(played.abortedAfterMs).toBeLessThan(MOST_TO_ABORT_MS);
  } else {
    // The default wait is the default budget of a run, and no call came near it.
    expect(played.built.waits).toEqual(waitsOf(DEFAULT_FAULT_WAIT_MS));
    expect(expiredCallsOf(played)).toEqual([]);
  }
}

describe.each(COMMITTEES)(
  "Every form of the fault catalogue on $label, from the oracle taken from Besu to Fabric",
  (committee) => {
    test.each(EVAL_FAULT_REFS)(
      "%s",
      async (ref) => {
        await expectTheForm(ref, SOURCES[0] as Source, committee);
      },
      30_000,
    );
  },
);

describe.each(SOURCES.slice(1))(
  "Every form of the fault catalogue on seven members with two at fault, from $label",
  (source) => {
    test.each(EVAL_FAULT_REFS)(
      "%s",
      async (ref) => {
        await expectTheForm(ref, source, SEVEN_WITH_TWO);
      },
      30_000,
    );
  },
);

// ---- The waits -------------------------------------------------------------------

describe("The bounded waits against the faults", () => {
  test("the time a silent reader costs is its wait", async () => {
    const variables = variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO);
    const shorter = await expectPrescribed("silent-view", variables, {
      faultyCount: 2,
      waitMs: SHORT_WAIT_MS,
    });
    const longer = await expectPrescribed("silent-view", variables, {
      faultyCount: 2,
      waitMs: LONGER_WAIT_MS,
    });
    expect(shorter.outcome.status).toBe("committed");
    expect(shorter.abortedAfterMs).toBeNull();
    // The call cost its budget before the run went on.
    expect(shorter.elapsedMs).toBeGreaterThanOrEqual(
      SHORT_WAIT_MS - CLOCK_SLACK_MS,
    );
    // Under the longer wait the call was still pending when the short one had expired: it costs the budget it was given.
    expect(longer.elapsedMs).toBeGreaterThan(SHORT_WAIT_MS);
  }, 30_000);

  test.each(["silent-prepare", "silent-approve"])(
    "%s: a call expiry records absence; only round expiry leaves an uncalled member pending",
    async (ref) => {
      const round = ref === "silent-prepare" ? "prepare" : "approval";
      const vars = variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO);
      for (const roundMs of [SHORT_WAIT_MS, ROOMY_WAIT_MS]) {
        const base = await buildEvalScenario(vars);
        const scenario = {
          ...base,
          config: {
            ...base.config,
            budgets: { portCallMs: SHORT_WAIT_MS, roundMs },
          },
        };
        const built = await buildEvalFault(ref, scenario, { faultyCount: 2 });
        const played = { built, ...(await runWith(scenario, built, ref)) };
        expect(played.outcome.status).toBe("committed");
        await expectTheFaultInEvidence(played);
        const tight = roundMs === SHORT_WAIT_MS;
        expect(absentOf(played, round)).toEqual(tight ? ["M6"] : ["M6", "M7"]);
        expect(pendingOf(played, round)).toEqual(tight ? ["M7"] : []);
      }
    },
  );

  test("a staging call the writer delays outlives the wait: it expires at the wait, by the budget of a call and not by the budget of the staging", async () => {
    const variables = variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO);
    const played = await expectPrescribed("delayed-transaction", variables, {
      faultyCount: 2,
      waitMs: SHORT_WAIT_MS,
      delayMs: LONG_DELAY_MS,
    });
    // The run gave the call up at the wait, long before the transaction was sent.
    expect(played.abortedAfterMs).toBeGreaterThanOrEqual(
      SHORT_WAIT_MS - CLOCK_SLACK_MS,
    );
    expect(played.abortedAfterMs).toBeLessThan(LONG_DELAY_MS);
    expect(expiredCallsOf(played)).toMatchObject([
      { kind: "escrow-call", method: "stage", outcome: "expired" },
    ]);
    // The budget the call outlived is the budget of a call: the staging of the plan keeps the default one, which did not end the run.
    expect(detailOfAbort(played.outcome)).toContain(
      `within ${SHORT_WAIT_MS} ms (budget portCallMs)`,
    );
    expect(played.built.waits.stagingMs).toBe(DEFAULT_RUN_BUDGETS.stagingMs);
    await played.built.landed;
  }, 30_000);

  test("an honest staging that outlasts the wait is not cut: the wait bounds a call, and not the staging of the plan", async () => {
    // Eight records and the nonce of the oracle, nine transactions in the plan: each staged by a call that takes a hundred milliseconds, half the wait, four times the wait in all.
    const variables = {
      ...variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
      keys: 8,
    };
    const scenario = await buildEvalScenario(variables);
    const transactions = scenario.config.scope.length;
    expect(transactions).toBeGreaterThanOrEqual(8);
    const slow = {
      ...scenario,
      target: {
        ...scenario.target,
        target: behindSlowStaging(scenario.target.target, STAGING_CALL_MS),
      },
    };
    const run = await runWith(
      slow,
      null,
      "slow-staging",
      waitsOf(SHORT_WAIT_MS),
    );
    expect(run.outcome.status).toBe("committed");
    expect(expiredCallsOf(run)).toEqual([]);
    // Every staging call stayed within the wait, and together they outlasted it.
    const durations = run.operations.flatMap((operation) =>
      operation.kind === "escrow-call" && operation.method === "stage"
        ? [operation.durationMs]
        : [],
    );
    expect(durations).toHaveLength(transactions);
    for (const durationMs of durations) {
      expect(durationMs).toBeGreaterThanOrEqual(
        STAGING_CALL_MS - CLOCK_SLACK_MS,
      );
      expect(durationMs).toBeLessThan(SHORT_WAIT_MS);
    }
    const inAll = durations.reduce((sum, durationMs) => sum + durationMs, 0);
    expect(inAll).toBeGreaterThan(2 * SHORT_WAIT_MS);
    expect(await run.escrow.isCommitted()).toBe(true);
  }, 30_000);

  test("a member left out of a round costs no wait: under a wait of a second the run ends as it does under the default one, and no call outlives it", async () => {
    const variables = variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO);
    const refs = EVAL_FAULT_REFS.filter(
      (ref) => !resolveEvalFault(ref).variant.waitApplies,
    );
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const played = await expectPrescribed(ref, variables, {
        faultyCount: 2,
        waitMs: TIGHT_WAIT_MS,
      });
      // Nothing was pending: had anything been, the run would have waited the wait out for it and aborted at its budget.
      expect(expiredCallsOf(played)).toEqual([]);
      expect(played.outcome.status).toBe(played.built.expected.outcome);
      expect(played.built.waits).toEqual(waitsOf(TIGHT_WAIT_MS));
    }
  }, 60_000);
});

// ---- The writes a fault delays -----------------------------------------------------

describe("When the writes a fault delays have landed", () => {
  test("a fault that delays no write has nothing pending: its promise is settled at once", async () => {
    const scenario = await buildEvalScenario(
      variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
    );
    for (const ref of [
      "fabricated-value",
      "off-plan-staging",
      "omitted-transaction",
      "silent-view",
      "silent-approve",
    ]) {
      const built = await buildEvalFault(ref, scenario, { faultyCount: 2 });
      await expect(built.landed).resolves.toBeUndefined();
    }
  });

  test("the writer that delays: the promise is pending while the run is over and the transaction has not landed, and settles once the escrow holds it", async () => {
    const variables = variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO);
    const played = await play("delayed-transaction", variables, {
      faultyCount: 2,
      waitMs: SHORT_WAIT_MS,
      delayMs: LATE_DELAY_MS,
    });
    const leaf = played.built.stagedLeaf as number;
    expect(played.outcome.status).toBe("aborted");
    expect(await played.escrow.isStaged(leaf)).toBe(false);
    // Still pending a moment after the run: the delay is not over.
    const state = await Promise.race([
      played.built.landed.then(() => "settled"),
      sleep(RACE_MS).then(() => "pending"),
    ]);
    expect(state).toBe("pending");
    expect(await played.escrow.isStaged(leaf)).toBe(false);
    // Settled once the transaction is on the escrow, and the run never committed.
    await expect(played.built.landed).resolves.toBeUndefined();
    expect(await played.escrow.isStaged(leaf)).toBe(true);
    expect(await played.escrow.isCommitted()).toBe(false);
  }, 30_000);

  /** The scenario, behind an escrow whose staging of the leaf at index 1 fails with the error `failure` makes. */
  async function scenarioRefusingTheLateWrite(
    failure: () => Error,
  ): Promise<BuiltEvalScenario> {
    const scenario = await buildEvalScenario(
      variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO),
    );
    const refusing = new Proxy(scenario.target.target, {
      get(target, property, receiver) {
        if (property !== "stage") {
          return Reflect.get(target, property, receiver);
        }
        return (...args: unknown[]): Promise<unknown> =>
          (args[2] as { readonly index: number }).index === 1
            ? Promise.reject(failure())
            : Reflect.apply(
                Reflect.get(target, property, target),
                target,
                args,
              );
      },
    });
    return { ...scenario, target: { ...scenario.target, target: refusing } };
  }

  test("a late write the escrow refuses landed as a refusal, and its gas is spent: the promise settles", async () => {
    const scenario = await scenarioRefusingTheLateWrite(
      () => new EscrowDisciplineError("proof-invalid", "refused by the test"),
    );
    const built = await buildEvalFault("delayed-transaction", scenario, {
      faultyCount: 2,
      waitMs: SHORT_WAIT_MS,
      delayMs: LATE_DELAY_MS,
    });
    const run = await runWith(scenario, built, "refused-late");
    expect(run.outcome).toMatchObject({
      status: "aborted",
      reason: "budget-exhausted",
    });
    await expect(built.landed).resolves.toBeUndefined();
    expect(await run.escrow.isStaged(built.stagedLeaf as number)).toBe(false);
  }, 30_000);

  test("a late write that cannot be made left its cost unknown: the promise rejects, awaited before the failure and after it", async () => {
    const scenario = await scenarioRefusingTheLateWrite(
      () => new Error("the ledger cannot be reached"),
    );
    const built = await buildEvalFault("delayed-transaction", scenario, {
      faultyCount: 2,
      waitMs: SHORT_WAIT_MS,
      delayMs: LATE_DELAY_MS,
    });
    const run = await runWith(scenario, built, "lost-late");
    expect(run.outcome).toMatchObject({
      status: "aborted",
      reason: "budget-exhausted",
    });
    // Awaited while the write is still in flight.
    await expect(built.landed).rejects.toThrow("the ledger cannot be reached");
    // Awaited again once it has failed: the failure is not lost.
    await expect(built.landed).rejects.toThrow("the ledger cannot be reached");
  }, 30_000);
});

// ---- The trace of a member whose view was rejected -------------------------------

/** The acts of the trace of one member, in order. */
const actsOf = (played: Played, memberId: string): readonly string[] =>
  played.outcome.evidence.trace
    .filter((event) => event.proc === memberId)
    .map((event) => event.act);

/** The abort acts of the trace of a run, by the member named. */
const abortActsOf = (played: Played): readonly string[] =>
  played.outcome.evidence.trace
    .filter((event) => event.act === "abort")
    .map((event) => event.proc);

describe("The trace of a member whose view was rejected", () => {
  const variables = variablesOf(SOURCES[0] as Source, SEVEN_WITH_TWO);

  test("a member that publishes an unsound view and goes on holds no abort act, and holds the acts it went on to; its rejection stays in the evidence and in the events", async () => {
    for (const ref of [
      "fabricated-value",
      "stale-record",
      "out-of-scope-key",
      "foreign-proof",
    ]) {
      const played = await expectPrescribed(ref, variables, {
        faultyCount: 2,
      });
      const { evidence } = played.outcome;
      for (const memberId of played.built.deviators) {
        // The view is kept as rejected, and its rejection was told.
        expect(
          evidence.rejectedViews.map((record) => record.view.header.readerId),
        ).toContain(memberId);
        expect(
          played.events.some(
            (event) =>
              event.type === "view-rejected" && event.readerId === memberId,
          ),
        ).toBe(true);
        // The rejected view does not exclude its publisher from later rounds.
        expect(actsOf(played, memberId)).toEqual([
          "sign",
          "sign",
          "sign",
          "sign",
          "prepare",
          "approve",
        ]);
      }
      // A run that committed holds no abort act at all.
      expect(abortActsOf(played)).toEqual([]);
    }
  }, 60_000);

  test("a member that publishes a second, different view holds no abort act either: the log keeps its first, tells the second, and the member goes on", async () => {
    const played = await expectPrescribed("second-view", variables, {
      faultyCount: 2,
    });
    const { evidence } = played.outcome;
    for (const memberId of played.built.deviators) {
      // The first view of the member stands in the log, and the second is kept aside as the evidence of an equivocation.
      expect(
        evidence.acceptedViews.map((view) => view.header.readerId),
      ).toContain(memberId);
      expect(
        evidence.rejectedViews
          .filter((record) => record.view.header.readerId === memberId)
          .map((record) => record.reason),
      ).toEqual(["duplicate-reader-view"]);
      expect(
        played.events.some(
          (event) =>
            event.type === "view-rejected" &&
            event.readerId === memberId &&
            event.reason === "duplicate-reader-view",
        ),
      ).toBe(true);
      expect(actsOf(played, memberId)).toEqual([
        "sign",
        "sign",
        "accept",
        "sign",
        "sign",
        "prepare",
        "approve",
      ]);
    }
    expect(abortActsOf(played)).toEqual([]);
  }, 30_000);

  test("the verifier gives over that evidence the verdict and the blame it gave while the trace still held the abort acts, and reads none of the trace", async () => {
    const cases: readonly [ref: string, violation: string][] = [
      ["fabricated-value", "B3"],
      ["second-view", "B2"],
    ];
    for (const [ref, violation] of cases) {
      const played = await play(ref, variables, { faultyCount: 2 });
      const { evidence } = played.outcome;
      const keyring = played.scenario.pubKeyring;
      const readContext = {
        sourceCommitment: await sourceCommitmentView(
          played.scenario.source.anchor,
          evidence.config.cutoffHeight,
        ),
      };
      // What the verifier said over this evidence before the acts were removed from the trace, and says now.
      expect(
        judgeVerifiesBundle(evidence, keyring, undefined, readContext),
      ).toBe(true);
      expect(
        [...judgeBlame(evidence, keyring, undefined, readContext)].sort(),
      ).toEqual(["M6", "M7"]);
      const report = judgeReport(evidence, keyring, undefined, readContext);
      expect(report.predicates).toEqual({
        committed: true,
        agreement: true,
        soundness: true,
        completeness: true,
        checkpointIntegrity: true,
        endorsementDiscipline: true,
      });
      expect(report.blame).toEqual([
        { memberId: "M6", violations: [violation] },
        { memberId: "M7", violations: [violation] },
      ]);
      expect(report.escrowFindings).toEqual([]);
      expect(report.unattributedFindings).toEqual([]);
      // No check of the verifier reads the trace: over the same evidence without it the verdict and the blame are the same, so no act of it could have weighed.
      const withoutTrace = { ...evidence, trace: [] };
      expect(
        judgeVerifiesBundle(withoutTrace, keyring, undefined, readContext),
      ).toBe(true);
      expect(
        [...judgeBlame(withoutTrace, keyring, undefined, readContext)].sort(),
      ).toEqual(["M6", "M7"]);
      expect(
        judgeReport(withoutTrace, keyring, undefined, readContext),
      ).toEqual(report);
    }
  }, 30_000);
});

describe("The escrow of a scenario is deployed for the members of the record", () => {
  const RECORD_SEVEN = ["M1", "M2", "M3", "M4", "M5", "M6", "M7"];
  const RECORD_FIVE = RECORD_SEVEN.slice(0, 5);
  const variablesOf = (
    committeeSize: number,
    quorumSize: number,
  ): EvalScenarioVariables => ({
    direction: "besu-to-fabric",
    asset: "oracle",
    keys: 4,
    contracts: 1,
    committeeSize,
    quorumSize,
    conflicts: 0,
    abortAt: undefined,
  });

  test("the members the record lists under a fault of the catalogue: the committee without the members at fault for a fault on the configuration, and none named for any other", () => {
    expect(
      agreementMembersUnder(7, { id: "foreign-digest", faultyMembers: 2 }),
    ).toEqual(RECORD_FIVE);
    expect(
      agreementMembersUnder(7, { id: "withheld-signature", faultyMembers: 1 }),
    ).toEqual(RECORD_SEVEN.slice(0, 6));
    expect(
      agreementMembersUnder(7, {
        id: "withheld-signature/on-c-star",
        faultyMembers: 1,
      }),
    ).toBeUndefined();
    expect(
      agreementMembersUnder(7, { id: "fabricated-value", faultyMembers: 2 }),
    ).toBeUndefined();
    expect(agreementMembersUnder(7, undefined)).toBeUndefined();
  });

  test("a record that names a member outside the committee, a member twice, or fewer members than the quorum is refused", () => {
    expect(
      agreementMembersOf(
        { committeeSize: 7, quorumSize: 5 },
        ["M3", "M1", "M2", "M5", "M4"],
        "builder",
      ),
    ).toEqual(RECORD_FIVE);
    expect(
      agreementMembersOf({ committeeSize: 7, quorumSize: 5 }, undefined, "x"),
    ).toEqual(RECORD_SEVEN);
    for (const named of [
      ["M1", "M2", "M3", "M4"],
      ["M1", "M2", "M3", "M4", "M8"],
      ["M1", "M2", "M3", "M4", "M4"],
    ]) {
      expect(() =>
        agreementMembersOf(
          { committeeSize: 7, quorumSize: 5 },
          named,
          "builder",
        ),
      ).toThrow(
        /^builder: the members of the agreement record must be distinct members of the committee, at least as many as the quorum \(QUORUM = 5\)/,
      );
    }
  });

  test("the scenario hands back the members its escrow is deployed for, and the default factory builds for the record a fault on the configuration leaves", async () => {
    const { defaultScenarioFactory } = await import("./utils/eval-reporter");
    const scenario = await buildEvalScenario(variablesOf(7, 5), {
      agreementMembers: RECORD_FIVE,
    });
    expect(scenario.agreementMembers).toEqual(RECORD_FIVE);
    expect(scenario.config.committee).toEqual(RECORD_SEVEN);
    const cell = {
      ...variablesOf(7, 5),
      runs: 1,
      warmups: 0,
      seed: 1,
      ledger: "simulated",
    } as const;
    const underTheFault = await defaultScenarioFactory({
      ...cell,
      fault: { id: "foreign-digest", faultyMembers: 2 },
    });
    expect(underTheFault.agreementMembers).toEqual(RECORD_FIVE);
    const honest = await defaultScenarioFactory(cell);
    expect(honest.agreementMembers).toEqual(RECORD_SEVEN);
  });

  test("the builder of a fault on the configuration refuses a scenario whose escrow is deployed for the whole committee, and takes one deployed for the record", async () => {
    const whole = await buildEvalScenario(variablesOf(7, 5));
    const refusal =
      /buildEvalFault: (foreign-digest|withheld-signature) leaves M6, M7 outside the agreement record, and the escrow of the scenario is deployed for \[M1, M2, M3, M4, M5, M6, M7\]: build the scenario with agreementMembers, the members the record will list \(M1, M2, M3, M4, M5\)/;
    await expect(
      buildEvalFault("foreign-digest", whole, { faultyCount: 2 }),
    ).rejects.toBeInstanceOf(EvalFaultError);
    await expect(
      buildEvalFault("foreign-digest", whole, { faultyCount: 2 }),
    ).rejects.toThrow(refusal);
    await expect(
      buildEvalFault("withheld-signature", whole, { faultyCount: 2 }),
    ).rejects.toThrow(refusal);
    await expect(
      buildEvalFault("fabricated-value", whole, { faultyCount: 2 }),
    ).resolves.toBeDefined();
    const forTheRecord = await buildEvalScenario(variablesOf(7, 5), {
      agreementMembers: RECORD_FIVE,
    });
    const built = await buildEvalFault("foreign-digest", forTheRecord, {
      faultyCount: 2,
    });
    expect(built.deviators).toEqual(["M6", "M7"]);
  });
});
