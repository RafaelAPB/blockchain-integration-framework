/*
 * The differential fixtures of the migration escrow are a committed file:
 * the Foundry suite and the chaincode tests read them. This test fails when
 * the file differs from what the core computes, so the three
 * implementations cannot drift apart unnoticed. After a change of the
 * plans, rewrite the file with `yarn run write:escrow-fixture`.
 */

import { existsSync, readFileSync } from "fs";

import {
  ESCROW_FIXTURE_PATH,
  buildEscrowFixture,
  decodeCaseBlob,
  encodeCaseBlob,
  serializeEscrowFixture,
} from "../utils/escrow-fixture";

describe("Escrow differential fixtures", () => {
  const generated = serializeEscrowFixture(buildEscrowFixture());

  test("the committed file is the one the core generates", () => {
    expect(existsSync(ESCROW_FIXTURE_PATH)).toBe(true);
    expect(readFileSync(ESCROW_FIXTURE_PATH, "utf8")).toBe(generated);
  });

  test("the byte string of each plan reads back to the transactions of the plan", () => {
    for (const plan of buildEscrowFixture().cases) {
      const { name, blob, ...fields } = plan;
      expect(decodeCaseBlob(blob)).toEqual({
        ...fields,
        transactions: [...fields.transactions].sort(
          (a, b) => a.index - b.index,
        ),
      });
      expect(encodeCaseBlob(decodeCaseBlob(blob))).toBe(blob);
      expect(blob.startsWith("0x")).toBe(true);
    }
  });

  test("the plans cover one leaf, odd and even trees, and several layers", () => {
    const fixture = buildEscrowFixture();
    expect(fixture.cases.map((plan) => plan.leafCount)).toEqual([
      1, 3, 5, 5, 6, 7, 8, 3, 64,
    ]);
    expect(fixture.cases.map((plan) => plan.depth)).toEqual([
      0, 2, 3, 3, 3, 3, 3, 2, 6,
    ]);
    expect(fixture.caseCount).toBe(fixture.cases.length);
    expect(new Set(fixture.cases.map((plan) => plan.dStar)).size).toBe(
      fixture.cases.length,
    );
    for (const plan of fixture.cases) {
      expect(plan.cStar).not.toBe(plan.dStar);
      for (const tx of plan.transactions) {
        expect(tx.proof).toHaveLength(plan.depth);
        expect(tx.index).toBeGreaterThanOrEqual(0);
        expect(tx.index).toBeLessThan(plan.leafCount);
      }
      expect(new Set(plan.transactions.map((tx) => tx.index)).size).toBe(
        plan.leafCount,
      );
    }
  });

  test("every plan writes each key once, save the duplicate-key plan, which writes one key from two leaves", () => {
    const fixture = buildEscrowFixture();
    for (const plan of fixture.cases) {
      expect(new Set(plan.transactions.map((tx) => tx.key)).size).toBe(
        plan.leafCount,
      );
    }
    const plan = fixture.duplicateKeyCase;
    expect(plan.name).toBe("same-key-two-leaves");
    expect(plan.leafCount).toBe(2);
    expect(new Set(plan.transactions.map((tx) => tx.key)).size).toBe(1);
    const { blob, name, ...fields } = plan;
    expect(decodeCaseBlob(blob)).toEqual(fields);
    expect(fixture.cases.some((other) => other.dStar === plan.dStar)).toBe(
      false,
    );
  });
});
