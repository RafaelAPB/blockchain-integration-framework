/*
 * keccak-256 over byte strings: the hash of the plan digest and of the
 * escrow rules.
 */

import { keccak256 } from "js-sha3";

import { Hashing } from "../migration/plan-digest";

export const keccak256Hashing: Hashing = {
  keccak256: (parts: readonly Uint8Array[]): Uint8Array => {
    const hash = keccak256.create();
    for (const part of parts) {
      // Every part is digested as a Buffer reads it. An array of bytes goes
      // to the library as it is; anything else is made a Buffer first, so
      // that the digest depends on the parts alone and not on the reader.
      hash.update(part instanceof Uint8Array ? part : Buffer.from(part));
    }
    return new Uint8Array(hash.arrayBuffer());
  },
};
