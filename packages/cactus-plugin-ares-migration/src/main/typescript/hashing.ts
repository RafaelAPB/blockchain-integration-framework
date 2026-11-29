/*
 * keccak-256 over byte strings: the hash of the plan digest and of the
 * escrow rules.
 */

import { Keccak } from "sha3";

import { Hashing } from "./plan-digest";

export const keccak256Hashing: Hashing = {
  keccak256: (parts: readonly Uint8Array[]): Uint8Array => {
    const hash = new Keccak(256);
    for (const part of parts) {
      hash.update(Buffer.from(part));
    }
    return new Uint8Array(hash.digest());
  },
};
