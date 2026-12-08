/*
 * The transcript of the demo (demo/ares-demo.ts): the two lines the demo
 * draws from the operation log of its run. The demos print and return an
 * exit code; the lines are read here with the console silenced.
 *
 * The fabric-to-besu demo migrates to a target that meters gas, the other
 * two to the Fabric chaincode, which meters none; the lines say so in each
 * case, and never give a zero for what was not measured.
 */

import { runDemoTranscript } from "../../../main/typescript/demo/ares-demo";

/** The lines the demo printed, with the console silenced for the run. */
async function transcriptOf(
  options: Parameters<typeof runDemoTranscript>[0],
): Promise<{ readonly exitCode: number; readonly lines: readonly string[] }> {
  const lines: string[] = [];
  const log = jest.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(line);
  });
  try {
    const exitCode = await runDemoTranscript(options);
    return { exitCode, lines };
  } finally {
    log.mockRestore();
  }
}

function lineStartingWith(lines: readonly string[], prefix: string): string {
  const line = lines.find((candidate) => candidate.startsWith(prefix));
  if (line === undefined) {
    throw new Error(`the transcript has no line starting with ${prefix}`);
  }
  return line;
}

const GAS_EACH = "[\\d,]+ gas each";

describe("The demo transcript: the operations and the cost of the escrow", () => {
  test("a migration to a target that meters gas: the transactions are counted and priced by entry point, with a total", async () => {
    const { exitCode, lines } = await transcriptOf({
      direction: "fabric-to-besu",
      keys: 2,
      committeeSize: 1,
      quorumSize: 1,
    });
    expect(exitCode).toBe(0);
    expect(lines.at(-1)).toBe("=== demo result: CLEAN COMMIT ===");
    // One member: its prepare, one stage per entry (two records and the
    // nonce), its approval and the commit: six transactions.
    const operations = lineStartingWith(lines, "operations      : ");
    expect(operations).toContain("escrow-receipt 6");
    expect(operations).toContain("escrow-call ");
    expect(operations).toMatch(/^operations {6}: \d+ \(.+\)$/);
    expect(lineStartingWith(lines, "escrow gas      : ")).toMatch(
      new RegExp(
        `^escrow gas      : prepare: 1 tx, ${GAS_EACH}; stage: 3 tx, ${GAS_EACH}; approve: 1 tx, ${GAS_EACH}; commit: 1 tx, ${GAS_EACH}; total [\\d,]+ gas$`,
      ),
    );
  });

  test("a migration to the Fabric chaincode, which meters no gas: the transactions are counted, and no gas is made up", async () => {
    const { exitCode, lines } = await transcriptOf({
      direction: "besu-to-fabric",
      keys: 2,
      committeeSize: 1,
      quorumSize: 1,
    });
    expect(exitCode).toBe(0);
    // Six transactions again: the prepare, three stages, the approval, the commit.
    expect(lineStartingWith(lines, "operations      : ")).toContain(
      "escrow-receipt 6",
    );
    expect(lineStartingWith(lines, "escrow gas      : ")).toBe(
      "escrow gas      : prepare: 1 tx, no gas metered; stage: 3 tx, no gas metered; approve: 1 tx, no gas metered; commit: 1 tx, no gas metered; total not metered",
    );
  });

  test("the tokens: a balance per holder is staged, and counted", async () => {
    const { exitCode, lines } = await transcriptOf({
      direction: "besu-to-fabric",
      asset: "token",
      holdersPerContract: 2,
      committeeSize: 1,
      quorumSize: 1,
    });
    expect(exitCode).toBe(0);
    expect(lineStartingWith(lines, "operations      : ")).toContain(
      "escrow-receipt 5",
    );
    expect(lineStartingWith(lines, "escrow gas      : ")).toContain(
      "stage: 2 tx, no gas metered",
    );
  });
});
