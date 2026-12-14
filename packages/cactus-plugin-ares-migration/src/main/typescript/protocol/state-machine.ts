/*
 * Per-member state machine (Figure fig:stages).
 *
 * Idle -> Invited -> Endorsed -> Extracting -> Consolidating -> Migrating ->
 * Committed, with a checkpoint self-loop in Migrating, failure transitions
 * from any active phase to Aborted (carrying an evidence record), and the
 * return Aborted -> Idle after an abort.
 */

export enum MemberPhase {
  Idle = "Idle",
  Invited = "Invited",
  Endorsed = "Endorsed",
  Extracting = "Extracting",
  Consolidating = "Consolidating",
  Migrating = "Migrating",
  Committed = "Committed",
  Aborted = "Aborted",
}

export class IllegalPhaseTransitionError extends Error {
  constructor(
    public readonly memberId: string,
    public readonly from: MemberPhase,
    public readonly to: MemberPhase,
  ) {
    super(`member ${memberId}: illegal transition ${from} -> ${to}`);
    this.name = "IllegalPhaseTransitionError";
  }
}

/** One executed transition; aborts carry the evidence record digest. */
export interface TransitionRecord {
  readonly from: MemberPhase;
  readonly to: MemberPhase;
  readonly evidenceDigest?: string;
}

/** The phases a member may abort from (any active, non-terminal phase). */
const ABORTABLE: ReadonlySet<MemberPhase> = new Set([
  MemberPhase.Invited,
  MemberPhase.Endorsed,
  MemberPhase.Extracting,
  MemberPhase.Consolidating,
  MemberPhase.Migrating,
]);

const FORWARD_EDGES: ReadonlyArray<readonly [MemberPhase, MemberPhase]> = [
  [MemberPhase.Idle, MemberPhase.Invited],
  [MemberPhase.Invited, MemberPhase.Endorsed],
  [MemberPhase.Endorsed, MemberPhase.Extracting],
  [MemberPhase.Extracting, MemberPhase.Consolidating],
  [MemberPhase.Consolidating, MemberPhase.Migrating],
  [MemberPhase.Migrating, MemberPhase.Committed],
  [MemberPhase.Migrating, MemberPhase.Migrating], // checkpoint self-loop
  [MemberPhase.Aborted, MemberPhase.Idle], // member returns to Idle
];

function isForwardEdge(from: MemberPhase, to: MemberPhase): boolean {
  return FORWARD_EDGES.some(
    ([edgeFrom, edgeTo]) => edgeFrom === from && edgeTo === to,
  );
}

/**
 * State machine of one migration member. Transitions outside the edges of
 * Figure fig:stages throw {@link IllegalPhaseTransitionError}.
 */
export class MemberStateMachine {
  private currentPhase: MemberPhase = MemberPhase.Idle;
  private readonly history: TransitionRecord[] = [];

  constructor(public readonly memberId: string) {}

  public get phase(): MemberPhase {
    return this.currentPhase;
  }

  public get transitions(): readonly TransitionRecord[] {
    return [...this.history];
  }

  /** Executes a forward (solid-edge) transition. */
  public transitionTo(to: MemberPhase): void {
    if (!isForwardEdge(this.currentPhase, to)) {
      throw new IllegalPhaseTransitionError(
        this.memberId,
        this.currentPhase,
        to,
      );
    }
    this.history.push({ from: this.currentPhase, to });
    this.currentPhase = to;
  }

  /** Records one processed DAG layer (checkpoint self-loop in Migrating). */
  public recordCheckpoint(): void {
    if (this.currentPhase !== MemberPhase.Migrating) {
      throw new IllegalPhaseTransitionError(
        this.memberId,
        this.currentPhase,
        MemberPhase.Migrating,
      );
    }
    this.history.push({
      from: MemberPhase.Migrating,
      to: MemberPhase.Migrating,
    });
  }

  /**
   * Failure transition from any active phase to Aborted, carrying the
   * evidence record digest; the member then returns to Idle.
   */
  public abort(evidenceDigest: string): void {
    if (!ABORTABLE.has(this.currentPhase)) {
      throw new IllegalPhaseTransitionError(
        this.memberId,
        this.currentPhase,
        MemberPhase.Aborted,
      );
    }
    const from = this.currentPhase;
    this.history.push({
      from,
      to: MemberPhase.Aborted,
      evidenceDigest,
    });
    this.currentPhase = MemberPhase.Aborted;
    this.history.push({ from: MemberPhase.Aborted, to: MemberPhase.Idle });
    this.currentPhase = MemberPhase.Idle;
  }

  /** True while the member is participating in a run (not Idle/terminal). */
  public isActive(): boolean {
    return (
      this.currentPhase !== MemberPhase.Idle &&
      this.currentPhase !== MemberPhase.Committed &&
      this.currentPhase !== MemberPhase.Aborted
    );
  }
}
