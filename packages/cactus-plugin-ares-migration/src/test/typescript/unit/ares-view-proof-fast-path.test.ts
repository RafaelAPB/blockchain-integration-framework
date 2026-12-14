/*
 * The proofs of a view checked against the tree that is rebuilt.
 *
 * acceptSignedView (ledger-reader.ts) rebuilds the tree of the entries of a
 * view and compares its root with the view root of the header. When the view
 * commits the whole state - its view root is the state root, and no key is
 * in it twice - that tree is the state tree itself, and every proof is
 * checked against the levels of that tree: a comparison at every level,
 * where the proof used to be walked to the root, a digest a level. Any other
 * view, one of a scope smaller than the state in particular, is still
 * walked: a verifier that holds no tree to compare with has no other way.
 *
 * The acceptance must be what it was when every proof was walked. That
 * acceptance is kept here as the reference - a copy of the walk, and the
 * acceptance built on it - and both are run on every view of this file:
 * they must agree on the verdict, the reason and the detail.
 */

import { keccak256 } from "js-sha3";

import {
  AresConfig,
  ILedgerReader,
  ISourceLedgerCommitmentView,
  MAX_PROOF_PATH_LENGTH,
  MemberKeyPair,
  MerkleProof,
  MerkleProofNode,
  PublicKeyring,
  SignedView,
  ViewAcceptance,
  ViewEntry,
  ViewHeader,
  ViewRejectionReason,
  acceptSignedView,
  authenticateSignedView,
  digestConfig,
  generateMemberKeyPair,
  signDigestHex,
  sourceCommitmentView,
  viewHeaderDigest,
  viewOpeningDigest,
} from "../../../main/typescript/index";
import { SeededRandom } from "../utils/ares-fuzz-utils";
import {
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

// ---- The reference: the acceptance by the walk ----------------------------

/**
 * keccak-256 of the UTF-8 bytes of a text, as Node writes them: the bytes
 * the tree digests, and never a text handed to the library, whose encoder
 * writes other bytes for an unpaired surrogate.
 */
function hashText(text: string): string {
  return keccak256(Buffer.from(text, "utf8"));
}

const hashPair = (left: string, right: string): string =>
  hashText(`${left}|${right}`);

/** The leaf hash of a key and its value: two digests, domain separated. */
const leafHashOf = (key: string, value: string): string =>
  hashText(`leaf|${key}|${hashText(`value|${value}`)}`);

/** A tree built by this file alone: its root, its levels, and the proof of each leaf by its position. */
interface ReferenceTree {
  readonly root: string;
  readonly levels: readonly (readonly string[])[];
  readonly leaves: readonly {
    readonly key: string;
    readonly proof: MerkleProof;
  }[];
}

/** The tree over entries, by key in the order the strings compare them, an odd last node paired with itself. */
function referenceTree(
  entries: readonly { readonly key: string; readonly value: string }[],
): ReferenceTree {
  const sorted = [...entries].sort((left, right) =>
    left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
  );
  const levels: string[][] = [
    sorted.map((entry) => leafHashOf(entry.key, entry.value)),
  ];
  while (levels[levels.length - 1].length > 1) {
    const below = levels[levels.length - 1];
    const above: string[] = [];
    for (let index = 0; index < below.length; index += 2) {
      above.push(hashPair(below[index], below[index + 1] ?? below[index]));
    }
    levels.push(above);
  }
  const leaves = sorted.map((entry, leafIndex) => {
    const path: MerkleProofNode[] = [];
    let index = leafIndex;
    for (let depth = 0; depth < levels.length - 1; depth++) {
      const level = levels[depth];
      const beside =
        index % 2 === 0 ? Math.min(index + 1, level.length - 1) : index - 1;
      path.push({ siblingHash: level[beside], siblingOnLeft: beside < index });
      index = Math.floor(index / 2);
    }
    return {
      key: entry.key,
      proof: {
        key: entry.key,
        leafHash: levels[0][leafIndex],
        path,
      },
    };
  });
  return {
    root:
      sorted.length === 0
        ? hashText("leaf|empty")
        : levels[levels.length - 1][0],
    levels,
    leaves,
  };
}

/**
 * The acceptance of one proof by hashing along its path: a copy of the walk
 * of verifyMerkleInclusion (merkle.ts), as it was when every proof of every
 * view was walked to the state root. Copied on purpose and not imported:
 * the reference must not follow a later change of the core.
 */
function walkToRoot(
  key: string,
  value: string,
  proof: MerkleProof,
  expectedRoot: string,
): boolean {
  const leafHash = leafHashOf(key, value);
  if (proof.key !== key || proof.leafHash !== leafHash) {
    return false;
  }
  let current = leafHash;
  for (const node of proof.path) {
    current = node.siblingOnLeft
      ? hashPair(node.siblingHash, current)
      : hashPair(current, node.siblingHash);
  }
  return current === expectedRoot;
}

/**
 * The acceptance of a view as it was when every proof was walked: the checks
 * of acceptSignedView in their order - the signature, the height, the state
 * root, the view root, then each entry, its proof and its key - with every
 * proof walked to the state root. The tree of the view root is built here,
 * and the signature is checked by the core, which does not change.
 */
function acceptByWalking(
  view: SignedView,
  cfg: AresConfig,
  commitment: ISourceLedgerCommitmentView,
  keyring: PublicKeyring,
): ViewAcceptance {
  const authentication = authenticateSignedView(view, keyring);
  if (!authentication.accepted) {
    return authentication;
  }
  if (view.header.height !== cfg.cutoffHeight) {
    return {
      accepted: false,
      reason: "wrong-height",
      detail: `header height ${view.header.height} != cutoff ${cfg.cutoffHeight}`,
    };
  }
  if (!commitment.committedStateRoots.includes(view.header.stateRoot)) {
    return {
      accepted: false,
      reason: "state-root-not-committed",
      detail: `state root ${view.header.stateRoot} is not committed by ${commitment.ledgerId} at height ${commitment.height}`,
    };
  }
  if (referenceTree(view.entries).root !== view.header.viewRoot) {
    return {
      accepted: false,
      reason: "view-root-mismatch",
      detail: `entries do not recompute the header view root`,
    };
  }
  const scope = new Set(cfg.scope);
  for (const entry of view.entries) {
    if (
      !walkToRoot(entry.key, entry.value, entry.proof, view.header.stateRoot)
    ) {
      return {
        accepted: false,
        reason: "merkle-proof-failure",
        detail: `entry ${entry.key} fails inclusion proof against header state root`,
      };
    }
    if (!scope.has(entry.key)) {
      return {
        accepted: false,
        reason: "key-outside-scope",
        detail: `entry key ${entry.key} is outside the migration scope`,
      };
    }
  }
  return { accepted: true };
}

/** A verdict on one line, for the message of a failure. */
function lineOf(acceptance: ViewAcceptance): string {
  return acceptance.accepted
    ? "accepted"
    : `refused: ${acceptance.reason} (${acceptance.detail})`;
}

/**
 * Both acceptances on one view: the one of the core and the reference. They
 * must say the same thing, the reason and the detail included; the label
 * names the view when they do not.
 */
function alike(
  label: string,
  view: SignedView,
  cfg: AresConfig,
  commitment: ISourceLedgerCommitmentView,
  keyring: PublicKeyring,
): ViewAcceptance {
  const byWalk = acceptByWalking(view, cfg, commitment, keyring);
  const byTree = acceptSignedView(view, cfg, commitment, keyring);
  if (JSON.stringify(byTree) !== JSON.stringify(byWalk)) {
    throw new Error(
      `${label}: against the tree, ${lineOf(byTree)}; by the walk, ${lineOf(byWalk)}`,
    );
  }
  return byTree;
}

/** The commitment of the source, committing the root of the header of `view` too: a source that commits several roots. */
function committingAlso(
  commitment: ISourceLedgerCommitmentView,
  view: SignedView,
): ISourceLedgerCommitmentView {
  return {
    ...commitment,
    committedStateRoots: [
      ...commitment.committedStateRoots,
      view.header.stateRoot,
    ],
  };
}

/** The tree of the core, watched: the walk of a proof is counted where every caller of the core reaches it. */
const merkle = jest.requireActual<
  typeof import("../../../main/typescript/cryptography/merkle")
>("../../../main/typescript/cryptography/merkle");

/**
 * How many proofs the core walks to the state root on one view, which it
 * must judge as the reference does: none for a view proven against the tree
 * rebuilt, one an entry for a view that is walked, refused or accepted.
 */
function walkedBy(
  label: string,
  view: SignedView,
  cfg: AresConfig,
  commitment: ISourceLedgerCommitmentView,
  keyring: PublicKeyring,
): number {
  const walk = jest.spyOn(merkle, "verifyMerkleValueHash");
  try {
    alike(label, view, cfg, commitment, keyring);
    return walk.mock.calls.length;
  } finally {
    walk.mockRestore();
  }
}

/** What a corrupted view comes to: a reason of refusal, or acceptance where it may be no corruption at all. */
type Outcome = ViewRejectionReason | "accepted";

/** A verdict must be one of those named; the label says which verdict was not. */
function expectOutcome(
  label: string,
  acceptance: ViewAcceptance,
  allowed: readonly Outcome[],
): void {
  const outcome: Outcome = acceptance.accepted ? "accepted" : acceptance.reason;
  if (!allowed.includes(outcome)) {
    throw new Error(
      `${label}: ${lineOf(acceptance)}, where ${allowed.join(" or ")} was expected`,
    );
  }
}

// ---- The sources and their views -------------------------------------------

/** One entry of a state. */
interface StateEntry {
  readonly key: string;
  readonly value: string;
}

/**
 * A key at random, in the shapes a ledger keys a state with: a number, a
 * word, a holder, and a path.
 */
function randomKey(random: SeededRandom): string {
  switch (random.int(0, 3)) {
    case 0:
      return String(random.int(0, 10 ** random.int(1, 9)));
    case 1:
      return random.string(random.int(1, 12));
    case 2:
      return `holder-${random.int(0, 999_999)}`;
    default:
      return `${random.string(3)}/${random.int(0, 99)}`;
  }
}

/**
 * A value at random: empty, short, long past the rate of Keccak-256,
 * outside ASCII, and one carrying an unpaired surrogate.
 */
function randomValue(random: SeededRandom): string {
  switch (random.int(0, 5)) {
    case 0:
      return "";
    case 1:
      return random.string(random.int(1, 80));
    case 2:
      return `value-${random.int(0, 2 ** 31)}`;
    case 3:
      return `中文${random.string(4)}`;
    case 4:
      return `${"x".repeat(300)}${random.string(random.int(0, 20))}`;
    default:
      return `value|\ud800${random.string(2)}`;
  }
}

/**
 * The keys every source with room for them starts from. "10", "100" and
 * "9" read as numbers: the tree orders them as strings compare them, "10"
 * before "100" before "9", which is neither the order of the numbers nor
 * the order the keys of a record come in. The other two are named like
 * members of the prototype of a plain object.
 */
const RESERVED_KEYS: readonly string[] = [
  "10",
  "100",
  "9",
  "__proto__",
  "constructor",
];

/** A state of `count` entries with distinct keys, in no particular order. */
function stateOf(random: SeededRandom, count: number): StateEntry[] {
  const state: StateEntry[] = [];
  const seen = new Set<string>();
  while (state.length < count) {
    const key =
      state.length < RESERVED_KEYS.length
        ? RESERVED_KEYS[state.length]
        : randomKey(random);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    state.push({ key, value: randomValue(random) });
  }
  return random.shuffle(state);
}

/** A source state and the one reader of it, in the proof format Merkle. */
interface Source {
  /** The configuration under test: its scope is the first keys of `state`. */
  readonly cfg: AresConfig;
  /** The configuration over the whole state. */
  readonly whole: AresConfig;
  readonly commitment: ISourceLedgerCommitmentView;
  readonly keyring: PublicKeyring;
  readonly reader: ILedgerReader;
  readonly keyPair: MemberKeyPair;
  /** The state, the keys of the scope first. */
  readonly state: readonly StateEntry[];
  /** The tree of the whole state, built by the reference. */
  readonly tree: ReferenceTree;
  /** The entries of the keys outside the scope, proven against the state root; none when the scope is the whole state. */
  readonly outside: readonly ViewEntry[];
}

/** The member every source is read by. */
const READER = "M1";

/**
 * A source of `inside + outside` keys whose scope is the `inside` first of
 * them: the whole state when nothing is outside, a part of it otherwise.
 * The entries outside the scope are read by the reader's own extraction
 * over the whole state, so that their proofs are honest.
 */
async function sourceOf(
  random: SeededRandom,
  inside: number,
  outside: number,
): Promise<Source> {
  const state = stateOf(random, inside + outside);
  const scope = state.slice(0, inside).map((entry) => entry.key);
  const inScope = new Set(scope);
  const fixture = makeCommittee({ memberIds: [READER], quorumSize: 1 });
  seedPublicState(
    fixture.ledger,
    Object.fromEntries(state.map(({ key, value }) => [key, value])),
  );
  const of = (keys: readonly string[]): AresConfig =>
    makeConfig({
      memberIds: [READER],
      quorumSize: 1,
      scope: keys.length > 0 ? keys : ["missing"],
    });
  const cfg = of(scope);
  const whole = of(state.map((entry) => entry.key));
  const reader = fixture.members[0].reader;
  const view = await reader.extractView(whole);
  const tree = referenceTree(state);
  // The reference builds the tree the core builds and the source commits.
  expect(view.header.stateRoot).toBe(tree.root);
  expect(view.header.viewRoot).toBe(tree.root);
  for (const leaf of tree.leaves) {
    expect(view.entries.find((entry) => entry.key === leaf.key)?.proof).toEqual(
      leaf.proof,
    );
  }
  return {
    cfg,
    whole,
    commitment: await sourceCommitmentView(fixture.ledger, cfg.cutoffHeight),
    keyring: fixture.pubKeyring,
    reader,
    keyPair: fixture.keyPairs[READER],
    state,
    tree,
    outside: view.entries.filter((entry) => !inScope.has(entry.key)),
  };
}

/**
 * The view its reader signs over the entries given, under a header changed
 * as given: a reader that says what it pleases. The view root is the root of
 * the entries, so that a changed view is still signed over what it holds.
 * The signing key is the reader's unless another is given.
 */
function signedBy(
  source: Source,
  entries: readonly ViewEntry[],
  header: Partial<ViewHeader> = {},
  privateKey: Buffer = source.keyPair.privateKey,
): SignedView {
  const signed: ViewHeader = {
    readerId: READER,
    height: source.cfg.cutoffHeight,
    stateRoot: source.tree.root,
    cfgDigest: digestConfig(source.cfg),
    viewRoot: header.viewRoot ?? referenceTree(entries).root,
    ...header,
    openingDigest: viewOpeningDigest(entries),
  };
  return {
    header: signed,
    signature: signDigestHex(viewHeaderDigest(signed), privateKey),
    entries,
  };
}

// ---- The corruptions -------------------------------------------------------

/** One way to corrupt a view, on an entry at random: undefined where it has nothing to act on, as an empty path has no sibling. */
type Corruption = (view: SignedView) => SignedView | undefined;

interface Kind {
  readonly name: string;
  readonly corrupt: Corruption;
  /** What the view comes to by the walk, under the commitment of the source. */
  readonly comesTo: readonly Outcome[];
}

const PROOF_FAILURE: readonly Outcome[] = ["merkle-proof-failure"];

/** Every way a view of `source` is corrupted, each on an entry at random. */
function kindsOf(random: SeededRandom, source: Source): readonly Kind[] {
  const entryAt = (view: SignedView): number =>
    random.int(0, view.entries.length - 1);
  const withEntry = (
    view: SignedView,
    index: number,
    change: (entry: ViewEntry) => ViewEntry,
  ): SignedView => {
    const entries = [...view.entries];
    entries[index] = change(entries[index]);
    return signedBy(source, entries, view.header);
  };
  const withProof = (
    view: SignedView,
    index: number,
    change: (proof: MerkleProof) => MerkleProof,
  ): SignedView =>
    withEntry(view, index, (entry) => ({
      ...entry,
      proof: change(entry.proof),
    }));
  /** One hop of the path of an entry at random; undefined when the path is empty. */
  const withHop = (
    view: SignedView,
    change: (node: MerkleProofNode) => MerkleProofNode,
  ): SignedView | undefined => {
    const index = entryAt(view);
    const path = view.entries[index].proof.path;
    if (path.length === 0) {
      return undefined;
    }
    const depth = random.int(0, path.length - 1);
    return withProof(view, index, (proof) => ({
      ...proof,
      path: proof.path.map((node, at) => (at === depth ? change(node) : node)),
    }));
  };
  /** A node of the state tree other than the one it replaces. */
  const otherNode = (not: string): string => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const level =
        source.tree.levels[random.int(0, source.tree.levels.length - 1)];
      const node = level[random.int(0, level.length - 1)];
      if (node !== undefined && node !== not) {
        return node;
      }
    }
    // A tree of one node: a node outside the tree stands for another.
    return hashText(`node|${not}`);
  };
  const valueChanged = (view: SignedView): SignedView =>
    withEntry(view, entryAt(view), (entry) => ({
      ...entry,
      value: random.mutateString(entry.value),
    }));
  const pathReordered = (view: SignedView): SignedView | undefined => {
    const index = entryAt(view);
    const path = view.entries[index].proof.path;
    for (let attempt = 0; attempt < 20 && path.length > 1; attempt += 1) {
      const shuffled = random.shuffle(path);
      if (shuffled.some((node, at) => node !== path[at])) {
        return withProof(view, index, (proof) => ({
          ...proof,
          path: shuffled,
        }));
      }
    }
    return undefined;
  };
  const pathOfAnother = (view: SignedView): SignedView | undefined => {
    if (view.entries.length < 2) {
      return undefined;
    }
    const index = entryAt(view);
    const other =
      (index + 1 + random.int(0, view.entries.length - 2)) %
      view.entries.length;
    return withProof(view, index, (proof) => ({
      ...proof,
      path: view.entries[other].proof.path,
    }));
  };
  /**
   * The view with one more entry at a position at random, signed again over
   * what it holds: its view root is the root of its entries now, a reader
   * that says more than the scope lets it, and signs for it.
   */
  const withEntryAdded = (view: SignedView, entry: ViewEntry): SignedView => {
    const entries = [...view.entries];
    entries.splice(random.int(0, entries.length), 0, entry);
    return signedBy(source, entries);
  };
  const outsideKey = "outside-the-scope";

  return [
    {
      name: "a sibling replaced by another node of the tree",
      corrupt: (view) =>
        withHop(view, (node) => ({
          ...node,
          siblingHash: otherNode(node.siblingHash),
        })),
      comesTo: PROOF_FAILURE,
    },
    {
      name: "a sibling replaced by a node at random",
      corrupt: (view) =>
        withHop(view, (node) => ({ ...node, siblingHash: random.hex64() })),
      comesTo: PROOF_FAILURE,
    },
    {
      name: "a sibling written in capitals",
      corrupt: (view) =>
        withHop(view, (node) => ({
          ...node,
          siblingHash: node.siblingHash.toUpperCase(),
        })),
      comesTo: PROOF_FAILURE,
    },
    {
      name: "the side of a sibling flipped",
      corrupt: (view) =>
        withHop(view, (node) => ({
          ...node,
          siblingOnLeft: !node.siblingOnLeft,
        })),
      // Free where the leaf is paired with itself on that level: the
      // parent hashes the pair alike from either side.
      comesTo: ["merkle-proof-failure", "accepted"],
    },
    {
      name: "the path shortened by one",
      corrupt: (view) => {
        const index = entryAt(view);
        if (view.entries[index].proof.path.length === 0) {
          return undefined;
        }
        return withProof(view, index, (proof) => ({
          ...proof,
          path: proof.path.slice(0, -1),
        }));
      },
      comesTo: PROOF_FAILURE,
    },
    {
      name: "the path lengthened by one",
      corrupt: (view) =>
        withProof(view, entryAt(view), (proof) => ({
          ...proof,
          path: [
            ...proof.path,
            { siblingHash: random.hex64(), siblingOnLeft: random.bool() },
          ],
        })),
      comesTo: PROOF_FAILURE,
    },
    {
      name: "the path reordered",
      corrupt: pathReordered,
      comesTo: PROOF_FAILURE,
    },
    {
      name: "the path of another entry",
      corrupt: pathOfAnother,
      comesTo: PROOF_FAILURE,
    },
    {
      name: "the leaf hash replaced",
      corrupt: (view) =>
        withProof(view, entryAt(view), (proof) => ({
          ...proof,
          leafHash: random.hex64(),
        })),
      comesTo: PROOF_FAILURE,
    },
    {
      name: "the key of the proof replaced",
      corrupt: (view) =>
        withProof(view, entryAt(view), (proof) => ({
          ...proof,
          key: `${proof.key}-other`,
        })),
      comesTo: PROOF_FAILURE,
    },
    {
      name: "a value changed",
      corrupt: valueChanged,
      comesTo: ["view-root-mismatch"],
    },
    {
      name: "a value changed, the view root recomputed and signed",
      // The root of the changed entries for view root, the root of the source
      // for state root: a view of a scope smaller than the state, to the
      // eye, whose one changed entry fails its proof.
      corrupt: (view) => signedBy(source, valueChanged(view).entries),
      comesTo: PROOF_FAILURE,
    },
    {
      name: "an entry with a key outside the scope, proven against the state root",
      corrupt: (view) =>
        source.outside.length === 0
          ? undefined
          : withEntryAdded(view, random.pick(source.outside)),
      comesTo: ["key-outside-scope"],
    },
    {
      name: "an entry with a key outside the scope, its proof fabricated",
      corrupt: (view) =>
        withEntryAdded(view, {
          key: outsideKey,
          value: "fabricated",
          proof: { key: outsideKey, leafHash: "", path: [] },
        }),
      comesTo: PROOF_FAILURE,
    },
    {
      name: "the root of the state replaced",
      // By a node at random, or by the root of no state at all.
      corrupt: (view) =>
        signedBy(source, view.entries, {
          stateRoot: random.bool() ? random.hex64() : hashText("leaf|empty"),
        }),
      comesTo: ["state-root-not-committed"],
    },
    {
      name: "a value changed, the view root taken for the state root",
      corrupt: (view) => {
        const changed = valueChanged(view);
        return signedBy(source, changed.entries, {
          stateRoot: referenceTree(changed.entries).root,
        });
      },
      comesTo: ["state-root-not-committed"],
    },
    {
      name: "the root of the view replaced",
      corrupt: (view) =>
        signedBy(source, view.entries, { viewRoot: random.hex64() }),
      comesTo: ["view-root-mismatch"],
    },
    {
      name: "the height changed",
      corrupt: (view) =>
        signedBy(source, view.entries, { height: view.header.height + 1 }),
      comesTo: ["wrong-height"],
    },
  ];
}

// ---- Both acceptances on the corrupted views ------------------------------

/**
 * A view corrupted in one way, under two commitments: the one of the
 * source, and the same committing the root of the header too, so that a
 * replaced root gets as far as the proofs. Both acceptances must agree
 * under each, and say what the way comes to.
 */
function corruptAlone(
  label: string,
  honest: SignedView,
  source: Source,
  kind: Kind,
  counted: Map<string, { applied: number; refused: number }>,
): void {
  const view = kind.corrupt(honest);
  if (view === undefined) {
    return;
  }
  const ofSource = `${label}: ${kind.name}, under the commitment of the source`;
  const ofEveryRoot = `${label}: ${kind.name}, every root of the header committed too`;
  const byTheRoots = alike(
    ofSource,
    view,
    source.cfg,
    source.commitment,
    source.keyring,
  );
  const treed = alike(
    ofEveryRoot,
    view,
    source.cfg,
    committingAlso(source.commitment, view),
    source.keyring,
  );
  expectOutcome(ofSource, byTheRoots, kind.comesTo);
  // A root the source did not commit, committed: the proofs are reached.
  expectOutcome(
    ofEveryRoot,
    treed,
    kind.comesTo.map((outcome) =>
      outcome === "state-root-not-committed" ? "merkle-proof-failure" : outcome,
    ),
  );
  const counts = counted.get(kind.name) ?? { applied: 0, refused: 0 };
  counted.set(kind.name, {
    applied: counts.applied + 1,
    refused: counts.refused + (byTheRoots.accepted ? 0 : 1),
  });
}

/** Two corruptions at random, the second on the view the first left: both acceptances must agree, under both commitments. */
function corruptInPairs(
  label: string,
  honest: SignedView,
  source: Source,
  kinds: readonly Kind[],
  random: SeededRandom,
  pairs: number,
): void {
  for (let pair = 0; pair < pairs; pair += 1) {
    const first = random.pick(kinds);
    const second = random.pick(kinds);
    const once = first.corrupt(honest);
    if (once === undefined) {
      continue;
    }
    const twice = second.corrupt(once);
    if (twice === undefined) {
      continue;
    }
    const name = `${label}: ${first.name}, then ${second.name}`;
    alike(
      `${name}, under the commitment of the source`,
      twice,
      source.cfg,
      source.commitment,
      source.keyring,
    );
    alike(
      `${name}, every root of the header committed too`,
      twice,
      source.cfg,
      committingAlso(source.commitment, twice),
      source.keyring,
    );
  }
}

/**
 * Every corruption of every honest view of a source: each way alone, `alone`
 * times on each view, then two at a time. Every way that has something to
 * act on must have refused at least one view, or it corrupts nothing.
 */
function corruptEverywhere(
  label: string,
  source: Source,
  views: readonly SignedView[],
  random: SeededRandom,
  alone: number,
  pairs: number,
): void {
  const kinds = kindsOf(random, source);
  const counted = new Map<string, { applied: number; refused: number }>();
  for (const view of views) {
    for (const kind of kinds) {
      for (let trial = 0; trial < alone; trial += 1) {
        corruptAlone(label, view, source, kind, counted);
      }
    }
    corruptInPairs(label, view, source, kinds, random, pairs);
  }
  for (const kind of kinds) {
    const counts = counted.get(kind.name);
    if (counts !== undefined) {
      expect({ way: kind.name, ...counts }).toEqual(
        expect.objectContaining({ refused: expect.any(Number) }),
      );
      expect({ way: kind.name, refused: counts.refused }).toMatchObject({
        refused: expect.any(Number),
      });
      if (counts.refused === 0) {
        throw new Error(
          `${label}: ${kind.name} refused nothing in ${counts.applied} views`,
        );
      }
    }
  }
}

/** The honest views of a source: as its reader extracts the scope, and with the entries backwards. */
async function honestViewsOf(source: Source): Promise<SignedView[]> {
  const view = await source.reader.extractView(source.cfg);
  const backwards = signedBy(source, [...view.entries].reverse(), view.header);
  return [view, backwards];
}

/** The sizes of the brief. */
const SMALL_SIZES: readonly number[] = [1, 2, 3, 4, 5, 16, 17];
const LARGE_SIZES: readonly number[] = [100, 1000, 1024];
const SIZES: readonly number[] = [...SMALL_SIZES, ...LARGE_SIZES];

/** The keys outside the scope of a partial source. */
const OUTSIDE = 3;

describe("The proofs of a view against the tree rebuilt", () => {
  test("valid views are accepted alike: as extracted, with their entries in another order, and signed again", async () => {
    const random = new SeededRandom(0x51ab);
    for (const count of SIZES) {
      const source = await sourceOf(random, count, 0);
      // The fixture holds what it claims to: the reserved keys are all in
      // the tree, and they come in the order the strings compare them,
      // "10" before "100" before "9".
      const keys = source.tree.leaves.map((leaf) => leaf.key);
      const places = RESERVED_KEYS.slice(0, count).map((key) =>
        keys.indexOf(key),
      );
      expect(places.every((at) => at >= 0)).toBe(true);
      expect(places).toEqual([...places].sort((left, right) => left - right));
      const view = await source.reader.extractView(source.cfg);
      // The view commits the whole state: its view root is the root the
      // source committed.
      expect(view.header.viewRoot).toBe(view.header.stateRoot);
      expect(
        alike(
          `${count} entries, as extracted`,
          view,
          source.cfg,
          source.commitment,
          source.keyring,
        ),
      ).toEqual({ accepted: true });
      const shuffled = signedBy(
        source,
        random.shuffle(view.entries),
        view.header,
      );
      expect(
        alike(
          `${count} entries, shuffled`,
          shuffled,
          source.cfg,
          source.commitment,
          source.keyring,
        ),
      ).toEqual({ accepted: true });
      expect(
        alike(
          `${count} entries, backwards`,
          signedBy(source, [...view.entries].reverse(), view.header),
          source.cfg,
          source.commitment,
          source.keyring,
        ),
      ).toEqual({ accepted: true });
      // The same view, its header signed again by its reader: the signature
      // is another, and the view is as good.
      expect(
        alike(
          `${count} entries, signed again`,
          signedBy(source, view.entries, view.header),
          source.cfg,
          source.commitment,
          source.keyring,
        ),
      ).toEqual({ accepted: true });
    }
  });

  test("every corruption of the small views, alone and two at a time, is judged alike", async () => {
    const random = new SeededRandom(0xc02d);
    for (const count of SMALL_SIZES) {
      const source = await sourceOf(random, count, 0);
      corruptEverywhere(
        `${count} entries`,
        source,
        await honestViewsOf(source),
        random,
        4,
        120,
      );
    }
  });

  test.each(LARGE_SIZES)(
    "every corruption of a view of %i entries, alone and two at a time, is judged alike",
    async (count: number) => {
      const random = new SeededRandom(0xc02d + count);
      const source = await sourceOf(random, count, 0);
      corruptEverywhere(
        `${count} entries`,
        source,
        await honestViewsOf(source),
        random,
        1,
        30,
      );
    },
  );

  test("a view of a scope smaller than the state is walked: accepted alike, and refused alike", async () => {
    const random = new SeededRandom(0x5c0b);
    for (const count of SIZES) {
      const source = await sourceOf(random, count, OUTSIDE);
      const views = await honestViewsOf(source);
      for (const view of views) {
        // A part of the state: the view root is not the root the source
        // committed, and the view holds no tree to compare a proof with.
        expect(view.header.viewRoot).not.toBe(view.header.stateRoot);
        expect(view.entries).toHaveLength(count);
        expect(source.outside).toHaveLength(OUTSIDE);
      }
      expect(
        alike(
          `${count} entries of a larger state`,
          views[0],
          source.cfg,
          source.commitment,
          source.keyring,
        ),
      ).toEqual({ accepted: true });
      const alone = SMALL_SIZES.includes(count) ? 4 : 1;
      const pairs = SMALL_SIZES.includes(count) ? 120 : 30;
      corruptEverywhere(
        `${count} entries of a larger state`,
        source,
        views,
        random,
        alone,
        pairs,
      );
    }
  });

  test("a view of the whole state is proven against the tree rebuilt, without one walk; a view of a scope smaller than the state is walked, a proof an entry", async () => {
    const random = new SeededRandom(0x9a1e);
    const count = 256;
    const whole = await sourceOf(random, count, 0);
    const view = await whole.reader.extractView(whole.cfg);
    expect(view.header.viewRoot).toBe(view.header.stateRoot);
    expect(view.entries).toHaveLength(count);
    expect(
      walkedBy(
        "the whole state, as extracted",
        view,
        whole.cfg,
        whole.commitment,
        whole.keyring,
      ),
    ).toBe(0);
    // A proof that fails is not walked either: the path of the first entry
    // is too short for the tree, and the comparison says so.
    const shortened = view.entries.map((entry, at) =>
      at === 0 ? { ...entry, proof: { ...entry.proof, path: [] } } : entry,
    );
    expect(
      walkedBy(
        "the whole state, a path emptied",
        signedBy(whole, shortened, view.header),
        whole.cfg,
        whole.commitment,
        whole.keyring,
      ),
    ).toBe(0);

    const part = await sourceOf(random, count, OUTSIDE);
    const partial = await part.reader.extractView(part.cfg);
    expect(partial.header.viewRoot).not.toBe(partial.header.stateRoot);
    expect(partial.entries).toHaveLength(count);
    expect(
      walkedBy(
        "a scope smaller than the state",
        partial,
        part.cfg,
        part.commitment,
        part.keyring,
      ),
    ).toBe(count);
  });

  test("a view with one key over two entries is judged entry by entry, by the walk", async () => {
    const random = new SeededRandom(0x7a11);
    const source = await sourceOf(random, 5, 0);
    // Such a view cannot come from an extraction: the scope of a
    // configuration names distinct keys (ares-cfg.ts), and a reader extracts
    // one entry for a key. It is built by hand: a view whose root is also
    // the root it names as the state root, which a source of several roots
    // commits. With a key over two entries the tree has two leaves for that
    // key, and nothing in the view says which leaf is whose entry. Only the
    // walk from each entry can judge them, and it accepts both when each
    // carries the proof of its own leaf.
    const cfg = { ...source.cfg, scope: ["a", "b"] };
    const states = [
      [
        { key: "a", value: "1" },
        { key: "a", value: "2" },
        { key: "b", value: "3" },
      ],
      [
        { key: "a", value: "1" },
        { key: "a", value: "1" },
        { key: "b", value: "3" },
      ],
    ];
    for (const state of states) {
      const tree = referenceTree(state);
      const commitment = {
        ledgerId: source.commitment.ledgerId,
        height: source.cfg.cutoffHeight,
        committedStateRoots: [source.tree.root, tree.root],
      };
      const own = state.map((entry, at) => ({
        ...entry,
        proof: tree.leaves[at].proof,
      }));
      const label = `a key over two entries, value ${state[1].value}`;
      const view = signedBy(source, own, {
        stateRoot: tree.root,
        cfgDigest: digestConfig(cfg),
      });
      expect(view.header.viewRoot).toBe(view.header.stateRoot);
      expect(alike(label, view, cfg, commitment, source.keyring)).toEqual({
        accepted: true,
      });
      // Two leaves for one key: no position names the leaf of an entry, so
      // every proof is walked from the entry that carries it.
      expect(walkedBy(label, view, cfg, commitment, source.keyring)).toBe(
        view.entries.length,
      );
      // The proof of the other entry under each of the two of the key, the
      // proof of its own leaf under the third. Where the two values differ,
      // the leaf hash of a proof names the other value and the first entry
      // already fails; where they are alike, one proof serves both entries
      // and the view is as good.
      const swapped = own.map((entry, at) => ({
        ...entry,
        proof: tree.leaves[at < 2 ? 1 - at : at].proof,
      }));
      expect(
        alike(
          `${label}, the proofs swapped`,
          signedBy(source, swapped, {
            stateRoot: tree.root,
            cfgDigest: digestConfig(cfg),
          }),
          cfg,
          commitment,
          source.keyring,
        ),
      ).toEqual(
        state[0].value === state[1].value
          ? { accepted: true }
          : {
              accepted: false,
              reason: "merkle-proof-failure",
              detail: `entry a fails inclusion proof against header state root`,
            },
      );
    }
    // The same value twice: two leaves of one hash, and the proof of either
    // leaf is a proof of the entry at both. The third entry keeps its own.
    const alikeLeaves = referenceTree(states[1]);
    const sameProof = states[1].map((entry, at) => ({
      ...entry,
      proof: alikeLeaves.leaves[at < 2 ? 0 : at].proof,
    }));
    const commitment = {
      ledgerId: source.commitment.ledgerId,
      height: source.cfg.cutoffHeight,
      committedStateRoots: [alikeLeaves.root],
    };
    expect(
      alike(
        "a key over two entries of one value, one proof for both",
        signedBy(source, sameProof, {
          stateRoot: alikeLeaves.root,
          cfgDigest: digestConfig(cfg),
        }),
        cfg,
        commitment,
        source.keyring,
      ),
    ).toEqual({ accepted: true });
  });

  test("the side of a sibling is free where the leaf is paired with itself on that level, and nowhere else", async () => {
    const source = await sourceOf(new SeededRandom(0x1d0c), 4, 0);
    const cfg = { ...source.cfg, scope: ["a", "b", "c", "d", "e", "f", "g"] };
    for (const count of [3, 5, 6, 7]) {
      const state = cfg.scope
        .slice(0, count)
        .map((key, at) => ({ key, value: String(at) }));
      const tree = referenceTree(state);
      const commitment = {
        ledgerId: source.commitment.ledgerId,
        height: source.cfg.cutoffHeight,
        committedStateRoots: [tree.root],
      };
      const entries = state.map((entry, at) => ({
        ...entry,
        proof: tree.leaves[at].proof,
      }));
      let pairedWithItself = 0;
      let pairedWithAnother = 0;
      entries.forEach((entry, leafIndex) => {
        let index = leafIndex;
        entry.proof.path.forEach((node, depth) => {
          const level = tree.levels[depth];
          // The last node of an odd level is hashed with itself.
          const itself = index === level.length - 1 && level.length % 2 === 1;
          const flipped = entries.map((other, at) =>
            at === leafIndex
              ? {
                  ...other,
                  proof: {
                    ...other.proof,
                    path: other.proof.path.map((hop, atHop) =>
                      atHop === depth
                        ? { ...hop, siblingOnLeft: !hop.siblingOnLeft }
                        : hop,
                    ),
                  },
                }
              : other,
          );
          const label = `${count} leaves, leaf ${leafIndex}, level ${depth}: the side flipped where the leaf is paired with ${itself ? "itself" : "another"}`;
          const view = signedBy(source, flipped, {
            stateRoot: tree.root,
            cfgDigest: digestConfig(cfg),
          });
          expect(view.header.viewRoot).toBe(view.header.stateRoot);
          expect(alike(label, view, cfg, commitment, source.keyring)).toEqual(
            itself
              ? { accepted: true }
              : {
                  accepted: false,
                  reason: "merkle-proof-failure",
                  detail: `entry ${entry.key} fails inclusion proof against header state root`,
                },
          );
          if (itself) {
            pairedWithItself += 1;
          } else {
            pairedWithAnother += 1;
          }
          index = Math.floor(index / 2);
        });
      });
      // Both cases were met, or the test says nothing.
      expect(pairedWithItself).toBeGreaterThan(0);
      expect(pairedWithAnother).toBeGreaterThan(0);
    }
  });

  test("a view of no entry, and one entry under the root of no state", async () => {
    const source = await sourceOf(new SeededRandom(0xe00a), 0, 0);
    const empty = await source.reader.extractView(source.cfg);
    expect(empty.entries).toEqual([]);
    expect(empty.header.viewRoot).toBe(empty.header.stateRoot);
    expect(
      alike("no entry", empty, source.cfg, source.commitment, source.keyring),
    ).toEqual({ accepted: true });
    const state = [{ key: "a", value: "1" }];
    const tree = referenceTree(state);
    const one = signedBy(
      source,
      state.map((entry, at) => ({ ...entry, proof: tree.leaves[at].proof })),
    );
    expect(
      alike(
        "one entry under the root of no state",
        one,
        source.cfg,
        source.commitment,
        source.keyring,
      ),
    ).toEqual({
      accepted: false,
      reason: "merkle-proof-failure",
      detail: "entry a fails inclusion proof against header state root",
    });
  });

  test("the checks before the proofs stand as they were, and the first entry that fails decides", async () => {
    const source = await sourceOf(new SeededRandom(0x0d2a), 4, 0);
    const honest = await source.reader.extractView(source.cfg);
    const check = (
      label: string,
      view: SignedView,
      cfg: AresConfig = source.cfg,
    ): ViewAcceptance =>
      alike(label, view, cfg, source.commitment, source.keyring);
    const [first, second] = honest.entries;
    const other = "ab".repeat(32);

    // A path longer than any tree of the protocol is malformed before one hash of it is computed.
    const tooLong = signedBy(
      source,
      honest.entries.map((entry, at) =>
        at === 0
          ? {
              ...entry,
              proof: {
                ...entry.proof,
                path: Array.from({ length: MAX_PROOF_PATH_LENGTH + 1 }, () => ({
                  siblingHash: other,
                  siblingOnLeft: false,
                })),
              },
            }
          : entry,
      ),
    );
    expect(check("a path too long", tooLong)).toEqual({
      accepted: false,
      reason: "malformed-view",
      detail: `inclusion proof path for ${first.key} names ${MAX_PROOF_PATH_LENGTH + 1} levels, at most ${MAX_PROOF_PATH_LENGTH}`,
    });
    // A header no key of the keyring signs.
    expect(
      check(
        "another key",
        signedBy(
          source,
          honest.entries,
          honest.header,
          generateMemberKeyPair("stranger").privateKey,
        ),
      ),
    ).toEqual({
      accepted: false,
      reason: "invalid-signature",
      detail: `header signature by ${READER} does not verify`,
    });
    expect(
      check(
        "the height",
        signedBy(source, honest.entries, { height: honest.header.height + 1 }),
      ),
    ).toEqual({
      accepted: false,
      reason: "wrong-height",
      detail: `header height ${honest.header.height + 1} != cutoff ${honest.header.height}`,
    });
    expect(
      check(
        "the state root",
        signedBy(source, honest.entries, { stateRoot: other }),
      ),
    ).toEqual({
      accepted: false,
      reason: "state-root-not-committed",
      detail: `state root ${other} is not committed by ${source.commitment.ledgerId} at height ${source.commitment.height}`,
    });
    expect(
      check(
        "the view root",
        signedBy(source, honest.entries, { viewRoot: other }),
      ),
    ).toEqual({
      accepted: false,
      reason: "view-root-mismatch",
      detail: "entries do not recompute the header view root",
    });

    // The whole state under a scope of two keys: the entries past the scope
    // are refused by their key, each after its proof was found good; an
    // entry whose proof fails is refused for that, whatever its key.
    const narrow = { ...source.cfg, scope: [first.key, second.key] };
    expect(
      check(
        "the whole state under a scope of two keys",
        signedBy(source, honest.entries, { cfgDigest: digestConfig(narrow) }),
        narrow,
      ),
    ).toEqual({
      accepted: false,
      reason: "key-outside-scope",
      detail: `entry key ${honest.entries[2].key} is outside the migration scope`,
    });
    const broken = (at: number): SignedView =>
      signedBy(
        source,
        honest.entries.map((entry, index) =>
          index === at
            ? {
                ...entry,
                proof: { ...entry.proof, path: entry.proof.path.slice(1) },
              }
            : entry,
        ),
        { cfgDigest: digestConfig(narrow) },
      );
    expect(
      check(
        "the first entry fails, the third is out of scope",
        broken(0),
        narrow,
      ),
    ).toEqual({
      accepted: false,
      reason: "merkle-proof-failure",
      detail: `entry ${first.key} fails inclusion proof against header state root`,
    });
    expect(
      check(
        "the third entry is out of scope, the fourth fails",
        broken(3),
        narrow,
      ),
    ).toEqual({
      accepted: false,
      reason: "key-outside-scope",
      detail: `entry key ${honest.entries[2].key} is outside the migration scope`,
    });
  });
});
