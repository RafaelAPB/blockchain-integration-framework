// SPDX-License-Identifier: Apache-2.0

/*
 * keccak-256 over byte strings for the chaincode: the hash of the plan
 * digest and of the escrow rules. The library is js-sha3, the chaincode's
 * own dependency; plain arrays of bytes are accepted by every version of it.
 */

import { Keccak } from "js-sha3";

import { Hashing } from "./plan-digest";

export const keccak256Hashing: Hashing = {
  keccak256: (parts: readonly Uint8Array[]): Uint8Array => {
    const hash = new Keccak(256);
    for (const part of parts) {
      hash.update(Array.from(part));
    }
    return Uint8Array.from(hash.digest());
  },
};
