/*
 * The escrow discipline inside the Fabric chaincode package. The chaincode
 * holds a verbatim copy of the rules and of the plan digest, because a
 * chaincode package cannot import the plugin. The copies must stay
 * identical to the core's, and the chaincode's copies must pass the fixture
 * scenarios. The Fabric contract around them (ares-kv.ts) is a thin wrapper
 * over the same rules; running it needs the Fabric chaincode libraries,
 * which are not installed here.
 *
 * The contract is checked in three ways: it is compiled, with its own
 * compiler options, against declarations of the Fabric libraries it uses
 * (chaincode/libraries.d.ts); its source is read for the entry points and
 * the views the adapters call; and the rules it wraps are run.
 */

import { readFileSync } from "fs";
import { relative, resolve } from "path";

import * as ts from "typescript";

import { keccak256Hashing } from "../../../main/typescript/cryptography/hashing";
import {
  EscrowState,
  approveEscrow,
  claimEscrow,
  claimedCountOf,
  commitEscrow,
  createEscrow,
  deliveredState,
  prepareEscrow,
  singleEntryBatch,
  storeBatchEscrow,
  stagedCountOf,
} from "../../../main/typescript/chaincode/ares-kv/chaincode-typescript/src/escrow-rules";
import { planBodyHex } from "../../../main/typescript/chaincode/ares-kv/chaincode-typescript/src/plan-digest";
import { buildEscrowFixture } from "../utils/escrow-fixture";

const CHAINCODE_SRC = resolve(
  __dirname,
  "../../../main/typescript/chaincode/ares-kv/chaincode-typescript/src",
);
const CHAINCODE_PACKAGE = resolve(CHAINCODE_SRC, "..");
const CORE_SRC = resolve(__dirname, "../../../main/typescript/migration");
/** The declarations of the libraries the chaincode uses, for the compile check. */
const LIBRARY_DECLARATIONS = resolve(__dirname, "../chaincode/libraries.d.ts");

describe("Chaincode escrow", () => {
  test("the chaincode copies of the rules and of the plan digest are identical to the core's", () => {
    for (const file of ["plan-digest.ts", "escrow-rules.ts"]) {
      expect(readFileSync(resolve(CHAINCODE_SRC, file), "utf8")).toBe(
        readFileSync(resolve(CORE_SRC, file), "utf8"),
      );
    }
  });

  test("the chaincode contract delegates to the rules and surfaces every refusal", () => {
    const contract = readFileSync(resolve(CHAINCODE_SRC, "ares-kv.ts"), "utf8");
    expect(contract).toContain('from "./escrow-rules"');
    // The six entry points of the escrow role (InitEscrow + 5 protocol entry points).
    for (const entryPoint of [
      "InitEscrow(",
      "Prepare(",
      "StoreBatch(",
      "Claim(",
      "Approve(",
      "Commit(",
    ]) {
      expect(contract).toContain(`public async ${entryPoint}`);
    }
    // A refusal of the rules leaves the contract as an error that carries its name.
    expect(contract).toContain("${result.violation}");
    expect(contract).toContain("${committed.violation}");
  });

  test("the chaincode contract takes the shape of the contract: preparing by the caller, a commit without argument, the views", () => {
    const contract = readFileSync(resolve(CHAINCODE_SRC, "ares-kv.ts"), "utf8");
    // Prepare and Approve act in the name of the client identity.
    expect(contract.match(/ctx\.clientIdentity\.getID\(\)/g)).toHaveLength(2);
    // The whole of Prepare: its signature and its body, up to the end of the method.
    const prepare = /public async Prepare\([\s\S]*?\n {2}}/.exec(contract)?.[0];
    expect(prepare).toContain("prepareEscrow(");
    expect(prepare).toContain("const member = ctx.clientIdentity.getID();");
    expect(prepare).not.toContain("not-a-member");
    // The commit takes the context and optional target height: the chaincode verifies nothing of a record.
    expect(contract).toMatch(
      /public async Commit\(\s*ctx: Context,\s*currentHeight = "",\s*\): Promise<boolean>|public async Commit\(ctx: Context, currentHeight = ""\): Promise<boolean>/,
    );
    expect(contract).toMatch(/const committed = commitEscrow\(state, height\)/);
    // The views the adapters read.
    for (const view of [
      "ActivationCount(",
      "Granularity(",
      "GlobalTimeout(",
      "FinalGetAll(",
      "FinalGet(",
      "FinalCount(",
      "FinalKeyAt(",
      "ClaimedCount(",
      "IsClaimed(",
      "StagedGet(",
      "StagedEntry(",
      "IsStaged(",
      "Preparers(",
      "IsPrepared(",
      "IsCommitted(",
      "StagedCount(",
      "FullyStaged(",
      "ApprovalCount(",
      "GetCommitRecord(",
      "EscrowStateJson(",
    ]) {
      expect(contract).toContain(`public async ${view}`);
    }
    // The commit writes no entry: the staged entries are the delivered ones.
    const commit = /public async Commit\([\s\S]*?\n {2}}/?.exec(contract)?.[0];
    expect(commit).not.toContain("putState(entry.key");
    expect(commit).toContain("apply(ctx, committed)");
  });

  test("the chaincode's copies prepare by the quorum, stage, approve and commit the fixture plans", () => {
    const fixture = buildEscrowFixture();
    for (const plan of fixture.cases) {
      let state = preparedByTheQuorum(plan);
      for (const tx of [...plan.transactions].reverse()) {
        const staged = storeBatchEscrow(
          keccak256Hashing,
          state,
          plan.cStar,
          plan.dStar,
          singleEntryBatch(keccak256Hashing, tx, tx.index, tx.proof, "packed"),
        );
        if (!staged.ok) {
          throw new Error(`${plan.name}: ${staged.violation}`);
        }
        state = staged.state;
      }
      for (const member of fixture.members.slice(0, fixture.quorum)) {
        const approved = approveEscrow(state, plan.cStar, plan.dStar, member);
        if (!approved.ok) {
          throw new Error(approved.violation);
        }
        state = approved.state;
      }
      const committed = commitEscrow(state);
      if (!committed.ok) {
        throw new Error(committed.violation);
      }
      expect(committed.state.commit).toEqual({
        cStar: plan.cStar,
        dStar: plan.dStar,
        transactionCount: plan.leafCount,
        approvers: fixture.members.slice(0, fixture.quorum),
      });
    }
  });

  test("an escrow initialized with the members of the agreement record refuses a member outside it, and an approval after the commit", () => {
    // InitEscrow is called with the members of the agreement record. A
    // member outside the record is no approver: Prepare and Approve act in
    // the name of the client identity, and the rules refuse it by name.
    const fixture = buildEscrowFixture();
    const plan = fixture.cases[0];
    if (plan === undefined) {
      throw new Error("fixture error: no plan");
    }
    const record = fixture.members.slice(0, fixture.quorum);
    const outside = fixture.members.slice(fixture.quorum);
    const initialized = createEscrow(record, fixture.quorum);
    if (typeof initialized === "string") {
      throw new Error(initialized);
    }
    for (const member of outside) {
      expect(
        prepareEscrow(
          keccak256Hashing,
          initialized,
          plan.cStar,
          plan.dStar,
          plan.leafCount,
          plan.depth,
          member,
        ),
      ).toMatchObject({ ok: false, violation: "not-a-member" });
    }
    let state = initialized;
    for (const member of record) {
      const prepared = prepareEscrow(
        keccak256Hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        member,
      );
      if (!prepared.ok) {
        throw new Error(prepared.violation);
      }
      state = prepared.state;
    }
    for (const member of outside) {
      expect(
        approveEscrow(state, plan.cStar, plan.dStar, member),
      ).toMatchObject({ ok: false, violation: "not-a-member" });
    }
    // A member outside the record is refused before anything else is read of its call.
    expect(
      prepareEscrow(
        keccak256Hashing,
        state,
        "not-a-label",
        plan.dStar,
        plan.leafCount,
        plan.depth,
        outside[0] as string,
      ),
    ).toMatchObject({ ok: false, violation: "not-a-member" });
    // The plan staged, the record approves by its quorum, and the commit is the record's.
    for (const tx of [...plan.transactions].reverse()) {
      const staged = storeBatchEscrow(
        keccak256Hashing,
        state,
        plan.cStar,
        plan.dStar,
        singleEntryBatch(keccak256Hashing, tx, tx.index, tx.proof, "packed"),
      );
      if (!staged.ok) {
        throw new Error(staged.violation);
      }
      state = staged.state;
    }
    const committed = committedByTheQuorum(state, plan);
    expect(committed.phase).toBe("COMMITTED");
    expect(committed.commit?.approvers).toEqual(record);
    // The commit is final: an approval or a prepare that lands after it is refused.
    for (const member of [...outside, ...record]) {
      expect(
        approveEscrow(committed, plan.cStar, plan.dStar, member),
      ).toMatchObject({ ok: false, violation: "staging-after-commit" });
      expect(
        prepareEscrow(
          keccak256Hashing,
          committed,
          plan.cStar,
          plan.dStar,
          plan.leafCount,
          plan.depth,
          member,
        ),
      ).toMatchObject({ ok: false, violation: "staging-after-commit" });
    }
  });

  test("the chaincode package compiles, with its own compiler options, against declarations of the libraries it uses", () => {
    const config = JSON.parse(
      readFileSync(resolve(CHAINCODE_PACKAGE, "tsconfig.json"), "utf8"),
    ) as { readonly compilerOptions: Record<string, unknown> };
    const converted = ts.convertCompilerOptionsFromJson(
      {
        ...config.compilerOptions,
        noEmit: true,
        declaration: false,
        sourceMap: false,
        types: ["node"],
      },
      CHAINCODE_PACKAGE,
    );
    expect(
      converted.errors.map((error) =>
        ts.flattenDiagnosticMessageText(error.messageText, "\n"),
      ),
    ).toEqual([]);
    const program = ts.createProgram({
      rootNames: [resolve(CHAINCODE_SRC, "index.ts"), LIBRARY_DECLARATIONS],
      options: converted.options,
    });
    expect(ts.getPreEmitDiagnostics(program).map(describeDiagnostic)).toEqual(
      [],
    );
  });

  test("the chaincode contract takes the granularity at InitEscrow, and a block and a claim as the Solidity escrow does", () => {
    const contract = readFileSync(resolve(CHAINCODE_SRC, "ares-kv.ts"), "utf8");
    // InitEscrow takes the level and hands it to the rules; a level the escrow does not store is refused by name.
    const init = /public async InitEscrow\([\s\S]*?\n {2}}/.exec(contract)?.[0];
    expect(init).toContain("granularity: string");
    expect(init).toContain("createEscrow(");
    expect(init).toContain("invalid-granularity:");
    // StoreBatch takes the seven strings the adapters send and hands a block to the rules.
    const batch = /public async StoreBatch\([\s\S]*?\n {2}}/.exec(
      contract,
    )?.[0];
    expect(batch).toContain(
      "storeBatchEscrow(keccak256Hashing, state, cStar, dStar, {",
    );
    expect(batch).toContain('this.parseStringArray(entriesJson, "entries")');
    expect(batch).toContain('this.parseStringArray(proofJson, "proof")');
    const claim = /public async Claim\([\s\S]*?\n {2}}/.exec(contract)?.[0];
    expect(claim).toContain("claimEscrow(");
    expect(claim).toContain('this.parseCount(leafIndex, "leafIndex")');
  });

  test("the chaincode's copies stage the fixture plans in blocks at packed, digest and packed digest, and serve the claims", () => {
    const fixture = buildEscrowFixture();
    for (const plan of fixture.cases) {
      let packed = preparedByTheQuorum(plan, "packed");
      packed = stagedByBlocks(packed, plan, "packed");
      expect(stagedCountOf(packed)).toBe(plan.leafCount);
      const committedPacked = committedByTheQuorum(packed, plan);
      expect(deliveredState(committedPacked)).toEqual(
        Object.fromEntries(plan.transactions.map((tx) => [tx.key, tx.value])),
      );

      let digest = preparedByTheQuorum(plan, "digest");
      digest = stagedByBlocks(digest, plan, "digest");
      expect(stagedCountOf(digest)).toBe(plan.leafCount);
      const single = plan.transactions[0];
      if (single === undefined) {
        throw new Error("fixture error: a transaction is missing");
      }
      const committedDigest = committedByTheQuorum(digest, plan);
      expect(deliveredState(committedDigest)).toEqual(
        Object.fromEntries(plan.transactions.map((tx) => [tx.key, tx.leaf])),
      );
      expect(claimedCountOf(committedDigest)).toBe(0);
      expect(
        claimEscrow(
          keccak256Hashing,
          committedDigest,
          plan.cStar,
          plan.dStar,
          single.index,
          single,
          single.proof,
        ),
      ).toMatchObject({ ok: false, violation: "claim-not-allowed" });

      // At packed digest, a block names its root and its proof only; the escrow stores a bit per leaf.
      let bits = preparedByTheQuorum(plan, "packed-digest");
      bits = stagedByBlocks(bits, plan, "packed-digest");
      expect(stagedCountOf(bits)).toBe(plan.leafCount);
      expect(Object.keys(bits.staged)).toHaveLength(0);
      expect(
        claimEscrow(
          keccak256Hashing,
          bits,
          plan.cStar,
          plan.dStar,
          single.index,
          single,
          single.proof,
        ),
      ).toMatchObject({ ok: false, violation: "claim-before-commit" });
      let committedBits = committedByTheQuorum(bits, plan);
      expect(deliveredState(committedBits)).toEqual({});
      // The users claim their entries after the commit, in any order.
      for (const tx of [...plan.transactions].reverse()) {
        const claimed = claimEscrow(
          keccak256Hashing,
          committedBits,
          plan.cStar,
          plan.dStar,
          tx.index,
          tx,
          tx.proof,
        );
        if (!claimed.ok) {
          throw new Error(`${plan.name}: ${claimed.violation}`);
        }
        committedBits = claimed.state;
      }
      expect(claimedCountOf(committedBits)).toBe(plan.leafCount);
      expect(deliveredState(committedBits)).toEqual(
        Object.fromEntries(plan.transactions.map((tx) => [tx.key, tx.value])),
      );
    }
  });

  test("the chaincode's copies refuse a key written by two leaves of the plan", () => {
    const fixture = buildEscrowFixture();
    const plan = fixture.duplicateKeyCase;
    let state = preparedByTheQuorum(plan);
    const [first, second] = [...plan.transactions].sort(
      (left, right) => left.index - right.index,
    );
    if (first === undefined || second === undefined) {
      throw new Error("fixture error: two leaves expected");
    }
    state = ok(
      storeBatchEscrow(
        keccak256Hashing,
        state,
        plan.cStar,
        plan.dStar,
        singleEntryBatch(
          keccak256Hashing,
          first,
          first.index,
          first.proof,
          "packed",
        ),
      ),
    );
    expect(
      storeBatchEscrow(
        keccak256Hashing,
        state,
        plan.cStar,
        plan.dStar,
        singleEntryBatch(
          keccak256Hashing,
          second,
          second.index,
          second.proof,
          "packed",
        ),
      ),
    ).toMatchObject({
      ok: false,
      violation: "duplicate-key",
    });
  });

  test("the chaincode's copies prepare by the quorum only: one member, or a wrong tuple, prepares nothing", () => {
    const fixture = buildEscrowFixture();
    const plan = fixture.cases[1];
    if (plan === undefined) {
      throw new Error("fixture error: a plan is missing");
    }
    const committee = createEscrow(fixture.members, fixture.quorum);
    if (typeof committee === "string") {
      throw new Error(committee);
    }
    const [m1, m2] = fixture.members;
    if (m1 === undefined || m2 === undefined) {
      throw new Error("fixture error: two members are missing");
    }
    const one = ok(
      prepareEscrow(
        keccak256Hashing,
        committee,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        m1,
      ),
    );
    expect(one.phase).toBe("OPEN");
    const foreign = ok(
      prepareEscrow(
        keccak256Hashing,
        one,
        plan.cStar,
        `0x${"ab".repeat(32)}`,
        plan.leafCount,
        plan.depth,
        m1,
      ),
    );
    expect(foreign.phase).toBe("OPEN");
    const prepared = ok(
      prepareEscrow(
        keccak256Hashing,
        foreign,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        m2,
      ),
    );
    expect(prepared).toMatchObject({
      phase: "PREPARED",
      cStar: plan.cStar,
      dStar: plan.dStar,
    });
  });

  test("the chaincode's copy of the rules stores nothing the plan does not carry: a block whose identifiers are exchanged among its entries is refused", () => {
    const fixture = buildEscrowFixture();
    const plan = fixture.cases.find(
      (candidate) => candidate.name === "eight-transactions",
    );
    if (plan === undefined) {
      throw new Error("fixture: the plan of eight transactions");
    }
    const [first] = plan.batches;
    if (first === undefined) {
      throw new Error("fixture: the plan takes blocks");
    }
    const held = plan.transactions.filter(
      (tx) =>
        tx.index >= first.firstIndex &&
        tx.index < first.firstIndex + first.blockSize,
    );
    const body = (tx: {
      readonly layer: number;
      readonly key: string;
      readonly value: string;
    }): string =>
      planBodyHex({ layer: tx.layer, key: tx.key, value: tx.value });
    const state = preparedByTheQuorum(plan, "digest");
    // Each entry keeps its layer and its value, and takes the key of the
    // next one: under another key a body is another leaf, and the block no
    // longer builds the root that its proof names.
    const exchanged = storeBatchEscrow(
      keccak256Hashing,
      state,
      plan.cStar,
      plan.dStar,
      {
        firstIndex: first.firstIndex,
        blockSize: first.blockSize,
        blockRoot: first.blockRoot,
        entries: held.map((tx, at) =>
          body({
            ...tx,
            key: held[(at + 1) % held.length]?.key ?? tx.key,
          }),
        ),
        proof: first.proof,
      },
    );
    expect(exchanged).toMatchObject({ ok: false, violation: "proof-invalid" });
    expect(stagedCountOf(state)).toBe(0);
    // The block of the plan is accepted: each identifier beside the leaf of
    // its own body.
    const staged = ok(
      storeBatchEscrow(keccak256Hashing, state, plan.cStar, plan.dStar, {
        firstIndex: first.firstIndex,
        blockSize: first.blockSize,
        blockRoot: first.blockRoot,
        entries: held.map(body),
        proof: first.proof,
      }),
    );
    expect(deliveredState(staged)).toEqual(
      Object.fromEntries(held.map((tx) => [tx.key, tx.leaf])),
    );
  });
});

type FixturePlan = ReturnType<typeof buildEscrowFixture>["cases"][number];

/** The committee's escrow at a granularity, prepared with the plan's tuple by the quorum of its members. */
function preparedByTheQuorum(
  plan: FixturePlan,
  migrationGranularity: "packed" | "digest" | "packed-digest" = "packed",
): EscrowState {
  const fixture = buildEscrowFixture();
  const committee = createEscrow(
    fixture.members,
    fixture.quorum,
    migrationGranularity,
  );
  if (typeof committee === "string") {
    throw new Error(committee);
  }
  let state = committee;
  for (const member of fixture.members.slice(0, fixture.quorum)) {
    state = ok(
      prepareEscrow(
        keccak256Hashing,
        state,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        member,
      ),
    );
  }
  return state;
}

/** The escrow with every block of the plan staged, in the form of a level: the bodies at digest, bits at packed digest. */
function stagedByBlocks(
  state: EscrowState,
  plan: FixturePlan,
  granularity: "packed" | "digest" | "packed-digest",
): EscrowState {
  let staged = state;
  for (const batch of plan.batches) {
    const held = plan.transactions.filter(
      (tx) =>
        tx.index >= batch.firstIndex &&
        tx.index < batch.firstIndex + batch.blockSize,
    );
    const result = storeBatchEscrow(
      keccak256Hashing,
      staged,
      plan.cStar,
      plan.dStar,
      {
        firstIndex: batch.firstIndex,
        blockSize: batch.blockSize,
        blockRoot: batch.blockRoot,
        entries:
          granularity !== "packed-digest"
            ? held.map((tx) =>
                planBodyHex({ layer: tx.layer, key: tx.key, value: tx.value }),
              )
            : [],
        proof: batch.proof,
      },
    );
    if (!result.ok) {
      throw new Error(`${plan.name}: ${result.violation}`);
    }
    staged = result.state;
  }
  return staged;
}

/** The escrow approved by the quorum of the fixture and committed. */
function committedByTheQuorum(
  state: EscrowState,
  plan: FixturePlan,
): EscrowState {
  const fixture = buildEscrowFixture();
  let approved = state;
  for (const member of fixture.members.slice(0, fixture.quorum)) {
    const result = approveEscrow(approved, plan.cStar, plan.dStar, member);
    if (!result.ok) {
      throw new Error(`${plan.name}: ${result.violation}`);
    }
    approved = result.state;
  }
  const committed = commitEscrow(approved);
  if (!committed.ok) {
    throw new Error(`${plan.name}: ${committed.violation}`);
  }
  return committed.state;
}

/** A diagnostic of the compiler, with the file and the line it is about. */
function describeDiagnostic(diagnostic: ts.Diagnostic): string {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  if (diagnostic.file === undefined || diagnostic.start === undefined) {
    return `TS${diagnostic.code}: ${message}`;
  }
  const { line } = diagnostic.file.getLineAndCharacterOfPosition(
    diagnostic.start,
  );
  return `${relative(CHAINCODE_PACKAGE, diagnostic.file.fileName)}:${line + 1} TS${diagnostic.code}: ${message}`;
}

/** The state of an accepted call; the name of a refused one is the failure. */
function ok(result: ReturnType<typeof prepareEscrow>): EscrowState {
  if (!result.ok) {
    throw new Error(`refused: ${result.violation}`);
  }
  return result.state;
}
