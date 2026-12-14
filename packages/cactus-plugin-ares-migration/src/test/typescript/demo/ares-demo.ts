/*
 * Shared demo transcript runner: builds a small in-process oracle-migration
 * scenario (use case re-scoped 2026-11-17 to migrating the SATP oracle),
 * executes it through AresMigrationRun, and prints a readable transcript -
 * cfg digest, endorsements of the configuration, of c* and of the plan
 * digest d*, the staging and the member approvals on the escrow, the commit
 * transaction and the escrow's record, activation count, burn-on-source
 * proof, sampled oracle reads + nonce liveness, ORACLE_ROLE re-grant at
 * redeploy - plus the operations of the run, counted by kind, and the
 * cost of the transactions of its escrow by entry point, both read off the
 * run's operation log.
 *
 * The default committee has three members and requires all three signatures.
 * Ledgers: in-process simulated Besu and Fabric facades.
 *
 * Two assets (ASSET): the SATP oracle, the default; or migration tokens,
 * ERC-20 contracts that implement IMigrationCapable, each read through its
 * snapshot and closed by its decommission.
 */

import { AresMigrationRun } from "../../../main/typescript/protocol/run";
import {
  digestConfig,
  endorsementQuorumOf,
} from "../../../main/typescript/protocol/ares-cfg";
import { collectAuditContext } from "../../../main/typescript/evidence/audit-context";
import {
  AresOperation,
  countOperationsByKind,
  formatEscrowGas,
  inMemoryOperationLog,
} from "../../../main/typescript/evidence/operation-log";
import { checkInvariants } from "../../../main/typescript/evidence/invariants";
import {
  judgeBlame,
  judgeVerifies,
} from "../../../main/typescript/evidence/judge";
import {
  EvalAsset,
  EvalDirection,
  buildEvalScenario,
} from "../experiments/scenarios/eval-scenario";
import { checkTokenLiveness } from "../../../main/typescript/ledgers/token-scenario";
import {
  checkOracleLiveness,
  reestablishOracleRoles,
  satpOracleInterfacePinned,
} from "../../../main/typescript/ledgers/oracle-scenario";

/** The operations of the run on a line of the transcript: their number, then their kinds by count. */
function operationsLine(operations: readonly AresOperation[]): string {
  const counts = Object.entries(countOperationsByKind(operations)).sort(
    (first, second) =>
      second[1] - first[1] || first[0].localeCompare(second[0]),
  );
  return `${operations.length} (${counts
    .map(([kind, count]) => `${kind} ${count}`)
    .join(", ")})`;
}

export interface DemoOptions {
  readonly direction: EvalDirection;
  /** What the source holds: the SATP oracle, or migration tokens (besu to fabric only). */
  readonly asset?: EvalAsset;
  /** Holders per token, for the token asset (10 when omitted). */
  readonly holdersPerContract?: number;
  readonly keys?: number;
  readonly committeeSize?: number;
  readonly quorumSize?: number;
}

/**
 * Runs one demo migration and prints the transcript; resolves to the exit
 * code (0 for a clean commit).
 */
export async function runDemoTranscript(options: DemoOptions): Promise<number> {
  const keys = options.keys ?? 10;
  const committeeSize = options.committeeSize ?? 3;
  const quorumSize = options.quorumSize ?? endorsementQuorumOf(committeeSize);
  const asset: EvalAsset = options.asset ?? "oracle";
  const scenario = await buildEvalScenario({
    direction: options.direction,
    asset,
    keys,
    contracts: 1,
    ...(asset === "token" && {
      holdersPerContract: options.holdersPerContract ?? 10,
    }),
    committeeSize,
    quorumSize,
    conflicts: 0,
    abortAt: undefined,
  });

  const what = asset === "token" ? "migration tokens" : "the SATP oracle";
  console.log(
    `=== Ares demo: migrating ${what} (${options.direction.replace("-to-", "→")}; simulated ledgers) ===`,
  );
  if (asset === "token" && scenario.token !== null) {
    console.log(
      `committee n=${committeeSize} Q_e=${quorumSize}; scope ${scenario.token.entries} balances across ${scenario.token.tokens.length} token(s), ${scenario.token.holdersPerContract} holders each; granularity ${scenario.config.migrationGranularity ?? "packed"}`,
    );
    for (const token of scenario.token.tokens) {
      console.log(
        `token           : ${token.namespace} at ${token.address}, ${token.holders.length} holder(s), snapshot at height ${scenario.config.cutoffHeight}`,
      );
    }
  } else {
    console.log(
      `committee n=${committeeSize} Q_e=${quorumSize}; scope ${scenario.oracle.records} oracle records + ${scenario.oracle.nonceKeys.length} nonce scalar(s) across ${scenario.sourceDescriptor.contracts.kv.length} contract namespace(s)`,
    );
    console.log(
      satpOracleInterfacePinned()
        ? `oracle interface: pinned to the satp-hermes OracleTestContract artifact (setData/getData/getNonce/ORACLE_ROLE selectors verified)`
        : `oracle interface: UNPINNED (satp-hermes artifact not resolvable at runtime)`,
    );
  }

  // The run logs its operations in memory: the transcript counts them.
  const { log, operations } = inMemoryOperationLog("demo");
  const cfgDigest = digestConfig(scenario.config);
  const run = new AresMigrationRun({
    config: scenario.config,
    members: scenario.members,
    pubKeyring: scenario.pubKeyring,
    sourceAnchor: scenario.source.anchor,
    targetLedger: scenario.target.target,
    invariantObserver: (state) => checkInvariants(state),
    operationLog: log,
  });

  const started = Date.now();
  const outcome = await run.execute();
  const elapsedMs = Date.now() - started;

  console.log(`cfg digest      : ${outcome.evidence.cfgDigest}`);
  if (outcome.status === "aborted") {
    console.log(
      `ABORTED         : ${outcome.phase}: ${outcome.reason} (${outcome.detail})`,
    );
    return 1;
  }

  const configEndorsements = outcome.evidence.configEndorsements
    .map((endorsement) => endorsement.memberId)
    .join(", ");
  const cStarEndorsements = outcome.evidence.cStarEndorsements
    .map((endorsement) => endorsement.memberId)
    .join(", ");
  const dStarEndorsements = outcome.evidence.dStarEndorsements
    .map((endorsement) => endorsement.memberId)
    .join(", ");
  console.log(`P (cfg)         : ${configEndorsements}`);
  console.log(`c*              : ${outcome.cStarDigest}`);
  console.log(`P* (c*)         : ${cStarEndorsements} (Q_e=${quorumSize} met)`);
  console.log(`d*              : ${outcome.dStarDigest}`);
  console.log(`E_d (d*)        : ${dStarEndorsements} (Q_e=${quorumSize} met)`);

  // The escrow's own record of the migration, read off the escrow.
  const approvals = await scenario.target.target.approvals();
  const escrowRecord = await scenario.target.target.commitRecord();
  const transactionCount = escrowRecord?.transactionCount ?? 0;
  console.log(
    `staged          : ${transactionCount} transactions (1 tx and 1 checkpoint each), ${approvals.length} approval(s) (1 tx each), then 1 commit tx`,
  );
  console.log(
    `approvals       : ${approvals.join(", ")} (${approvals.length} on the escrow, Q_e=${quorumSize} met)`,
  );
  const commitTxId =
    scenario.target.facade.kind === "fabric"
      ? "commit tx (fabric)"
      : "commit tx (besu)";
  const commitRecord = outcome.evidence.commitRecord;
  console.log(
    `${commitTxId.padEnd(16)}: final checkpoint ${commitRecord?.finalCheckpoint.slice(0, 16)}...`,
  );
  console.log(
    `escrow record   : ${escrowRecord === null ? "<none>" : `${escrowRecord.transactionCount} transactions delivered for the endorsed pair`}`,
  );
  console.log(
    `activationCount : ${await scenario.target.target.activationCount()}`,
  );
  const finalState = await scenario.target.target.finalState();
  const finalMatches =
    finalState !== null &&
    [...finalState.entries()].every(
      ([key, value]) => scenario.expectedFinalState[key] === value,
    ) &&
    finalState.size === Object.keys(scenario.expectedFinalState).length;
  console.log(
    `final state     : ${finalState?.size ?? 0} keys, matches identity-mapped source scope: ${finalMatches}`,
  );

  // Burn-on-source: the run itself decommissioned the source as the last
  // step of Migration; the transcript only reads the result.
  const decommission = outcome.sourceDecommission;
  if (decommission === null) {
    console.log(
      `burn-on-source  : not supported by the source port (the source stayed live)`,
    );
  } else {
    for (const freeze of decommission.namespaces) {
      console.log(
        `burn-on-source  : namespace ${freeze.namespace} frozen=${freeze.frozen} tx=${
          freeze.freezeTxId ?? "<none>"
        } furtherWriteRefused=${freeze.furtherWriteRefused}`,
      );
    }
    if (!decommission.complete) {
      console.log(`burn-on-source  : INCOMPLETE (${decommission.failure})`);
    }
  }

  // The asset keeps serving its reads after the migration. Oracle: sampled
  // record ids must return the exact source payload, and the migrated nonce
  // must equal the source nonce. Token: the balances of the target are the
  // balances of the source.
  let assetServesReads: boolean;
  if (scenario.token !== null) {
    const liveness = await checkTokenLiveness(scenario, { sampleSize: 5 });
    for (const probe of liveness.sampledBalances) {
      console.log(
        `balance read    : ${probe.key} -> ${probe.served ?? "<unserved>"} (source ${probe.expected}) ${probe.ok ? "OK" : "MISMATCH"}`,
      );
    }
    assetServesReads = liveness.ok;
  } else {
    const liveness = await checkOracleLiveness(scenario);
    for (const probe of liveness.sampledRecords) {
      console.log(
        `oracle read     : ${probe.key.slice(0, 26)}... -> ${probe.expected} ${
          probe.ok ? "OK (exact source payload)" : "MISMATCH"
        }`,
      );
    }
    for (const probe of liveness.nonceProbes) {
      console.log(
        `oracle nonce    : ${probe.key} = ${probe.served ?? "<unserved>"} (source ${
          probe.expected
        }) ${probe.ok ? "OK" : "MISMATCH"}`,
      );
    }
    assetServesReads = liveness.ok;
  }

  // Role re-establishment at redeploy (the cross-authentication step):
  // ORACLE_ROLE is granted to the identity-mapped operator on the
  // redeployed oracle (TODO-MVP: simulated - no real grantRole tx is sent).
  // The tokens carry no role: their holders keep their addresses.
  const roleGrants =
    scenario.token === null ? reestablishOracleRoles(scenario) : [];
  for (const grant of roleGrants) {
    console.log(
      `role re-grant   : ORACLE_ROLE ${grant.roleId.slice(0, 14)}... -> ${grant.targetOperator} on ${grant.namespace} (simulated redeploy)`,
    );
  }

  // Controllers and threshold are immutable; read them from the target,
  // not from the evidence being audited.
  const invitation = scenario.members[0].expectedInstance;
  if (!invitation) throw new Error("Missing demo invitation");
  const { context } = await collectAuditContext({
    invitation,
    expectedRuntimeCodeDigest: scenario.members[0].expectedRuntimeCodeDigest,
    cfgDigest,
    cutoffHeight: scenario.config.cutoffHeight,
    sourceAnchor: scenario.source.anchor,
    target: scenario.target.target,
    claimedPair: outcome,
  });
  const verdict = judgeVerifies(
    outcome.evidence,
    scenario.pubKeyring,
    undefined,
    context,
  );
  const blame = judgeBlame(
    outcome.evidence,
    scenario.pubKeyring,
    undefined,
    context,
  );
  console.log(
    `judge           : verifies=${verdict} blamed=${blame.size} (clean=${verdict && blame.size === 0})`,
  );

  console.log(
    `wall clock      : ${elapsedMs} ms (in-process committee + simulated ledgers)`,
  );
  console.log(`operations      : ${operationsLine(operations)}`);
  console.log(`escrow gas      : ${formatEscrowGas(operations)}`);
  console.log(
    `report artifact : evidence bundle of ${JSON.stringify(outcome.evidence).length} JSON bytes (see eval harness reports for full metrics)`,
  );

  const clean =
    verdict &&
    blame.size === 0 &&
    finalMatches &&
    (await scenario.target.target.activationCount()) === 1 &&
    // The escrow executed the commit on the quorum of distinct approvals.
    new Set(approvals).size >= quorumSize &&
    escrowRecord !== null &&
    decommission?.complete === true &&
    assetServesReads &&
    (scenario.token !== null ||
      roleGrants.length === scenario.sourceDescriptor.contracts.kv.length);
  console.log(`=== demo result: ${clean ? "CLEAN COMMIT" : "UNCLEAN"} ===`);
  return clean ? 0 : 1;
}
