const { spawnSync } = require("node:child_process");
const { readdirSync } = require("node:fs");
const { resolve } = require("node:path");
const JestJUnit = require("jest-junit");

const cwd = resolve(__dirname, "..");
function provenance() {
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  const head = git("rev-parse", "--verify", "HEAD");
  const status = git("status", "--porcelain");
  const revision = head.status === 0 ? head.stdout.trim() : "unversioned";
  const tree =
    status.status !== 0 ? "unknown" : status.stdout ? "dirty" : "clean";
  return { revision, tree };
}

function suiteFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = resolve(dir, entry.name);
    if (entry.isDirectory()) return suiteFiles(file);
    return entry.isFile() && entry.name.endsWith(".test.ts") ? [file] : [];
  });
}

// Keep junit's XML format, including its skip/error counts. Mark completeness
// from the files actually executed, not from whether the caller used a filter.
module.exports = class AresJUnit {
  constructor(config, { tier }) {
    this.config = config;
    this.tier = tier;
    this.start = provenance();
    this.expected = suiteFiles(resolve(cwd, "src/test/typescript", tier));
  }

  onRunComplete(contexts, results) {
    const end = provenance();
    const { revision, tree } = this.start;
    const stable = revision === end.revision && tree === end.tree;
    const seen = new Set(
      results.testResults.map((suite) => suite.testFilePath),
    );
    const whole =
      this.expected.length > 0 &&
      this.expected.length === results.testResults.length &&
      this.expected.every((file) => seen.has(file)) &&
      !results.wasInterrupted &&
      !results.numPendingTests &&
      !results.numTodoTests &&
      !this.config.testNamePattern;
    const name = `ares-${this.tier}-${revision}-${stable ? tree : "changed"}-${whole ? "whole-tier" : "partial"}`;
    new JestJUnit(this.config, {
      outputDirectory: resolve(cwd, "reports/junit"),
      outputName: name,
      uniqueOutputName: "true",
      suiteName: name,
      addFileAttribute: "true",
      reportTestSuiteErrors: "true",
    }).onRunComplete(contexts, results);
  }
};
