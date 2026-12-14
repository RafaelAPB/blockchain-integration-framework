import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runtimeCodeDigest } from "../../protocol/code-digests";
import {
  EscrowGranularity,
  GRANULARITY_CODES,
} from "../../migration/escrow-rules";
import { hexToBytes } from "./hex";

/** Expected code is local, never obtained from the deployment being checked.
 * AresEscrow has exactly one immutable, the uint8 granularity. Foundry
 * identifies each 32-byte runtime relocation for that constructor argument. */
export function expectedEscrowRuntimeDigest(
  granularity: EscrowGranularity,
): string {
  const artifactName = "foundry/out/AresEscrow.sol/AresEscrow.json";
  const artifactPath = [
    resolve(__dirname, "../../../../../dist", artifactName), // src/main/typescript/ledgers/evm
    resolve(__dirname, "../../../../..", artifactName), // dist/lib/main/typescript/ledgers/evm
  ].find(existsSync);
  if (!artifactPath)
    throw new Error(
      "Missing local AresEscrow runtime artifact: build:contracts or supply a trusted expectedRuntimeCodeDigest",
    );
  const { deployedBytecode } = JSON.parse(
    readFileSync(artifactPath, "utf8"),
  ) as {
    deployedBytecode: {
      object: string;
      immutableReferences: Record<string, { start: number; length: number }[]>;
    };
  };
  const code = hexToBytes(deployedBytecode.object);
  const refs = Object.values(deployedBytecode.immutableReferences);
  if (refs.length !== 1 || !refs[0].length)
    throw new Error("Unexpected AresEscrow immutables");
  for (const { start, length } of refs[0]) {
    if (
      length !== 32 ||
      !Number.isSafeInteger(start) ||
      start < 0 ||
      start + length > code.length
    )
      throw new Error("Invalid immutable relocation");
    code.fill(0, start, start + length);
    code[start + length - 1] = GRANULARITY_CODES[granularity];
  }
  return runtimeCodeDigest(code);
}
