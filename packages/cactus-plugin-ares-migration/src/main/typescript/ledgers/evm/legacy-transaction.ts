/*
 * Legacy (type 0) transactions for the EVM target ledger, signed under
 * EIP-155: the transaction carries the identifier of the chain, so that a
 * signed transaction is valid on one chain only.
 *
 *   signing hash = keccak256(rlp([nonce, gasPrice, gasLimit, to, value,
 *                                  data, chainId, 0, 0]))
 *   v = 35 + 2 * chainId + recovery bit
 *   raw          = rlp([nonce, gasPrice, gasLimit, to, value, data, v, r, s])
 *
 * Every integer is encoded without leading zeros, r and s included.
 *
 * Anvil, the local node of the tests, and the Besu nodes of the consortium
 * accept these transactions; the ledger adapter of the evaluation therefore
 * needs neither the typed transactions of EIP-1559 nor an account library.
 */

import secp256k1 from "secp256k1";

import { keccak256Hashing } from "../../cryptography/hashing";
import { bytesToHex, hexToBytes, normalizeAddress } from "./hex";
import { minimalBytes, numberToBytes, rlpEncodeList } from "./rlp";

/** An unsigned legacy transaction. */
export interface LegacyTransaction {
  readonly nonce: bigint;
  /** The price of a unit of gas, in wei. */
  readonly gasPrice: bigint;
  readonly gasLimit: bigint;
  /** The recipient; null when the transaction deploys the code in `data`. */
  readonly to: string | null;
  /** The value sent, in wei. */
  readonly value: bigint;
  readonly data: Uint8Array;
}

/** A signed legacy transaction, ready for `eth_sendRawTransaction`. */
export interface SignedTransaction {
  /** The RLP encoding of the signed transaction, in hex. */
  readonly raw: string;
  /** The hash of the raw transaction. */
  readonly hash: string;
  /** The address of the signer. */
  readonly from: string;
}

/** keccak-256 of the bytes. */
export function keccak256(bytes: Uint8Array): Uint8Array {
  return keccak256Hashing.keccak256([bytes]);
}

/** The address that a 65-byte uncompressed public key denotes. */
export function addressFromPublicKey(publicKey: Uint8Array): string {
  if (publicKey.length !== 65 || publicKey[0] !== 4) {
    throw new Error("evm: expected a 65-byte uncompressed public key");
  }
  return bytesToHex(keccak256(publicKey.slice(1)).slice(12));
}

/** The address that a 32-byte private key denotes. */
export function addressFromPrivateKey(privateKey: Uint8Array): string {
  return addressFromPublicKey(
    new Uint8Array(secp256k1.publicKeyCreate(Buffer.from(privateKey), false)),
  );
}

/** The address of the contract that `sender` deploys with the given nonce (CREATE). */
export function contractAddress(sender: string, nonce: bigint): string {
  const address = keccak256(
    rlpEncodeList([hexToBytes(normalizeAddress(sender)), numberToBytes(nonce)]),
  ).slice(12);
  return bytesToHex(address);
}

function assertCount(value: bigint, field: string): void {
  if (value < 0n) {
    throw new Error(`evm: negative ${field} in a transaction`);
  }
}

/** Signs a legacy transaction under EIP-155. */
export function signLegacyTransaction(
  tx: LegacyTransaction,
  chainId: number,
  privateKey: Uint8Array,
): SignedTransaction {
  if (privateKey.length !== 32) {
    throw new Error("evm: a private key holds 32 bytes");
  }
  if (!Number.isInteger(chainId) || chainId < 1) {
    throw new Error(
      `evm: EIP-155 needs a chain identifier of at least 1, got ${chainId}`,
    );
  }
  assertCount(tx.nonce, "nonce");
  assertCount(tx.gasPrice, "gas price");
  assertCount(tx.gasLimit, "gas limit");
  assertCount(tx.value, "value");
  const to =
    tx.to === null ? new Uint8Array() : hexToBytes(normalizeAddress(tx.to));
  const fields = [
    numberToBytes(tx.nonce),
    numberToBytes(tx.gasPrice),
    numberToBytes(tx.gasLimit),
    to,
    numberToBytes(tx.value),
    tx.data,
  ];
  const signingHash = keccak256(
    rlpEncodeList([
      ...fields,
      numberToBytes(chainId),
      new Uint8Array(),
      new Uint8Array(),
    ]),
  );
  const { signature, recid } = secp256k1.ecdsaSign(
    Buffer.from(signingHash),
    Buffer.from(privateKey),
  );
  const v = 35 + 2 * chainId + recid;
  // r and s are integers: RLP takes them without leading zeros.
  const raw = rlpEncodeList([
    ...fields,
    numberToBytes(v),
    minimalBytes(signature.slice(0, 32)),
    minimalBytes(signature.slice(32)),
  ]);
  return {
    raw: bytesToHex(raw),
    hash: bytesToHex(keccak256(raw)),
    from: addressFromPrivateKey(privateKey),
  };
}
