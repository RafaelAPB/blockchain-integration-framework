/*
 * RLP (recursive length prefix) encoding, as far as the EVM target ledger
 * needs it: byte strings and lists of them, for legacy transactions and for
 * the addresses of deployed contracts (the definition of the Ethereum Yellow
 * Paper, Appendix B).
 *
 *   a byte string of one byte below 0x80 is its own encoding;
 *   a byte string of at most 56 bytes is prefixed with 0x80 + its length;
 *   a longer byte string is prefixed with 0xb7 + the length of the
 *     length, then the length;
 *   a list is the concatenation of the encodings of its items, prefixed
 *     with 0xc0 + the length of that concatenation, or 0xf7 + the length
 *     of the length and the length when it exceeds 55 bytes.
 *
 * Integers are encoded as the shortest byte string that holds them, the
 * empty string for zero. Only encoding is needed here; everything the node
 * returns arrives as JSON.
 */

/** An RLP item: a byte string, or a list of items. */
export type RlpItem = Uint8Array | ReadonlyArray<RlpItem>;

/** An integer that fits in 53 bits, as the node JSON interface exchanges them. */
export type RlpNumber = number | bigint;

const LONG_LENGTH_LIMIT = 56;

/**
 * A 32-byte unsigned integer without its leading zeros, as RLP requires
 * every integer to be encoded (the signature values r and s arrive padded).
 */
export function minimalBytes(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length && bytes[start] === 0) {
    start += 1;
  }
  return bytes.slice(start);
}

/** The integer that a big-endian byte string holds. */
export function bytesToNumber(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  return value;
}

/** The shortest byte string that holds a non-negative integer (zero: empty). */
export function numberToBytes(value: RlpNumber): Uint8Array {
  let count = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  if (count < 0n) {
    throw new Error(`rlp: negative integer ${count}`);
  }
  const bytes: number[] = [];
  while (count > 0n) {
    bytes.unshift(Number(count & 0xffn));
    count >>= 8n;
  }
  return Uint8Array.from(bytes);
}

function lengthPrefix(
  shortOffset: number,
  longOffset: number,
  length: number,
): Uint8Array {
  if (length < LONG_LENGTH_LIMIT) {
    return Uint8Array.from([shortOffset + length]);
  }
  const lengthBytes = numberToBytes(length);
  return Uint8Array.from([longOffset + lengthBytes.length, ...lengthBytes]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The RLP encoding of a byte string. */
export function rlpEncodeString(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 1 && bytes[0] < 0x80) {
    return bytes;
  }
  return concat([lengthPrefix(0x80, 0xb7, bytes.length), bytes]);
}

/** The RLP encoding of a list of items. */
export function rlpEncodeList(items: ReadonlyArray<RlpItem>): Uint8Array {
  const payload = concat(items.map(rlpEncode));
  return concat([lengthPrefix(0xc0, 0xf7, payload.length), payload]);
}

/** The RLP encoding of an item. */
export function rlpEncode(item: RlpItem): Uint8Array {
  return item instanceof Uint8Array
    ? rlpEncodeString(item)
    : rlpEncodeList(item);
}
