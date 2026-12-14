import { isDigestHex } from "../cryptography/crypto";
import type { EscrowCommitRecord } from "../migration/escrow-rules";
import {
  escrowLabelOf,
  IControllerActions,
  IMigratorInspection,
  ITargetLedger,
  MigratorInspectionRefusal,
} from "../migration/target-ledger";
import type { IMigrationInvitation } from "../protocol/ares-cfg";
import {
  ISourceLedgerAnchor,
  sourceCommitmentView,
} from "../views/ledger-reader";
import type { IJudgeVerificationContext } from "./judge";

/** A sample may positively show a mismatch but cannot prove absence. */
export interface IAuditStateSample {
  readonly state: ReadonlyMap<string, string>;
  readonly complete: false;
}

export interface IAuditContextInputs {
  /** Trusted inputs provisioned before execution, never copied from the submitted bundle. */
  readonly invitation?: IMigrationInvitation;
  readonly expectedRuntimeCodeDigest?: string;
  readonly cfgDigest: string;
  readonly cutoffHeight: number;
  readonly sourceAnchor: ISourceLedgerAnchor;
  readonly target: ITargetLedger;
  /** Submitted digests are comparison operands, not ledger observations. */
  readonly claimedPair: {
    readonly cStarDigest: string | null;
    readonly dStarDigest: string | null;
  };
  /** A full enumeration (map), an explicitly partial sample, or null. Defaults to target.finalState(). */
  readonly readSettledState?: () => Promise<
    ReadonlyMap<string, string> | IAuditStateSample | null
  >;
  /** Call after the users' claims when verifying packed-digest delivery. */
  readonly afterClaims?: boolean;
}

export interface IAuditObservation {
  readonly context: IJudgeVerificationContext;
  readonly deploymentIdentity:
    | "matched"
    | "mismatch"
    | "not-deployed"
    | "unavailable";
  readonly controllerActions: "matched" | "mismatch" | "unavailable";
  readonly commitObservation:
    | "controller-history"
    | "controller-commit"
    | "display-receipt"
    | "mismatch"
    | "unavailable";
  readonly commitPair: "matched" | "mismatch" | "not-committed" | "unavailable";
  readonly targetStateAt: "after-commit" | "after-claims" | "unavailable";
  readonly targetStateRead: "complete" | "partial" | "unavailable";
}

async function observe<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

async function observeCommit(
  target: ITargetLedger,
  inspectedAddress: string | undefined,
  history: IControllerActions | undefined,
): Promise<{
  source: IAuditObservation["commitObservation"];
  commit?: EscrowCommitRecord | null;
  rawCommit?: EscrowCommitRecord | null;
}> {
  if (!inspectedAddress) return { source: "unavailable" };
  const read = target.readControllerCommit;
  const raw =
    history ?? (read ? await observe(() => read.call(target)) : undefined);
  if (raw) {
    if (
      raw.ledgerId !== target.ledgerId ||
      raw.migratorAddress !== inspectedAddress
    )
      return { source: "mismatch" };
    return {
      source: history ? "controller-history" : "controller-commit",
      commit: raw.commit,
      rawCommit: raw.commit,
    };
  }
  // Display names are never controller evidence, even when they resemble addresses.
  const commit = await observe(() => target.commitRecord());
  return {
    source: commit === undefined ? "unavailable" : "display-receipt",
    commit,
  };
}

async function inspectDeployment(inputs: IAuditContextInputs): Promise<{
  identity: IAuditObservation["deploymentIdentity"];
  inspection?: IMigratorInspection;
}> {
  const { invitation, expectedRuntimeCodeDigest, target, sourceAnchor } =
    inputs;
  try {
    const inspection = await target.inspectMigrator();
    if (!invitation || !expectedRuntimeCodeDigest)
      return { identity: "unavailable" };
    const matched =
      invitation.sourceLedgerId === sourceAnchor.ledgerId &&
      invitation.targetLedgerId === target.ledgerId &&
      invitation.migratorAddress === inspection.migratorAddress &&
      expectedRuntimeCodeDigest === inspection.runtimeCodeDigest;
    return { identity: matched ? "matched" : "mismatch", inspection };
  } catch (error) {
    if (error instanceof MigratorInspectionRefusal) {
      return {
        identity:
          error.reason === "missing-migrator" ? "not-deployed" : "mismatch",
      };
    }
    return { identity: "unavailable" };
  }
}

/** Observe settled ports, outside protocol timing. The caller must allow any
 * outstanding writes/claims to settle first; this is not an atomic read across
 * ledgers. A failed read yields a
 * partial context, not a clean check. In particular we never reverse adapter
 * display names into controller addresses or use a bundle as a state read. */
export async function collectAuditContext(
  inputs: IAuditContextInputs,
): Promise<IAuditObservation> {
  const { invitation, sourceAnchor, cutoffHeight, target, claimedPair } =
    inputs;
  const [deployment, sourceCommitment] = await Promise.all([
    inspectDeployment(inputs),
    observe(() => sourceCommitmentView(sourceAnchor, cutoffHeight)),
  ]);
  const readActions = target.readControllerActions;
  const actions =
    deployment.identity === "matched" && readActions
      ? await observe(() => readActions.call(target))
      : undefined;
  const controllerActions = !actions
    ? "unavailable"
    : actions.ledgerId === target.ledgerId &&
        actions.migratorAddress === invitation?.migratorAddress
      ? "matched"
      : "mismatch";
  const observed = controllerActions === "matched" ? actions : undefined;
  const receipt = await observeCommit(
    target,
    deployment.identity === "matched"
      ? deployment.inspection?.migratorAddress
      : undefined,
    actions,
  );
  const { commit } = receipt;
  const commitPair =
    commit === undefined
      ? "unavailable"
      : commit === null
        ? "not-committed"
        : isDigestHex(claimedPair.cStarDigest) &&
            isDigestHex(claimedPair.dStarDigest) &&
            escrowLabelOf(claimedPair.cStarDigest) === commit.cStar &&
            escrowLabelOf(claimedPair.dStarDigest) === commit.dStar
          ? "matched"
          : "mismatch";
  const snapshot =
    commitPair === "matched"
      ? await observe(inputs.readSettledState ?? (() => target.finalState()))
      : undefined;
  const sample = snapshot && "complete" in snapshot;
  const state = sample ? snapshot.state : snapshot;
  // The token anchor publishes one root; KV anchors can also publish the
  // native block and per-contract roots. Ask the anchor which covers its
  // namespace, then check it was committed. Never select one using evidence.
  const roots = new Set(sourceCommitment?.committedStateRoots);
  const readCanonical = sourceAnchor.canonicalStateRootAt;
  const stateRoot =
    roots.size === 1
      ? [...roots][0]
      : state && roots.size > 0 && readCanonical
        ? await observe(() => readCanonical.call(sourceAnchor, cutoffHeight))
        : null;
  return {
    deploymentIdentity: deployment.identity,
    controllerActions,
    commitObservation: receipt.source,
    commitPair,
    targetStateRead: !state ? "unavailable" : sample ? "partial" : "complete",
    targetStateAt: !state
      ? "unavailable"
      : inputs.afterClaims
        ? "after-claims"
        : "after-commit",
    context: {
      sourceCommitment,
      bindings:
        deployment.identity === "matched" && invitation && deployment.inspection
          ? { invitation, inspection: deployment.inspection }
          : undefined,
      controllerActions: observed,
      ledgerReads:
        sourceCommitment &&
        isDigestHex(stateRoot) &&
        roots.has(stateRoot) &&
        commit &&
        state
          ? {
              source: {
                ledgerId: sourceCommitment.ledgerId,
                height: sourceCommitment.height,
                stateRoot,
              },
              // The escrow stores no cfgDigest. Attach the trusted pre-run pin
              // only after independently matching deployment and committed pair.
              target: {
                ledgerId: target.ledgerId,
                migratorAddress: deployment.inspection?.migratorAddress,
                cfgDigest: inputs.cfgDigest,
                commit,
                ...(receipt.rawCommit === undefined
                  ? {}
                  : { rawCommit: receipt.rawCommit }),
                state: Object.fromEntries(state),
                complete: !sample,
              },
            }
          : undefined,
    },
  };
}
