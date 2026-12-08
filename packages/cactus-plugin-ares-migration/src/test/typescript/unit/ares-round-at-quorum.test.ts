/*
 * A round of the run ends once its quorum is in, and a member that stays
 * silent costs the budget of its call and no more.
 *
 * The leader still calls the members one after another, in committee order:
 * never two at a time. The preparing and the approval rounds stop at the
 * member whose call completes the quorum; the members after it are not
 * called, and the evidence records them as pending. A call that stays
 * silent leaves its member absent: its name is in the log, the round goes on
 * to the next member, and nobody is blamed. A round whose quorum is out of
 * reach ends the run at once; so does one whose budget is spent before its
 * quorum is in. A silent reader costs its budget too, and the run does
 * without its view when the views it holds cover the scope.
 *
 * An answer that comes after its budget changes nothing: not the state of
 * the run, not the evidence, not the escrow. It is logged as late. On the
 * simulated escrow, as on a real one, a prepare or an approval that lands
 * after the commit is refused.
 *
 * Every run below is held to the invariant self-check at each transition.
 */

import {
  AresConfig,
  AresInvariantViolationError,
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  EvidenceBundle,
  ILedgerReader,
  ITargetLedger,
  MemberPhase,
  checkInvariants,
  inMemoryOperationLog,
  judgeBlame,
  judgeReport,
  judgeVerifies,
} from "../../../main/typescript/index";
import {
  AresOperation,
  LedgerCallOperation,
} from "../../../main/typescript/operation-log";
import {
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
  seedWithPrivateCollection,
} from "../utils/ares-test-harness";

/** The invariant guardrail as a run observer: every transition is checked. */
function invariantGuard(): (
  state: Parameters<typeof checkInvariants>[0],
) => void {
  return (state) => {
    try {
      checkInvariants(state);
    } catch (error) {
      throw new AresInvariantViolationError(
        error instanceof AresInvariantViolationError
          ? error.violations
          : [String(error)],
      );
    }
  };
}

/** One call of a ledger port may take. */
const CALL_MS = 50;

const SEVEN = ["M1", "M2", "M3", "M4", "M5", "M6", "M7"];

/** The members the verifier blames: the entries of its blame that name a member, and not nobody. */
function blamedOf(report: ReturnType<typeof judgeReport>): readonly string[] {
  return report.blame
    .map((entry) => entry.memberId)
    .filter((memberId) => memberId !== "<unattributable>");
}

/** A promise that settles once `ms` have passed. */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** A committee whose source holds the two keys of the scope, with the quorum it was given. */
function committeeOf(
  memberIds: readonly string[],
  quorumSize: number,
  visibility: Parameters<typeof makeCommittee>[0]["visibility"] = undefined,
): { readonly fixture: CommitteeFixture; readonly quorumSize: number } {
  const fixture = makeCommittee({ memberIds, quorumSize, visibility });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  return { fixture, quorumSize };
}

function configOf(
  memberIds: readonly string[],
  quorumSize: number,
): AresConfig {
  return makeConfig({
    memberIds,
    quorumSize,
    adversaryModel: "byzantine",
    maxFaults: Math.floor((memberIds.length - 1) / 3),
  });
}

/** What a run showed. */
interface Played {
  readonly outcome: Awaited<ReturnType<AresMigrationRun["execute"]>>;
  readonly events: readonly AresRunEvent[];
  readonly operations: readonly AresOperation[];
  /** Milliseconds of the monotonic clock from before the run to after it. */
  readonly elapsedMs: number;
}

/** Runs the protocol over a committee, with the invariant self-check at every transition and every operation kept. */
async function play(
  committee: {
    readonly fixture: CommitteeFixture;
    readonly quorumSize: number;
  },
  options: Partial<AresRunOptions> = {},
): Promise<Played> {
  const { fixture, quorumSize } = committee;
  const events: AresRunEvent[] = [];
  const { log, operations } = inMemoryOperationLog("rounds");
  const startedAt = process.hrtime.bigint();
  const outcome = await new AresMigrationRun({
    config: configOf(
      fixture.members.map((member) => member.memberId),
      quorumSize,
    ),
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    invariantObserver: invariantGuard(),
    operationLog: log,
    observer: (event) => {
      events.push(event);
    },
    ...options,
  }).execute();
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  return { outcome, events, operations, elapsedMs };
}

/** A run that must have committed; a test that reads its evidence fails when it did not. */
function committed(
  played: Played,
): Extract<Played["outcome"], { status: "committed" }> {
  if (played.outcome.status !== "committed") {
    throw new Error(`expected a committed run, got ${played.outcome.reason}`);
  }
  return played.outcome;
}

/** A run that must have aborted; a test that reads its abort fails when it did not. */
function aborted(
  played: Played,
): Extract<Played["outcome"], { status: "aborted" }> {
  if (played.outcome.status !== "aborted") {
    throw new Error("expected an aborted run");
  }
  return played.outcome;
}

/** The escrow behind a log of its calls: every prepare and every approval is written to `calls` as it begins, and none may begin before the one before it ended. */
function oneAtATime(base: ITargetLedger, calls: string[]): ITargetLedger {
  let inFlight = false;
  return new Proxy(base, {
    get(escrow, property, receiver) {
      if (property !== "prepare" && property !== "approve") {
        return Reflect.get(escrow, property, receiver);
      }
      return async (...args: unknown[]) => {
        if (inFlight) {
          throw new Error(
            `a call to ${String(property)} began before the call before it ended`,
          );
        }
        inFlight = true;
        calls.push(`${String(property)}:${String(args[0])}`);
        try {
          // A ledger takes a moment: two calls made together would overlap here.
          await sleep(1);
          return await Reflect.apply(
            Reflect.get(escrow, property, escrow),
            escrow,
            args,
          );
        } finally {
          inFlight = false;
        }
      };
    },
  });
}

/**
 * An escrow whose call to `method` in the name of a member of `members`
 * stays silent until the test releases it. Released, each held call is made
 * for real, and answers as the escrow does then; a call made after the
 * release goes through at once.
 */
function escrowSilentFor(
  base: ITargetLedger,
  method: "prepare" | "approve",
  members: readonly string[],
): {
  readonly escrow: ITargetLedger;
  readonly release: () => Promise<void>;
} {
  const held: (() => Promise<void>)[] = [];
  let released = false;
  const forward = (
    name: "prepare" | "approve",
    args: readonly unknown[],
  ): Promise<unknown> =>
    Reflect.apply(Reflect.get(base, name, base), base, [...args]);
  return {
    escrow: new Proxy(base, {
      get(escrow, property, receiver) {
        if (property !== "prepare" && property !== "approve") {
          return Reflect.get(escrow, property, receiver);
        }
        return (...args: unknown[]) => {
          if (
            property === method &&
            !released &&
            members.includes(String(args[0]))
          ) {
            return new Promise<void>((resolve, reject) => {
              held.push(() =>
                forward(property, args).then(
                  () => resolve(),
                  (error: unknown) => reject(error),
                ),
              );
            });
          }
          return forward(property, args);
        };
      },
    }),
    release: async () => {
      released = true;
      await Promise.all(held.map((call) => call().catch(() => undefined)));
      // The run hears of each answer a tick later.
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

/** A reader that stays silent until the test releases it; released, it answers the honest view. */
function readerSilentUntil(
  base: ILedgerReader,
  release: Promise<void>,
): ILedgerReader {
  return {
    readerId: base.readerId,
    sourceLedgerId: base.sourceLedgerId,
    extractView: async (cfg) => {
      await release;
      return base.extractView(cfg);
    },
  };
}

/** The lines of the log of a run that are calls to a ledger port, by method: the line of a call, and not the line of its late answer. */
function callsOf(
  played: Played,
  method: string,
): readonly LedgerCallOperation[] {
  const calls: LedgerCallOperation[] = [];
  for (const call of played.operations) {
    if (
      (call.kind === "escrow-call" ||
        call.kind === "reader-call" ||
        call.kind === "anchor-call") &&
      call.method === method
    ) {
      calls.push(call);
    }
  }
  return calls;
}

/** The members in whose name the escrow was called for `method`, in order, whatever came of the call. */
function calledMembersOf(
  played: Played,
  method: string,
): readonly (string | null)[] {
  return callsOf(played, method).map((call) => call.member);
}

/** The members in whose name the escrow answered a call to `method`, in order. */
function answeredCallsOf(
  played: Played,
  method: string,
): readonly (string | null)[] {
  return callsOf(played, method)
    .filter((call) => call.outcome === "answered")
    .map((call) => call.member);
}

describe("The rounds end once the quorum is in", () => {
  test("seven members, quorum five: the leader calls the members one after another, in committee order, and the two after the member that completes each quorum are not called", async () => {
    const committee = committeeOf(SEVEN, 5);
    const fixture = committee.fixture;
    const calls: string[] = [];
    const readerCalls: string[] = [];
    let reading = false;
    const played = await play(committee, {
      targetLedger: oneAtATime(fixture.target, calls),
      members: fixture.members.map((member) => {
        const reader: ILedgerReader = {
          readerId: member.reader.readerId,
          sourceLedgerId: member.reader.sourceLedgerId,
          extractView: async (cfg) => {
            if (reading) {
              throw new Error("two readers were read at once");
            }
            reading = true;
            readerCalls.push(member.memberId);
            try {
              await sleep(1);
              return await member.reader.extractView(cfg);
            } finally {
              reading = false;
            }
          },
        };
        return { ...member, reader };
      }),
    });
    const outcome = committed(played);
    // One call at a time, in committee order: every reader, then the first
    // five prepares, then the first five approvals.
    expect(readerCalls).toEqual(SEVEN);
    expect(calls).toEqual([
      ...SEVEN.slice(0, 5).map((memberId) => `prepare:${memberId}`),
      ...SEVEN.slice(0, 5).map((memberId) => `approve:${memberId}`),
    ]);
    // The quorum events come with the member that completes them.
    expect(
      played.events.filter((event) => event.type === "escrow-prepared"),
    ).toHaveLength(1);
    expect(
      played.events
        .filter((event) => event.type === "member-approved")
        .map((event) =>
          event.type === "member-approved" ? event.approvalCount : 0,
        ),
    ).toEqual([1, 2, 3, 4, 5]);
    // The evidence holds what the quorum holds, and says who was not called.
    expect(
      outcome.evidence.approvals.map((approval) => approval.memberId),
    ).toEqual(SEVEN.slice(0, 5));
    expect(outcome.evidence.attendance).toEqual([
      { round: "extraction", ended: "members", absent: [], pending: [] },
      { round: "prepare", ended: "quorum", absent: [], pending: ["M6", "M7"] },
      { round: "approval", ended: "quorum", absent: [], pending: ["M6", "M7"] },
    ]);
    // The members not called withheld nothing: they are not blamed, only reported.
    const report = judgeReport(outcome.evidence, fixture.pubKeyring);
    expect(blamedOf(report)).toEqual([]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(report.unattributedFindings).toEqual([
      {
        violation: "member-pending",
        detail:
          "M6 was still pending when the prepare round ended at its quorum: it was not called",
      },
      {
        violation: "member-pending",
        detail:
          "M7 was still pending when the prepare round ended at its quorum: it was not called",
      },
      {
        violation: "member-pending",
        detail:
          "M6 was still pending when the approval round ended at its quorum: it was not called",
      },
      {
        violation: "member-pending",
        detail:
          "M7 was still pending when the approval round ended at its quorum: it was not called",
      },
    ]);
    // Every member still ends committed: a member not called is a member of the run.
    expect(
      outcome.stateMachines.every(
        (machine) => machine.phase === MemberPhase.Committed,
      ),
    ).toBe(true);
  });

  test("a member that withholds its prepare is not waited for, and the quorum completes without it", async () => {
    const committee = committeeOf(SEVEN, 5);
    const fixture = committee.fixture;
    const calls: string[] = [];
    const played = await play(committee, {
      targetLedger: oneAtATime(fixture.target, calls),
      // M2 is left out of the round, as a member that withholds its prepare.
      rounds: { preparers: ["M1", "M3", "M4", "M5", "M6", "M7"] },
    });
    const outcome = committed(played);
    expect(
      calls
        .map((call) => (call.startsWith("prepare:") ? call : ""))
        .filter(Boolean),
    ).toEqual([
      "prepare:M1",
      "prepare:M3",
      "prepare:M4",
      "prepare:M5",
      "prepare:M6",
    ]);
    expect(outcome.evidence.attendance?.[1]).toEqual({
      round: "prepare",
      ended: "quorum",
      absent: [],
      pending: ["M7"],
    });
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });
});

describe("A silent member costs its budget and no more", () => {
  test("a silent prepare: the member is absent and named in the log, the run commits once the quorum is complete without it, and its late answer changes nothing", async () => {
    const committee = committeeOf(SEVEN, 5);
    const fixture = committee.fixture;
    const silent = escrowSilentFor(fixture.target, "prepare", ["M3"]);
    const startedAt = Date.now();
    const played = await play(committee, {
      targetLedger: silent.escrow,
      budgets: { portCallMs: CALL_MS, roundMs: 10_000 },
    });
    const outcome = committed(played);
    // The call cost its budget, and no more: not the round's.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(CALL_MS - 5);
    expect(played.elapsedMs).toBeLessThan(9_000);
    // Named in the log: by the line of the call, and by the event, between
    // the prepare before it and the one after.
    expect(callsOf(played, "prepare")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "escrow-call",
          member: "M3",
          outcome: "expired",
        }),
      ]),
    );
    const kinds = played.events.map((event) =>
      event.type === "member-prepared"
        ? `prepared:${event.memberId}`
        : event.type,
    );
    expect(kinds.indexOf("member-absent")).toBe(
      kinds.indexOf("prepared:M2") + 1,
    );
    expect(kinds.indexOf("member-absent")).toBe(
      kinds.indexOf("prepared:M4") - 1,
    );
    expect(
      played.events.find((event) => event.type === "member-absent"),
    ).toEqual({
      type: "member-absent",
      round: "prepare",
      memberId: "M3",
      budgetMs: 50,
    });
    // The evidence records the member as absent, and the one not called as
    // pending: the round went on to M6 for the prepare that made the fifth.
    expect(outcome.evidence.attendance).toEqual([
      { round: "extraction", ended: "members", absent: [], pending: [] },
      { round: "prepare", ended: "quorum", absent: ["M3"], pending: ["M7"] },
      { round: "approval", ended: "quorum", absent: [], pending: ["M6", "M7"] },
    ]);
    // The prepares the escrow answered: M3's is the one that stayed silent.
    expect(answeredCallsOf(played, "prepare")).toEqual([
      "M1",
      "M2",
      "M4",
      "M5",
      "M6",
    ]);
    expect(await fixture.target.approvals()).toEqual(SEVEN.slice(0, 5));
    // Nobody is blamed: the verifier reports the attendance against nobody.
    const report = judgeReport(outcome.evidence, fixture.pubKeyring);
    expect(blamedOf(report)).toEqual([]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(
      report.unattributedFindings.map((finding) => finding.violation),
    ).toEqual([
      "member-absent",
      "member-pending",
      "member-pending",
      "member-pending",
    ]);
    expect(report.attendance).toEqual(outcome.evidence.attendance);

    // The answer comes after the commit: the escrow refuses it, the run
    // logs it as late, and nothing changes.
    const evidenceBefore = JSON.stringify(outcome.evidence);
    const approvalsBefore = await fixture.target.approvals();
    await silent.release();
    const late = played.operations.filter(
      (operation) => operation.kind === "late-answer",
    );
    expect(late).toEqual([
      expect.objectContaining({
        kind: "late-answer",
        method: "prepare",
        member: "M3",
        outcome: "refused",
        refusal: "staging-after-commit",
      }),
    ]);
    expect(JSON.stringify(outcome.evidence)).toBe(evidenceBefore);
    expect(await fixture.target.approvals()).toEqual(approvalsBefore);
    expect(await fixture.target.activationCount()).toBe(1);
  });

  test("a silent approval: the member is absent, the run commits once the quorum is complete without it, and its late approval is refused by the committed escrow", async () => {
    const committee = committeeOf(SEVEN, 5);
    const fixture = committee.fixture;
    const silent = escrowSilentFor(fixture.target, "approve", ["M3"]);
    const played = await play(committee, {
      targetLedger: silent.escrow,
      budgets: { portCallMs: CALL_MS, roundMs: 10_000 },
    });
    const outcome = committed(played);
    expect(
      played.events.find((event) => event.type === "member-absent"),
    ).toEqual({
      type: "member-absent",
      round: "approval",
      memberId: "M3",
      budgetMs: 50,
    });
    // The round went on to M6 for the approval that made the fifth; M7 was not called.
    expect(outcome.evidence.attendance?.[2]).toEqual({
      round: "approval",
      ended: "quorum",
      absent: ["M3"],
      pending: ["M7"],
    });
    expect(
      outcome.evidence.approvals.map((approval) => approval.memberId),
    ).toEqual(["M1", "M2", "M4", "M5", "M6"]);
    expect(await fixture.target.approvals()).toEqual([
      "M1",
      "M2",
      "M4",
      "M5",
      "M6",
    ]);
    const report = judgeReport(outcome.evidence, fixture.pubKeyring);
    expect(blamedOf(report)).toEqual([]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(report.unattributedFindings).toContainEqual({
      violation: "member-absent",
      detail:
        "M3 was absent when the approval round ended at its quorum: its call stayed silent",
    });

    const evidenceBefore = JSON.stringify(outcome.evidence);
    await silent.release();
    expect(
      played.operations.filter((operation) => operation.kind === "late-answer"),
    ).toEqual([
      expect.objectContaining({
        kind: "late-answer",
        method: "approve",
        member: "M3",
        outcome: "refused",
        refusal: "staging-after-commit",
      }),
    ]);
    expect(JSON.stringify(outcome.evidence)).toBe(evidenceBefore);
    expect(await fixture.target.approvals()).toEqual([
      "M1",
      "M2",
      "M4",
      "M5",
      "M6",
    ]);
  });

  test("a silent view: the reader is absent, its call costs its budget, and the run does without its view", async () => {
    const committee = committeeOf(SEVEN, 5);
    const fixture = committee.fixture;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const played = await play(committee, {
      budgets: { portCallMs: CALL_MS, roundMs: 10_000 },
      members: fixture.members.map((member) =>
        member.memberId === "M6"
          ? { ...member, reader: readerSilentUntil(member.reader, released) }
          : member,
      ),
    });
    const outcome = committed(played);
    expect(
      outcome.evidence.acceptedViews.map((view) => view.header.readerId),
    ).toEqual(["M1", "M2", "M3", "M4", "M5", "M7"]);
    expect(outcome.evidence.rejectedViews).toEqual([]);
    expect(
      played.events.find((event) => event.type === "member-absent"),
    ).toEqual({
      type: "member-absent",
      round: "extraction",
      memberId: "M6",
      budgetMs: 50,
    });
    expect(outcome.evidence.attendance?.[0]).toEqual({
      round: "extraction",
      ended: "members",
      absent: ["M6"],
      pending: [],
    });
    // The member stays in the run; the quorum did not need it later.
    expect(
      outcome.evidence.cStarEndorsements.map((offer) => offer.memberId),
    ).toEqual(SEVEN);
    const report = judgeReport(outcome.evidence, fixture.pubKeyring);
    expect(blamedOf(report)).toEqual([]);
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    expect(report.unattributedFindings[0]).toEqual({
      violation: "member-absent",
      detail:
        "M6 was absent when the extraction round ended: its call stayed silent",
    });
    release();
  });

  test("a silent view the scope needs: the run does without the member's view and aborts on coverage, naming the key", async () => {
    // Only M1 reads the public state, where k1 is; M2 and M3 read a private
    // collection that holds k2 alone.
    // The source holds one block: the public state and the collection in it.
    const fixture = makeCommittee({
      memberIds: ["M1", "M2", "M3"],
      quorumSize: 2,
      visibility: {
        M2: { kind: "collection", name: "priv" },
        M3: { kind: "collection", name: "priv" },
      },
    });
    seedWithPrivateCollection(
      fixture.ledger,
      { k1: "value-1", k2: "value-2" },
      "priv",
      { k2: "private-2" },
    );
    const committee = { fixture, quorumSize: 2 };
    const m1 = fixture.members[0];
    if (m1 === undefined) {
      throw new Error("fixture error: no first member");
    }
    const played = await play(committee, {
      budgets: { portCallMs: CALL_MS, roundMs: 10_000 },
      members: [
        {
          ...m1,
          reader: readerSilentUntil(
            m1.reader,
            new Promise<void>(() => undefined),
          ),
        },
        ...fixture.members.slice(1),
      ],
    });
    const outcome = aborted(played);
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("merge-abort:incomplete-coverage");
    expect(outcome.keys).toEqual(["k1"]);
    expect(outcome.members).toEqual([]);
    expect(outcome.evidence.attendance).toEqual([
      { round: "extraction", ended: "members", absent: ["M1"], pending: [] },
    ]);
    expect(await fixture.target.isPrepared()).toBe(false);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
  });
});

describe("A quorum out of reach ends the run at once", () => {
  test("two silent prepares on four members with quorum three: the run aborts when the third prepare can no longer complete it, naming the two, and calls no one after", async () => {
    const committee = committeeOf(["M1", "M2", "M3", "M4"], 3);
    const fixture = committee.fixture;
    const silent = escrowSilentFor(fixture.target, "prepare", ["M2", "M3"]);
    const calls: string[] = [];
    const watched = new Proxy(silent.escrow, {
      get(escrow, property, receiver) {
        if (property !== "prepare") {
          return Reflect.get(escrow, property, receiver);
        }
        return (...args: unknown[]) => {
          calls.push(String(args[0]));
          return Reflect.apply(
            Reflect.get(escrow, property, escrow),
            escrow,
            args,
          );
        };
      },
    });
    const played = await play(committee, {
      targetLedger: watched,
      budgets: { portCallMs: CALL_MS, roundMs: 10_000 },
    });
    const outcome = aborted(played);
    // M1 prepared, M2 and M3 stayed silent: with M4 alone left, three is out of reach.
    expect(calls).toEqual(["M1", "M2", "M3"]);
    expect(outcome.phase).toBe("migration");
    expect(outcome.reason).toBe("escrow-not-prepared");
    expect(outcome.detail).toBe(
      "1 distinct members prepared the escrow with the endorsed tuple, quorum Q_e = 3",
    );
    // The abort names the members that stayed silent, and not the one it never reached.
    expect(outcome.members).toEqual(["M2", "M3"]);
    expect(outcome.evidence.attendance?.[1]).toEqual({
      round: "prepare",
      ended: "aborted",
      absent: ["M2", "M3"],
      pending: ["M4"],
    });
    expect(await fixture.target.isPrepared()).toBe(false);
    expect(judgeBlame(outcome.evidence, fixture.pubKeyring).size).toBe(0);
    await silent.release();
  });

  test("a silent prepare under a round budget of one call: the round's budget ends the run with budget-exhausted, naming the member", async () => {
    const committee = committeeOf(SEVEN, 5);
    const fixture = committee.fixture;
    const silent = escrowSilentFor(fixture.target, "prepare", ["M3"]);
    const played = await play(committee, {
      targetLedger: silent.escrow,
      budgets: { portCallMs: CALL_MS, roundMs: CALL_MS },
    });
    const outcome = aborted(played);
    expect(outcome.phase).toBe("migration");
    expect(outcome.reason).toBe("budget-exhausted");
    expect(outcome.members).toEqual(["M3"]);
    expect(outcome.detail).toBe(
      "the preparing round ended on its budget (roundMs = 50 ms) with 2 of its quorum 5 prepared: the calls of M3 did not answer within their budget; not called: M4, M5, M6, M7",
    );
    expect(calledMembersOf(played, "prepare")).toEqual(["M1", "M2", "M3"]);
    expect(callsOf(played, "prepare").map((call) => call.outcome)).toEqual([
      "answered",
      "answered",
      "expired",
    ]);
    expect(outcome.evidence.attendance?.[1]).toEqual({
      round: "prepare",
      ended: "aborted",
      absent: ["M3"],
      pending: ["M4", "M5", "M6", "M7"],
    });
    await silent.release();
  });

  test("a member whose publication the log refuses is not one the run does without: the run still aborts before the merge, naming it", async () => {
    // The run does without a silent reader only. A view the log refuses is
    // Byzantine evidence, and a record member without a view in the log for
    // that reason ends the run as it always did.
    const committee = committeeOf(["M1", "M2", "M3"], 2);
    const fixture = committee.fixture;
    const m3 = fixture.members[2];
    if (m3 === undefined) {
      throw new Error("fixture error: no third member");
    }
    const unsigned: ILedgerReader = {
      readerId: m3.reader.readerId,
      sourceLedgerId: m3.reader.sourceLedgerId,
      extractView: async (cfg) => {
        const honest = await m3.reader.extractView(cfg);
        return { ...honest, signature: new Uint8Array(64) };
      },
    };
    const played = await play(committee, {
      budgets: { portCallMs: CALL_MS, roundMs: 10_000 },
      members: [...fixture.members.slice(0, 2), { ...m3, reader: unsigned }],
    });
    const outcome = aborted(played);
    expect(outcome.phase).toBe("consolidation");
    expect(outcome.reason).toBe("absent-members");
    expect(outcome.members).toEqual(["M3"]);
    // Its call did not stay silent: the attendance says so.
    expect(outcome.evidence.attendance).toEqual([
      { round: "extraction", ended: "members", absent: [], pending: [] },
    ]);
    expect(await fixture.target.isPrepared()).toBe(false);
  });
});

describe("The verifier reads the attendance without blame", () => {
  test("a record of a round it cannot read is a finding against nobody, and an evidence that records no round reports none", async () => {
    const committee = committeeOf(SEVEN, 5);
    const fixture = committee.fixture;
    const silent = escrowSilentFor(fixture.target, "prepare", ["M3"]);
    const played = await play(committee, {
      targetLedger: silent.escrow,
      budgets: { portCallMs: CALL_MS, roundMs: 10_000 },
    });
    const outcome = committed(played);
    const keyring = fixture.pubKeyring;
    // An evidence that records no round, as one from before the record existed.
    const { attendance: _recorded, ...rest } = outcome.evidence;
    void _recorded;
    const withoutRecord: EvidenceBundle = rest;
    const older = judgeReport(withoutRecord, keyring);
    expect(older.attendance).toEqual([]);
    expect(older.unattributedFindings).toEqual([]);
    expect(judgeVerifies(withoutRecord, keyring)).toBe(true);
    // A record that cannot be read.
    const unreadable: EvidenceBundle = {
      ...outcome.evidence,
      // A round no run has, an ending no round has, and a name where a list of names belongs.
      attendance: [
        { round: "extraction", ended: "members", absent: [], pending: [] },
        { round: "reaping", ended: "never", absent: ["M1"], pending: "M2" },
      ] as unknown as EvidenceBundle["attendance"],
    };
    const report = judgeReport(unreadable, keyring);
    expect(report.attendance).toEqual([
      { round: "extraction", ended: "members", absent: [], pending: [] },
    ]);
    expect(report.unattributedFindings).toEqual([
      {
        violation: "attendance-malformed",
        detail: "the evidence carries a record of a round that cannot be read",
      },
    ]);
    expect(blamedOf(report)).toEqual([]);
    await silent.release();
  });
});
