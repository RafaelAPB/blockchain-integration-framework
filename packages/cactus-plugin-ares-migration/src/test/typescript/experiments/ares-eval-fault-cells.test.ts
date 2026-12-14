/*
 * A cell with a fault through the reporter (eval-reporter.ts): what the
 * environment makes of FAULT, FAULTY_MEMBERS and WAIT_S, how the report of
 * such a cell is named, the status the cell is meant to end in, and what
 * each of its runs says of its fault.
 *
 * Every form of every fault of the catalogue runs through runEvalCells, as
 * the campaign runs a cell: on four members with one at fault, and on seven
 * with one and with two, from the oracle taken from Besu to Fabric; and on
 * seven with two at fault from the oracle taken the other way, where the
 * target meters gas. Each cell runs with its guarded twin under the same
 * fault. A run must say what the catalogue prescribes: its outcome, the
 * escrow as its outcome must leave it, the members the verifier names and
 * nobody else, the mark of its fault, and a clean exit. The times and the
 * costs it reports must be the run's own.
 *
 * What a run must say of its fault is in eval-fault-assertions.ts, which
 * the suite on the node asserts through as well: the outcome and the blame
 * the catalogue prescribes, a clean exit, and what the run and the members
 * at fault spent, told from the calls the escrow answered in their name.
 *
 * The exit table (eval-csv.ts) reads the detection of a fault off the lines
 * of the operation log of the run, from the first line the run logged to
 * the first that marks the fault. One test per class of marker runs the
 * faults of that class with a report and a log, finds the mark in the log
 * where the exit table looks for it, and checks the costs and the figures
 * of the report against the lines of the log. The tables of the campaign
 * are then written over the reports of a sweep, to show that the exit table
 * reads what the reporter writes.
 *
 * What the reporter dates a fault from is where the fault enters the run,
 * not the start of the run; the run reacts to a call that never answers
 * at the line that ends the call, not at the abort that follows; and the
 * outcome is dated from the same arrival to the end of the run. All are
 * told apart under ports made slow to answer, where the part of a run
 * before a fault and the reading for the evidence after it are long. A
 * cell that keeps no operation log dates its fault as one that keeps one.
 *
 * The waits are short, as in ares-eval-faults.test.ts. A transaction the
 * writer delays lands after a run that gave it up, and the costs of the run
 * are read after it: a cell whose costs stopped at the abort would say one
 * transaction less than its log holds receipts.
 *
 * Nothing is written to disk outside a temporary directory of a test's own,
 * which is removed again: the report of a test run is not a report of the
 * campaign, whose post-processing reads every report under
 * local/reports/eval/.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { AresOperation } from "../../../main/typescript/evidence/operation-log";
import { ILedgerReader } from "../../../main/typescript/views/ledger-reader";
import {
  EscrowDisciplineError,
  ITargetLedger,
} from "../../../main/typescript/migration/target-ledger";
import {
  BuiltEvalScenario,
  buildEvalScenario,
  evalMemberIdsOf,
} from "./scenarios/eval-scenario";
import { expectGuardrailRan } from "./utils/eval-assertions";
import {
  LoggedLine,
  deviatorsOf,
  expectCostsReadOffTheLog,
  expectTheFaultAsPrescribed,
  framedOf,
  linesOf,
  linesOfRun,
  receiptsOf,
  runNameOf,
  theRunOf,
} from "./utils/eval-fault-assertions";
import { EXIT_COLUMNS, EXIT_TABLE, writeCsvTables } from "./utils/eval-csv";
import {
  EVAL_FAULT_REFS,
  EVAL_FAULT_VARIANTS,
  EVAL_WAIT_SECONDS,
  detectionOf,
  resolveEvalFault,
} from "./utils/eval-faults";
import {
  EVAL_DELAYED_TRANSACTION_MS,
  EvalCellFault,
  EvalEnvVariables,
  EvalRunResult,
  EvalScenarioFactory,
  expectedStatusOf,
  evalOperationLogFileName,
  evalReportFileName,
  readEvalEnvVars,
  runEvalCells,
} from "./utils/eval-reporter";

/** A committee the faults run on, with its quorum and the members at fault: the committees of the design. */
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

/** The committee of seven with two members at fault: the one every form runs on with a log. */
const SEVEN_WITH_TWO = COMMITTEES[2] as Committee;

/** The classes of marker of the catalogue. */
const KINDS = [
  "view-rejected",
  "round-closed",
  "plan-endorsed",
  "escrow-prepared",
  "approval-quorum",
  "escrow-refused",
  "ledger-silent",
  "abort",
] as const;

/** The forms of the faults a class of marker marks, in the order of the catalogue. */
const refsOfKind = (kind: (typeof KINDS)[number]): readonly string[] =>
  EVAL_FAULT_VARIANTS.filter(
    ({ variant }) => variant.detection.kind === kind,
  ).map(({ variant }) => variant.ref);

/** The forms the wait takes a hand in, as the catalogue states it. */
const WAIT_SWEPT: readonly string[] = EVAL_FAULT_VARIANTS.filter(
  ({ variant }) => variant.waitApplies,
).map(({ variant }) => variant.ref);

/** The wait, in seconds, the calls that never answer are given: short, so that the suite stays fast. */
const SHORT_WAIT_SECONDS = 0.05;

/** A wait, in seconds, a run stays far within, where the delay must be shorter than the wait. */
const ROOMY_WAIT_SECONDS = 1;

/**
 * What a time read against a wait may fall short of it by: the run dates
 * its round with the clock of the wall and ends it with a timer, and this
 * suite reads the monotonic clock.
 */
const CLOCK_SLACK_MS = 25;

/**
 * What the delay of the writer may fall short of by, in milliseconds: it
 * ends with a timer, whose clock has the millisecond for unit, and the
 * staging call is timed on the monotonic clock.
 */
const TIMER_SLACK_MS = 2;

/** How long the writer delays the transaction in the sweeps without a report: short, under the roomy wait. */
const SHORT_DELAY_MS = 20;

/**
 * How long the writer delays the transaction in the sweeps with a log:
 * under the roomy wait, so that the run commits, and over the short one, so
 * that the run gives the transaction up and it lands after the run.
 */
const LATE_DELAY_MS = 300;

/** The wait of a form, in seconds: the short one for the calls that never answer, the roomy one for the delay. */
function waitOf(ref: string): number | undefined {
  if (!WAIT_SWEPT.includes(ref)) {
    return undefined;
  }
  return ref === "delayed-transaction"
    ? ROOMY_WAIT_SECONDS
    : SHORT_WAIT_SECONDS;
}

/** The variables of a cell with a fault: four records of the oracle in one contract, on the committee given, with the form of the fault given. */
function faultCell(
  ref: string,
  committee: Committee,
  overrides: Partial<EvalCellFault> = {},
  variables: Partial<EvalEnvVariables> = {},
): EvalEnvVariables {
  const wait = waitOf(ref);
  return {
    direction: "besu-to-fabric",
    asset: "oracle",
    keys: 4,
    contracts: 1,
    committeeSize: committee.n,
    quorumSize: committee.quorum,
    runs: 1,
    warmups: 0,
    seed: 1,
    conflicts: 0,
    abortAt: undefined,
    ...variables,
    fault: {
      id: ref,
      faultyMembers: committee.faulty,
      ...(wait === undefined ? {} : { waitSeconds: wait }),
      ...overrides,
    },
  };
}

/** A temporary directory of a test's own. */
function scratchDirectory(): string {
  return mkdtempSync(path.join(tmpdir(), "ares-eval-fault-cells-"));
}

/** The options of the sweeps without a report: one run, the twin under the same fault, nothing written. */
const WITHOUT_REPORT = {
  runs: 1,
  warmups: 0,
  seed: 1,
  guardrail: true,
  writeReport: false,
  delayMs: SHORT_DELAY_MS,
} as const;

describe("The fault of a cell in the environment", () => {
  /** Every variable of the environment the reading of a cell depends on: set as given, and as unset when given as undefined. */
  const NAMES = [
    "ABORT_AT",
    "N",
    "QUORUM",
    "ASSET",
    "KEYS",
    "HOLDERS",
    "GRANULARITY",
    "LEDGER",
    "RUNS",
    "WARMUP",
    "SEED",
    "CONFLICTS",
    "FAULT",
    "FAULTY_MEMBERS",
    "WAIT_S",
  ] as const;

  /** What the environment holds of a cell of four members and a quorum of three, with no fault unless named. */
  const base: Record<(typeof NAMES)[number], string | undefined> = {
    ABORT_AT: undefined,
    N: "4",
    QUORUM: "3",
    ASSET: undefined,
    KEYS: undefined,
    HOLDERS: undefined,
    GRANULARITY: undefined,
    LEDGER: undefined,
    RUNS: undefined,
    WARMUP: undefined,
    SEED: undefined,
    CONFLICTS: undefined,
    FAULT: undefined,
    FAULTY_MEMBERS: undefined,
    WAIT_S: undefined,
  };

  /** Sets the environment of the cell as `values` change it, runs `check`, and puts every variable back as it was. */
  function under(
    values: Partial<Record<(typeof NAMES)[number], string | undefined>>,
    check: () => void,
  ): void {
    const before = NAMES.map((name) => [name, process.env[name]] as const);
    try {
      for (const name of NAMES) {
        // A variable the test leaves out is unset, as one it names is set.
        const value = name in values ? values[name] : base[name];
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      check();
    } finally {
      for (const [name, value] of before) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  }

  /** Reads the cell under `values` and refuses it with a message that `message` matches. */
  function refuses(
    values: Partial<Record<(typeof NAMES)[number], string | undefined>>,
    message: RegExp,
  ): void {
    under(values, () => {
      expect(() => readEvalEnvVars("besu-to-fabric")).toThrow(message);
    });
  }

  test("FAULT names the fault of a cell, FAULTY_MEMBERS how many members are at fault and WAIT_S the wait in seconds; one member at fault and no wait unless named; a cell without FAULT has no fault", () => {
    under({ FAULT: "fabricated-value" }, () => {
      expect(readEvalEnvVars("besu-to-fabric").fault).toEqual({
        id: "fabricated-value",
        faultyMembers: 1,
      });
    });
    // A second form of a fault is named with its slash, and the wait is
    // kept in seconds, as the campaign's cells carry it.
    under(
      {
        FAULT: "withheld-signature/on-d-star",
        FAULTY_MEMBERS: "2",
        WAIT_S: "15",
        N: "7",
        QUORUM: "5",
      },
      () => {
        const vars = readEvalEnvVars("fabric-to-besu");
        expect(vars.fault).toEqual({
          id: "withheld-signature/on-d-star",
          faultyMembers: 2,
          waitSeconds: 15,
        });
        // The rest of the cell is read as it always was.
        expect(vars.committeeSize).toBe(7);
        expect(vars.quorumSize).toBe(5);
        expect(vars.direction).toBe("fabric-to-besu");
      },
    );
    // A fraction of a second is a wait too: the suites run under short ones.
    under({ FAULT: "silent-view", WAIT_S: "0.05" }, () => {
      expect(readEvalEnvVars("besu-to-fabric").fault?.waitSeconds).toBe(0.05);
    });
    under({}, () => {
      expect(readEvalEnvVars("besu-to-fabric")).not.toHaveProperty("fault");
    });
    // Members at fault belong to a fault: FAULTY_MEMBERS names none without one.
    under({ FAULTY_MEMBERS: "2" }, () => {
      expect(readEvalEnvVars("besu-to-fabric")).not.toHaveProperty("fault");
    });
  });

  test("FAULT is refused when it names no fault of the catalogue, naming the variable and the cell", () => {
    refuses(
      { FAULT: "no-such-fault" },
      /^eval env: FAULT must name a fault of the catalogue, for the cell besu-to-fabric-K10-C1-N4-Q3: no fault of the catalogue is named "no-such-fault"/,
    );
    refuses(
      { FAULT: "silent_view" },
      /FAULT must name a fault of the catalogue, for the cell besu-to-fabric-K10-C1-N4-Q3/,
    );
  });

  test("FAULTY_MEMBERS is refused below one, naming the variable and the cell", () => {
    for (const raw of ["0", "-1", "1.5", "two", "1e1", "0x2"]) {
      refuses(
        { FAULT: "fabricated-value", FAULTY_MEMBERS: raw },
        new RegExp(
          `^eval env: FAULTY_MEMBERS must be an integer >= 1, for the cell besu-to-fabric-K10-C1-N4-Q3: got ${raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
        ),
      );
    }
  });

  test("FAULTY_MEMBERS is refused above what the committee tolerates: one on four members, two on seven, and the quorum must be reachable without the members at fault", () => {
    // Four members with a quorum of three tolerate one.
    refuses(
      { FAULT: "fabricated-value", FAULTY_MEMBERS: "2" },
      /^eval env: FAULTY_MEMBERS must be at most 1, the number of members the committee of the cell tolerates at fault, for the cell besu-to-fabric-K10-C1-N4-Q3: got 2$/,
    );
    // Seven with a quorum of five tolerate two.
    refuses(
      { FAULT: "fabricated-value", N: "7", QUORUM: "5", FAULTY_MEMBERS: "3" },
      /for the cell besu-to-fabric-K10-C1-N7-Q5: got 3$/,
    );
    under(
      { FAULT: "fabricated-value", N: "7", QUORUM: "5", FAULTY_MEMBERS: "2" },
      () => {
        expect(readEvalEnvVars("besu-to-fabric").fault?.faultyMembers).toBe(2);
      },
    );
    // A quorum of every member leaves no member the quorum can do without.
    refuses(
      { FAULT: "withheld-signature", N: "2", QUORUM: undefined },
      /FAULTY_MEMBERS must be at most 0, .* for the cell besu-to-fabric-K10-C1-N2-Q2/,
    );
    // Three also require unanimity, including when QUORUM is omitted.
    refuses(
      { FAULT: "fabricated-value", N: "3", QUORUM: undefined },
      /FAULTY_MEMBERS must be at most 0, .* for the cell besu-to-fabric-K10-C1-N3-Q3/,
    );
    // A committee of one, which the environment names by default.
    under(
      { FAULT: "fabricated-value", N: undefined, QUORUM: undefined },
      () => {
        expect(() => readEvalEnvVars("besu-to-fabric")).toThrow(
          /FAULTY_MEMBERS must be at most 0, .* for the cell besu-to-fabric-K10-C1-N1-Q1/,
        );
      },
    );
  });

  test("WAIT_S is refused without FAULT, naming the variable and the cell", () => {
    refuses(
      { WAIT_S: "5" },
      /^eval env: WAIT_S bounds the wait of a fault, and FAULT names none, for the cell besu-to-fabric-K10-C1-N4-Q3: set FAULT, or leave WAIT_S out$/,
    );
  });

  test("only the c* omission accepts the three defined second-regime coordinates", () => {
    const ref = "withheld-signature/on-c-star";
    for (const [N, QUORUM, FAULTY_MEMBERS] of [
      ["4", "3", "2"],
      ["7", "5", "3"],
      ["7", "5", "4"],
    ]) {
      under({ FAULT: ref, N, QUORUM, FAULTY_MEMBERS }, () => {
        const vars = readEvalEnvVars("besu-to-fabric");
        expect(vars.fault).toEqual({
          id: ref,
          faultyMembers: Number(FAULTY_MEMBERS),
        });
        expect(vars.quorumSize).toBe(Number(QUORUM));
        expect(expectedStatusOf(vars)).toBe("aborted");
      });
      for (const other of EVAL_FAULT_REFS.filter((id) => id !== ref)) {
        refuses(
          { FAULT: other, N, QUORUM, FAULTY_MEMBERS },
          /FAULTY_MEMBERS must be at most/,
        );
      }
    }
    for (const [N, QUORUM, FAULTY_MEMBERS] of [
      ["4", "3", "3"],
      ["7", "5", "5"],
      ["10", "7", "4"],
      ["4", "4", "2"],
    ]) {
      refuses(
        { FAULT: ref, N, QUORUM, FAULTY_MEMBERS },
        /FAULTY_MEMBERS must be at most/,
      );
    }
  });

  test("FAULT is refused beside CONFLICTS or ABORT_AT, since a cell runs one fault; the message names the variable and the cell with its knob", () => {
    refuses(
      { FAULT: "fabricated-value", CONFLICTS: "2" },
      /^eval env: FAULT cannot be set with CONFLICTS=2, for the cell besu-to-fabric-K10-C1-N4-Q3-D2: a cell runs one fault, and CONFLICTS=2 injects one of its own$/,
    );
    refuses(
      { FAULT: "silent-approve", ABORT_AT: "agree" },
      /^eval env: FAULT cannot be set with ABORT_AT=agree, for the cell besu-to-fabric-K10-C1-N4-Q3-abort-agree: a cell runs one fault, and ABORT_AT=agree injects one of its own$/,
    );
    // The two knobs stay as they were for the cells that use them alone.
    under({ CONFLICTS: "2" }, () => {
      expect(readEvalEnvVars("besu-to-fabric").conflicts).toBe(2);
    });
    under({ ABORT_AT: "agree" }, () => {
      expect(readEvalEnvVars("besu-to-fabric").abortAt).toBe("agree");
    });
  });

  test("WAIT_S is refused when it is not a number of seconds over zero, naming the variable and the cell", () => {
    for (const raw of ["0", "-5", "soon", "1e400"]) {
      refuses(
        { FAULT: "silent-view", WAIT_S: raw },
        new RegExp(
          `^eval env: WAIT_S must be a number of seconds over zero, for the cell besu-to-fabric-K10-C1-N4-Q3: got ${raw}$`,
        ),
      );
    }
  });

  test("the name the refusals give the cell is that of its report without the fault: the ledger, the level and the pair are in it", () => {
    under(
      { FAULT: "no-such-fault", LEDGER: "node", GRANULARITY: "digest" },
      () => {
        expect(() => readEvalEnvVars("fabric-to-besu")).toThrow(
          /for the cell evm-to-evm-reverse-K10-C1-N4-Q3-digest-node/,
        );
      },
    );
  });
});

describe("The name of the report of a fault cell", () => {
  test("carries the fault, the members at fault and the wait, before the ledger; a second form loses its slash; a cell without a fault keeps its name", () => {
    const cell = faultCell("fabricated-value", COMMITTEES[0] as Committee);
    expect(evalReportFileName(cell)).toBe(
      "besu-to-fabric-K4-C1-N4-Q3-fabricated-value-F1.json",
    );
    expect(evalOperationLogFileName(cell)).toBe(
      "besu-to-fabric-K4-C1-N4-Q3-fabricated-value-F1.operations.jsonl",
    );
    expect(
      evalReportFileName(
        faultCell("withheld-signature/on-d-star", SEVEN_WITH_TWO),
      ),
    ).toBe("besu-to-fabric-K4-C1-N7-Q5-withheld-signature-on-d-star-F2.json");
    expect(
      evalReportFileName(
        faultCell(
          "delayed-transaction",
          SEVEN_WITH_TWO,
          { waitSeconds: 15 },
          { ledger: "node" },
        ),
      ),
    ).toBe("evm-to-evm-K4-C1-N7-Q5-delayed-transaction-F2-wait-15s-node.json");
    const { fault: _fault, ...withoutTheFault } = faultCell(
      "fabricated-value",
      SEVEN_WITH_TWO,
    );
    expect(evalReportFileName(withoutTheFault)).toBe(
      "besu-to-fabric-K4-C1-N7-Q5.json",
    );
  });

  test("over the twenty forms of the catalogue, on the committees of the design and at the four waits, no two cells write one report and no name holds a slash", () => {
    const waits: readonly (number | undefined)[] = [
      undefined,
      ...EVAL_WAIT_SECONDS,
    ];
    const names: string[] = [];
    for (const ledger of ["simulated", "node"] as const) {
      for (const committee of COMMITTEES) {
        for (const ref of EVAL_FAULT_REFS) {
          for (const waitSeconds of waits) {
            // Every form at every wait and at none, whatever the waits the
            // design sweeps a form over.
            const { fault: _defaulted, ...cell } = faultCell(
              ref,
              committee,
              {},
              { ledger },
            );
            const vars: EvalEnvVariables = {
              ...cell,
              fault: {
                id: ref,
                faultyMembers: committee.faulty,
                ...(waitSeconds === undefined ? {} : { waitSeconds }),
              },
            };
            const name = evalReportFileName(vars);
            expect(name).not.toContain("/");
            // The cell without the fault is another cell, with its own name.
            const { fault, ...withoutTheFault } = vars;
            const faultOfTheCell = fault as EvalCellFault;
            const bare = evalReportFileName(withoutTheFault);
            expect(name).not.toBe(bare);
            // The fault has its part of the name after the name of the cell
            // without it, and before the ledger that closes the name.
            expect(name).toBe(
              `${bare.replace(/-node\.json$/, "").replace(/\.json$/, "")}-${faultOfTheCell.id.replace("/", "-")}-F${faultOfTheCell.faultyMembers}${
                faultOfTheCell.waitSeconds === undefined
                  ? ""
                  : `-wait-${faultOfTheCell.waitSeconds}s`
              }${ledger === "node" ? "-node" : ""}.json`,
            );
            // One member at fault and two are two cells.
            names.push(name);
          }
        }
      }
    }
    // Twenty forms, three committees, four waits and none, two ledgers.
    expect(names).toHaveLength(
      EVAL_FAULT_REFS.length * COMMITTEES.length * waits.length * 2,
    );
    expect(new Set(names).size).toBe(names.length);
    // On one committee of the same N and QUORUM, one member at fault and
    // two are told apart by the fault's part of the name alone.
    const seven = COMMITTEES.slice(1).map((committee) =>
      evalReportFileName(faultCell("fabricated-value", committee)),
    );
    expect(new Set(seven).size).toBe(seven.length);
  });

  test("the two cells of the same fault at two waits are two reports, and the delay of the campaign lies between two waits of the sweep, so that the wait decides", () => {
    const at = (waitSeconds: number): string =>
      evalReportFileName(
        faultCell("delayed-transaction", SEVEN_WITH_TWO, { waitSeconds }),
      );
    expect(new Set(EVAL_WAIT_SECONDS.map(at)).size).toBe(
      EVAL_WAIT_SECONDS.length,
    );
    const [one, five, fifteen] = EVAL_WAIT_SECONDS;
    expect(EVAL_DELAYED_TRANSACTION_MS).toBeGreaterThan((five ?? 0) * 1_000);
    expect(EVAL_DELAYED_TRANSACTION_MS).toBeLessThan(
      (fifteen ?? Infinity) * 1_000,
    );
    expect(one).toBeLessThan(five ?? 0);
  });
});

describe("The status a fault cell is meant to end in", () => {
  test.each(EVAL_FAULT_REFS)(
    "%s: what the catalogue prescribes for the form",
    (ref) => {
      const vars = faultCell(ref, SEVEN_WITH_TWO);
      const { variant } = resolveEvalFault(ref);
      expect(expectedStatusOf(vars)).toBe(variant.prescribed);
    },
  );

  test("a cell without a fault is meant to end as it always was: committed, or aborted when ABORT_AT is set", () => {
    const { fault: _fault, ...plain } = faultCell(
      "fabricated-value",
      SEVEN_WITH_TWO,
    );
    expect(expectedStatusOf(plain)).toBe("committed");
    expect(expectedStatusOf({ ...plain, abortAt: "agree" })).toBe("aborted");
  });
});

describe.each(COMMITTEES)(
  "A cell with a fault through the reporter on $label",
  (committee) => {
    test.each(EVAL_FAULT_REFS)(
      "%s: the run says what the catalogue prescribes, and the twin runs with the same fault",
      async (ref) => {
        const vars = faultCell(ref, committee);
        const [cell] = await runEvalCells([vars], WITHOUT_REPORT);
        const run = theRunOf(cell);

        expect(cell.variables.fault).toEqual(vars.fault);
        expect(cell.measuredRuns).toBe(1);
        expectTheFaultAsPrescribed(run, vars);
        // A committed run holds the post-conditions of its level; an aborted
        // one holds none, as after any abort.
        expect(run.postConditionsOfLevelHold).toBe(run.status === "committed");
        if (run.status === "aborted") {
          expect(run.transcript.activationCount).toBe(0);
          expect(run.transcript.commitTxId).toBeNull();
          // A staging call the writer delays past the wait ends the run at
          // the budget of the call.
          if (ref === "delayed-transaction") {
            expect(run.abort?.reason).toBe("budget-exhausted");
          }
        } else {
          expect(run.postConditionsOfLevelHold).toBe(true);
          expect(run.judge.bundleConsistent).toBe(
            ref !== "foreign-digest/on-d-star",
          );
          if (run.judge.blamedMembers > 0)
            expect(run.judge.verdictClean).toBe(false);
          expect(run.transcript.activationCount).toBe(1);
        }
        const waitMs = SHORT_WAIT_SECONDS * 1_000;
        if (
          ref === "silent-prepare" ||
          ref === "silent-approve" ||
          ref === "silent-view"
        ) {
          expect(run.status).toBe("committed");
          expect(run.fault?.silentMemberCalled).toBe(true);
          // A call made late in the round gets only its remaining time.
          expect(run.fault?.detectionMs).toBeGreaterThan(0);
          expect(run.fault?.blame).toEqual([]);
          expect(run.phaseLatencyMs.total).toBeGreaterThanOrEqual(
            waitMs - CLOCK_SLACK_MS,
          );
        }
        // The fault sits under the timing of the reporter: what the fault
        // put in place of a reader, or of the escrow, is what the reporter
        // times, as it times the ports of a run without a fault. The calls
        // are counted as they answer; a call that never answers settles for
        // no figure of a call, and its wait is the time of the phase of the
        // run that waited for it.
        const atLeastTheWait = waitMs - CLOCK_SLACK_MS;
        switch (ref) {
          case "silent-view":
            // The extraction waited for the reader that never answered.
            expect(run.seamCalls.readerExtract.count).toBe(
              committee.n - committee.faulty,
            );
            expect(run.phaseLatencyMs.extract).toBeGreaterThanOrEqual(
              atLeastTheWait,
            );
            break;
          case "silent-prepare":
            expect(run.seamCalls.prepare.count).toBe(
              committee.n - committee.faulty,
            );
            expect(run.transcript.approvals).toHaveLength(committee.n);
            break;
          case "silent-approve":
            expect(run.seamCalls.prepare.count).toBe(committee.n);
            expect(run.transcript.approvals).toHaveLength(
              committee.n - committee.faulty,
            );
            break;
          case "delayed-transaction":
            // The run committed under the delay: the staging call answered
            // late took the delay, and the delay is in the time of the
            // staging.
            expect(run.stageCall.count).toBeGreaterThanOrEqual(1);
            expect(run.stageCall.maxMs).toBeGreaterThanOrEqual(
              SHORT_DELAY_MS - TIMER_SLACK_MS,
            );
            expect(run.phaseLatencyMs.stage).toBeGreaterThanOrEqual(
              SHORT_DELAY_MS - TIMER_SLACK_MS,
            );
            break;
          default:
            // A reader the fault wrapped is timed as any member's is: the
            // view of every member that published one was extracted through
            // the timed reader, and exactly so where the fault is in a view.
            expect(run.seamCalls.readerExtract.count).toBeGreaterThanOrEqual(
              committee.n - committee.faulty,
            );
            if (resolveEvalFault(ref).variant.injectionPoint === "view") {
              expect(run.seamCalls.readerExtract.count).toBe(committee.n);
            }
        }
        // The statistics rest on the one run, which ended as prescribed.
        expect(cell.statistics.totalMs?.n).toBe(1);
        expect(cell.median.totalMs).toBe(run.phaseLatencyMs.total);
        // The guarded twin ran with the same fault and ended as the run did.
        expectGuardrailRan(cell, run.status);
        expect(cell.guardrail).toMatchObject({
          status: run.status,
          abort: run.abort,
        });
      },
    );
  },
);

describe("A cell with a fault through the reporter on a target that meters gas", () => {
  test.each(EVAL_FAULT_REFS)(
    "%s: the gas of the run and the gas of the members at fault are the escrow's",
    async (ref) => {
      const vars = faultCell(
        ref,
        SEVEN_WITH_TWO,
        {},
        { direction: "fabric-to-besu" },
      );
      const [cell] = await runEvalCells([vars], WITHOUT_REPORT);
      const run = theRunOf(cell);
      const { fault } = run;
      if (fault === null) {
        throw new Error("the run of a cell with a fault says nothing of it");
      }
      expectTheFaultAsPrescribed(run, vars);
      expect(fault.gasTotal).toBe(run.costs.targetGasTotal);
      // A run that sent nothing to the escrow, as one that aborts on a view,
      // spent no gas; any other spent some.
      expect(fault.gasTotal !== null && fault.gasTotal > 0).toBe(
        fault.txCount > 0,
      );
      // The gas by entry point adds up to the gas of the run.
      const byEntryPoint = Object.values(
        run.costs.targetGasByMethod ?? {},
      ).reduce((sum, gas) => sum + gas, 0);
      expect(fault.gasTotal).toBe(byEntryPoint);
    },
  );
});

/** A promise that settles once `ms` have passed. */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** The committee of seven with one member at fault, for the dating of the faults: six correct members precede the one at fault. */
const SEVEN_WITH_ONE = COMMITTEES[1] as Committee;

/** How long a reader is made to take to answer in the dating of the faults, so that the part of a run before a fault arrives is long enough to tell from its start. */
const SLOW_READER_MS = 50;

/**
 * How much longer the reader of a member at fault is made to take: more
 * than a fault the run reacts to at once may be dated at. The view of the
 * member arrives when its reader answered, not when it was asked, and the
 * time is what tells the two apart.
 */
const SLOW_FAULTY_READER_MS = 150;

/**
 * How long the final state of the escrow is made to take to read in the
 * dating of the faults. The run reads it once more as it writes an abort
 * into its evidence, after the call that marks the fault has ended: between
 * the line of that call and the event of the abort.
 */
const SLOW_FINAL_STATE_MS = 200;

/** The wait, in seconds, of the forms the wait applies to under these slow ports: long enough that the honest calls before the silent one answer within the budget of their round. */
const DATING_WAIT_SECONDS = 0.6;

/** What the time from the arrival of a fault to its mark may reach when the run reacts at once, in milliseconds. */
const AT_ONCE_MS = 100;

/** What a time read against another may differ from it by, in milliseconds, under these slow ports. */
const DATING_SLACK_MS = 150;

/** The delay of the writer in the dating of the faults: over the wait, so that the run gives the transaction up. */
const DATING_DELAY_MS = 2_000;

/**
 * The scenario of a cell with every reader slow to answer, the reader of
 * a member at fault slower than the others, and the final state of its
 * escrow slow to read. Nothing of the protocol is changed: the ports only
 * take their time, and the time they take is what tells where in a run a
 * fault is dated.
 */
function slowedScenario(
  scenario: BuiltEvalScenario,
  atFault: readonly string[],
): BuiltEvalScenario {
  const slowReader = (reader: ILedgerReader, ms: number): ILedgerReader => ({
    readerId: reader.readerId,
    sourceLedgerId: reader.sourceLedgerId,
    extractView: async (cfg: Parameters<ILedgerReader["extractView"]>[0]) => {
      await sleep(ms);
      return reader.extractView(cfg);
    },
  });
  const escrow = scenario.target.target;
  const slowEscrow = Object.create(escrow) as ITargetLedger;
  slowEscrow.finalState = async () => {
    await sleep(SLOW_FINAL_STATE_MS);
    return escrow.finalState();
  };
  return {
    ...scenario,
    members: scenario.members.map((member) => ({
      ...member,
      reader: slowReader(
        member.reader,
        atFault.includes(member.memberId)
          ? SLOW_FAULTY_READER_MS
          : SLOW_READER_MS,
      ),
    })),
    target: { ...scenario.target, target: slowEscrow },
  };
}

/** The factory that builds the scenario of a cell with a fault with its ports made slow. */
const slowed: EvalScenarioFactory = async (variables) =>
  slowedScenario(
    await buildEvalScenario(variables),
    deviatorsOf(variables as EvalEnvVariables),
  );

/** The options of the sweeps that date the faults: one run, no twin, nothing written. */
const DATING = {
  ...WITHOUT_REPORT,
  guardrail: false,
  scenarioFactory: slowed,
} as const;

/** The wait of the dating, in milliseconds. */
const DATING_WAIT_MS = DATING_WAIT_SECONDS * 1_000;

/**
 * The time the six correct readers take before the member at fault is
 * asked, in milliseconds: each is made to take its 50 ms, and takes a
 * little more.
 */
const SLOW_READERS_MS = 6 * SLOW_READER_MS;

/**
 * Holds that a time a run reports of its fault, `detectionMs` or `exitMs`,
 * falls from a lower bound up to an upper one, in milliseconds. A fault
 * dated from another place in the run, or to another, falls outside them.
 */
function expectTimeWithin(
  run: EvalRunResult,
  time: "detectionMs" | "exitMs",
  from: number,
  to: number,
): void {
  const { fault } = run;
  if (fault === null) {
    throw new Error("the run of a cell with a fault says nothing of it");
  }
  expect(fault[time]).not.toBe(null);
  expect(fault[time] as number).toBeGreaterThanOrEqual(from);
  expect(fault[time] as number).toBeLessThanOrEqual(to);
}

describe("Where a fault is dated: from where it enters the run to what marks it, and to the end of the run", () => {
  /** The variables of a cell with a fault the wait takes a hand in, at the wait of the dating. */
  const swept = (ref: string): EvalEnvVariables =>
    faultCell(ref, SEVEN_WITH_ONE, { waitSeconds: DATING_WAIT_SECONDS });

  /**
   * Runs the cells under the slow ports, and holds each of their runs to
   * the catalogue. Nothing is written unless `withLog` is set: a report and
   * an operation log go then into a directory of the test's own, removed
   * once the runs are over.
   */
  async function dated(
    cells: readonly EvalEnvVariables[],
    {
      withLog = false,
      delayMs = SHORT_DELAY_MS,
    }: { withLog?: boolean; delayMs?: number } = {},
  ): Promise<EvalRunResult[]> {
    const reportDir = withLog ? scratchDirectory() : null;
    try {
      const results = await runEvalCells(cells, {
        ...DATING,
        delayMs,
        ...(reportDir === null ? {} : { writeReport: true, reportDir }),
      });
      return results.map((result, index) => {
        const run = theRunOf(result);
        expectTheFaultAsPrescribed(run, cells[index] as EvalEnvVariables);
        return run;
      });
    } finally {
      if (reportDir !== null) {
        rmSync(reportDir, { recursive: true, force: true });
      }
    }
  }

  test("a fault the run reacts to at once is dated from where it enters the run, after the readers that came before it, and not from the start of the run nor from the abort that follows", async () => {
    // The view of the member at fault and one forged in the name of a
    // correct member; a signature withheld from the round of the plan; an
    // approval withheld; a transaction staged outside the plan, whose mark
    // is the line of the call the escrow refused. Each arrives after the
    // six slow readers, and the run reacts at once.
    const seenAtOnce = [
      "fabricated-value",
      "forged-view",
      "unsigned-view",
      "withheld-signature/on-d-star",
      "withheld-approval",
      "off-plan-staging",
    ];
    const cells = [
      ...seenAtOnce.map((ref) => faultCell(ref, SEVEN_WITH_ONE)),
      // The transaction left out is marked by the abort alone, which the
      // run emits once it has read the escrow for its evidence.
      faultCell("omitted-transaction", SEVEN_WITH_ONE),
    ];
    const runs = await dated(cells);
    for (const [index, ref] of seenAtOnce.entries()) {
      const run = runs[index] as EvalRunResult;
      // Dated from the start of the run, the fault would be seen after the
      // six readers, at more than 300 ms; at the abort that follows the
      // reaction of the run, after the 200 ms of the reading for its
      // evidence.
      expect(run.fault?.id).toBe(ref);
      expectTimeWithin(run, "detectionMs", 0, AT_ONCE_MS);
      // The outcome is dated from the arrival as well: the part of the run
      // before it is not in the time to the outcome, which falls short of
      // the run by the time of the readers that answered before the fault
      // arrived.
      expect(
        run.phaseLatencyMs.total - (run.fault?.exitMs as number),
      ).toBeGreaterThanOrEqual(SLOW_READERS_MS);
    }
    // The transaction left out arrives with the migration, after the
    // readers, and the run sees it at its abort: after the reading, and
    // not after the readers too.
    expectTimeWithin(
      runs[seenAtOnce.length] as EvalRunResult,
      "detectionMs",
      SLOW_FINAL_STATE_MS - AT_ONCE_MS,
      SLOW_FINAL_STATE_MS + AT_ONCE_MS,
    );
    // The rejection is detected at once, but the other readers cover the
    // scope; its outcome is the commit, not a missing-header abort.
    expect(runs[seenAtOnce.indexOf("unsigned-view")].status).toBe("committed");
    // From the arrival of a fault the run aborts on at once to the end of
    // the run is the reading for the evidence of the abort, 200 ms here. An
    // exit dated to the reaction alone would end at once.
    for (const index of [
      seenAtOnce.indexOf("off-plan-staging"),
      seenAtOnce.length,
    ]) {
      expectTimeWithin(
        runs[index] as EvalRunResult,
        "exitMs",
        SLOW_FINAL_STATE_MS - AT_ONCE_MS,
        SLOW_FINAL_STATE_MS + AT_ONCE_MS,
      );
    }
  });

  test("a call that never answers is dated from the call, and marked at the line that ends it, not at the abort that follows", async () => {
    const runs = await dated(
      [
        "silent-view",
        "silent-prepare",
        "silent-approve",
        "delayed-transaction",
      ].map(swept),
      { delayMs: DATING_DELAY_MS },
    );
    // The three member calls expire without preventing quorum or coverage.
    // The staging call is not a member vote: its expiry ends the run.
    expect(runs.map((run) => run.status)).toEqual([
      "committed",
      "committed",
      "committed",
      "aborted",
    ]);
    for (const run of runs.slice(1, 3)) {
      expect(run.fault?.silentMemberCalled).toBe(true);
      expectTimeWithin(
        run,
        "detectionMs",
        DATING_WAIT_MS - DATING_SLACK_MS,
        DATING_WAIT_MS + AT_ONCE_MS,
      );
      expect(run.fault?.exitMs).toBeGreaterThanOrEqual(
        run.fault?.detectionMs as number,
      );
    }
    // The reader that never answers is the last of the extraction round: it
    // gets what is left of the budget of the round once the six correct
    // readers answered. Dated from the start of the run, it would be seen
    // after the whole wait; the run does not abort on it, so there is no
    // abort to date it by.
    expect(runs[0]?.fault?.id).toBe("silent-view");
    expectTimeWithin(
      runs[0] as EvalRunResult,
      "detectionMs",
      DATING_WAIT_MS - SLOW_READERS_MS - DATING_SLACK_MS,
      DATING_WAIT_MS - SLOW_READERS_MS + AT_ONCE_MS,
    );
    // The outcome of that run is dated to the end of the run, and not to
    // the line that ends the call: after it come the consolidation, the
    // endorsement rounds and the migration, on the slow escrow.
    expect(runs[0]?.fault?.exitMs).toBeGreaterThanOrEqual(
      DATING_WAIT_MS - SLOW_READERS_MS - DATING_SLACK_MS,
    );
    // The staging call that never answers in time comes under the budget of
    // a call: it gets the wait. Dated from the start of the run, it would be
    // seen after the slow readers too; at the abort alone, after the reading
    // that follows the line of its call.
    expect(runs[3]?.fault?.id).toBe("delayed-transaction");
    expectTimeWithin(
      runs[3] as EvalRunResult,
      "detectionMs",
      DATING_WAIT_MS - DATING_SLACK_MS,
      DATING_WAIT_MS + DATING_SLACK_MS,
    );
    // The outcome is dated to the end of the run, and not to the line that
    // ends the call: between the two is the reading for the evidence of the
    // abort, 200 ms here.
    const late = runs[3]?.fault;
    const afterTheLine = (late?.exitMs ?? 0) - (late?.detectionMs ?? 0);
    expect(afterTheLine).toBeGreaterThanOrEqual(
      SLOW_FINAL_STATE_MS - AT_ONCE_MS,
    );
    expect(afterTheLine).toBeLessThanOrEqual(SLOW_FINAL_STATE_MS + AT_ONCE_MS);
  });

  test("a cell that keeps an operation log dates its fault as one that keeps none", async () => {
    // A staging the escrow refuses, whose mark is the line of the call; and
    // a view the reader never answers, whose mark is the line that ends it.
    const cells = [
      faultCell("off-plan-staging", SEVEN_WITH_ONE),
      swept("silent-view"),
    ];
    const withoutLog = await dated(cells);
    const withLog = await dated(cells, { withLog: true });
    for (const [index, cell] of cells.entries()) {
      // The run writes a line only to a log it is given. A run heard on no
      // line would be seen at the abort alone, 200 ms later here: the time
      // of the reading for its evidence.
      expect(withLog[index]?.fault?.id).toBe(cell.fault?.id);
      expect(
        Math.abs(
          (withLog[index]?.fault?.detectionMs as number) -
            (withoutLog[index]?.fault?.detectionMs as number),
        ),
      ).toBeLessThanOrEqual(AT_ONCE_MS);
    }
  });
});

describe.each(KINDS)(
  "The mark of a fault in the operation log of its run: %s",
  (kind) => {
    const refs = refsOfKind(kind);

    test("every fault of the class leaves the mark of the catalogue in the log of its run, where the exit table reads it", async () => {
      const reportDir = scratchDirectory();
      try {
        const cells = refs.map((ref) =>
          faultCell(ref, SEVEN_WITH_TWO, {}, { direction: "fabric-to-besu" }),
        );
        // The delay is run twice: under a wait it answers within, where it
        // leaves no mark, and under a wait it outlives, where its call does.
        if (kind === "ledger-silent") {
          cells.push(
            faultCell(
              "delayed-transaction",
              SEVEN_WITH_TWO,
              { waitSeconds: SHORT_WAIT_SECONDS },
              { direction: "fabric-to-besu" },
            ),
          );
        }
        const results = await runEvalCells(cells, {
          ...WITHOUT_REPORT,
          writeReport: true,
          reportDir,
          delayMs: LATE_DELAY_MS,
        });
        expect(results).toHaveLength(cells.length);

        for (const [index, vars] of cells.entries()) {
          const cell = results[index] as Awaited<
            ReturnType<typeof runEvalCells>
          >[number];
          const run = theRunOf(cell);
          const { variant } = resolveEvalFault(
            (vars.fault as EvalCellFault).id,
          );
          expectTheFaultAsPrescribed(run, vars);
          // The report carries the fault among the variables of the cell, as
          // the exit table reads it.
          const report = JSON.parse(
            readFileSync(cell.reportPath ?? "", "utf8"),
          ) as {
            readonly meta: { readonly variables: EvalEnvVariables };
          };
          expect(report.meta.variables.fault).toEqual(vars.fault);

          // What the exit table reads: the lines of the measured run, from
          // the first to the first that marks the fault.
          const lines = linesOfRun(
            linesOf(cell.operationLog ?? ""),
            runNameOf(vars, 0),
          );
          expect(lines.length).toBeGreaterThan(0);
          const detection = detectionOf(variant.detection, {
            deviators: deviatorsOf(vars),
            framed: framedOf(vars),
            quorum: vars.quorumSize,
          });
          const mark = lines.find((line) =>
            detection.marks(line as unknown as AresOperation),
          );
          // A delay the run commits under is not seen; every other prescribed
          // run shows the mark of its fault.
          const seen =
            run.status === "aborted" || variant.prescribed !== "by-the-wait";
          expect(mark !== undefined).toBe(seen);
          expect(run.fault?.detectionMs !== null).toBe(seen);
          if (mark !== undefined) {
            expect(
              mark.timestamp - (lines[0] as LoggedLine).timestamp,
            ).toBeGreaterThanOrEqual(0);
          }
          // The costs of the run are the receipts in its log, and what the
          // members at fault sent is read off the calls they made in their
          // own name.
          expectCostsReadOffTheLog(run, vars, lines);
          // The report written beside its log named the cell with its fault.
          expect(path.basename(cell.reportPath ?? "")).toBe(
            evalReportFileName(vars),
          );
          expect(path.basename(cell.operationLog ?? "")).toBe(
            evalOperationLogFileName(vars),
          );
        }
      } finally {
        rmSync(reportDir, { recursive: true, force: true });
      }
    });
  },
);

describe("A fault cell whose log shows a transaction that landed after the run", () => {
  test("the costs of an aborted run include the transaction the writer delayed, which its log holds as a receipt after the abort", async () => {
    const reportDir = scratchDirectory();
    try {
      // The delay outlives the wait: the run gives the transaction up, and
      // the transaction lands on the escrow once the delay is over.
      const vars = faultCell(
        "delayed-transaction",
        SEVEN_WITH_TWO,
        { waitSeconds: SHORT_WAIT_SECONDS },
        { direction: "fabric-to-besu" },
      );
      const [cell] = await runEvalCells([vars], {
        ...WITHOUT_REPORT,
        writeReport: true,
        reportDir,
        delayMs: LATE_DELAY_MS,
      });
      const run = theRunOf(cell);
      expect(run.status).toBe("aborted");
      expect(run.abort?.reason).toBe("budget-exhausted");
      const lines = linesOfRun(
        linesOf(cell.operationLog ?? ""),
        runNameOf(vars, 0),
      );
      const abort = lines.find((line) => line.kind === "aborted");
      const receipts = receiptsOf(lines);
      const stagedBefore = receipts.filter(
        (receipt) =>
          receipt.entryPoint === "stage" &&
          abort !== undefined &&
          receipt.seq < abort.seq,
      );
      const stagedAfter = receipts.filter(
        (receipt) =>
          receipt.entryPoint === "stage" &&
          abort !== undefined &&
          receipt.seq > abort.seq,
      );
      // The writer stages the plan in the order of the plan, not of the
      // leaves of its tree, so any number of its transactions may have been
      // staged before the delayed one. The delayed one lands after the
      // abort, and it is the only transaction to land after it.
      expect(abort).toBeDefined();
      expect(stagedAfter).toHaveLength(1);
      // The costs were read after the late transaction: they count it, and
      // the escrow holds it staged.
      expect(run.costs.targetTxCount).toBe(receipts.length);
      expect(run.fault?.txCount).toBe(receipts.length);
      expect(run.throughputs.stagedTxCount).toBe(stagedBefore.length + 1);
      expect(run.fault).toMatchObject({
        outcome: "aborted",
        asPrescribed: true,
        integrityPreserved: true,
        cleanExit: true,
      });
      // The time to see the delay is the wait, from the call that delays.
      expect(run.fault?.detectionMs).toBeGreaterThanOrEqual(
        SHORT_WAIT_SECONDS * 1_000 - CLOCK_SLACK_MS,
      );
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });
});

/** A factory that builds the scenario of a cell as the default factory does and hands it to `make`, with the number of the call, counted from one. */
function scenariosMadeBy(
  make: (scenario: BuiltEvalScenario, call: number) => BuiltEvalScenario,
): EvalScenarioFactory {
  let calls = 0;
  return async (variables) =>
    make(await buildEvalScenario(variables), (calls += 1));
}

/** An escrow that refuses every approval: the run aborts on the first. */
function refusingApprovals(base: ITargetLedger): ITargetLedger {
  const refusing = Object.create(base) as ITargetLedger;
  refusing.approve = () =>
    Promise.reject(
      new EscrowDisciplineError(
        "invalid-committee",
        "the test refuses every approval",
      ),
    );
  return refusing;
}

/**
 * A scenario in which the reader of `memberId` fails as it is asked for
 * its view: a crash, on which the run aborts with evidence, before the
 * member after it is asked.
 */
function crashingReader(
  scenario: BuiltEvalScenario,
  memberId: string,
): BuiltEvalScenario {
  return {
    ...scenario,
    members: scenario.members.map((member) =>
      member.memberId === memberId
        ? {
            ...member,
            reader: {
              readerId: member.reader.readerId,
              sourceLedgerId: member.reader.sourceLedgerId,
              extractView: () =>
                Promise.reject(new Error("the test fails the extraction")),
            },
          }
        : member,
    ),
  };
}

describe("The statistics of a fault cell rest on the runs that ended as prescribed", () => {
  test("a run of the cell that ended other than as prescribed says so, holds the rest of what it can, and is left out of the statistics", async () => {
    const vars = faultCell("fabricated-value", COMMITTEES[0] as Committee);
    // The second scenario of the cell carries an escrow that refuses every
    // approval: its run aborts, where the fault prescribes a commit.
    const [cell] = await runEvalCells([vars], {
      ...WITHOUT_REPORT,
      runs: 2,
      guardrail: false,
      scenarioFactory: scenariosMadeBy((scenario, call) =>
        call === 2
          ? {
              ...scenario,
              target: {
                ...scenario.target,
                target: refusingApprovals(scenario.target.target),
              },
            }
          : scenario,
      ),
    });
    expect(cell.runs).toHaveLength(2);
    const committed = cell.runs.find((run) => run.status === "committed");
    const aborted = cell.runs.find((run) => run.status === "aborted");
    if (committed === undefined || aborted === undefined) {
      throw new Error("one run of the cell was to commit and one to abort");
    }
    expect(aborted.abort?.reason).toBe("approval-refused:invalid-committee");
    // The outcome is not what the catalogue prescribes, and so the exit is
    // not clean; the escrow is as an abort must leave it, and the verifier
    // still names the member whose view it rejected.
    expect(aborted.fault).toMatchObject({
      outcome: "aborted",
      asPrescribed: false,
      integrityPreserved: true,
      blame: [...deviatorsOf(vars)].sort(),
      blameExact: true,
      cleanExit: false,
    });
    expectTheFaultAsPrescribed(committed, vars);
    // Only the run that ended as prescribed is measured.
    expect(cell.measuredRuns).toBe(1);
    expect(cell.statistics.totalMs?.n).toBe(1);
    expect(cell.median.totalMs).toBe(committed.phaseLatencyMs.total);
    expect(cell.notes.filter((note) => note.startsWith("statistics:"))).toEqual(
      [expect.stringContaining("1 measured runs after 0 warm-up runs")],
    );
  });

  test("a run that aborts, as the fault prescribes, but before anything of the fault arrived and for a reason the catalogue does not name, does not exit clean, and the fault is dated nowhere", async () => {
    // The staging outside the plan is to abort the run in the migration. The
    // reader of the first member fails instead: the run aborts in the
    // extraction, on a crash that is no part of the fault of the cell, and
    // never sees the fault.
    const vars = faultCell("off-plan-staging", COMMITTEES[0] as Committee);
    const [cell] = await runEvalCells([vars], {
      ...WITHOUT_REPORT,
      guardrail: false,
      scenarioFactory: scenariosMadeBy((scenario) =>
        crashingReader(
          scenario,
          evalMemberIdsOf(vars.committeeSize)[0] as string,
        ),
      ),
    });
    const run = theRunOf(cell);
    expect(run.abort).toEqual({
      phase: "consolidation",
      reason: "extraction-failed",
    });
    // The status is the one the catalogue prescribes, and the escrow is as
    // an abort must leave it; the abort is not the one the catalogue names
    // for the fault, no mark of the fault was seen, and so nothing dates
    // it: the exit is not clean.
    expect(run.fault).toMatchObject({
      outcome: "aborted",
      asPrescribed: true,
      detectionMs: null,
      exitMs: null,
      integrityPreserved: true,
      blame: [],
      blameExact: true,
      cleanExit: false,
    });
    // The statistics rest on the status: the run is among those measured.
    expect(cell.measuredRuns).toBe(1);
  });

  test("a committed run that does not hold the post-conditions of its level did not preserve integrity, and its exit is not clean", async () => {
    const vars = faultCell("fabricated-value", COMMITTEES[0] as Committee);
    // The scenario expects of its final state one entry more than the scope
    // holds: the run commits, and the final state is not the one expected.
    const [cell] = await runEvalCells([vars], {
      ...WITHOUT_REPORT,
      guardrail: false,
      scenarioFactory: scenariosMadeBy((scenario) => ({
        ...scenario,
        expectedFinalState: {
          ...scenario.expectedFinalState,
          "ares/outside": "x",
        },
      })),
    });
    const run = theRunOf(cell);
    expect(run.status).toBe("committed");
    expect(run.postConditionsOfLevelHold).toBe(false);
    expect(run.fault).toMatchObject({
      outcome: "committed",
      asPrescribed: true,
      integrityPreserved: false,
      blameExact: true,
      cleanExit: false,
    });
    expect(cell.measuredRuns).toBe(1);
  });

  test("a duplicate source identity prevents agreement, before any view can implicate its publisher", async () => {
    const vars = faultCell("forged-view", COMMITTEES[0] as Committee);
    // The keyring the run verifies with holds, for the member at fault, the
    // key of another member: the signature of the forged view is of no key
    // of the keyring, and the verifier cannot attribute the view to the
    // member that signed it.
    const [cell] = await runEvalCells([vars], {
      ...WITHOUT_REPORT,
      guardrail: false,
      scenarioFactory: scenariosMadeBy((scenario) => {
        const deviator = deviatorsOf(vars)[0] as string;
        const other = evalMemberIdsOf(vars.committeeSize)[0] as string;
        return {
          ...scenario,
          pubKeyring: {
            ...scenario.pubKeyring,
            [deviator]: scenario.pubKeyring[other] as Uint8Array,
          },
        };
      }),
    });
    const run = theRunOf(cell);
    expect(run.status).toBe("aborted");
    expect(run.abort?.reason).toBe("insufficient valid config endorsements");
    expect(run.judge.blamedMembers).toBe(0);
    expect(run.fault).toMatchObject({
      outcome: "aborted",
      asPrescribed: false,
      integrityPreserved: true,
      blame: [],
      blameExact: true,
      cleanExit: false,
    });
  });

  test("when the wait decides, the statistics rest on every run, committed or aborted", async () => {
    for (const [waitSeconds, outcome] of [
      [ROOMY_WAIT_SECONDS, "committed"],
      [SHORT_WAIT_SECONDS, "aborted"],
    ] as const) {
      const vars = faultCell("delayed-transaction", SEVEN_WITH_TWO, {
        waitSeconds,
      });
      const [cell] = await runEvalCells([vars], {
        ...WITHOUT_REPORT,
        runs: 2,
        guardrail: false,
        delayMs: LATE_DELAY_MS,
      });
      expect(cell.runs.map((run) => run.status)).toEqual([outcome, outcome]);
      expect(cell.runs.map((run) => run.fault?.asPrescribed)).toEqual([
        true,
        true,
      ]);
      expect(cell.measuredRuns).toBe(2);
      expect(cell.statistics.totalMs?.n).toBe(2);
      expect(cell.runs.every((run) => run.fault?.cleanExit === true)).toBe(
        true,
      );
    }
  });

  test("a delay the reporter is given that is no number over zero refuses the cell, as the catalogue refuses it", async () => {
    const vars = faultCell("delayed-transaction", SEVEN_WITH_TWO);
    await expect(
      runEvalCells([vars], { ...WITHOUT_REPORT, delayMs: 0 }),
    ).rejects.toThrow(
      /the delay must be a positive number of milliseconds, got 0/,
    );
  });

  test("a fault the catalogue refuses on the scenario of the cell refuses the cell, before any report is written", async () => {
    const reportDir = scratchDirectory();
    try {
      // Three members tolerate no member at fault under 3f + 1.
      const cramped = faultCell(
        "fabricated-value",
        SEVEN_WITH_TWO,
        {},
        {
          committeeSize: 3,
          quorumSize: 3,
        },
      );
      await expect(
        runEvalCells([cramped], {
          ...WITHOUT_REPORT,
          writeReport: true,
          reportDir,
        }),
      ).rejects.toThrow(
        /the committee of 3 with a quorum of 3 tolerates 0 at most/,
      );
      // A foreign proof needs a scope of two entries at least: one token of
      // one holder has but the one balance.
      const narrow = faultCell(
        "foreign-proof",
        COMMITTEES[0] as Committee,
        {},
        { asset: "token", keys: 0, holdersPerContract: 1 },
      );
      await expect(
        runEvalCells([narrow], {
          ...WITHOUT_REPORT,
          writeReport: true,
          reportDir,
        }),
      ).rejects.toThrow(/the fault needs a scope of two keys at least/);
      expect(readdirSync(reportDir)).toEqual([]);
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });
});

describe("The report of a fault cell", () => {
  function exitRows(directory: string) {
    const [header, ...lines] = readFileSync(
      path.join(directory, EXIT_TABLE),
      "utf8",
    )
      .trimEnd()
      .split("\n");
    expect(header).toBe(EXIT_COLUMNS.join(","));
    return new Map(
      lines.map((line) => {
        const row = Object.fromEntries(
          line.split(",").map((field, at) => [EXIT_COLUMNS[at], field]),
        );
        return [row.cell, row] as const;
      }),
    );
  }

  test("the c* omission changes from round closure to a detected abort only when the honest remainder falls short", async () => {
    const reportDir = scratchDirectory();
    try {
      const ref = "withheld-signature/on-c-star";
      const vars = [1, 2].map((faultyMembers) =>
        faultCell(ref, COMMITTEES[0] as Committee, { faultyMembers }),
      );
      const cells = await runEvalCells(vars, {
        ...WITHOUT_REPORT,
        guardrail: false,
        writeReport: true,
        reportDir,
      });
      const rows = exitRows((await writeCsvTables({ reportDir })).directory);
      for (const cell of cells) {
        const shortage = cell.variables.fault?.faultyMembers === 2;
        const status = shortage ? "aborted" : "committed";
        const regime = shortage ? "second" : "first";
        const run = theRunOf(cell);
        expectTheFaultAsPrescribed(run, cell.variables);
        expect(run.status).toBe(status);
        expect(run.fault?.regime).toBe(regime);
        expect(cell.notes.find((note) => note.startsWith("fault:"))).toContain(
          shortage
            ? "marked by the abort insufficient valid endorsements of c*"
            : "marked by the close of the round",
        );
        expect(
          rows.get(evalReportFileName(cell.variables).replace(/\.json$/, "")),
        ).toMatchObject({
          regime,
          prescribed: status,
          detection: shortage ? "abort" : "round-closed",
          detectedRuns: "1",
          abortReason: shortage ? "insufficient valid endorsements of c*" : "",
          outcomeAsPrescribedRuns: "1",
          cleanExitRuns: "1",
          blame: "nobody",
        });
      }
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("carries the fault among the variables of the cell, and one note says what the catalogue prescribes for it and how many measured runs showed it", async () => {
    const reportDir = scratchDirectory();
    try {
      const vars = faultCell(
        "silent-approve",
        SEVEN_WITH_TWO,
        {},
        { direction: "fabric-to-besu" },
      );
      const [cell] = await runEvalCells([vars], {
        ...WITHOUT_REPORT,
        runs: 2,
        writeReport: true,
        reportDir,
      });
      const report = JSON.parse(
        readFileSync(cell.reportPath ?? "", "utf8"),
      ) as {
        readonly meta: { readonly variables: EvalEnvVariables };
        readonly notes: readonly string[];
      };
      expect(report.meta.variables.fault).toEqual(vars.fault);
      const note = cell.notes.filter((entry) => entry.startsWith("fault:"));
      expect(note).toHaveLength(1);
      expect(
        report.notes.filter((entry) => entry.startsWith("fault:")),
      ).toEqual(note);
      expect(note[0]).toBe(
        `fault: silent-approve on the last 2 member(s) of the committee (M6, M7), at a wait of ${SHORT_WAIT_SECONDS} s: The approval call never answers; the member is recorded absent when its call expires; ` +
          "the catalogue prescribes that the run commits without the member when the quorum, or the coverage of the views, allows, and aborts when neither does, and that the verifier names nobody; " +
          "the detection of the fault is marked by a call that outlived its budget (member-absent), or the abort that follows it when the run cannot do without the member; " +
          "2 of 2 measured runs ended as prescribed, 2 with a clean exit and 2 with the verifier naming exactly those the catalogue says; " +
          "the call of the member at fault was made in 2 of 2 measured runs, and a call not made costs no wait; " +
          "what each run showed of the fault is under fault",
      );
      const table = await writeCsvTables({ reportDir });
      expect(
        exitRows(table.directory).get(
          evalReportFileName(vars).replace(/\.json$/, ""),
        ),
      ).toMatchObject({
        fault: "silent-approve",
        waitSeconds: String(SHORT_WAIT_SECONDS),
        detection: "ledger-silent",
        detectedRuns: "2",
        committedRuns: "2",
        blame: "nobody",
        blameAsPrescribedRuns: "2",
      });
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  test("the exit table of the campaign reads the report of a fault cell: a row per cell, with what the catalogue prescribes and what its runs showed", async () => {
    const reportDir = scratchDirectory();
    try {
      const cells: readonly EvalEnvVariables[] = [
        faultCell("fabricated-value", SEVEN_WITH_TWO),
        faultCell("silent-prepare", SEVEN_WITH_TWO),
        faultCell("delayed-transaction", SEVEN_WITH_TWO, {
          waitSeconds: SHORT_WAIT_SECONDS,
        }),
      ];
      const results = await runEvalCells(cells, {
        ...WITHOUT_REPORT,
        writeReport: true,
        reportDir,
        delayMs: LATE_DELAY_MS,
      });
      const tables = await writeCsvTables({ reportDir });
      // One row of exit.csv per cell that ran with a fault.
      expect(tables.cells.map((counted) => counted.exit)).toEqual([1, 1, 1]);
      const rows = exitRows(tables.directory);
      const nameOf = (vars: EvalEnvVariables): string =>
        evalReportFileName(vars).replace(/\.json$/, "");
      const rowOf = (vars: EvalEnvVariables): Record<string, string> => {
        const row = rows.get(nameOf(vars));
        if (row === undefined) {
          throw new Error(`exit.csv holds no row for the cell ${nameOf(vars)}`);
        }
        return row;
      };
      expect(rows.size).toBe(3);
      expect(rowOf(cells[0] as EvalEnvVariables)).toMatchObject({
        fault: "fabricated-value",
        faultyMembers: "2",
        waitSeconds: "",
        committeeSize: "7",
        quorumSize: "5",
        detection: "view-rejected",
        prescribed: "committed",
        runs: "1",
        committedRuns: "1",
        abortedRuns: "0",
        outcomeAsPrescribedRuns: "1",
        detectedRuns: "1",
        cleanExitRuns: "1",
        blame: "deviators",
        blameAsPrescribedRuns: "1",
      });
      expect(rowOf(cells[1] as EvalEnvVariables)).toMatchObject({
        fault: "silent-prepare",
        faultyMembers: "2",
        waitSeconds: String(SHORT_WAIT_SECONDS),
        detection: "ledger-silent",
        prescribed: "without-the-member",
        runs: "1",
        committedRuns: "1",
        abortedRuns: "0",
        abortReason: "",
        outcomeAsPrescribedRuns: "1",
        detectedRuns: "1",
        cleanExitRuns: "1",
        blame: "nobody",
        blameAsPrescribedRuns: "1",
      });
      // The delay that outlives its wait: its call marks the detection, and
      // the time the table reads off the log is the wait.
      const late = rowOf(cells[2] as EvalEnvVariables);
      expect(late).toMatchObject({
        fault: "delayed-transaction",
        faultyMembers: "2",
        waitSeconds: String(SHORT_WAIT_SECONDS),
        detection: "ledger-silent",
        prescribed: "by-the-wait",
        abortedRuns: "1",
        outcomeAsPrescribedRuns: "1",
        detectedRuns: "1",
        cleanExitRuns: "1",
      });
      expect(Number(late.detectionMsMedian)).toBeGreaterThanOrEqual(
        SHORT_WAIT_SECONDS * 1_000 - CLOCK_SLACK_MS,
      );
      for (const [index, cell] of results.entries()) {
        // What the table says of each run is what the reporter wrote: its
        // cost, found in its log after the transaction that landed late.
        const run = theRunOf(cell);
        const row = rowOf(cells[index] as EvalEnvVariables);
        expect(row.txBeforeOutcomeMedian).toBe(String(run.costs.targetTxCount));
        // A cost the ledger does not report is an empty field, not a zero.
        expect(row.gasBeforeOutcomeMedian).toBe(
          run.costs.targetGasTotal === null
            ? ""
            : String(run.costs.targetGasTotal),
        );
        // A time the run does not report is an empty field, not a zero.
        if (run.fault?.exitMs === null) {
          expect(row.exitMsMedian).toBe("");
        } else {
          expect(row.exitMsMedian).not.toBe("");
        }
        expect(Number(row.blamedMembersMedian)).toBe(run.judge.blamedMembers);
      }
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });
});
