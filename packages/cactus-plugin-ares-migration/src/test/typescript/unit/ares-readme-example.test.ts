/*
 * The example of the README (the section "Using the core as a library")
 * runs: the code block is read from the README itself, type-checked against
 * the source of the package, compiled and executed, so that the example
 * cannot drift from the package. The table of contents is checked against
 * the headings.
 */

import { readFileSync } from "fs";
import path from "path";

import ts from "typescript";

import * as ares from "../../../main/typescript/index";

/** The README of the package: the root of the package, four levels up from this file. */
const PACKAGE_ROOT = path.resolve(__dirname, "../../../..");
const README = path.join(PACKAGE_ROOT, "README.md");

/** The heading whose first code block is the example. */
const HEADING = "## 10. Using the core as a library";

/** The name the example imports the package by. */
const PACKAGE_NAME = "@hyperledger-cacti/cactus-plugin-ares-migration";

/** The TypeScript block that follows the heading. */
function exampleOf(readme: string): string {
  const headingAt = readme.indexOf(HEADING);
  const opening = readme.indexOf("```ts\n", headingAt);
  const closing = readme.indexOf("\n```", opening + 6);
  if (headingAt < 0 || opening < 0 || closing < 0) {
    throw new Error(
      "the README has no TypeScript block under the heading of the example",
    );
  }
  return readme.slice(opening + 6, closing);
}

/**
 * Type-checks the example as a module of the package, under the name it
 * imports the package by; the diagnostics of the example's own file are
 * returned, those of the rest of the package being the build's to report.
 */
function typeErrorsOf(source: string): readonly string[] {
  const virtual = path.join(
    PACKAGE_ROOT,
    "src/test/typescript/unit/readme-example.ts",
  );
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    esModuleInterop: true,
    skipLibCheck: true,
    types: [],
    baseUrl: PACKAGE_ROOT,
    paths: { [PACKAGE_NAME]: ["./src/main/typescript/index.ts"] },
  };
  const host = ts.createCompilerHost(options);
  const readFile: (file: string) => string | undefined =
    host.readFile.bind(host);
  const fileExists: (file: string) => boolean = host.fileExists.bind(host);
  const isVirtual = (file: string): boolean => path.resolve(file) === virtual;
  host.readFile = (file) => (isVirtual(file) ? source : readFile(file));
  host.fileExists = (file) => isVirtual(file) || fileExists(file);
  host.getSourceFile = (fileName, languageVersionOrOptions) => {
    const text = host.readFile(fileName);
    return text === undefined
      ? undefined
      : ts.createSourceFile(fileName, text, languageVersionOrOptions, true);
  };
  const program = ts.createProgram({ rootNames: [virtual], options, host });
  return ts
    .getPreEmitDiagnostics(program)
    .filter(
      (diagnostic) =>
        diagnostic.file !== undefined && isVirtual(diagnostic.file.fileName),
    )
    .map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    );
}

describe("The example of the README", () => {
  test("the block under 'Using the core as a library' type-checks against the package, and its migration commits, verifies and logs", async () => {
    const source = exampleOf(readFileSync(README, "utf8"));
    expect(typeErrorsOf(source)).toEqual([]);

    // The example imports the package by its name: in the test, that name
    // is the module under test.
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
      reportDiagnostics: true,
    });
    expect(compiled.diagnostics ?? []).toEqual([]);
    const requireByName = (name: string): unknown => {
      if (name !== PACKAGE_NAME) {
        throw new Error(
          `the example requires ${name}, which the test does not provide`,
        );
      }
      return ares;
    };
    // The example declares its function and exports nothing, as a snippet
    // does: the script hands it back from its own scope.
    // eslint-disable-next-line no-new-func
    const script = new Function(
      "require",
      "exports",
      `${compiled.outputText}\nreturn { migrate };`,
    );
    const { migrate } = script(requireByName, {}) as {
      migrate: () => Promise<boolean>;
    };
    expect(typeof migrate).toBe("function");
    await expect(migrate()).resolves.toBe(true);
  }, 60_000);

  test("the table of contents is the list of the numbered headings, in order", () => {
    const readme = readFileSync(README, "utf8");
    const contents = readme.slice(
      readme.indexOf("## Table of Contents"),
      readme.indexOf("\n## 1. "),
    );
    const entries = contents
      .split("\n")
      .filter((line) => line.startsWith("- ["))
      .map((line) => line.replace(/^- \[(.*)\]\(.*\)$/, "$1"));
    const anchors = contents
      .split("\n")
      .filter((line) => line.startsWith("- ["))
      .map((line) => line.replace(/^- \[.*\]\(#(.*)\)$/, "$1"));
    const headings = readme
      .split("\n")
      .filter((line) => /^## \d+\. /.test(line))
      .map((line) => line.replace(/^## /, ""));
    expect(entries).toEqual(headings);
    // Each anchor is the GitHub anchor of its heading: lowercase, spaces as
    // dashes, punctuation dropped.
    expect(anchors).toEqual(
      headings.map((heading) =>
        heading
          .toLowerCase()
          .replace(/[^\p{L}\p{N} -]/gu, "")
          .replace(/ /g, "-"),
      ),
    );
  });
});
