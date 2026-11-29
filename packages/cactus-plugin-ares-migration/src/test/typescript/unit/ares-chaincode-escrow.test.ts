/*
 * The escrow discipline inside the Fabric chaincode package. The chaincode
 * holds a verbatim copy of the rules and of the plan digest, because a
 * chaincode package cannot import the plugin. The copies must stay
 * identical to the core's, and the chaincode's copies must pass the fixture
 * scenarios. The Fabric contract around them (ares-kv.ts) is a thin wrapper
 * over the same rules; running it needs the Fabric chaincode libraries,
 * which are not installed here.
 */

import { readFileSync } from "fs";
import { resolve } from "path";

import { keccak256Hashing } from "../../../main/typescript/hashing";
import {
  EscrowState,
  approveEscrow,
  armEscrow,
  commitEscrow,
  createEscrow,
  stageEscrow,
} from "../../../main/typescript/chaincode/ares-kv/chaincode-typescript/src/escrow-rules";
import { buildEscrowFixture } from "../utils/escrow-fixture";

const CHAINCODE_SRC = resolve(
  __dirname,
  "../../../main/typescript/chaincode/ares-kv/chaincode-typescript/src",
);
const CORE_SRC = resolve(__dirname, "../../../main/typescript");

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
    // The five entry points of the escrow role.
    for (const entryPoint of [
      "InitEscrow(",
      "Arm(",
      "Stage(",
      "Approve(",
      "Commit(",
    ]) {
      expect(contract).toContain(`public async ${entryPoint}`);
    }
    // A refusal of the rules leaves the contract as an error that carries its name.
    expect(contract).toContain("${result.violation}");
    expect(contract).toContain("${committed.violation}");
  });

  test("the chaincode contract takes the shape of the contract: arming by the caller, a commit without argument, the views", () => {
    const contract = readFileSync(resolve(CHAINCODE_SRC, "ares-kv.ts"), "utf8");
    // Arm and Approve act in the name of the client identity.
    expect(contract.match(/ctx\.clientIdentity\.getID\(\)/g)).toHaveLength(2);
    // The whole of Arm: its signature and its body, up to the end of the method.
    const arm = /public async Arm\([\s\S]*?\n {2}}/.exec(contract)?.[0];
    expect(arm).toContain("armEscrow(");
    expect(arm).toContain("const member = ctx.clientIdentity.getID();");
    expect(arm).not.toContain("not-a-member");
    // The commit takes the context only: the chaincode verifies nothing of a record.
    expect(contract).toMatch(
      /public async Commit\(ctx: Context\): Promise<boolean>/,
    );
    expect(contract).toMatch(/const committed = commitEscrow\(state\)/);
    // The views the adapters read.
    for (const view of [
      "ActivationCount(",
      "FinalGetAll(",
      "FinalGet(",
      "FinalCount(",
      "FinalKeyAt(",
      "StagedGet(",
      "StagedEntry(",
      "IsStaged(",
      "Arms(",
      "IsArmed(",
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

  test("the chaincode's copies arm by the quorum, stage, approve and commit the fixture plans", () => {
    const fixture = buildEscrowFixture();
    for (const plan of fixture.cases) {
      let state = armedByTheQuorum(plan);
      for (const tx of [...plan.transactions].reverse()) {
        const staged = stageEscrow(
          keccak256Hashing,
          state,
          plan.cStar,
          plan.dStar,
          tx.index,
          tx,
          tx.proof,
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

  test("the chaincode's copies refuse a key written by two leaves of the plan", () => {
    const fixture = buildEscrowFixture();
    const plan = fixture.duplicateKeyCase;
    let state = armedByTheQuorum(plan);
    const [first, second] = [...plan.transactions].sort(
      (left, right) => left.index - right.index,
    );
    if (first === undefined || second === undefined) {
      throw new Error("fixture error: two leaves expected");
    }
    state = ok(
      stageEscrow(
        keccak256Hashing,
        state,
        plan.cStar,
        plan.dStar,
        first.index,
        first,
        first.proof,
      ),
    );
    expect(
      stageEscrow(
        keccak256Hashing,
        state,
        plan.cStar,
        plan.dStar,
        second.index,
        second,
        second.proof,
      ),
    ).toMatchObject({
      ok: false,
      violation: "duplicate-key",
    });
  });

  test("the chaincode's copies arm by the quorum only: one member, or a wrong tuple, arms nothing", () => {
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
      armEscrow(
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
      armEscrow(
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
    const armed = ok(
      armEscrow(
        keccak256Hashing,
        foreign,
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
        m2,
      ),
    );
    expect(armed).toMatchObject({
      phase: "ARMED",
      cStar: plan.cStar,
      dStar: plan.dStar,
    });
  });
});

/** The committee's escrow, armed with the plan's tuple by the quorum of its members. */
function armedByTheQuorum(
  plan: ReturnType<typeof buildEscrowFixture>["cases"][number],
): EscrowState {
  const fixture = buildEscrowFixture();
  const committee = createEscrow(fixture.members, fixture.quorum);
  if (typeof committee === "string") {
    throw new Error(committee);
  }
  let state = committee;
  for (const member of fixture.members.slice(0, fixture.quorum)) {
    state = ok(
      armEscrow(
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

/** The state of an accepted call; the name of a refused one is the failure. */
function ok(result: ReturnType<typeof armEscrow>): EscrowState {
  if (!result.ok) {
    throw new Error(`refused: ${result.violation}`);
  }
  return result.state;
}
