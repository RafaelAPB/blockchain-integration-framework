/*
 * The security suite: a deterministic attack matrix over the sizes of the
 * committee and the faults of its members, an oracle that every outcome of
 * the matrix must satisfy, the attacks against the escrow and its approval
 * threshold, attacks that frame a correct member, attacks beyond the
 * corruption budget, and seeded random scripts.
 *
 * The oracle, for every scenario:
 *   - a run ends in a commit or in an abort, and never in a thrown error;
 *   - a committed run delivers exactly the source state (no silent
 *     violation), commits once, after the quorum of approvals, and the
 *     verifier's verdict over its evidence is clean;
 *   - the verifier blames a member only through that member's own valid
 *     signature: nobody correct is ever blamed, and a member that signed a
 *     faulty view is blamed;
 *   - an aborted run leaves the escrow uncommitted.
 *
 * Faults enter through the seams of the driver (the rounds a member takes
 * part in, the views it publishes, the digests it signs, the writer) and
 * through a reader of the source that returns a faulty view.
 */

import { readdirSync, readFileSync } from "fs";
import { resolve } from "path";

import {
  AresMigrationRun,
  AresRunEvent,
  AresRunOptions,
  BLAME_LABELS,
  EscrowDisciplineError,
  InMemoryTargetLedger,
  MemberKeyPair,
  MergeAbortedError,
  MemberPhase,
  QuorumRoundPolicy,
  SignedView,
  StagedPlanTransaction,
  buildMerkleTree,
  buildPlanTree,
  CheckpointRecord,
  agreementRecordDigest,
  checkInvariants,
  checkpointRecordDigest,
  decisionRecordDigest,
  digestConfig,
  mergeViews,
  Endorsement,
  EvidenceBundle,
  judgeBlame,
  judgeReport,
  judgeVerifies,
  keccak256Hashing,
  signDigestHex,
  signEndorsement,
  verifyDigestHex,
  viewHeaderDigest,
} from "../../../main/typescript/index";

import {
  ByzantineReader,
  CommitteeFixture,
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";
import { SeededRandom } from "../utils/ares-fuzz-utils";

/** The source state every scenario migrates. */
const SOURCE_STATE: Readonly<Record<string, string>> = {
  k1: "value-1",
  k2: "value-2",
};

type MemberId = string;

/** A fault in the view a member publishes. */
type ViewFault =
  | "fabricated-value"
  | "foreign-proof"
  | "stale-height"
  | "uncommitted-root"
  | "out-of-scope-key"
  | "dropped-key"
  | "unsigned"
  | "unknown-reader"
  | "equivocation"
  | "crash";

/** The faults that leave a view signed by the faulty member's own key. */
const SIGNED_VIEW_FAULTS: ReadonlySet<ViewFault> = new Set([
  "fabricated-value",
  "foreign-proof",
  "stale-height",
  "uncommitted-root",
  "out-of-scope-key",
  "unknown-reader",
  "equivocation",
]);

/** The deviations a scenario injects. */
interface Script {
  /** Per faulty member, the fault of the view it publishes. */
  readonly views?: Partial<Record<MemberId, ViewFault>>;
  /** Members that take no part in a round: they withhold their signature or their approval. */
  readonly withholds?: {
    readonly config?: readonly MemberId[];
    readonly cStar?: readonly MemberId[];
    readonly dStar?: readonly MemberId[];
    readonly approval?: readonly MemberId[];
  };
  /** Members that sign a digest other than the one of the run. */
  readonly foreignDigests?: {
    readonly config?: readonly MemberId[];
    readonly dStar?: readonly MemberId[];
  };
  /** How the writer deviates. */
  readonly writer?: "off-plan" | "omit";
  /**
   * The source state the scenario migrates. The default state when omitted:
   * the scripts randomize keys, values, empty values, one-key scopes and
   * keys outside ASCII.
   */
  readonly state?: Readonly<Record<string, string>>;
  /** A view a member publishes in the name of another one. */
  readonly framed?: {
    readonly signer: MemberId;
    readonly named: MemberId;
    /** Whether the signer signs the header (false: the view is unsigned). */
    readonly signed: boolean;
  };
}

/** What a scenario must lead to. */
interface Expectation {
  readonly outcome: "committed" | "aborted";
  /** The abort reason, when the run aborts. */
  readonly reason?: RegExp;
  /** Exactly the members the verifier blames. */
  readonly blamed: readonly MemberId[];
  /** Labels that must appear, by member. */
  readonly labels?: ReadonlyArray<readonly [MemberId, string]>;
  /** Labels that must appear, by member, as patterns (when the check that rejects depends on an order). */
  readonly labelPatterns?: ReadonlyArray<readonly [MemberId, RegExp]>;
}

interface Scenario {
  readonly name: string;
  readonly faulty: readonly MemberId[];
  readonly script: Script;
  readonly expects: Expectation;
}

/** A size of committee, with its quorum and its corruption budget. */
interface Committee {
  readonly label: string;
  readonly n: number;
  readonly quorum: number;
  readonly faults: number;
  readonly model: "crash" | "byzantine";
}

const COMMITTEES: readonly Committee[] = [
  { label: "one member", n: 1, quorum: 1, faults: 0, model: "crash" },
  {
    label: "three members, cautious",
    n: 3,
    quorum: 2,
    faults: 1,
    model: "crash",
  },
  {
    label: "four members, Byzantine",
    n: 4,
    quorum: 3,
    faults: 1,
    model: "byzantine",
  },
  {
    label: "five members, cautious",
    n: 5,
    quorum: 3,
    faults: 2,
    model: "crash",
  },
  {
    label: "seven members, Byzantine",
    n: 7,
    quorum: 5,
    faults: 2,
    model: "byzantine",
  },
];

type RunOutcome = Awaited<ReturnType<AresMigrationRun["execute"]>>;
type Report = ReturnType<typeof judgeReport>;

/** What a played scenario hands to the oracle. */
interface Played {
  readonly committee: Committee;
  /** The source state the scenario migrated. */
  readonly source: Readonly<Record<string, string>>;
  readonly fixture: CommitteeFixture;
  readonly outcome: RunOutcome;
  readonly events: readonly AresRunEvent[];
  readonly report: Report;
}

/** The members the verifier blames for a played scenario. */
const blamedOf = (played: Played): readonly MemberId[] => [
  ...judgeBlame(played.outcome.evidence, played.fixture.pubKeyring),
];

/** The blame labels and the escrow findings the matrix produced, for the coverage test. */
const labelsOfTheMatrix = new Set<string>();
const findingsOfTheMatrix = new Set<string>();

const memberIds = (n: number): MemberId[] =>
  Array.from({ length: n }, (_, i) => `M${i + 1}`);

const others = (
  all: readonly MemberId[],
  excluded: readonly MemberId[],
): MemberId[] => all.filter((id) => !excluded.includes(id));

/** The member a scenario faults: the last one. */
const faultyOf = (committee: Committee): MemberId => `M${committee.n}`;

/** The member a scenario frames or contrasts with: the first one. */
const firstOf = (): MemberId => "M1";

function fixtureOf(
  committee: Committee,
  state: Readonly<Record<string, string>>,
): CommitteeFixture {
  const fixture = makeCommittee({
    memberIds: memberIds(committee.n),
    quorumSize: committee.quorum,
  });
  // A computed key is an entry of the state whatever its name.
  seedPublicState(fixture.ledger, Object.fromEntries(Object.entries(state)));
  return fixture;
}

function configOf(committee: Committee): ReturnType<typeof makeConfig> {
  return makeConfig({
    memberIds: memberIds(committee.n),
    quorumSize: committee.quorum,
    adversaryModel: committee.model,
    maxFaults: committee.faults,
  });
}

type ViewEntry = SignedView["entries"][number];

/** A view signed with the key of `signer`. */
function signedViewOf(
  header: SignedView["header"],
  entries: readonly ViewEntry[],
  signer: MemberId,
  keyPairs: Readonly<Record<string, MemberKeyPair>>,
): SignedView {
  const key = keyPairs[signer]?.privateKey;
  if (key === undefined) {
    throw new Error(`fixture: no key for ${signer}`);
  }
  return {
    header,
    signature: signDigestHex(viewHeaderDigest(header), key),
    entries,
  };
}

/** The content of `entries` under the header of `honest`, committed to them and signed. */
function withEntries(
  honest: SignedView,
  entries: readonly ViewEntry[],
  signer: MemberId,
  keyPairs: Readonly<Record<string, MemberKeyPair>>,
): SignedView {
  return signedViewOf(
    {
      ...honest.header,
      viewRoot: buildMerkleTree(
        entries.map((entry) => ({ key: entry.key, value: entry.value })),
      ).root,
    },
    entries,
    signer,
    keyPairs,
  );
}

/** A digest that differs from `digest` in its first character. */
function anotherDigest(digest: string): string {
  return `${digest.charAt(0) === "0" ? "1" : "0"}${digest.slice(1)}`;
}

/** The faulty view a member publishes, by the fault it commits. */
function faultyView(
  fault: Exclude<ViewFault, "equivocation" | "crash">,
  honest: SignedView,
  memberId: MemberId,
  keyPairs: Readonly<Record<string, MemberKeyPair>>,
): SignedView {
  // The first entry of the view is the one the fault is built on; the
  // second one lends its proof.
  const [k1, k2] = honest.entries;
  if (k1 === undefined) {
    throw new Error("fixture: the source holds an entry");
  }
  switch (fault) {
    case "fabricated-value":
      return {
        ...honest,
        entries: honest.entries.map((entry, index) =>
          index === 0 ? { ...entry, value: "forged" } : entry,
        ),
      };
    case "foreign-proof":
      if (k2 === undefined) {
        throw new Error("fixture: the fault needs two entries");
      }
      return {
        ...honest,
        entries: honest.entries.map((entry, index) =>
          index === 0 ? { ...entry, proof: k2.proof } : entry,
        ),
      };
    case "stale-height":
      return signedViewOf(
        { ...honest.header, height: honest.header.height - 1 },
        honest.entries,
        memberId,
        keyPairs,
      );
    case "uncommitted-root":
      return signedViewOf(
        { ...honest.header, stateRoot: anotherDigest(honest.header.stateRoot) },
        honest.entries,
        memberId,
        keyPairs,
      );
    case "out-of-scope-key":
      return withEntries(
        honest,
        [...honest.entries, { key: "kX", value: "x", proof: k1.proof }],
        memberId,
        keyPairs,
      );
    case "dropped-key":
      return withEntries(honest, honest.entries.slice(1), memberId, keyPairs);
    case "unsigned":
      return { ...honest, signature: new Uint8Array(64) };
    case "unknown-reader":
      return signedViewOf(
        { ...honest.header, readerId: "M9" },
        honest.entries,
        memberId,
        keyPairs,
      );
  }
}

/** Plays a scenario over a committee. */
async function play(committee: Committee, scenario: Scenario): Promise<Played> {
  const source = scenario.script.state ?? SOURCE_STATE;
  const fixture = fixtureOf(committee, source);
  const config = configOf(committee);
  const all = memberIds(committee.n);
  const { script } = scenario;
  const injectedViews: SignedView[] = [];

  const members = await Promise.all(
    fixture.members.map(async (member) => {
      const fault = script.views?.[member.memberId];
      if (fault === undefined) {
        return member;
      }
      if (fault === "equivocation") {
        // A second, different header under the member's own name: a sound
        // view of the first entry alone.
        const honest = await member.reader.extractView(config);
        const first = honest.entries[0];
        if (first === undefined) {
          throw new Error("fixture: the source holds an entry");
        }
        injectedViews.push(
          withEntries(honest, [first], member.memberId, fixture.keyPairs),
        );
        return member;
      }
      if (fault === "crash") {
        return {
          ...member,
          reader: new ByzantineReader(member.reader, () => {
            throw new Error("reader crashed");
          }),
        };
      }
      return {
        ...member,
        reader: new ByzantineReader(member.reader, (honest) =>
          faultyView(fault, honest, member.memberId, fixture.keyPairs),
        ),
      };
    }),
  );

  if (script.framed !== undefined) {
    const named = fixture.members.find(
      (member) => member.memberId === script.framed?.named,
    );
    if (named === undefined) {
      throw new Error(`fixture: no member ${script.framed.named}`);
    }
    const honest = await named.reader.extractView(config);
    injectedViews.push(
      script.framed.signed
        ? signedViewOf(
            {
              ...honest.header,
              viewRoot: anotherDigest(honest.header.viewRoot),
            },
            honest.entries,
            script.framed.signer,
            fixture.keyPairs,
          )
        : { ...honest, signature: new Uint8Array(64) },
    );
  }

  // The rounds: the members that take part in a round are the others.
  const round = (withheld: readonly MemberId[] | undefined) =>
    withheld === undefined ? undefined : others(all, withheld);
  const configEndorsementDigests: Record<string, string> = {};
  for (const memberId of script.foreignDigests?.config ?? []) {
    configEndorsementDigests[memberId] = "ab".repeat(32);
  }
  const dStarEndorsementDigests: Record<string, string> = {};
  for (const memberId of script.foreignDigests?.dStar ?? []) {
    dStarEndorsementDigests[memberId] = "cd".repeat(32);
  }
  const writerFault = script.writer;
  const rounds: QuorumRoundPolicy = {
    configEndorsers: round(script.withholds?.config),
    cStarEndorsers: round(script.withholds?.cStar),
    dStarEndorsers: round(script.withholds?.dStar),
    approvers: round(script.withholds?.approval),
  };

  const events: AresRunEvent[] = [];
  const options: AresRunOptions = {
    config,
    members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
    rounds,
    injectedViews,
    configEndorsementDigests,
    dStarEndorsementDigests,
    writer:
      writerFault === undefined
        ? undefined
        : (transaction) => {
            // The second transaction of the plan is the one the writer deviates on.
            if (transaction.index !== 1) {
              return transaction;
            }
            return writerFault === "off-plan"
              ? { ...transaction, value: "tampered" }
              : null;
          },
    invariantObserver: (state) => checkInvariants(state),
    observer: (event) => {
      events.push(event);
    },
  };
  const outcome = await new AresMigrationRun(options).execute();
  const report = judgeReport(outcome.evidence, fixture.pubKeyring);
  for (const entry of report.blame) {
    for (const label of entry.violations) {
      labelsOfTheMatrix.add(label);
    }
  }
  for (const finding of report.escrowFindings) {
    findingsOfTheMatrix.add(finding.violation);
  }
  return { committee, source, fixture, outcome, events, report };
}

/**
 * The oracle: what every scenario must satisfy, whatever its faults.
 * `blamed` is the exact set the verifier must name.
 */
async function oracle(
  played: Played,
  expectations: {
    readonly faulty: readonly MemberId[];
    readonly outcome: "committed" | "aborted";
    readonly blamed: readonly MemberId[];
    readonly reason?: RegExp;
    readonly labels?: ReadonlyArray<readonly [MemberId, string]>;
    readonly labelPatterns?: ReadonlyArray<readonly [MemberId, RegExp]>;
  },
): Promise<void> {
  const { fixture, outcome, events, report, committee } = played;
  const faulty = new Set(expectations.faulty);
  const correct = fixture.members
    .map((member) => member.memberId)
    .filter((id) => !faulty.has(id));

  // Blame goes through valid signatures only: nobody correct is blamed.
  for (const entry of report.blame) {
    if (entry.memberId !== "<unattributable>") {
      expect(faulty.has(entry.memberId)).toBe(true);
    }
  }
  for (const [memberId, label] of expectations.labels ?? []) {
    expect(
      report.blame
        .find((entry) => entry.memberId === memberId)
        ?.violations.includes(label),
    ).toBe(true);
  }
  for (const [memberId, pattern] of expectations.labelPatterns ?? []) {
    expect(
      report.blame
        .find((entry) => entry.memberId === memberId)
        ?.violations.some((label) => pattern.test(label)),
    ).toBe(true);
  }
  const blamed = judgeBlame(outcome.evidence, fixture.pubKeyring);
  expect(blamed.size).toBe(
    new Set(
      report.blame
        .filter((entry) => entry.memberId !== "<unattributable>")
        .map((entry) => entry.memberId),
    ).size,
  );
  for (const memberId of blamed) {
    expect(correct.includes(memberId)).toBe(false);
  }
  // The exact set the verifier must name: nobody correct, and no faulty
  // member missing.
  expect([...blamed].sort()).toEqual([...new Set(expectations.blamed)].sort());

  if (expectations.outcome === "committed") {
    if (outcome.status !== "committed") {
      throw new Error(
        `expected a committed run, got an abort: ${outcome.reason} (${outcome.detail})`,
      );
    }
    // No silent violation: the delivered state is the source state.
    const finalState = await played.fixture.target.finalState();
    expect(
      finalState === null ? null : Object.fromEntries(finalState.entries()),
    ).toEqual({ ...played.source });
    expect(await fixture.target.activationCount()).toBe(1);
    // The commit came after the quorum of approvals, by members that
    // endorsed both digests.
    const approvers = await fixture.target.approvals();
    expect(approvers.length).toBeGreaterThanOrEqual(committee.quorum);
    const endorsedBoth = new Set(
      outcome.evidence.cStarEndorsements
        .map((offer) => offer.memberId)
        .filter((id) =>
          outcome.evidence.dStarEndorsements.some(
            (offer) => offer.memberId === id,
          ),
        ),
    );
    for (const approver of approvers) {
      expect(endorsedBoth.has(approver)).toBe(true);
    }
    // The verifier's verdict over the evidence of a committed run is clean.
    expect(judgeVerifies(outcome.evidence, fixture.pubKeyring)).toBe(true);
    // Every correct member that took part ends committed; one that was
    // left out of the agreement stays idle.
    for (const memberId of correct) {
      const phase = outcome.stateMachines.find(
        (machine) => machine.memberId === memberId,
      )?.phase;
      expect([MemberPhase.Committed, MemberPhase.Idle]).toContain(phase);
    }
  } else {
    if (outcome.status !== "aborted") {
      throw new Error("expected an aborted run, got a commit");
    }
    expect(events.at(-1)?.type).toBe("aborted");
    expect(await fixture.target.activationCount()).toBe(0);
    expect(events.some((event) => event.type === "commit-recorded")).toBe(
      false,
    );
    if (expectations.reason !== undefined) {
      expect(outcome.reason).toMatch(expectations.reason);
    }
  }
}

/** A scenario on the last member of a committee, for the matrix. */
function scenariosFor(committee: Committee): Scenario[] {
  const f = faultyOf(committee);
  const c = firstOf();
  const coalition = memberIds(committee.n).slice(
    committee.n - (committee.faults + 1),
  );
  if (committee.faults === 0) {
    return [
      {
        name: "the honest run commits",
        faulty: [],
        script: {},
        expects: { outcome: "committed", blamed: [] },
      },
    ];
  }
  return [
    {
      name: "a fabricated value is rejected and its author is blamed",
      faulty: [f],
      script: { views: { [f]: "fabricated-value" } },
      expects: {
        outcome: "committed",
        blamed: [f],
        labelPatterns: [
          [
            f,
            /^submitted-invalid-view:(view-root-mismatch|merkle-proof-failure)$/,
          ],
        ],
      },
    },
    {
      name: "the proof of another key is rejected and its author is blamed",
      faulty: [f],
      script: { views: { [f]: "foreign-proof" } },
      expects: {
        outcome: "committed",
        blamed: [f],
        labelPatterns: [
          [
            f,
            /^submitted-invalid-view:(merkle-proof-failure|view-root-mismatch)$/,
          ],
        ],
      },
    },
    {
      name: "a stale height is rejected and its author is blamed",
      faulty: [f],
      script: { views: { [f]: "stale-height" } },
      expects: {
        outcome: "committed",
        blamed: [f],
        labels: [[f, "submitted-invalid-view:wrong-height"]],
      },
    },
    {
      name: "a root the source did not commit is rejected and its author is blamed",
      faulty: [f],
      script: { views: { [f]: "uncommitted-root" } },
      expects: {
        outcome: "committed",
        blamed: [f],
        labels: [[f, "submitted-invalid-view:state-root-not-committed"]],
      },
    },
    {
      name: "a key outside the scope is rejected and its author is blamed",
      faulty: [f],
      script: { views: { [f]: "out-of-scope-key" } },
      expects: {
        outcome: "committed",
        blamed: [f],
        labelPatterns: [
          [
            f,
            /^submitted-invalid-view:(key-outside-scope|merkle-proof-failure|view-root-mismatch)$/,
          ],
        ],
      },
    },
    {
      name: "a sound partial view is no fault",
      faulty: [],
      script: { views: { [f]: "dropped-key" } },
      expects: { outcome: "committed", blamed: [] },
    },
    {
      name: "an unsigned view leaves its reader absent: the run aborts and nobody is blamed",
      faulty: [f],
      script: { views: { [f]: "unsigned" } },
      expects: {
        outcome: "aborted",
        reason: /^absent-members$/,
        blamed: [],
      },
    },
    {
      name: "a header naming a reader outside the keyring is its signer's",
      faulty: [f],
      script: { views: { [f]: "unknown-reader" } },
      expects: {
        outcome: "aborted",
        reason: /^absent-members$/,
        blamed: [f],
        labels: [[f, "submitted-invalid-view:unknown-reader-key"]],
      },
    },
    {
      name: "a second header under a member's own name is its equivocation",
      faulty: [f],
      script: { views: { [f]: "equivocation" } },
      expects: {
        outcome: "committed",
        blamed: [f],
        labels: [[f, "member-equivocation"]],
      },
    },
    {
      name: "a crashed reader aborts the run and nobody is blamed",
      faulty: [f],
      script: { views: { [f]: "crash" } },
      expects: {
        outcome: "aborted",
        reason: /^extraction-failed$/,
        blamed: [],
      },
    },
    {
      name: "a withheld configuration endorsement is listed and the run proceeds",
      faulty: [f],
      script: { withholds: { config: [f] } },
      expects: { outcome: "committed", blamed: [] },
    },
    {
      name: "a withheld endorsement of the view is not evidence",
      faulty: [f],
      script: { withholds: { cStar: [f] } },
      expects: { outcome: "committed", blamed: [] },
    },
    {
      name: "a withheld endorsement of the plan is not evidence",
      faulty: [f],
      script: { withholds: { dStar: [f] } },
      expects: { outcome: "committed", blamed: [] },
    },
    {
      name: "a withheld approval is not evidence",
      faulty: [f],
      script: { withholds: { approval: [f] } },
      expects: { outcome: "committed", blamed: [] },
    },
    {
      name: "a signature on another configuration is a finding against nobody",
      faulty: [f],
      script: { foreignDigests: { config: [f] } },
      expects: { outcome: "committed", blamed: [] },
    },
    {
      name: "a signature on another plan digest is a finding against nobody",
      faulty: [f],
      script: { foreignDigests: { dStar: [f] } },
      expects: { outcome: "committed", blamed: [] },
    },
    {
      name: "a writer staging a transaction outside the plan aborts the run",
      faulty: [],
      script: { writer: "off-plan" },
      expects: {
        outcome: "aborted",
        reason: /staging-refused:proof-invalid/,
        blamed: [],
      },
    },
    {
      name: "a writer omitting a transaction aborts the run before any approval",
      faulty: [],
      script: { writer: "omit" },
      expects: {
        outcome: "aborted",
        reason: /plan-not-fully-staged/,
        blamed: [],
      },
    },
    {
      name: "an unsigned view naming a correct member frames nobody",
      faulty: [f],
      script: { framed: { signer: f, named: c, signed: false } },
      expects: { outcome: "committed", blamed: [] },
    },
    {
      name: "a forged header naming a correct member is its signer's equivocation",
      faulty: [f],
      script: { framed: { signer: f, named: c, signed: true } },
      expects: {
        outcome: "committed",
        blamed: [f],
        labels: [
          [f, "submitted-invalid-view:invalid-signature"],
          [f, "member-equivocation"],
        ],
      },
    },
    {
      name: "beyond the budget: a coalition withholding the plan's endorsement aborts the run",
      faulty: coalition,
      script: { withholds: { dStar: coalition } },
      expects: {
        outcome: "aborted",
        reason: /insufficient valid endorsements of d\*/,
        blamed: [],
      },
    },
    {
      name: "beyond the budget: a coalition signing another plan digest aborts the run",
      faulty: coalition,
      script: { foreignDigests: { dStar: coalition } },
      expects: {
        outcome: "aborted",
        reason: /insufficient valid endorsements of d\*/,
        blamed: [],
      },
    },
    {
      name: "a coalition of f members approving alone cannot commit",
      faulty: coalition.slice(0, committee.faults),
      script: {
        withholds: {
          approval: others(
            memberIds(committee.n),
            coalition.slice(0, committee.faults),
          ),
        },
      },
      expects: {
        outcome: "aborted",
        reason: /approval/,
        blamed: [],
      },
    },
    {
      name: "beyond the budget: fabricated values from a coalition never reach the target",
      faulty: coalition,
      script: {
        views: Object.fromEntries(
          coalition.map((id) => [id, "fabricated-value" as const]),
        ),
      },
      expects: {
        outcome: "committed",
        blamed: coalition,
      },
    },
  ];
}

describe.each(COMMITTEES)(
  "Attack matrix on a committee of $label",
  (committee) => {
    test.each(
      scenariosFor(committee).map(
        (scenario) => [scenario.name, scenario] as const,
      ),
    )(
      "%s",
      async (_name, scenario) => {
        const played = await play(committee, scenario);
        await oracle(played, { ...scenario.expects, faulty: scenario.faulty });
      },
      60_000,
    );
  },
);

/**
 * A random source state: one to four keys, each ASCII, or outside ASCII,
 * or named like a member of Object.prototype; values that may be empty.
 */
function randomState(random: SeededRandom): Map<string, string> {
  const state = new Map<string, string>();
  const count = random.int(1, 4);
  while (state.size < count) {
    const kind = random.int(0, 2);
    const key =
      kind === 0
        ? `key-${random.string(random.int(1, 4))}`
        : kind === 1
          ? random.pick([
              "clé",
              "ключ",
              "\u00e9",
              "\u0301",
              "\ud83d\udd11",
              "\u00f1",
            ])
          : random.pick([
              "constructor",
              "__proto__",
              "toString",
              "hasOwnProperty",
            ]);
    if (!state.has(key)) {
      const ascii = random.string(random.int(0, 8));
      state.set(key, random.bool(0.2) ? `\u00e9${ascii}` : ascii);
    }
  }
  return state;
}

/**
 * The view faults a state allows: a proof of another key needs a second
 * entry to lend it.
 */
function viewFaultsFor(
  state: Map<string, string> | undefined,
  faults: readonly ViewFault[],
): ViewFault[] {
  if ((state?.size ?? 2) >= 2) {
    return [...faults];
  }
  return faults.filter((fault) => fault !== "foreign-proof");
}

/** Every k-combination of a list. */
function combinations<T>(
  items: readonly T[],
  k: number,
): readonly (readonly T[])[] {
  if (k === 0) {
    return [[]];
  }
  if (items.length < k) {
    return [];
  }
  const [head, ...tail] = items;
  return [
    ...combinations(tail, k - 1).map((rest) => [head as T, ...rest]),
    ...combinations(tail, k),
  ];
}

describe("The approval threshold of the escrow", () => {
  const transactions = [
    { layer: 0, key: "k1", value: "value-1" },
    { layer: 0, key: "k2", value: "value-2" },
  ];
  const tree = buildPlanTree(keccak256Hashing, transactions);
  const cStar = `0x${"ab".repeat(32)}`;

  /** An prepared escrow with the whole plan staged, for a committee and a quorum. */
  async function stagedEscrow(committee: readonly MemberId[], quorum: number) {
    const escrow = new InMemoryTargetLedger({
      ledgerId: "mock-target",
      committee,
      quorum,
    });
    // Preparing is an act of the quorum.
    for (const member of committee.slice(0, quorum)) {
      await escrow.prepare(
        member,
        cStar,
        tree.root,
        tree.leafCount,
        tree.depth,
      );
    }
    for (const transaction of tree.transactions) {
      await escrow.stage(
        cStar,
        tree.root,
        transaction as StagedPlanTransaction,
      );
    }
    return escrow;
  }

  async function refusal(call: Promise<unknown>): Promise<string> {
    try {
      await call;
    } catch (error) {
      if (error instanceof EscrowDisciplineError) {
        return error.violation;
      }
      throw error;
    }
    throw new Error("expected the escrow to refuse");
  }

  const record = {
    cStar,
    cStarEndorsements: [],
    dStar: tree.root,
    dStarEndorsements: [],
    finalCheckpoint: `0x${"ef".repeat(32)}`,
  };

  test.each([
    [1, 1],
    [3, 2],
    [4, 3],
    [5, 3],
    [7, 5],
  ] as const)(
    "n=%i, Q_e=%i: every coalition below the quorum is refused, every quorum commits",
    async (n, quorum) => {
      const committee = memberIds(n);
      // A coalition of Q_e - 1 members: every such coalition is refused.
      for (const coalition of combinations(committee, quorum - 1)) {
        const escrow = await stagedEscrow(committee, quorum);
        for (const member of coalition) {
          await escrow.approve(member, cStar, tree.root);
        }
        expect(await refusal(escrow.commit(record))).toBe(
          "commit-without-quorum",
        );
        expect(await escrow.activationCount()).toBe(0);
        // A second approval by the same members counts for nothing.
        for (const member of coalition) {
          expect(await refusal(escrow.approve(member, cStar, tree.root))).toBe(
            "already-approved",
          );
        }
        expect(await refusal(escrow.commit(record))).toBe(
          "commit-without-quorum",
        );
      }
      // A coalition of Q_e distinct members: the commit executes, once.
      for (const coalition of combinations(committee, quorum)) {
        const escrow = await stagedEscrow(committee, quorum);
        for (const member of coalition) {
          await escrow.approve(member, cStar, tree.root);
        }
        await escrow.commit(record);
        expect(await escrow.activationCount()).toBe(1);
        expect([...(await escrow.approvals())]).toEqual([...coalition]);
        expect(await refusal(escrow.commit(record))).toBe("already-committed");
      }
    },
    60_000,
  );

  test("the escrow refuses approvals and commits from outside its rules", async () => {
    const committee = memberIds(3);
    const escrow = await stagedEscrow(committee, 2);
    expect(await refusal(escrow.approve("M9", cStar, tree.root))).toBe(
      "not-a-member",
    );
    expect(
      await refusal(escrow.approve("M1", cStar, `0x${"11".repeat(32)}`)),
    ).toBe("labels-mismatch");
    expect(
      await refusal(escrow.approve("M1", `0x${"11".repeat(32)}`, tree.root)),
    ).toBe("labels-mismatch");
    // No approval yet: the quorum is the first rule a commit trips.
    expect(await refusal(escrow.commit(record))).toBe("commit-without-quorum");
    // A member prepares a tuple once, and only a member prepares.
    expect(
      await refusal(
        escrow.prepare("M1", cStar, tree.root, tree.leafCount, tree.depth),
      ),
    ).toBe("already-prepared");
    expect(
      await refusal(
        escrow.prepare("M9", cStar, tree.root, tree.leafCount, tree.depth),
      ),
    ).toBe("not-a-member");
    expect(
      await refusal(
        escrow.prepare(
          "M3",
          "not a label",
          tree.root,
          tree.leafCount,
          tree.depth,
        ),
      ),
    ).toBe("invalid-prepare");
    expect(
      await refusal(
        escrow.prepare("M3", cStar, tree.root, tree.leafCount, tree.depth + 1),
      ),
    ).toBe("invalid-prepare");
    // An prepare of another tuple by one member is recorded, and prepares nothing.
    await escrow.prepare(
      "M3",
      `0x${"22".repeat(32)}`,
      tree.root,
      tree.leafCount,
      tree.depth,
    );
    expect(await escrow.preparedPair()).toEqual({ cStar, dStar: tree.root });
    expect(
      await escrow.preparers(
        `0x${"22".repeat(32)}`,
        tree.root,
        tree.leafCount,
        tree.depth,
      ),
    ).toEqual(["M3"]);
    await escrow.approve("M1", cStar, tree.root);
    await escrow.approve("M2", cStar, tree.root);
    expect(
      await refusal(
        escrow.commit({ ...record, dStar: `0x${"33".repeat(32)}` }),
      ),
    ).toBe("labels-mismatch");
    await escrow.commit(record);
    expect(await refusal(escrow.approve("M3", cStar, tree.root))).toBe(
      "staging-after-commit",
    );
    expect(await refusal(escrow.commit(record))).toBe("already-committed");
    expect(
      await refusal(
        escrow.prepare("M2", cStar, tree.root, tree.leafCount, tree.depth),
      ),
    ).toBe("staging-after-commit");
    expect(
      Object.fromEntries((await escrow.finalState())?.entries() ?? []),
    ).toEqual({
      k1: "value-1",
      k2: "value-2",
    });
  });

  test("an incomplete plan is never committed, whatever the approvals", async () => {
    const committee = memberIds(3);
    const escrow = new InMemoryTargetLedger({
      ledgerId: "mock-target",
      committee,
      quorum: 2,
    });
    for (const member of committee.slice(0, 2)) {
      await escrow.prepare(
        member,
        cStar,
        tree.root,
        tree.leafCount,
        tree.depth,
      );
    }
    await escrow.stage(
      cStar,
      tree.root,
      tree.transactions[0] as StagedPlanTransaction,
    );
    for (const member of committee) {
      await escrow.approve(member, cStar, tree.root);
    }
    expect(await refusal(escrow.commit(record))).toBe("plan-not-fully-staged");
    expect(await escrow.activationCount()).toBe(0);
  });
});

describe("Seeded random scripts on five members", () => {
  const committee = COMMITTEES[3] as Committee;
  const all = memberIds(committee.n);

  test("40 scripts: no silent violation, no false accusation, every signed faulty view blamed", async () => {
    const faults: ViewFault[] = [
      "fabricated-value",
      "foreign-proof",
      "stale-height",
      "uncommitted-root",
      "out-of-scope-key",
      "dropped-key",
      "unsigned",
      "unknown-reader",
      "equivocation",
      "crash",
    ];
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = new SeededRandom(seed);
      // Every other script migrates a random state: one to four keys, ASCII
      // or not, named like a member of Object.prototype or not, with
      // values that may be empty.
      const state = seed % 2 === 0 ? randomState(random) : undefined;
      const faulty = random.pick(
        combinations(all, random.int(0, committee.faults)),
      ) as MemberId[];
      /** The rounds a member withholds from, built as the script chooses. */
      type Withheld = {
        -readonly [K in keyof NonNullable<Script["withholds"]>]: NonNullable<
          Script["withholds"]
        >[K];
      };
      type Foreign = {
        -readonly [K in keyof NonNullable<
          Script["foreignDigests"]
        >]: NonNullable<Script["foreignDigests"]>[K];
      };
      const views: Partial<Record<MemberId, ViewFault>> = {};
      const withholds: Withheld = {};
      const foreign: Foreign = {};
      for (const memberId of faulty) {
        const choice = random.int(0, 6);
        if (choice <= 2) {
          views[memberId] = random.pick(viewFaultsFor(state, faults));
        } else if (choice === 3) {
          withholds[
            random.pick(["config", "cStar", "dStar", "approval"] as const)
          ] = [memberId];
        } else if (choice === 4) {
          foreign[random.pick(["config", "dStar"] as const)] = [memberId];
        } else if (choice === 5) {
          views[memberId] = random.pick(
            viewFaultsFor(state, [...SIGNED_VIEW_FAULTS]),
          );
        } else {
          withholds.config = [memberId];
          foreign.dStar = [memberId];
        }
      }
      const script: Script = {
        state: state === undefined ? undefined : Object.fromEntries(state),
        views,
        withholds,
        foreignDigests: foreign,
        writer: random.bool(0.2)
          ? random.pick(["off-plan", "omit"] as const)
          : undefined,
      };
      const played = await play(committee, {
        name: `seed ${seed}`,
        faulty,
        script,
        expects: { outcome: "committed", blamed: [] },
      });
      // The oracle with the exact blame: the members whose signed faulty
      // view is in the evidence.
      const signedInEvidence = new Set<MemberId>();
      for (const memberId of faulty) {
        const fault = views[memberId];
        if (fault === undefined || !SIGNED_VIEW_FAULTS.has(fault)) {
          continue;
        }
        const inEvidence = [
          ...played.outcome.evidence.acceptedViews,
          ...played.outcome.evidence.rejectedViews.map((record) => record.view),
        ].some((view) =>
          verifyDigestHex(
            viewHeaderDigest(view.header),
            view.signature,
            played.fixture.pubKeyring[memberId] as Uint8Array,
          ),
        );
        if (inEvidence) {
          signedInEvidence.add(memberId);
        }
      }
      const aborted = played.outcome.status === "aborted";
      // The exact blame is checked below against the signed faulty views.
      await oracle(played, {
        faulty,
        outcome: aborted ? "aborted" : "committed",
        blamed: [...blamedOf(played)],
      });
      // Completeness: a member whose signed faulty view is in the evidence
      // is blamed.
      const blamed = judgeBlame(
        played.outcome.evidence,
        played.fixture.pubKeyring,
      );
      for (const memberId of signedInEvidence) {
        expect(blamed.has(memberId)).toBe(true);
      }
      // Silence and signatures that verify under no digest blame nobody.
      for (const memberId of blamed) {
        expect(
          signedInEvidence.has(memberId) || faulty.includes(memberId),
        ).toBe(true);
      }
    }
  }, 120_000);
});

/**
 * The verifier over tampered evidence. A bundle is a set of signed
 * artifacts; a tampering either forges what a member signed, or breaks an
 * artifact. Each is named by its label, and it is attributed to a member
 * only when that member's key signs the tampered artifact.
 */
async function committedEvidenceOfFive(): Promise<Played> {
  const committee = COMMITTEES[3] as Committee;
  return play(committee, {
    name: "the honest run",
    faulty: [],
    script: {},
    expects: { outcome: "committed", blamed: [] },
  });
}

describe("The verifier names each tampering of the evidence", () => {
  let played: Played;
  const NOBODY = "<unattributable>";
  /**
   * An endorsement that the key of `memberId` signs over `digest`, in the
   * run of `run` (the evidence's run unless the test tampers with it).
   */
  const signedBy = (
    memberId: MemberId,
    digest: string,
    run: string = played.outcome.evidence.cfgDigest,
  ): { readonly memberId: string; readonly signature: Uint8Array } => ({
    memberId,
    signature: signEndorsement(
      run,
      digest,
      (played.fixture.keyPairs[memberId] as MemberKeyPair).privateKey,
    ),
  });
  const garbage = (memberId: MemberId): Endorsement => ({
    memberId,
    signature: new Uint8Array(64),
  });
  const signedCheckpoint = (
    fields: {
      index: number;
      layerDigest: string;
      processedPrefixDigest: string;
      dStar: string;
    },
    memberId: MemberId = "M1",
  ) => ({
    ...fields,
    recordedBy: memberId,
    signature: signDigestHex(
      checkpointRecordDigest(fields),
      (played.fixture.keyPairs[memberId] as MemberKeyPair).privateKey,
    ),
  });
  /** The blame a tampered bundle draws, as `member: labels`. */
  const blameOf = (tampered: EvidenceBundle): string[] =>
    judgeReport(tampered, played.fixture.pubKeyring)
      .blame.map((entry) => `${entry.memberId}: ${entry.violations.join(", ")}`)
      .sort();
  const decision = {
    conflictKey: "k1",
    chosenReaderId: "M1",
    chosenValue: "value-1",
    cfgDigest: "ab".repeat(32),
  };

  beforeAll(async () => {
    played = await committedEvidenceOfFive();
  });

  test("the starting point is a clean committed run", () => {
    expect(played.outcome.status).toBe("committed");
    expect(blameOf(played.outcome.evidence)).toEqual([]);
    expect(
      judgeVerifies(played.outcome.evidence, played.fixture.pubKeyring),
    ).toBe(true);
    expect(played.outcome.evidence.checkpoints.length).toBeGreaterThan(0);
  });

  test("endorsed-non-recomputable-config: the members whose keys sign a digest that is not the configuration's", () => {
    const digest = "ab".repeat(32);
    // The endorsements are bound to the run the bundle now claims.
    const tampered: EvidenceBundle = {
      ...played.outcome.evidence,
      cfgDigest: digest,
      configEndorsements: ["M1", "M2", "M3"].map((id) =>
        signedBy(id, digest, digest),
      ),
    };
    // The endorsements of c*, d* and of the record were made for the true
    // configuration: under the tampered one they bind nobody.
    expect(blameOf(tampered)).toEqual([
      // The leader's signature on the agreement record was made for the true
      // configuration as well.
      `${NOBODY}: agreement-record-signature-invalid, endorsed-digest-mismatch-cstar, plan-endorsement-invalid, claimed-endorsement-invalid-cstar`,
      "M1: endorsed-non-recomputable-config",
      "M2: endorsed-non-recomputable-config",
      "M3: endorsed-non-recomputable-config",
    ]);
    // With signatures that verify under no key, the same tampering binds nobody.
    // The endorsements of c*, d* and of the record bind nobody under the
    // tampered configuration, as above; the leader's signature on the
    // agreement record is in that case the one the honest run made.
    expect(
      blameOf({ ...tampered, configEndorsements: ["M1", "M2"].map(garbage) }),
    ).toEqual([
      `${NOBODY}: endorsed-non-recomputable-config, invalid-config-endorsement, agreement-record-signature-invalid, endorsed-digest-mismatch-cstar, plan-endorsement-invalid, claimed-endorsement-invalid-cstar`,
    ]);
  });

  test("malformed-rejected-view-record, malformed-decision-record, malformed-checkpoint-record: unreadable artifacts bind nobody", () => {
    expect(
      blameOf({ ...played.outcome.evidence, rejectedViews: [null as never] }),
    ).toEqual([`${NOBODY}: malformed-rejected-view-record`]);
    expect(
      blameOf({
        ...played.outcome.evidence,
        failedDecisions: [
          {
            record: {} as never,
            endorsements: [signedBy("M1", "ab".repeat(32))],
            quorumMet: false,
          },
        ],
      }),
    ).toEqual([`${NOBODY}: malformed-decision-record`]);
    expect(
      blameOf({ ...played.outcome.evidence, checkpoints: [null as never] }),
    ).toEqual([`${NOBODY}: malformed-checkpoint-record`]);
  });

  test("invalid-decision-endorsement: an endorsement of a decision that does not verify binds nobody", () => {
    const tampered: EvidenceBundle = {
      ...played.outcome.evidence,
      failedDecisions: [
        { record: decision, endorsements: [garbage("M1")], quorumMet: false },
      ],
    };
    expect(blameOf(tampered)).toEqual([
      `${NOBODY}: invalid-decision-endorsement`,
    ]);
  });

  test("endorsed-decision-wrong-config: a decision signed under another configuration binds its signers", () => {
    const tampered: EvidenceBundle = {
      ...played.outcome.evidence,
      failedDecisions: [
        {
          record: decision,
          endorsements: ["M1", "M2"].map((id) =>
            signedBy(id, decisionRecordDigest(decision)),
          ),
          quorumMet: false,
        },
      ],
    };
    // No conflict exists in the evidence, so the decision also falls outside the accepted views.
    expect(blameOf(tampered)).toEqual([
      "M1: endorsed-decision-wrong-config, endorsed-decision-outside-accepted-views",
      "M2: endorsed-decision-wrong-config, endorsed-decision-outside-accepted-views",
    ]);
  });

  test("endorsed-decision-outside-accepted-views and claimed-quorum-does-not-recompute bind the signers, and only them", () => {
    const record = {
      ...decision,
      cfgDigest: played.outcome.evidence.cfgDigest,
    };
    const tampered: EvidenceBundle = {
      ...played.outcome.evidence,
      failedDecisions: [
        {
          record,
          endorsements: [
            signedBy("M1", decisionRecordDigest(record)),
            garbage("M2"),
          ],
          quorumMet: true,
        },
      ],
    };
    expect(blameOf(tampered)).toEqual([
      `${NOBODY}: invalid-decision-endorsement`,
      "M1: endorsed-decision-outside-accepted-views, claimed-quorum-does-not-recompute",
    ]);
    expect(judgeVerifies(tampered, played.fixture.pubKeyring)).toBe(false);
  });

  test("endorsed-unreproducible-cstar: truncated evidence binds nobody; the finding is recorded against nobody", () => {
    // The views are gone from the evidence: the merge aborts for lack of
    // coverage, which is no member's doing. Every c* endorsement verifies
    // over the stated c*, and nobody is blamed for it.
    const tampered: EvidenceBundle = {
      ...played.outcome.evidence,
      acceptedViews: [],
    };
    const report = judgeReport(tampered, played.fixture.pubKeyring);
    expect(report.recompute.mergeAbortKind).toBe("incomplete-coverage");
    expect(
      report.blame.filter((entry) =>
        entry.violations.includes("endorsed-unreproducible-cstar"),
      ),
    ).toEqual([]);
    // Changed on 2026-12-05: before, every member was asked to prepare and to
    // approve, and this list held the one finding; now a round of the escrow
    // ends once its quorum is in, so each member the quorum did not need is
    // left pending in both rounds: findings against nobody, which do not
    // affect the verdict.
    const attendance = report.unattributedFindings.filter((finding) =>
      ["member-pending", "member-absent"].includes(finding.violation),
    );
    expect(attendance).toEqual([
      {
        violation: "member-pending",
        detail:
          "M4 was still pending when the prepare round ended at its quorum: it was not called",
      },
      {
        violation: "member-pending",
        detail:
          "M5 was still pending when the prepare round ended at its quorum: it was not called",
      },
      {
        violation: "member-pending",
        detail:
          "M4 was still pending when the approval round ended at its quorum: it was not called",
      },
      {
        violation: "member-pending",
        detail:
          "M5 was still pending when the approval round ended at its quorum: it was not called",
      },
    ]);
    expect(
      report.unattributedFindings.filter(
        (finding) => !attendance.includes(finding),
      ),
    ).toEqual([
      {
        violation: "endorsed-unreproducible-cstar",
        detail: expect.stringContaining("incomplete-coverage"),
      },
    ]);
    expect(judgeVerifies(tampered, played.fixture.pubKeyring)).toBe(false);
  });

  test("endorsed-digest-mismatch-cstar: a member signing another digest in place of c* is named, the others are not", () => {
    const other = "cd".repeat(32);
    const honest = played.outcome.evidence.cStarEndorsements;
    const tampered: EvidenceBundle = {
      ...played.outcome.evidence,
      cStarDigest: other,
      cStarEndorsements: [signedBy("M2", other), ...honest],
    };
    const labels = blameOf(tampered);
    const mismatches = labels.filter((line) =>
      line.includes("endorsed-digest-mismatch-cstar"),
    );
    expect(mismatches.filter((line) => line.startsWith("M"))).toEqual([
      "M2: endorsed-digest-mismatch-cstar",
    ]);
    expect(mismatches.some((line) => line.startsWith(NOBODY))).toBe(true);
    expect(judgeVerifies(tampered, played.fixture.pubKeyring)).toBe(false);
  });

  test("a view that misses a scope key cannot be consolidated: the merge aborts, and nobody is blamed for it", () => {
    const base = played.outcome.evidence;
    const incomplete = base.acceptedViews.map((view) => ({
      ...view,
      entries: view.entries.filter((entry) => entry.key !== "k2"),
    }));
    expect(() =>
      mergeViews({
        acceptedViews: incomplete,
        cfg: base.config,
        decisions: [],
      }),
    ).toThrow(MergeAbortedError);
    const tampered: EvidenceBundle = { ...base, acceptedViews: incomplete };
    const report = judgeReport(tampered, played.fixture.pubKeyring);
    expect(
      report.blame.filter((entry) =>
        entry.violations.includes("endorsed-unreproducible-cstar"),
      ),
    ).toEqual([]);
    expect(
      report.unattributedFindings.map((finding) => finding.violation),
    ).toContain("endorsed-unreproducible-cstar");
    expect(judgeVerifies(tampered, played.fixture.pubKeyring)).toBe(false);
  });

  test("checkpoint-without-consolidated-view and checkpoint-without-computable-plan: checkpoints with no plan to check them against are their recorder's", () => {
    const base = played.outcome.evidence;
    // The views are gone: no consolidated view, so no plan.
    const withoutView = judgeReport(
      { ...base, acceptedViews: [] },
      played.fixture.pubKeyring,
    );
    expect(withoutView.recompute.mergeAborted).toBe(true);
    expect(
      withoutView.blame.find((entry) => entry.memberId === "M1")?.violations,
    ).toContain("checkpoint-without-consolidated-view");
    expect(withoutView.predicates.checkpointIntegrity).toBe(false);
    // The configuration now asks for a migration granularity the plan cannot build.
    const config = { ...base.config, migrationGranularity: "full" as const };
    const withoutPlan = judgeReport(
      { ...base, config, cfgDigest: digestConfig(config) },
      played.fixture.pubKeyring,
    );
    expect(withoutPlan.recompute.expectedPlanSize).toBeNull();
    expect(
      withoutPlan.blame
        .find((entry) => entry.memberId === "M1")
        ?.violations.includes("checkpoint-without-computable-plan"),
    ).toBe(true);
    expect(withoutPlan.predicates.checkpointIntegrity).toBe(false);
  });

  test("reader-outside-agreement: a view a member outside the agreement record signed is a finding against nobody", () => {
    const base = played.outcome.evidence;
    // The agreement no longer counts M1: its config endorsement is gone.
    const withoutM1: EvidenceBundle = {
      ...base,
      configEndorsements: base.configEndorsements.filter(
        (offer) => offer.memberId !== "M1",
      ),
    };
    const report = judgeReport(withoutM1, played.fixture.pubKeyring);
    // M1's view was merged, and M1 agreed to nothing as far as the evidence
    // shows: the run did not agree, and nobody is accused of it.
    expect(report.predicates.agreement).toBe(false);
    expect(report.blame.map((entry) => entry.memberId)).not.toContain("M1");
    expect(
      report.unattributedFindings.map((finding) => finding.violation),
    ).toContain("reader-outside-agreement");
    expect(judgeVerifies(withoutM1, played.fixture.pubKeyring)).toBe(false);
  });

  test("a second checkpoint for a layer index is its signer's, and fails integrity whoever signed the first", () => {
    const base = played.outcome.evidence;
    const first = base.checkpoints[0];
    const second = base.checkpoints[1];
    if (first === undefined || second === undefined) {
      throw new Error("the run recorded two checkpoints");
    }
    // A false checkpoint at the index of the second layer, signed by M2.
    const duplicate = signedCheckpoint(
      { ...second, processedPrefixDigest: "cd".repeat(32) },
      "M2",
    );
    const report = judgeReport(
      { ...base, checkpoints: [...base.checkpoints, duplicate] },
      played.fixture.pubKeyring,
    );
    expect(report.predicates.checkpointIntegrity).toBe(false);
    // The duplicate is M2's; and a checkpoint is the leader's, so a
    // checkpoint of M2 fails under its name for that as well.
    expect(
      report.blame.find((entry) => entry.memberId === "M2")?.violations,
    ).toEqual(["duplicate-checkpoint", "checkpoint-not-signed-by-leader"]);
    // Without a signature any key verifies, it binds nobody.
    const forged = {
      ...second,
      recordedBy: "M9",
      processedPrefixDigest: "cd".repeat(32),
      signature: new Uint8Array(64),
    };
    const unattributed = judgeReport(
      { ...base, checkpoints: [...base.checkpoints, forged] },
      played.fixture.pubKeyring,
    );
    expect(unattributed.predicates.checkpointIntegrity).toBe(false);
    expect(unattributed.blame.map((entry) => entry.memberId)).toEqual([NOBODY]);
    // A gap fails integrity as well: the checkpoint of the first layer is missing.
    expect(
      judgeReport(
        { ...base, checkpoints: base.checkpoints.slice(1) },
        played.fixture.pubKeyring,
      ).predicates.checkpointIntegrity,
    ).toBe(false);
  });

  test("checkpoints: a layer digest, a prefix digest or an index the recorder did not commit to, under its key", () => {
    const base = played.outcome.evidence;
    const first = base.checkpoints[0];
    if (first === undefined) {
      throw new Error("the run recorded a checkpoint");
    }
    const layer = signedCheckpoint({ ...first, layerDigest: "ab".repeat(32) });
    expect(blameOf({ ...base, checkpoints: [layer] })).toEqual([
      "M1: checkpoint-layer-mismatch",
    ]);
    const prefix = signedCheckpoint({
      ...first,
      processedPrefixDigest: "cd".repeat(32),
    });
    expect(blameOf({ ...base, checkpoints: [prefix] })).toEqual([
      "M1: invalid-checkpoint",
    ]);
    const beyond = signedCheckpoint({
      index: 99,
      layerDigest: "ab".repeat(32),
      processedPrefixDigest: "cd".repeat(32),
      dStar: first.dStar,
    });
    expect(
      blameOf({ ...base, checkpoints: [...base.checkpoints, beyond] }),
    ).toEqual(["M1: checkpoint-beyond-plan"]);
    // The same forgeries without the recorder's key bind nobody.
    const forged = { ...first, layerDigest: "ab".repeat(32) };
    // A checkpoint no key signs is nobody's, and not the leader's either.
    expect(blameOf({ ...base, checkpoints: [forged] })).toEqual([
      `${NOBODY}: checkpoint-layer-mismatch, checkpoint-not-signed-by-leader`,
    ]);
  });

  test("the leader's signature: on the agreement record, and on every checkpoint", () => {
    const base = played.outcome.evidence;
    const recordDigest = agreementRecordDigest(
      base.cfgDigest,
      base.configEndorsements,
    );
    const keyOf = (memberId: MemberId): Buffer =>
      (played.fixture.keyPairs[memberId] as MemberKeyPair).privateKey;
    // Without the signature on the agreement record, a committed run stands
    // on endorsements alone.
    expect(blameOf({ ...base, agreement: null })).toEqual([
      `${NOBODY}: agreement-record-not-signed`,
    ]);
    // Signed by another member of the committee, and by no key at all.
    expect(
      blameOf({
        ...base,
        agreement: {
          leaderId: "M2",
          signature: signDigestHex(recordDigest, keyOf("M2")),
        },
      }),
    ).toEqual(["M2: agreement-record-not-signed-by-leader"]);
    expect(
      blameOf({
        ...base,
        agreement: { leaderId: "M1", signature: new Uint8Array(64) },
      }),
    ).toEqual([`${NOBODY}: agreement-record-signature-invalid`]);

    // A checkpoint is the leader's, and counts the plan the run endorsed.
    const first = base.checkpoints[0];
    if (first === undefined) {
      throw new Error("the run recorded a checkpoint");
    }
    const withFirst = (checkpoint: CheckpointRecord): EvidenceBundle => ({
      ...base,
      checkpoints: [checkpoint, ...base.checkpoints.slice(1)],
    });
    expect(blameOf(withFirst(signedCheckpoint(first, "M2")))).toEqual([
      "M2: checkpoint-not-signed-by-leader",
    ]);
    expect(
      blameOf(
        withFirst(signedCheckpoint({ ...first, dStar: "ab".repeat(32) }, "M1")),
      ),
    ).toEqual(["M1: checkpoint-plan-mismatch"]);
  });
});

describe("Coverage of the labels", () => {
  test("every blame label of the verifier is named in a test, save the defensive ones listed here", () => {
    // The labels the verifier can name a member under are the closed list
    // its blame accumulator takes: no other label can be produced.
    const labels: readonly string[] = Object.values(BLAME_LABELS);
    // A label is named when a test writes it as a whole word.
    const tests = readdirSync(__dirname)
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => readFileSync(resolve(__dirname, name), "utf8"))
      .join("\n");
    const named = (label: string): boolean =>
      new RegExp(`(^|[^a-z-])${label}([^a-z-]|$)`, "m").test(tests) ||
      labelsOfTheMatrix.has(label);
    const produced = labels;
    expect(produced.filter((label) => !named(label))).toEqual([]);
    // A new label must be named here as well.
    expect(labels.length).toBe(29);
    // Everything the matrix produced is a label the verifier may name: a
    // view's label carries the reason of its rejection after the colon.
    for (const label of labelsOfTheMatrix) {
      expect(
        labels.includes(label) ||
          /^submitted-invalid-view:[a-z-]+$/.test(label),
      ).toBe(true);
    }
    // The scenarios built to draw a label do draw it.
    for (const label of [
      "member-equivocation",
      "submitted-invalid-view:wrong-height",
      "submitted-invalid-view:state-root-not-committed",
    ]) {
      expect(labelsOfTheMatrix.has(label)).toBe(true);
    }
    // No scenario of the matrix makes the escrow execute a commit its rules
    // refuse: the escrow findings come from tampered evidence, in the
    // judge's own suite.
    expect([...findingsOfTheMatrix]).toEqual([]);
    // The label the verifier builds from the reason of a rejected view.
    expect(named("submitted-invalid-view:")).toBe(true);
  });

  test("every rejection reason of a view is named in a test", () => {
    const reader = readFileSync(
      resolve(__dirname, "../../../main/typescript/ledger-reader.ts"),
      "utf8",
    );
    const reasons = [...reader.matchAll(/^\s*\| "([a-z-]+)";?$/gm)].map(
      (match) => match[1] ?? "",
    );
    const tests = readdirSync(__dirname)
      .filter((name) => name.endsWith(".test.ts"))
      .map((name) => readFileSync(resolve(__dirname, name), "utf8"))
      .join("\n");
    for (const reason of reasons) {
      expect(tests.includes(reason)).toBe(true);
    }
    // A new rejection reason is named in a test and counted here.
    expect(reasons.length).toBe(11);
  });
});
