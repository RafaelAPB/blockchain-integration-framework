import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runtimeCodeDigest } from "../../protocol/code-digests";
import {
  DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
  EscrowGranularity,
  GRANULARITY_CODES,
} from "../../migration/escrow-rules";
import { hexToBytes } from "./hex";

function writeUint256At(
  code: Uint8Array,
  start: number,
  length: number,
  value: bigint,
): void {
  if (
    length !== 32 ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    start + length > code.length
  ) {
    throw new Error("Invalid immutable relocation");
  }
  code.fill(0, start, start + length);
  let rest = value;
  for (let i = start + length - 1; i >= start && rest > 0n; i -= 1) {
    code[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
}

/** Expected code is local, never obtained from the deployment being checked.
 * AresEscrow has two immutables in declaration/AST order: uint8 _GRANULARITY
 * and uint256 _GLOBAL_TIMEOUT. */
export function expectedEscrowRuntimeDigest(
  granularity: EscrowGranularity,
  globalTimeoutHeight: number | bigint = DEFAULT_GLOBAL_TIMEOUT_HEIGHT,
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
  const ordered = Object.entries(deployedBytecode.immutableReferences)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, spots]) => spots);
  if (ordered.length !== 2 || !ordered[0].length || !ordered[1].length)
    throw new Error("Unexpected AresEscrow immutables");
  const values: [bigint, bigint] = [
    BigInt(GRANULARITY_CODES[granularity]),
    BigInt(globalTimeoutHeight),
  ];
  ordered.forEach((spots, idx) => {
    for (const { start, length } of spots) {
      writeUint256At(code, start, length, values[idx] as bigint);
    }
  });
  return runtimeCodeDigest(code);
}
