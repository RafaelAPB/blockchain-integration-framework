/*
 * End-to-end pilot integration suite exercising `runEvalCell`, manifest
 * generation, and CSV post-processing across all four real containerized
 * ledger pairs:
 *   - `evm-evm`       (Docker Anvil 1.5.1 -> Docker Anvil 1.5.1)
 *   - `evm-fabric`    (Docker Anvil 1.5.1 -> FabricTestLedgerV1 2.5.6 + ares-kv)
 *   - `fabric-evm`    (FabricTestLedgerV1 2.5.6 + ares-kv -> Docker Anvil 1.5.1)
 *   - `fabric-fabric` (FabricTestLedgerV1 #1 -> FabricTestLedgerV1 #2)
 *
 * Automatically skipped when Docker is unavailable.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  expectCommittedWithCleanPostConditions,
  expectGuardrailRan,
} from "../experiments/utils/eval-assertions";
import {
  EVAL_LEDGER_PAIRS,
  EvalLedgerPair,
  pairMetersTargetGas,
} from "../experiments/utils/eval-block-ledgers";
import { writeCsvTables } from "../experiments/utils/eval-csv";
import {
  evalManifestFileName,
  writeManifest,
} from "../experiments/utils/eval-manifest";
import {
  EvalEnvVariables,
  runEvalCell,
} from "../experiments/utils/eval-reporter";
import { isDockerAvailableSync } from "../utils/docker-anvil-node";

const describeIfDocker = isDockerAvailableSync() ? describe : describe.skip;

describeIfDocker(
  "Real containerized ledgers: all four migration pairs via runEvalCell",
  () => {
    jest.setTimeout(15 * 60_000);

    let reportDir = "";

    beforeAll(() => {
      reportDir = mkdtempSync(path.join(tmpdir(), "ares-real-pairs-"));
    });

    afterAll(() => {
      if (reportDir !== "") {
        rmSync(reportDir, { recursive: true, force: true });
      }
    });

    test.each(EVAL_LEDGER_PAIRS)(
      "%s: commits cleanly with strict B1..B5 audit, twin guardrail, and container manifest metadata",
      async (pair: EvalLedgerPair) => {
        const vars: EvalEnvVariables = {
          direction: pair.startsWith("fabric-")
            ? "fabric-to-besu"
            : "besu-to-fabric",
          ledger: pair,
          asset: "oracle",
          keys: 4,
          contracts: 1,
          committeeSize: 3,
          quorumSize: 3,
          migrationGranularity: "packed",
          runs: 1,
          warmups: 0,
          seed: 1,
          conflicts: 0,
          abortAt: undefined,
        };

        const cell = await runEvalCell(vars, {
          runs: 1,
          warmups: 0,
          seed: 1,
          reportDir,
        });
        await writeManifest(cell);

        expectGuardrailRan(cell, "committed");
        expect(cell.runs).toHaveLength(1);

        for (const run of cell.runs) {
          expectCommittedWithCleanPostConditions(vars, run);
          expect(run.judge.verdictClean).toBe(true);
          expect(run.judge.auditCoverage).toBe("complete");
          const metersGas = pairMetersTargetGas(pair);
          expect(run.costs.targetGasTotal !== null).toBe(metersGas);
          expect(run.costs.targetTxCount).toBeGreaterThan(0);
          expect(run.costs.targetWrittenBytes).toBeGreaterThan(0);
          expect(run.baseline !== null).toBe(metersGas);
        }

        const manifestPath = path.join(reportDir, evalManifestFileName(vars));
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
          ledger: string;
          ledgers?: Array<{
            kind: string;
            image: string;
            repoDigest: string;
            ordererBatch?: { batchTimeout: string };
          }>;
          runs: Array<{
            name: string;
            ledgerInstances?: {
              sourceInstanceId: string;
              targetInstanceId: string;
              runNamespacePrefix: string;
            };
          }>;
        };

        expect(manifest.ledger).toBe(pair);
        expect(manifest.ledgers?.length).toBeGreaterThanOrEqual(1);
        if (pair !== "evm-evm") {
          const fabricInstances = (manifest.ledgers ?? []).filter(
            (l) => l.kind === "fabric",
          );
          expect(fabricInstances.length).toBe(pair === "fabric-fabric" ? 2 : 1);
          for (const fab of fabricInstances) {
            expect(fab.image).toContain("cactus-fabric2-all-in-one");
            expect(fab.ordererBatch?.batchTimeout).toBe("50ms");
          }
        }
        // Every run in the block has a distinct multi-tenant namespace prefix.
        const prefixes = manifest.runs.map(
          (r) => r.ledgerInstances?.runNamespacePrefix,
        );
        expect(
          prefixes.every((p) => typeof p === "string" && p.length > 0),
        ).toBe(true);
        expect(new Set(prefixes).size).toBe(manifest.runs.length);
      },
    );

    test("writeCsvTables post-processes all four real-pair reports without error", async () => {
      const tables = await writeCsvTables({ reportDir });
      expect(tables.cells.map((c) => c.ledger).sort()).toEqual(
        [...EVAL_LEDGER_PAIRS].sort(),
      );
    });
  },
);
