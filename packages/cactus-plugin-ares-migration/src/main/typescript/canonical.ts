/*
 * Canonical serialization and digest helpers for the Ares migration protocol.
 * All protocol artifacts are digested over a canonical JSON serialization so
 * that any correct member (or an external judge, Definition 8 of the paper)
 * recomputes byte-identical digests. This underpins Invariant 3
 * (deterministic consolidation) and the judge's digest recomputation.
 *
 * Hardened: the serializer is total over JSON-representable values
 * and FAILS CLOSED on everything else. Two logically distinct payloads can
 * never collide through lossy coercion, and hostile or buggy inputs raise a
 * typed {@link AresCanonicalizationError} instead of a raw crash:
 *
 *  - `undefined` values (object members, array elements, holes) are rejected,
 *    not silently dropped/coerced (previously `{a:1,b:undefined}` digested
 *    identically to `{a:1}`, and `[1,,2]` to `[1,null,2]`);
 *  - non-finite numbers (NaN/Infinity) are rejected, not coerced to `null`
 *    (previously `{a:NaN}` digested identically to `{a:null}`);
 *  - BigInts, functions, symbols, Maps/Sets/Dates and other non-plain
 *    objects are rejected instead of being silently stringified/dropped
 *    (previously `new Map()` digested identically to `{}`);
 *  - circular structures are rejected with a typed error (previously a raw
 *    TypeError leaked from JSON.stringify);
 *  - `-0` serializes as `0` (IEEE equality, RFC 8785 JCS rule) and numbers
 *    use the ECMAScript shortest round-trip form, so serialization is
 *    stable across processes.
 */

import { keccak256 } from "js-sha3";

/** Typed failure of canonical serialization (fail-closed, never lossy). */
export class AresCanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresCanonicalizationError";
  }
}

/** ECMAScript code-unit order: total, process-independent key ordering. */
function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function serialize(
  value: unknown,
  ancestors: Set<object>,
  path: string,
): string {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number": {
      if (!Number.isFinite(value)) {
        throw new AresCanonicalizationError(
          `non-finite number at ${path}: JSON has no representation for ${String(value)}`,
        );
      }
      // -0 serializes as 0 (IEEE equality; RFC 8785 rule).
      return value === 0 ? "0" : JSON.stringify(value);
    }
    case "bigint":
      throw new AresCanonicalizationError(
        `bigint at ${path}: not JSON-representable; encode it as a string first`,
      );
    case "undefined":
      throw new AresCanonicalizationError(
        `undefined at ${path}: not JSON-representable; dropping it would collide with the key's absence`,
      );
    case "function":
    case "symbol":
      throw new AresCanonicalizationError(
        `${typeof value} at ${path}: not JSON-representable`,
      );
    case "object": {
      const container = value as object;
      if (ancestors.has(container)) {
        throw new AresCanonicalizationError(
          `circular reference at ${path}: protocol artifacts must be acyclic`,
        );
      }
      if (Array.isArray(container)) {
        ancestors.add(container);
        try {
          // Index loop, not Array.prototype.map: map silently SKIPS holes,
          // which would serialize a holey array as an invalid-JSON string
          // instead of failing closed on the undefined element.
          const parts: string[] = [];
          for (let index = 0; index < container.length; index++) {
            parts.push(
              serialize(container[index], ancestors, `${path}[${index}]`),
            );
          }
          return `[${parts.join(",")}]`;
        } finally {
          ancestors.delete(container);
        }
      }
      if (!isPlainObject(container)) {
        throw new AresCanonicalizationError(
          `non-plain object (${container.constructor?.name ?? "unknown prototype"}) at ${path}: serialize to plain JSON first`,
        );
      }
      ancestors.add(container);
      try {
        const keys = Object.keys(container).sort(compareKeys);
        const parts = keys.map(
          (key) =>
            `${JSON.stringify(key)}:${serialize(
              (container as Record<string, unknown>)[key],
              ancestors,
              `${path}.${key}`,
            )}`,
        );
        return `{${parts.join(",")}}`;
      } finally {
        ancestors.delete(container);
      }
    }
    default:
      throw new AresCanonicalizationError(
        `unsupported value of type ${typeof value} at ${path}`,
      );
  }
}

/**
 * Deterministic, key-order-independent JSON serialization of a value.
 * Stable across processes for any JSON-representable protocol artifact.
 * Throws {@link AresCanonicalizationError} for values outside canonical
 * JSON (undefined/NaN/Infinity/bigint/cycles/non-plain objects): the
 * digest of a protocol artifact must never depend on lossy coercion.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set(), "$");
}

/**
 * Collision-resistant digest (keccak256, hex-encoded) of the canonical
 * serialization of `value`. Corresponds to \digest{\cdot} in the paper.
 */
export function keccak256Hex(value: unknown): string {
  // Hashed as the bytes Node writes for the text, as everywhere in the core.
  return keccak256(Buffer.from(canonicalJson(value), "utf8"));
}

/**
 * Raw 32-byte digest of the canonical serialization of `value`, suitable as
 * the message input of an ECDSA signature over secp256k1.
 */
export function keccak256Bytes(value: unknown): Buffer {
  return Buffer.from(keccak256Hex(value), "hex");
}
