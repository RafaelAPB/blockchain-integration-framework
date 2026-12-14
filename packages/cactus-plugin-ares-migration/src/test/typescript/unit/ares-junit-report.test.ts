jest.mock("jest-junit", () => jest.fn(() => ({ onRunComplete: jest.fn() })));

const Reporter = jest.requireActual<
  new (
    config: { testNamePattern?: string },
    options: { tier: string },
  ) => {
    readonly expected: readonly string[];
    onRunComplete(
      contexts: Set<unknown>,
      results: {
        testResults: readonly { testFilePath: string }[];
        numPendingTests: number;
      },
    ): void;
  }
>("../../../../scripts/junit-report.cjs");

test("only one unfiltered execution of every suite can certify a whole tier", () => {
  const tier = { tier: "integration" };
  const files = new Reporter({}, tier).expected.map((testFilePath) => ({
    testFilePath,
  }));
  const xml = jest.requireMock<jest.Mock>("jest-junit");
  function report(
    testResults: typeof files,
    testNamePattern?: string,
    numPendingTests = 0,
  ): void {
    const reporter = new Reporter({ testNamePattern }, tier);
    reporter.onRunComplete(new Set(), { testResults, numPendingTests });
  }
  const label = (suffix: string) =>
    expect.objectContaining({ suiteName: expect.stringMatching(`${suffix}$`) });

  report(files);
  expect(xml).toHaveBeenLastCalledWith(expect.anything(), label("whole-tier"));
  for (const selection of [files.slice(1), files.concat(files[0])]) {
    report(selection);
    expect(xml).toHaveBeenLastCalledWith(expect.anything(), label("partial"));
  }
  report(files, "one case");
  expect(xml).toHaveBeenLastCalledWith(expect.anything(), label("partial"));
  report(files, undefined, 1);
  expect(xml).toHaveBeenLastCalledWith(expect.anything(), label("partial"));
});
