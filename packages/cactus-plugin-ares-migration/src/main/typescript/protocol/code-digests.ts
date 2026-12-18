import { readFileSync } from "node:fs";
import path from "node:path";
import { keccak256Hex } from "../cryptography/canonical";
import { keccak256Hashing } from "../cryptography/hashing";

/** Keccak of actual bytes, not of their hex/JSON representation. */
export function runtimeCodeDigest(code: Uint8Array): string {
  if (!code.length) throw new Error("No runtime code at migrator address");
  return `0x${Buffer.from(keccak256Hashing.keccak256([code])).toString("hex")}`;
}

/** Ordered manifest of local implementation modules, TS in the source runner
 * and JS in a packaged installation. Pins refer to one exact build. */
function manifest(files: readonly string[]): string {
  return keccak256Hex(
    files.map((file) => [
      file,
      runtimeCodeDigest(readFileSync(require.resolve(file))),
    ]),
  );
}

// Node loads the implementation once. Pin that build, rather than repeatedly
// reading potentially different files from disk during an existing run.
const planDigest = manifest([
  "../migration/plan",
  "../migration/plan-digest",
  "../cryptography/hashing",
  "../cryptography/canonical",
  "./ares-cfg",
  "./application-domain",
  "../views/merge",
  "../views/ledger-reader",
]);

export function planGeneratorCodeDigest(): string {
  return planDigest;
}

/** In the simulator the deployed code is the JS rules and mock target, not Solidity. */
const simulatedDigest = `0x${manifest([
  "../migration/target-ledger",
  "../migration/escrow-rules",
  "../migration/plan-digest",
  "../cryptography/hashing",
])}`;

export function simulatedRuntimeCodeDigest(): string {
  return simulatedDigest;
}

let cachedFabricChaincodeDigest: string | null = null;

/** Deterministic Keccak-256 manifest of the deployed `ares-kv` Fabric chaincode sources. */
export function fabricChaincodeRuntimeDigest(): string {
  if (cachedFabricChaincodeDigest !== null) {
    return cachedFabricChaincodeDigest;
  }
  const chaincodeSrc = path.resolve(
    __dirname,
    "..",
    "chaincode",
    "ares-kv",
    "chaincode-typescript",
    "src",
  );
  // In compiled dist/lib/main/typescript/protocol, step back to src/main/typescript/chaincode when needed:
  const resolvedSrc = (() => {
    try {
      readFileSync(path.join(chaincodeSrc, "ares-kv.ts"));
      return chaincodeSrc;
    } catch {
      return path.resolve(
        __dirname,
        "..",
        "..",
        "..",
        "..",
        "..",
        "src",
        "main",
        "typescript",
        "chaincode",
        "ares-kv",
        "chaincode-typescript",
        "src",
      );
    }
  })();
  const files = [
    "ares-kv.ts",
    "escrow-rules.ts",
    "plan-digest.ts",
    "merkle.ts",
    "hashing.ts",
    "index.ts",
  ];
  cachedFabricChaincodeDigest = `0x${keccak256Hex(
    files.map((file) => [
      file,
      runtimeCodeDigest(readFileSync(path.join(resolvedSrc, file))),
    ]),
  )}`;
  return cachedFabricChaincodeDigest;
}
