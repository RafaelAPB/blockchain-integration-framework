/*
 * Hardening: canonical serialization (digest(.)) and Merkle
 * commitments under adversarial inputs.
 *
 * Canonical serialization must be lossless for JSON-representable artifacts
 * (two logically identical payloads -> identical digests) and must FAIL
 * CLOSED - with the typed AresCanonicalizationError - on everything that
 * JSON cannot represent, because every lossy coercion is a trivial digest
 * collision between two DIFFERENT payloads (regressions documented inline).
 */

import {
  AresCanonicalizationError,
  canonicalJson,
  keccak256Bytes,
  keccak256Hex,
} from "../../../main/typescript/index";

import { SeededRandom } from "../utils/ares-fuzz-utils";

describe("Canonical serialization (hardened)", () => {
  test("key order never affects the digest; different payloads never collide", () => {
    const a = { b: 1, a: 2, nested: { y: [1, 2], x: true } };
    const b = { nested: { x: true, y: [1, 2] }, a: 2, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(keccak256Hex(a)).toBe(keccak256Hex(b));

    // Distinct payload classes must digest distinctly.
    const payloads = [{ a: 1 }, { a: "1" }, { a: 0 }, { a: false }, [1], []];
    const digests = payloads.map((payload) => keccak256Hex(payload));
    expect(new Set(digests).size).toBe(payloads.length);
  });

  test("REGRESSION: an undefined member used to digest identically to its absence", () => {
    expect(() => canonicalJson({ a: 1, b: undefined })).toThrow(
      AresCanonicalizationError,
    );
    expect(() => canonicalJson({ x: { y: undefined, z: 1 } })).toThrow(
      AresCanonicalizationError,
    );
    // Arrays: undefined elements and holes must not coerce to null.
    expect(() => canonicalJson([1, undefined, 2])).toThrow(
      AresCanonicalizationError,
    );
    // eslint-disable-next-line no-sparse-arrays
    const holey = [1, , 2];
    expect(() => canonicalJson(holey)).toThrow(AresCanonicalizationError);
  });

  test("REGRESSION: NaN/Infinity used to digest identically to null", () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(
      AresCanonicalizationError,
    );
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(
      AresCanonicalizationError,
    );
    expect(() => canonicalJson({ a: Number.NEGATIVE_INFINITY })).toThrow(
      AresCanonicalizationError,
    );
  });

  test("REGRESSION: a Map used to digest identically to an empty object", () => {
    expect(() => canonicalJson(new Map())).toThrow(AresCanonicalizationError);
    expect(() => canonicalJson(new Set([1, 2]))).toThrow(
      AresCanonicalizationError,
    );
    expect(() => canonicalJson(new Date(0))).toThrow(AresCanonicalizationError);
  });

  test("BigInt, functions, symbols and top-level undefined are typed errors", () => {
    expect(() => canonicalJson({ a: 1n })).toThrow(AresCanonicalizationError);
    expect(() => canonicalJson({ f: () => 1 })).toThrow(
      AresCanonicalizationError,
    );
    expect(() => canonicalJson(Symbol("s"))).toThrow(AresCanonicalizationError);
    expect(() => canonicalJson(undefined)).toThrow(AresCanonicalizationError);
  });

  test("circular structures are rejected with the typed error (no stack overflow)", () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(() => canonicalJson(circular)).toThrow(AresCanonicalizationError);
    // Shared (DAG) references are fine; only cycles are rejected.
    const shared = { v: "x" };
    expect(canonicalJson({ p: shared, q: shared })).toBe(
      canonicalJson({ q: shared, p: shared }),
    );
  });

  test("-0 and 0 serialize identically (IEEE equality, JCS rule)", () => {
    expect(canonicalJson(-0)).toBe(canonicalJson(0));
    expect(keccak256Hex({ k: -0 })).toBe(keccak256Hex({ k: 0 }));
  });

  test("unicode strings are serialized stably; distinct encodings stay distinct", () => {
    const eNfc = "café"; // U+00E9
    const eNfd = "cafe\u0301"; // e + combining acute
    // Deterministic: same string, same digest, any key order.
    expect(keccak256Hex({ k: eNfd, z: 1 })).toBe(
      keccak256Hex({ z: 1, k: eNfd }),
    );
    // No silent normalization: NFC and NFD are different byte strings.
    expect(keccak256Hex(eNfc)).not.toBe(keccak256Hex(eNfd));
    // Unicode keys sort deterministically by code unit.
    expect(canonicalJson({ é: 1, z: 2 })).toBe(canonicalJson({ z: 2, é: 1 }));
  });

  test("digest helpers agree and canonical output matches sorted-key JSON", () => {
    const value = { k2: "v2", k1: [true, null, 3.5], k3: { z: 1, a: 2 } };
    expect(canonicalJson(value)).toBe(
      JSON.stringify({
        k1: [true, null, 3.5],
        k2: "v2",
        k3: { a: 2, z: 1 },
      }),
    );
    expect(keccak256Bytes(value).toString("hex")).toBe(keccak256Hex(value));
  });

  test("property: canonical form is a pure function of the value (200 seeded cases)", () => {
    const random = new SeededRandom(0xa2e5);
    for (let iteration = 0; iteration < 200; iteration++) {
      const value: Record<string, unknown> = {};
      const keyCount = random.int(0, 8);
      for (let k = 0; k < keyCount; k++) {
        const key = random.string(random.int(1, 6));
        switch (random.int(0, 3)) {
          case 0:
            value[key] = random.int(-1000, 1000);
            break;
          case 1:
            value[key] = random.string(random.int(0, 12));
            break;
          case 2:
            value[key] = random.bool();
            break;
          default:
            value[key] = random.bool()
              ? null
              : [random.int(0, 9), random.string(2)];
            break;
        }
      }
      const first = canonicalJson(value);
      // Rebuild the same logical value with different insertion order.
      const reshuffled: Record<string, unknown> = {};
      for (const key of random.shuffle(Object.keys(value))) {
        reshuffled[key] = value[key];
      }
      expect(canonicalJson(reshuffled)).toBe(first);
      expect(keccak256Hex(reshuffled)).toBe(keccak256Hex(value));
    }
  });
});
