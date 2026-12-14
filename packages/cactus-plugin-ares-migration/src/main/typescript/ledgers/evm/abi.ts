/*
 * The ABI of the calls to the migration escrow, without an ABI library: the
 * signature of a function drives both the encoding of its arguments and the
 * decoding of its result.
 *
 * The types are the ones the escrow and the key-value store use: uintN,
 * bool, bytes32, address, bytes and string (encoded alike), and arrays of
 * any of them (address[], bytes32[], bytes[]). Arguments are encoded as the
 * ABI specifies: every argument has a 32-byte word in the head, the static
 * ones hold their value, the dynamic ones (bytes, arrays) hold the offset
 * of their data, and the data follows the head in the order of the
 * arguments. An array of a dynamic type (bytes[]) holds its length, then
 * the offset of each element from the start of its offset words, then the
 * data of the elements.
 */

import { keccak256Hashing } from "../../cryptography/hashing";
import { hexToBytes, isAddress } from "./hex";

/** A static ABI type, or a dynamic one. */
export type AbiType = "uint" | "bool" | "bytes32" | "address" | "bytes";

/** One parsed parameter: its type, its width for uint, and whether it is an array. */
export interface AbiParameter {
  readonly type: AbiType;
  /** The number of bits of a uint; 0 for the other types. */
  readonly bits: number;
  readonly isArray: boolean;
}

/** A value of an argument: an integer, a boolean, bytes, or a list of static values. */
export type AbiValue =
  | bigint
  | boolean
  | Uint8Array
  | string
  | readonly AbiValue[];

const WORD = 32;

/** Parses a parameter such as "uint32", "bytes32[]", "address", "bytes" or "bytes[]". */
export function parseAbiParameter(text: string): AbiParameter {
  // A string is encoded like bytes: its UTF-8 bytes, given as a Uint8Array.
  const match = /^(uint(\d*)|bool|bytes32|address|bytes|string)(\[\])?$/.exec(
    text,
  );
  if (match === null || match[1] === undefined) {
    throw new Error(`abi: unsupported parameter type ${text}`);
  }
  const base =
    match[1] === "string"
      ? "bytes"
      : match[2] === undefined
        ? match[1]
        : `uint`;
  const bits = base === "uint" ? Number(match[2] || "256") : 0;
  if (base === "uint" && (bits === 0 || bits > 256 || bits % 8 !== 0)) {
    throw new Error(`abi: unsupported integer width ${text}`);
  }
  const type: AbiType =
    base === "uint"
      ? "uint"
      : (base as "bool" | "bytes32" | "address" | "bytes");
  return { type, bits, isArray: match[3] !== undefined };
}

/** Splits "name(uint256,bytes)" into its name and its parameters. */
export function parseAbiSignature(signature: string): {
  readonly name: string;
  readonly parameters: readonly AbiParameter[];
} {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\((.*)\)$/.exec(signature);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw new Error(`abi: malformed signature ${signature}`);
  }
  const parameters =
    match[2] === ""
      ? []
      : match[2].split(",").map((text) => parseAbiParameter(text.trim()));
  return { name: match[1], parameters };
}

/** The four bytes that select a function. */
export function functionSelector(signature: string): Uint8Array {
  const digest = keccak256Hashing.keccak256([
    new Uint8Array(Buffer.from(signature, "utf8")),
  ]);
  return digest.slice(0, 4);
}

/** A 32-byte word. */
function word(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(WORD);
  out.set(bytes, WORD - bytes.length);
  return out;
}

function bigIntOf(value: bigint, bits: number, what: string): Uint8Array {
  const max = bits === 256 ? (1n << 255n) * 2n - 1n : (1n << BigInt(bits)) - 1n;
  if (value < 0n || value > max) {
    throw new Error(`abi: ${what} does not fit in uint${bits}: ${value}`);
  }
  const out = new Uint8Array(WORD);
  let rest = value;
  for (let i = WORD - 1; i >= 0 && rest > 0n; i -= 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

function encodeStatic(parameter: AbiParameter, value: AbiValue): Uint8Array {
  switch (parameter.type) {
    case "uint":
      if (typeof value !== "bigint") {
        throw new Error("abi: a uint argument is a bigint");
      }
      return bigIntOf(value, parameter.bits, "argument");
    case "bool":
      if (typeof value !== "boolean") {
        throw new Error("abi: a bool argument is a boolean");
      }
      return word(Uint8Array.from([value ? 1 : 0]));
    case "bytes32":
      if (!(value instanceof Uint8Array) || value.length !== WORD) {
        throw new Error("abi: a bytes32 argument holds exactly 32 bytes");
      }
      return value;
    case "address":
      if (typeof value !== "string" || !isAddress(value)) {
        throw new Error("abi: an address argument is a 0x-prefixed address");
      }
      return word(hexToBytes(value));
    default:
      throw new Error("abi: bytes is not a static type");
  }
}

function padded(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(bytes.length / WORD) * WORD);
  out.set(bytes);
  return out;
}

/**
 * The calldata of a call: the selector of the signature, then the encoded
 * arguments.
 */
export function encodeCall(
  signature: string,
  values: readonly AbiValue[],
): Uint8Array {
  return concatBytes([
    functionSelector(signature),
    encodeArguments(signature, values),
  ]);
}

/**
 * The encoded arguments of a signature, without a selector: what follows
 * the bytecode when a constructor takes arguments.
 */
export function encodeArguments(
  signature: string,
  values: readonly AbiValue[],
): Uint8Array {
  const { parameters } = parseAbiSignature(signature);
  if (values.length !== parameters.length) {
    throw new Error(
      `abi: ${signature} takes ${parameters.length} arguments, got ${values.length}`,
    );
  }
  const head: Uint8Array[] = [];
  const tail: Uint8Array[] = [];
  parameters.forEach((parameter, index) => {
    const value = values[index];
    if (value === undefined) {
      throw new Error(`abi: missing argument ${index}`);
    }
    if (!parameter.isArray && parameter.type !== "bytes") {
      head.push(encodeStatic(parameter, value));
      return;
    }
    // A dynamic argument: its word in the head holds the offset of its data.
    const offset = WORD * parameters.length + totalLength(tail);
    head.push(bigIntOf(BigInt(offset), 256, "offset"));
    tail.push(encodeDynamic(parameter, value));
  });
  return concatBytes([...head, ...tail]);
}

/**
 * The data of a dynamic argument: bytes hold their length and their padded
 * bytes; an array holds its length and one word per element when the
 * elements are static; an array of bytes holds its length, the offset of
 * each element from the start of its offset words, and the data of the
 * elements.
 */
function encodeDynamic(parameter: AbiParameter, value: AbiValue): Uint8Array {
  if (!parameter.isArray) {
    if (!(value instanceof Uint8Array)) {
      throw new Error("abi: a bytes argument holds bytes");
    }
    return concatBytes([
      bigIntOf(BigInt(value.length), 256, "length"),
      padded(value),
    ]);
  }
  if (!Array.isArray(value)) {
    throw new Error("abi: an array argument is a list");
  }
  const element: AbiParameter = { ...parameter, isArray: false };
  const length = bigIntOf(BigInt(value.length), 256, "length");
  if (element.type === "bytes") {
    // The offsets are relative to the first of them: the first element
    // follows the offset words of the array.
    const offsets: Uint8Array[] = [];
    const data: Uint8Array[] = [];
    let offset = value.length * WORD;
    for (const item of value) {
      offsets.push(bigIntOf(BigInt(offset), 256, "offset"));
      const encoded = encodeDynamic(element, item);
      data.push(encoded);
      offset += encoded.length;
    }
    return concatBytes([length, ...offsets, ...data]);
  }
  return concatBytes([
    length,
    ...value.map((item) => encodeStatic(element, item)),
  ]);
}

function totalLength(parts: readonly Uint8Array[]): number {
  return parts.reduce((sum, part) => sum + part.length, 0);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(totalLength(parts));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function bigIntFromWord(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  return value;
}

/** The word of `data` at `at`, as an integer; an error when the word lies outside the data. */
function wordAt(data: Uint8Array, at: number, what: string): bigint {
  const bytes = data.subarray(at, at + WORD);
  if (at < 0 || bytes.length !== WORD) {
    throw new Error(`abi: ${what} outside the data`);
  }
  return bigIntFromWord(bytes);
}

function decodeStatic(parameter: AbiParameter, bytes: Uint8Array): AbiValue {
  switch (parameter.type) {
    case "uint":
      return bigIntFromWord(bytes);
    case "bool":
      if (bytes[WORD - 1] !== 0 && bytes[WORD - 1] !== 1) {
        throw new Error("abi: a bool word is 0 or 1");
      }
      return bytes[WORD - 1] === 1;
    case "bytes32":
      return bytes;
    case "address": {
      const address = Buffer.from(bytes.subarray(WORD - 20)).toString("hex");
      return `0x${address}`;
    }
    default:
      throw new Error("abi: bytes is not a static type");
  }
}

/**
 * Decodes the data that a call returned. `outputs` lists the types in
 * order, in the notation of a signature ("uint256,bytes32").
 */
export function decodeOutput(outputs: string, data: Uint8Array): AbiValue[] {
  const parameters =
    outputs === ""
      ? []
      : outputs.split(",").map((text) => parseAbiParameter(text.trim()));
  const values: AbiValue[] = parameters.map((parameter, index) => {
    const at = index * WORD;
    const bytes = data.subarray(at, at + WORD);
    if (bytes.length !== WORD) {
      throw new Error(
        `abi: output shorter than its ${parameters.length} words`,
      );
    }
    if (!parameter.isArray && parameter.type !== "bytes") {
      return decodeStatic(parameter, bytes);
    }
    const start = Number(bigIntFromWord(bytes));
    if (start > data.length - WORD) {
      throw new Error("abi: offset of a dynamic output outside the data");
    }
    return decodeDynamic(parameter, data, start);
  });
  return values;
}

/**
 * A dynamic output, at the offset its word names: bytes, an array of
 * static values (one word each), or an array of bytes (each at the offset
 * it names from the first of the offset words).
 */
function decodeDynamic(
  parameter: AbiParameter,
  data: Uint8Array,
  start: number,
): AbiValue {
  const length = Number(wordAt(data, start, "length of a dynamic output"));
  // Bytes follow their length word by byte; the elements of an array, static
  // values or offsets, take a word each.
  const width = parameter.isArray ? WORD : 1;
  if (start + WORD + length * width > data.length) {
    throw new Error("abi: length of a dynamic output outside the data");
  }
  if (!parameter.isArray) {
    return data.slice(start + WORD, start + WORD + length);
  }
  const element: AbiParameter = { ...parameter, isArray: false };
  if (element.type === "bytes") {
    // The offsets are relative to the first of them.
    return Array.from({ length }, (_, i) => {
      const offset = Number(
        wordAt(data, start + WORD + i * WORD, "offset of an element"),
      );
      return decodeDynamic(element, data, start + WORD + offset);
    });
  }
  return Array.from({ length }, (_, i) =>
    decodeStatic(
      element,
      data.subarray(start + WORD + i * WORD, start + WORD + (i + 1) * WORD),
    ),
  );
}
