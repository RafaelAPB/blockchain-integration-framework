/*
 * Hexadecimal quantities and byte strings as the JSON interface of an EVM
 * node exchanges them: byte strings are 0x-prefixed and even in length,
 * quantities are 0x-prefixed, minimal and without leading zeros.
 */

/** A 0x-prefixed hex string of `bytes`. */
export function bytesToHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

/** The bytes of a 0x-prefixed hex string of even length. */
export function hexToBytes(hex: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
    throw new Error(`hex: not a 0x-prefixed hex string of even length: ${hex}`);
  }
  return new Uint8Array(Buffer.from(hex.slice(2), "hex"));
}

/** Whether the string is a 20-byte address in hex. */
export function isAddress(hex: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(hex);
}

/** An address in lower case, with its 0x prefix. */
export function normalizeAddress(hex: string): string {
  if (!isAddress(hex)) {
    throw new Error(`hex: not an address: ${hex}`);
  }
  return hex.toLowerCase();
}

/** A non-negative integer as a quantity: 0x, then the minimal hex digits. */
export function toQuantity(value: bigint): string {
  if (value < 0n) {
    throw new Error(`hex: negative quantity ${value}`);
  }
  return `0x${value.toString(16)}`;
}

/** The integer that a quantity denotes; "" and "0x" denote zero. */
export function fromQuantity(hex: string): bigint {
  if (hex === "" || hex === "0x") {
    return 0n;
  }
  if (!/^0x[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(`hex: not a quantity: ${hex}`);
  }
  return BigInt(hex);
}

/** The integer that a quantity denotes, as a plain number (below 2^53). */
export function fromQuantityNumber(hex: string): number {
  const value = fromQuantity(hex);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`hex: quantity ${hex} exceeds the range of plain numbers`);
  }
  return Number(value);
}
