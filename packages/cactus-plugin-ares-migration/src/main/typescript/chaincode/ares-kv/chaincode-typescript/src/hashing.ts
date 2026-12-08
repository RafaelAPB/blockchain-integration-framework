// SPDX-License-Identifier: Apache-2.0

/*
 * keccak-256 over byte strings for the chaincode: the hash of the plan
 * digest and of the escrow rules. The library is js-sha3, the version the
 * chaincode's package pins: the hash object it creates is fed the parts one
 * by one, and read once as bytes.
 */

import { keccak256 } from "js-sha3";

import { Hashing } from "./plan-digest";

export const keccak256Hashing: Hashing = {
  keccak256: (parts: readonly Uint8Array[]): Uint8Array => {
    const hash = keccak256.create();
    for (const part of parts) {
      hash.update(part);
    }
    return new Uint8Array(hash.arrayBuffer());
  },
};
