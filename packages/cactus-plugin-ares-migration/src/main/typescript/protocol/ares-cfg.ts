/*
 * The migration configuration `cfg` (Algorithm 1 / Definition: migration
 * instance) and its digest binding.
 *
 * I1 (configuration binding): any two correct members that reach
 * state Endorsed hold the same configuration. The protocol enforces this by
 * requiring every endorsement, conflict decision, and consolidated-view
 * commitment to be signed over (or to embed) digest(cfg).
 */

import { keccak256Hex } from "../cryptography/canonical";
import secp256k1 from "secp256k1";
import {
  IApplicationScope,
  applicationScopeProblem,
} from "./application-domain";

export type { DomainPolicy, IMigrationApplication } from "./application-domain";

/** The protocol endorsement quorum for a committee of n members. */
export function endorsementQuorumOf(n: number): number {
  return Math.ceil((2 * n + 1) / 3);
}

/**
 * The proof formats of a view: how a view proves each of its entries.
 *
 *  - "merkle": an inclusion proof of the entry against the state root the
 *    source committed at the cut-off height (I3);
 *  - "zk": a zero-knowledge proof of the view - not implemented;
 *  - "notarization": the designated member's signature
 *    over the entry, the height and the state root of the view's
 *    header. The reader of that member's node signs each entry it reads
 *    with a key pair of its own, which the configuration names as the
 *    notary key; the member is trusted for what it read.
 */
export const PROOF_FORMATS = ["notarization", "merkle", "zk"] as const;

/** A proof format of a view; see {@link PROOF_FORMATS}. */
export type ProofFormat = (typeof PROOF_FORMATS)[number];

/** The proof format of a configuration that names none. */
export const DEFAULT_PROOF_FORMAT: ProofFormat = "merkle";

/**
 * The migration granularity: what the target holds for each migrated
 * entry, from the whole history of each key down to a digest the user
 * redeems. It generalizes the levels of data fidelity of the patterns of
 * the literature (a synonym of the data fidelity level).
 *
 *  - "full": the whole history of each key - not implemented, no history
 *    is replayed;
 *  - "packed" (the default): the latest value of each key at the cut-off
 *    height;
 *  - "digest": the identifier of the key and a digest of the value;
 *  - "packed-digest": the digest of the plan and one bit per entry; the
 *    value is written when its user claims the entry.
 */
export const MIGRATION_GRANULARITIES = [
  "full",
  "packed",
  "digest",
  "packed-digest",
] as const;

/** A level of migration granularity; see {@link MIGRATION_GRANULARITIES}. */
export type MigrationGranularity = (typeof MIGRATION_GRANULARITIES)[number];

/** The migration granularity of a configuration that names none. */
export const DEFAULT_MIGRATION_GRANULARITY: MigrationGranularity = "packed";

/** The number of entries a batch holds at most across all granularities; a power of two. */
export const DEFAULT_BATCH_SIZE = 16;
/** @deprecated Alias for {@link DEFAULT_BATCH_SIZE}. */
export const DEFAULT_STAGE_BATCH_SIZE = DEFAULT_BATCH_SIZE;

/** Per-view verification policy in Protocol 2 (step 2.7). */
export const VIEW_CHECK_MODES = ["equal", "none"] as const;
export type ViewCheckMode = (typeof VIEW_CHECK_MODES)[number];
export const DEFAULT_VIEW_CHECK: ViewCheckMode = "none";

/** Protocol timeout parameters (I6: delta_A, delta_E, delta_M, delta_W, delta_G). */
export interface ITimeoutParameters {
  /** Local timeout of Agreement (ms). */
  readonly deltaAMs: number;
  /** Local timeout of Extraction (ms). */
  readonly deltaEMs: number;
  /** Local timeout of Migration Run (ms). */
  readonly deltaMMs: number;
  /** Leader collection & writer take-over window (ms), strictly below each local timeout. */
  readonly deltaWMs: number;
  /** Target global timeout block height. */
  readonly deltaGHeight: number;
}

export type AresTimeouts = ITimeoutParameters;

export const DEFAULT_TIMEOUT_PARAMETERS: Readonly<ITimeoutParameters> =
  Object.freeze({
    deltaAMs: 600_000,
    deltaEMs: 600_000,
    deltaMMs: 600_000,
    deltaWMs: 120_000,
    deltaGHeight: Number.MAX_SAFE_INTEGER,
  });

/** Instance delivered to a member independently of the leader's proposed cfg (step 1.1). */
export interface IMigrationInvitation {
  readonly instanceDigest: string;
  readonly migrationId: string;
  readonly sourceLedgerId: string;
  readonly targetLedgerId: string;
  /** Optional before step 1.3 dynamic migrator deployment; pinned for attached migrators. */
  readonly migratorAddress?: string;
  /** Quorum Q delivered in step 1.1. */
  readonly endorsementQuorumSize?: number;
  /** Local timeout delta_A delivered in step 1.1. */
  readonly deltaAMs?: number;
}

/** Source-key authorization of one target controller; all fields are JSON. */
export interface ITargetKeyBinding {
  readonly memberId: string;
  readonly targetKey: string;
  readonly signature: string;
}

/** Endorsed limits in milliseconds. Each ledger call also fits its round. */
export interface IRunBudgets {
  readonly portCallMs: number;
  /** Each member round (e.g. extraction or approval) gets a fresh deadline. */
  readonly roundMs: number;
  /** Staging, from its first transaction through its last read. */
  readonly stagingMs: number;
}

/** Existing public name for the limits of a run. */
export type RunBudgets = IRunBudgets;

export const DEFAULT_RUN_BUDGETS: Readonly<IRunBudgets> = Object.freeze({
  portCallMs: 600_000,
  roundMs: 600_000,
  stagingMs: 600_000,
});

/**
 * The migration configuration: the object endorsed by Agreement and bound
 * into every subsequent signed artifact of the run.
 */
export interface AresConfig extends IApplicationScope {
  /** Unique identifier of this migration instance. */
  readonly migrationId: string;
  readonly sourceLedgerId: string;
  readonly targetLedgerId: string;
  /** The migration consortium M = {M_1, ..., M_n} (member identifiers). */
  readonly committee: readonly string[];
  /** Cut-off height h* of the source. */
  readonly cutoffHeight: number;
  /** Confirmation buffer depth d past h* before extraction (Prop: finality). */
  readonly confirmationBufferDepth: number;
  /** Signed time limits; an omitted limit is ten minutes. */
  readonly budgets?: Partial<IRunBudgets>;
  /** Explicit protocol timeouts (delta_A, delta_E, delta_M, delta_W, delta_G). */
  readonly timeouts?: Partial<ITimeoutParameters>;
  /** Endorsement quorum size Q_e = ceil((2n + 1) / 3). */
  readonly endorsementQuorumSize: number;
  /** Identity map id: source user -> target user (injective). */
  readonly identityMap: Readonly<Record<string, string>>;
  /** Digest of the migration-escrow contract code fixed before Agreement. */
  readonly escrowCodeDigest: string;
  /** Required to endorse; older configuration artifacts lack these fields. */
  readonly migratorAddress?: string;
  readonly targetKeyBindings?: readonly ITargetKeyBinding[];
  readonly planGeneratorDigest?: string;
  /** How a view proves its entries; a configuration that names none is proven by Merkle proofs. */
  readonly proofFormat?: ProofFormat;
  /** Required for notarization: the designated member and its SEC1 key in lower-case hex. */
  readonly notary?: { readonly memberId: string; readonly publicKey: string };
  /** What the target holds for each migrated entry; a configuration that names none holds the latest value of each key. */
  readonly migrationGranularity?: MigrationGranularity;
  /** Optional extra view check on top of mandatory verifyView conditions. */
  readonly viewCheck?: ViewCheckMode;
  /** The number of entries a batch holds at most at every granularity; a power of two, 16 when the configuration names none. */
  readonly batchSize?: number;
  /** @deprecated Alias for `batchSize`. */
  readonly stageBatchSize?: number;
}

/**
 * digest(cfg): the value every member signs in Agreement (P_i = Sig_i(digest(cfg)))
 * and that binds all later artifacts to this exact configuration.
 *
 * The digest is over the configuration as digested ({@link canonicalConfig}):
 * a `proofFormat`, a `migrationGranularity` or a `batchSize` that
 * names its default counts as an absent field, so that a configuration
 * that omits the field and one that names the default are one
 * configuration. Time limits, including defaults, are signed explicitly.
 */
export function digestConfig(cfg: AresConfig): string {
  return keccak256Hex(canonicalConfig(cfg));
}

/**
 * The configuration as digested: `cfg` itself, less an optional field that
 * names its default, with the effective budgets included. Keep the prototype
 * so the serializer refuses a non-plain configuration as it would the original.
 */
function canonicalConfig(cfg: AresConfig): unknown {
  if (cfg === null || typeof cfg !== "object") {
    return cfg;
  }
  const leaves: string[] = [];
  if (
    Object.hasOwn(cfg, "proofFormat") &&
    namesDefault(cfg.proofFormat, DEFAULT_PROOF_FORMAT)
  ) {
    leaves.push("proofFormat");
  }
  if (
    Object.hasOwn(cfg, "migrationGranularity") &&
    namesDefault(cfg.migrationGranularity, DEFAULT_MIGRATION_GRANULARITY)
  ) {
    leaves.push("migrationGranularity");
  }
  const resolvedBatchSize = cfg.batchSize ?? cfg.stageBatchSize;
  if (Object.hasOwn(cfg, "stageBatchSize")) {
    leaves.push("stageBatchSize");
  }
  if (
    Object.hasOwn(cfg, "batchSize") &&
    (cfg.batchSize === undefined || cfg.batchSize === DEFAULT_BATCH_SIZE)
  ) {
    leaves.push("batchSize");
  }
  if (
    Object.hasOwn(cfg, "viewCheck") &&
    namesDefault(cfg.viewCheck, DEFAULT_VIEW_CHECK)
  ) {
    leaves.push("viewCheck");
  }
  if (Object.hasOwn(cfg, "timeouts") && cfg.timeouts === undefined) {
    leaves.push("timeouts");
  }
  const canonical: Record<string, unknown> = {
    ...cfg,
    ...(resolvedBatchSize !== undefined &&
    resolvedBatchSize !== DEFAULT_BATCH_SIZE
      ? { batchSize: resolvedBatchSize }
      : {}),
    budgets: runBudgetsOf(cfg),
    ...(cfg.timeouts === undefined ? {} : { timeouts: timeoutsOf(cfg) }),
  };
  Object.setPrototypeOf(canonical, Object.getPrototypeOf(cfg));
  for (const field of leaves) {
    delete canonical[field];
  }
  return canonical;
}

/** Whether an optional field is absent in effect: set to nothing, or to what an absent field stands for. */
function namesDefault(value: string | undefined, fallback: string): boolean {
  return value === undefined || value === fallback;
}

/** Validation failure of a migration configuration. */
export class AresConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresConfigError";
  }
}

/** Normalize once for both the signed digest and the timers it authorizes. */
export function runBudgetsOf(cfg: Pick<AresConfig, "budgets">): IRunBudgets {
  const named = cfg.budgets;
  if (named === undefined) {
    return DEFAULT_RUN_BUDGETS;
  }
  if (
    named === null ||
    typeof named !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(named))
  ) {
    throw new AresConfigError("budgets must be a plain object");
  }
  const budgets = { ...DEFAULT_RUN_BUDGETS, ...named };
  for (const [name, ms] of Object.entries(budgets)) {
    if (!Object.hasOwn(DEFAULT_RUN_BUDGETS, name)) {
      throw new AresConfigError(`unknown budget ${name}`);
    }
    // Node clamps delays outside its signed 32-bit range to ONE millisecond.
    if (!Number.isInteger(ms) || ms < 1 || ms > 0x7fffffff) {
      throw new AresConfigError(
        `budget ${name} must be an integer in [1, 2147483647] milliseconds`,
      );
    }
  }
  return Object.freeze(budgets);
}

/** Resolve and validate the 5 protocol timeout parameters (I6). */
export function timeoutsOf(
  cfg: Pick<AresConfig, "timeouts" | "budgets">,
): ITimeoutParameters {
  const budgets = runBudgetsOf(cfg);
  const derivedDeltaW = Math.max(
    1,
    Math.min(
      DEFAULT_TIMEOUT_PARAMETERS.deltaWMs,
      Math.floor(budgets.roundMs / 2),
      budgets.stagingMs < budgets.roundMs
        ? budgets.stagingMs
        : Math.floor(budgets.roundMs / 2),
    ),
  );
  const base: ITimeoutParameters = {
    deltaAMs: budgets.roundMs,
    deltaEMs: budgets.roundMs,
    deltaMMs: budgets.roundMs,
    deltaWMs: derivedDeltaW,
    deltaGHeight: DEFAULT_TIMEOUT_PARAMETERS.deltaGHeight,
  };
  const named = cfg.timeouts;
  if (named === undefined) {
    return Object.freeze(base);
  }
  if (
    named === null ||
    typeof named !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(named))
  ) {
    throw new AresConfigError("timeouts must be a plain object");
  }
  for (const name of Object.keys(named)) {
    if (!Object.hasOwn(DEFAULT_TIMEOUT_PARAMETERS, name)) {
      throw new AresConfigError(`unknown timeout ${name}`);
    }
  }
  const deltaAMs = named.deltaAMs ?? base.deltaAMs;
  const deltaEMs = named.deltaEMs ?? base.deltaEMs;
  const deltaMMs = named.deltaMMs ?? base.deltaMMs;
  for (const [key, ms] of [
    ["deltaAMs", deltaAMs],
    ["deltaEMs", deltaEMs],
    ["deltaMMs", deltaMMs],
  ] as const) {
    if (!Number.isInteger(ms) || ms < 1 || ms > 0x7fffffff) {
      throw new AresConfigError(
        `timeout ${key} must be an integer in [1, 2147483647] milliseconds`,
      );
    }
  }
  const minLocal = Math.min(deltaAMs, deltaEMs, deltaMMs);
  const deltaWMs =
    named.deltaWMs ??
    Math.min(DEFAULT_TIMEOUT_PARAMETERS.deltaWMs, Math.floor(minLocal / 2));
  if (!Number.isInteger(deltaWMs) || deltaWMs < 1 || deltaWMs > 0x7fffffff) {
    throw new AresConfigError(
      "timeout deltaWMs must be an integer in [1, 2147483647] milliseconds",
    );
  }
  if (deltaWMs >= minLocal) {
    throw new AresConfigError(
      `timeout deltaWMs (${deltaWMs}) must be strictly below local timeouts deltaAMs, deltaEMs, and deltaMMs (min ${minLocal})`,
    );
  }
  const deltaGHeight = named.deltaGHeight ?? base.deltaGHeight;
  if (!Number.isSafeInteger(deltaGHeight) || deltaGHeight < 1) {
    throw new AresConfigError(
      "timeout deltaGHeight must be a positive safe integer",
    );
  }
  return Object.freeze({
    deltaAMs,
    deltaEMs,
    deltaMMs,
    deltaWMs,
    deltaGHeight,
  });
}

/** Resolve and validate the viewCheck parameter. */
export function viewCheckOf(cfg: Pick<AresConfig, "viewCheck">): ViewCheckMode {
  const mode: unknown = cfg.viewCheck ?? DEFAULT_VIEW_CHECK;
  if (mode === "equal" || mode === "none") {
    return mode;
  }
  throw new AresConfigError(
    `viewCheck must be one of ${VIEW_CHECK_MODES.join(", ")} (got ${describeValue(mode)})`,
  );
}

/**
 * The proof format a view of a configuration is proven in: the one it
 * names, {@link DEFAULT_PROOF_FORMAT} when it names none. Throws the typed
 * {@link AresConfigError} for a format the package does not implement, and
 * for any other value: acceptance and extraction are defined for the
 * implemented formats only.
 */
export function proofFormatOf(cfg: AresConfig): ProofFormat {
  const format: unknown = cfg.proofFormat ?? DEFAULT_PROOF_FORMAT;
  if (format === "merkle" || format === "notarization") {
    return format;
  }
  if (format === "zk") {
    throw new AresConfigError(
      "proofFormat zk is not implemented: a view is proven by a Merkle proof or by a notarization",
    );
  }
  throw new AresConfigError(
    `proofFormat must be one of ${PROOF_FORMATS.join(", ")} (got ${describeValue(format)})`,
  );
}

/**
 * The migration granularity of a configuration: the level it names,
 * {@link DEFAULT_MIGRATION_GRANULARITY} when it names none. Throws the
 * typed {@link AresConfigError} for a level the package does not implement,
 * and for any other value: no history is replayed. The plan, the batches
 * and the delivered state are defined for the implemented levels only.
 */
export function migrationGranularityOf(
  subject: Pick<AresConfig, "migrationGranularity">,
): MigrationGranularity {
  const level: unknown =
    subject.migrationGranularity ?? DEFAULT_MIGRATION_GRANULARITY;
  if (level === "packed" || level === "digest" || level === "packed-digest") {
    return level;
  }
  if (level === "full") {
    throw new AresConfigError(
      "migrationGranularity full is not implemented: no history is replayed",
    );
  }
  throw new AresConfigError(
    `migrationGranularity must be one of ${MIGRATION_GRANULARITIES.join(", ")} (got ${describeValue(level)})`,
  );
}

/**
 * The migration granularity a validated configuration names, the level
 * full included: {@link DEFAULT_MIGRATION_GRANULARITY} when it names none.
 * Throws the typed {@link AresConfigError} for any other value, before any
 * protocol state exists. Full is one of the paper's levels: the run does
 * not refuse it here, it aborts when the plan is to be built and records
 * that abort as its evidence.
 */
export function configuredGranularityOf(
  subject: Pick<AresConfig, "migrationGranularity">,
): MigrationGranularity {
  const level: unknown =
    subject.migrationGranularity ?? DEFAULT_MIGRATION_GRANULARITY;
  if ((MIGRATION_GRANULARITIES as readonly unknown[]).includes(level)) {
    return level as MigrationGranularity;
  }
  throw new AresConfigError(
    `migrationGranularity must be one of ${MIGRATION_GRANULARITIES.join(", ")} (got ${describeValue(level)})`,
  );
}

/**
 * The number of entries a batch holds at most across all granularities:
 * the size the configuration names (`batchSize`, or legacy `stageBatchSize`),
 * {@link DEFAULT_BATCH_SIZE} when it names none. Throws {@link AresConfigError}
 * for a size that is not a power of two: an aligned batch is one node of the
 * Merkle tree of the plan.
 */
export function batchSizeOf(
  subject: Pick<AresConfig, "batchSize" | "stageBatchSize">,
): number {
  if (
    subject.batchSize !== undefined &&
    subject.stageBatchSize !== undefined &&
    subject.batchSize !== subject.stageBatchSize
  ) {
    throw new AresConfigError(
      `batchSize (${describeValue(subject.batchSize)}) and stageBatchSize (${describeValue(subject.stageBatchSize)}) disagree`,
    );
  }
  const size: unknown =
    subject.batchSize ?? subject.stageBatchSize ?? DEFAULT_BATCH_SIZE;
  if (
    typeof size === "number" &&
    Number.isInteger(size) &&
    size >= 1 &&
    (size & (size - 1)) === 0
  ) {
    return size;
  }
  throw new AresConfigError(
    `batchSize must be a power of two (got ${describeValue(size)})`,
  );
}

/** @deprecated Alias for {@link batchSizeOf}. */
export const stageBatchSizeOf = batchSizeOf;

/** A field's value for the message of its refusal: by type, so that what a hostile object holds never crashes the message. */
function describeValue(value: unknown): string {
  return typeof value === "string"
    ? `"${value}"`
    : `a value of type ${typeof value}`;
}

/** h+r is compared exactly, even when the observed EVM head is a bigint. */
export function confirmationHeightOf(cfg: AresConfig): bigint {
  if (!Number.isSafeInteger(cfg.cutoffHeight) || cfg.cutoffHeight < 0) {
    throw new AresConfigError(
      "cutoffHeight must be a non-negative safe integer",
    );
  }
  if (
    !Number.isSafeInteger(cfg.confirmationBufferDepth) ||
    cfg.confirmationBufferDepth < 0
  ) {
    throw new AresConfigError(
      "confirmationBufferDepth must be a non-negative safe integer",
    );
  }
  return BigInt(cfg.cutoffHeight) + BigInt(cfg.confirmationBufferDepth);
}

/** The key written by the plan, including the identity mapping for omitted entries. */
export function targetKeyOf(cfg: AresConfig, sourceKey: string): string {
  return Object.hasOwn(cfg.identityMap, sourceKey)
    ? cfg.identityMap[sourceKey] ?? sourceKey
    : sourceKey;
}

export function validateIdentityMap(cfg: AresConfig): void {
  const map = cfg.identityMap;
  if (
    !map ||
    ![null, Object.prototype].includes(Object.getPrototypeOf(map)) ||
    Object.getOwnPropertyNames(map).length !== Object.keys(map).length
  ) {
    throw new AresConfigError(
      "identityMap must be a plain map of enumerable keys",
    );
  }
  const targets = Object.values(cfg.identityMap);
  if (targets.some((key) => typeof key !== "string" || key.length === 0)) {
    throw new AresConfigError("identityMap targets must be non-empty strings");
  }
  if (
    new Set(targets).size !== targets.length ||
    new Set(cfg.scope.map((key) => targetKeyOf(cfg, key))).size !==
      cfg.scope.length
  ) {
    throw new AresConfigError(
      "identityMap must be injective, including unmapped scope keys",
    );
  }
}

/** The endorsement, not a local override, fixes the notary. A legacy key
 * argument is only a consistency check for callers upgrading to this cfg. */
export function endorsedNotaryKey(
  cfg: AresConfig,
  expectedKey?: Uint8Array,
): Uint8Array | undefined {
  if (cfg.proofFormat !== "notarization") {
    if (cfg.notary !== undefined) {
      throw new AresConfigError(
        "notary is only valid for proofFormat notarization",
      );
    }
    return undefined;
  }
  const notary = cfg.notary;
  if (
    !Object.prototype.propertyIsEnumerable.call(cfg, "notary") ||
    !notary ||
    !Object.prototype.propertyIsEnumerable.call(notary, "memberId") ||
    !Object.prototype.propertyIsEnumerable.call(notary, "publicKey") ||
    !cfg.committee.includes(notary.memberId)
  ) {
    throw new AresConfigError(
      "notarization requires a designated consortium member in cfg.notary",
    );
  }
  if (
    typeof notary.publicKey !== "string" ||
    !/^(?:0[23][0-9a-f]{64}|04[0-9a-f]{128})$/.test(notary.publicKey)
  ) {
    throw new AresConfigError(
      "cfg.notary.publicKey must be a lower-case hex secp256k1 public key",
    );
  }
  const key = Buffer.from(notary.publicKey, "hex");
  if (!secp256k1.publicKeyVerify(key)) {
    throw new AresConfigError("cfg.notary.publicKey is not a secp256k1 point");
  }
  if (
    expectedKey !== undefined &&
    (!(expectedKey instanceof Uint8Array) ||
      ![33, 65].includes(expectedKey.length) ||
      !secp256k1.publicKeyVerify(expectedKey) ||
      !Buffer.from(secp256k1.publicKeyConvert(key)).equals(
        secp256k1.publicKeyConvert(expectedKey),
      ))
  ) {
    throw new AresConfigError(
      "notary public key differs from the endorsed configuration",
    );
  }
  return key;
}

/** Validates the structural and quorum pre-conditions of a configuration. */
export function validateAresConfig(cfg: AresConfig): void {
  if (cfg.migrationId.length === 0) {
    throw new AresConfigError("migrationId must be non-empty");
  }
  if (cfg.committee.length === 0) {
    throw new AresConfigError("committee must be non-empty");
  }
  if (new Set(cfg.committee).size !== cfg.committee.length) {
    throw new AresConfigError("committee members must be distinct");
  }
  if (!Array.isArray(cfg.scope) || cfg.scope.length === 0) {
    throw new AresConfigError("scope must be non-empty");
  }
  if (new Set(cfg.scope).size !== cfg.scope.length) {
    throw new AresConfigError("scope keys must be distinct");
  }
  validateApplicationScope(cfg);
  runBudgetsOf(cfg);
  confirmationHeightOf(cfg);
  const n = cfg.committee.length;
  const quorum = endorsementQuorumOf(n);
  if (cfg.endorsementQuorumSize !== quorum) {
    throw new AresConfigError(
      `endorsementQuorumSize must equal ${quorum} for a committee of ${n}`,
    );
  }

  validateIdentityMap(cfg);
  if (cfg.escrowCodeDigest.length === 0) {
    throw new AresConfigError("escrowCodeDigest must be non-empty");
  }
  // A proof format the package does not implement, a size of block that is
  // not a power of two, and any other value, is refused here, typed, before
  // any protocol state exists: the resolvers are where the refusal is
  // written. The granularity must name a level of the paper; full is one,
  // and is refused when the plan is built, as the abort the run records.
  proofFormatOf(cfg);
  endorsedNotaryKey(cfg);
  configuredGranularityOf(cfg);
  batchSizeOf(cfg);
  timeoutsOf(cfg);
  viewCheckOf(cfg);
}

/** Check the domain declaration independently of Agreement's quorum checks. */
export function validateApplicationScope(cfg: AresConfig): void {
  const problem = applicationScopeProblem(cfg);
  if (problem !== null) {
    throw new AresConfigError(problem);
  }
}
