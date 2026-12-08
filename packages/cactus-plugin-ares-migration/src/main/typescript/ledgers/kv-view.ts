/*
 * Shared view extraction over plain-KV ledger namespaces (Algorithm 2,
 * extractView): the reader pulls every (key, value) of every in-scope KV
 * contract instance plus the contract-maintained Merkle roots, rebuilds the
 * namespace tree locally, verifies that its recomputation matches the
 * committed roots, and emits a signed view whose entries carry standard
 * Merkle inclusion proofs against the committed namespace root.
 *
 * This is the "simplest honest" proof strategy: no eth_getProof / Fabric
 * state-proof dependency; the deviation from EVM state-proof strength is
 * noted for the paper (Section 4.8).
 */

import { AresConfig } from "../ares-cfg";
import { MemberKeyPair, signDigestHex } from "../crypto";
import {
  SignedView,
  ViewEntry,
  ViewHeader,
  viewHeaderDigest,
} from "../ledger-reader";
import { buildMerkleTree, merkleRootOf } from "../merkle";
import { namespacedKey } from "./simulated/simulated-kv-core";

/** One KV contract instance as seen by a reader at extraction time. */
export interface KvInstanceSnapshot {
  /** Namespace name of the deployed instance (key prefix). */
  readonly instanceName: string;
  /** All entries of the instance (not only in-scope ones). */
  readonly entries: Readonly<Record<string, string>>;
  /** The contract-maintained Merkle root over `entries`. */
  readonly committedRoot: string;
}

export interface BuildSignedKvViewOptions {
  readonly cfg: AresConfig;
  readonly readerId: string;
  readonly keyPair: MemberKeyPair;
  readonly height: number;
  readonly instances: readonly KvInstanceSnapshot[];
}

/** Parsed wire output of an ares-kv GetAll call (both ledger families). */
export interface KvGetAllOutput {
  readonly entries: Readonly<Record<string, string>>;
  readonly root: string;
}

/** Parses a GetAll wire output, failing closed on malformed JSON. */
export function parseKvGetAllOutput(output: string): KvGetAllOutput {
  const parsed = JSON.parse(output) as Partial<KvGetAllOutput>;
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    typeof parsed.root !== "string" ||
    typeof parsed.entries !== "object" ||
    parsed.entries === null
  ) {
    throw new Error(
      `parseKvGetAllOutput: malformed GetAll output: ${output.slice(0, 120)}`,
    );
  }
  return { entries: parsed.entries, root: parsed.root };
}

/**
 * Builds the signed view of the migration scope over plain-KV instances:
 *
 *  1. verifies each instance's committed root against a local tree rebuild
 *     (an honest reader never signs state it cannot recommit),
 *  2. computes the namespace tree over `<instance>/<key>` entries and uses
 *     its root as the view header's state root,
 *  3. keeps only entries inside cfg.scope, each carrying its inclusion proof
 *     against the namespace root,
 *  4. signs the header (readerId, height, stateRoot, viewRoot).
 */
export function buildSignedKvView(
  options: BuildSignedKvViewOptions,
): SignedView {
  const { cfg, readerId, keyPair, height, instances } = options;
  const namespaced: Array<{ key: string; value: string }> = [];
  for (const instance of instances) {
    // The commitment alone is recomputed: the proof of no entry is read.
    const localRoot = merkleRootOf(
      Object.entries(instance.entries).map(([key, value]) => ({ key, value })),
    );
    if (localRoot !== instance.committedRoot) {
      throw new Error(
        `buildSignedKvView: instance ${instance.instanceName} committed root ` +
          `${instance.committedRoot} does not match local rebuild ${localRoot}; refusing to sign`,
      );
    }
    for (const [key, value] of Object.entries(instance.entries)) {
      namespaced.push({
        key: namespacedKey(instance.instanceName, key),
        value,
      });
    }
  }
  const namespaceTree = buildMerkleTree(namespaced);
  const scopeSet = new Set(cfg.scope);
  const entries: ViewEntry[] = [];
  for (const entry of namespaced) {
    if (!scopeSet.has(entry.key)) {
      continue;
    }
    const proof = namespaceTree.proofs[entry.key];
    if (proof === undefined) {
      throw new Error(
        `buildSignedKvView: missing inclusion proof for scoped key ${entry.key}`,
      );
    }
    entries.push({ key: entry.key, value: entry.value, proof });
  }
  const header: ViewHeader = {
    readerId,
    height,
    stateRoot: namespaceTree.root,
    // Every entry of the view is one of the namespaced entries, each once:
    // a scope that keeps them all has for its view the namespace tree.
    viewRoot:
      entries.length === namespaced.length
        ? namespaceTree.root
        : merkleRootOf(entries.map((e) => ({ key: e.key, value: e.value }))),
  };
  const signature = signDigestHex(viewHeaderDigest(header), keyPair.privateKey);
  return { header, signature, entries };
}
