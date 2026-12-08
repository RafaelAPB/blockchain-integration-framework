/*
 * The migration configuration `cfg` (Algorithm 1 / Definition: migration
 * instance) and its digest binding.
 *
 * Invariant 1 (configuration binding): any two correct members that reach
 * state Endorsed hold the same configuration. The protocol enforces this by
 * requiring every endorsement, conflict decision, and consolidated-view
 * commitment to be signed over (or to embed) digest(cfg).
 */

import { keccak256Hex } from "./canonical";

/** Adversary model of the migration committee (paper Section: adversary). */
export type AdversaryModel = "crash" | "byzantine";

/**
 * The proof formats of a view: how a view proves each of its entries.
 *
 *  - "merkle": an inclusion proof of the entry against the state root the
 *    source committed at the cut-off height (Invariant 2);
 *  - "zk": a zero-knowledge proof of the view - not implemented;
 *  - "notarization": the signature of the member that holds the migrator
 *    role over the entry, the height and the state root of the view's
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

/** The number of entries a block holds at most when the writers stage by blocks. */
export const DEFAULT_STAGE_BATCH_SIZE = 16;

/**
 * The migration configuration: the object endorsed by Agreement and bound
 * into every subsequent signed artifact of the run.
 */
export interface AresConfig {
  /** Unique identifier of this migration instance. */
  readonly migrationId: string;
  readonly sourceLedgerId: string;
  readonly targetLedgerId: string;
  /** The migration consortium M = {M_1, ..., M_n} (member identifiers). */
  readonly committee: readonly string[];
  /** The scope K: state keys (of the source) to migrate. */
  readonly scope: readonly string[];
  /** Cut-off height h* of the source. */
  readonly cutoffHeight: number;
  /** Confirmation buffer depth d past h* before extraction (Prop: finality). */
  readonly confirmationBufferDepth: number;
  /** Endorsement quorum size Q_e. */
  readonly endorsementQuorumSize: number;
  readonly adversaryModel: AdversaryModel;
  /** Maximum number of faulty members f_m tolerated by the model. */
  readonly maxFaults: number;
  /** Identity map id: source user -> target user (injective). */
  readonly identityMap: Readonly<Record<string, string>>;
  /** Digest of the migration-escrow contract code fixed before Agreement. */
  readonly escrowCodeDigest: string;
  /** How a view proves its entries; a configuration that names none is proven by Merkle proofs. */
  readonly proofFormat?: ProofFormat;
  /** What the target holds for each migrated entry; a configuration that names none holds the latest value of each key. */
  readonly migrationGranularity?: MigrationGranularity;
  /** The number of entries a block holds at most at digest and packed digest; a power of two, 16 when the configuration names none. */
  readonly stageBatchSize?: number;
}

/**
 * digest(cfg): the value every member signs in Agreement (P_i = Sig_i(digest(cfg)))
 * and that binds all later artifacts to this exact configuration.
 *
 * The digest is over the configuration as digested ({@link canonicalConfig}):
 * a `proofFormat`, a `migrationGranularity` or a `stageBatchSize` that
 * names its default counts as an absent field, so that a configuration
 * that omits the field and one that names the default are one
 * configuration.
 */
export function digestConfig(cfg: AresConfig): string {
  return keccak256Hex(canonicalConfig(cfg));
}

/**
 * The configuration as digested: `cfg` itself, less an optional field that
 * names its default (what an absent field stands for). A configuration
 * that names none, or names another value, is handed on as it is. A field
 * is left out of a copy that keeps the prototype of the configuration, so
 * that the serializer refuses a non-plain one as it would the original.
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
  if (
    Object.hasOwn(cfg, "stageBatchSize") &&
    cfg.stageBatchSize === DEFAULT_STAGE_BATCH_SIZE
  ) {
    leaves.push("stageBatchSize");
  }
  if (leaves.length === 0) {
    return cfg;
  }
  const canonical: Record<string, unknown> = Object.assign(
    Object.create(Object.getPrototypeOf(cfg)),
    cfg,
  );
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
 * The number of entries a block holds at most when the writers stage by
 * blocks: the size the configuration names,
 * {@link DEFAULT_STAGE_BATCH_SIZE} when it names none. Throws the typed
 * {@link AresConfigError} for a size that is not a power of two: a block
 * is one node of the tree of the plan.
 */
export function stageBatchSizeOf(
  subject: Pick<AresConfig, "stageBatchSize">,
): number {
  const size: unknown = subject.stageBatchSize ?? DEFAULT_STAGE_BATCH_SIZE;
  if (
    typeof size === "number" &&
    Number.isInteger(size) &&
    size >= 1 &&
    (size & (size - 1)) === 0
  ) {
    return size;
  }
  throw new AresConfigError(
    `stageBatchSize must be a power of two (got ${describeValue(size)})`,
  );
}

/** A field's value for the message of its refusal: by type, so that what a hostile object holds never crashes the message. */
function describeValue(value: unknown): string {
  return typeof value === "string"
    ? `"${value}"`
    : `a value of type ${typeof value}`;
}

/**
 * Validates the structural and quorum pre-conditions of a configuration.
 * Byzantine mode requires |M| >= 3 f_m + 1 and Q_e >= 2 f_m + 1; crash-only
 * mode requires |M| >= 2 f_m + 1 and Q_e >= f_m + 1 (paper Section: correctness).
 */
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
  if (cfg.scope.length === 0) {
    throw new AresConfigError("scope must be non-empty");
  }
  if (new Set(cfg.scope).size !== cfg.scope.length) {
    throw new AresConfigError("scope keys must be distinct");
  }
  if (!Number.isInteger(cfg.cutoffHeight) || cfg.cutoffHeight < 0) {
    throw new AresConfigError("cutoffHeight must be a non-negative integer");
  }
  if (
    !Number.isInteger(cfg.confirmationBufferDepth) ||
    cfg.confirmationBufferDepth < 0
  ) {
    throw new AresConfigError(
      "confirmationBufferDepth must be a non-negative integer",
    );
  }
  const n = cfg.committee.length;
  if (
    !Number.isInteger(cfg.endorsementQuorumSize) ||
    cfg.endorsementQuorumSize < 1 ||
    cfg.endorsementQuorumSize > n
  ) {
    throw new AresConfigError(
      `endorsementQuorumSize must be an integer in [1, ${n}]`,
    );
  }
  if (!Number.isInteger(cfg.maxFaults) || cfg.maxFaults < 0) {
    throw new AresConfigError("maxFaults must be a non-negative integer");
  }
  if (cfg.adversaryModel === "byzantine") {
    if (n < 3 * cfg.maxFaults + 1) {
      throw new AresConfigError(
        `byzantine model requires |committee| >= 3*maxFaults + 1 (got ${n} < ${3 * cfg.maxFaults + 1})`,
      );
    }
    if (cfg.endorsementQuorumSize < 2 * cfg.maxFaults + 1) {
      throw new AresConfigError(
        `byzantine model requires Q_e >= 2*maxFaults + 1`,
      );
    }
  } else {
    if (n < 2 * cfg.maxFaults + 1) {
      throw new AresConfigError(
        `crash model requires |committee| >= 2*maxFaults + 1 (got ${n} < ${2 * cfg.maxFaults + 1})`,
      );
    }
    if (cfg.endorsementQuorumSize < cfg.maxFaults + 1) {
      throw new AresConfigError(`crash model requires Q_e >= maxFaults + 1`);
    }
  }
  const targets = Object.values(cfg.identityMap);
  if (new Set(targets).size !== targets.length) {
    throw new AresConfigError("identityMap must be injective");
  }
  if (cfg.escrowCodeDigest.length === 0) {
    throw new AresConfigError("escrowCodeDigest must be non-empty");
  }
  // A proof format the package does not implement, a size of block that is
  // not a power of two, and any other value, is refused here, typed, before
  // any protocol state exists: the resolvers are where the refusal is
  // written. The granularity must name a level of the paper; full is one,
  // and is refused when the plan is built, as the abort the run records.
  proofFormatOf(cfg);
  configuredGranularityOf(cfg);
  stageBatchSizeOf(cfg);
}
