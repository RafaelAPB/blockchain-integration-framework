/*
 * Deterministic seeded PRNG harness for the Ares property/fuzz tests.
 *
 * fast-check is a transitive dependency elsewhere in the monorepo but is NOT
 * resolvable from this package, so the properties are driven by a
 * hand-rolled, seedable PRNG (mulberry32) instead: every failure is
 * reproducible by re-running with the same seed (each test logs its seed).
 */

/** mulberry32: tiny, fast, well-distributed 32-bit PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HEX_CHARACTERS = "0123456789abcdef";
const ALPHANUMERIC = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Seeded random generator with the helpers the fuzz properties need. */
export class SeededRandom {
  private readonly nextRandom: () => number;

  constructor(public readonly seed: number) {
    this.nextRandom = mulberry32(seed);
  }

  /** Uniform float in [0, 1). */
  public next(): number {
    return this.nextRandom();
  }

  /** Uniform integer in [min, max] (inclusive). */
  public int(min: number, max: number): number {
    return min + Math.floor(this.nextRandom() * (max - min + 1));
  }

  /** Uniform boolean, true with probability `probability`. */
  public bool(probability = 0.5): boolean {
    return this.nextRandom() < probability;
  }

  /** Uniform element of `items`. */
  public pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error("SeededRandom.pick: empty list");
    }
    return items[this.int(0, items.length - 1)];
  }

  /** Fisher-Yates shuffle (returns a copy; input untouched). */
  public shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  /** Random lowercase-alphanumeric string of the given length. */
  public string(length: number): string {
    let out = "";
    for (let i = 0; i < length; i++) {
      out += ALPHANUMERIC[this.int(0, ALPHANUMERIC.length - 1)];
    }
    return out;
  }

  /** Random 64-character hex string (32 bytes). */
  public hex64(): string {
    let out = "";
    for (let i = 0; i < 64; i++) {
      out += HEX_CHARACTERS[this.int(0, 15)];
    }
    return out;
  }

  /** Random byte array of the given length. */
  public bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      out[i] = this.int(0, 255);
    }
    return out;
  }

  /**
   * Returns a copy of `bytes` with exactly one byte flipped to a DIFFERENT
   * value (guaranteed semantic mutation, length preserved).
   */
  public mutateBytes(bytes: Uint8Array): Uint8Array {
    const copy = new Uint8Array(bytes);
    if (copy.length === 0) {
      return copy;
    }
    const index = this.int(0, copy.length - 1);
    const replacement = this.int(0, 255);
    copy[index] =
      replacement === copy[index] ? replacement ^ 0xff : replacement;
    return copy;
  }

  /**
   * Returns a copy of `text` with one character replaced by a different
   * printable ASCII character (or one appended when empty).
   */
  public mutateString(text: string): string {
    if (text.length === 0) {
      return `${text}x`;
    }
    const index = this.int(0, text.length - 1);
    let replacement = ALPHANUMERIC[this.int(0, ALPHANUMERIC.length - 1)];
    if (replacement === text[index]) {
      replacement = replacement === "z" ? "q" : "z";
    }
    return text.slice(0, index) + replacement + text.slice(index + 1);
  }
}
