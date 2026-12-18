import secp256k1 from "secp256k1";
import type {
  AresConfig,
  IMigrationInvitation,
  ITargetKeyBinding,
} from "../protocol/ares-cfg";
import { keccak256Hex } from "../cryptography/canonical";
import {
  DEFAULT_MIGRATION_GRANULARITY,
  endorsementQuorumOf,
  timeoutsOf,
} from "../protocol/ares-cfg";
import {
  MemberKeyPair,
  PublicKeyring,
  signDigestHex,
  verifyDigestHex,
} from "../cryptography/crypto";
import { addressFromPublicKey } from "../ledgers/evm/legacy-transaction";
import type { IMigratorInspection } from "../migration/target-ledger";

/** The canonical controller identifier of a compressed or uncompressed key. */
export function controllerAddress(key: Uint8Array): string {
  return addressFromPublicKey(secp256k1.publicKeyConvert(key, false));
}

/** True when `targetKey` is a non-zero 20-byte EVM address or a Fabric MSP X.509 client identity (`ctx.clientIdentity.getID()`). */
export function isValidTargetControllerId(targetKey: string): boolean {
  if (/^0x[0-9a-f]{40}$/.test(targetKey) && !/^0x0+$/.test(targetKey)) {
    return true;
  }
  return /^x509::.+::.+$/.test(targetKey);
}

function bindingDigest(
  instance: IMigrationInvitation,
  memberId: string,
  targetKey: string,
): string {
  return keccak256Hex({
    domain: "ares/target-key-binding/v1",
    instanceDigest: instance.instanceDigest,
    migrationId: instance.migrationId,
    sourceLedgerId: instance.sourceLedgerId,
    targetLedgerId: instance.targetLedgerId,
    ...(instance.migratorAddress === undefined
      ? {}
      : { migratorAddress: instance.migratorAddress }),
    ...(instance.endorsementQuorumSize === undefined
      ? {}
      : { endorsementQuorumSize: instance.endorsementQuorumSize }),
    ...(instance.deltaAMs === undefined ? {} : { deltaAMs: instance.deltaAMs }),
    memberId,
    targetKey,
  });
}

export function bindTargetKey(
  instance: IMigrationInvitation,
  source: MemberKeyPair,
  targetKey: string,
): ITargetKeyBinding {
  const memberId = source.memberId;
  const signature = signDigestHex(
    bindingDigest(instance, memberId, targetKey),
    source.privateKey,
  );
  return {
    memberId,
    targetKey,
    signature: Buffer.from(signature).toString("hex"),
  };
}

type InstanceConfig = Pick<
  AresConfig,
  | "migrationId"
  | "sourceLedgerId"
  | "targetLedgerId"
  | "application"
  | "scope"
  | "cutoffHeight"
  | "confirmationBufferDepth"
  | "identityMap"
  | "migrationGranularity"
  | "referencePolicy"
  | "committee"
  | "endorsementQuorumSize"
>;

/** The invitation precedes the binding table and deployment. This projection
 * deliberately cannot include either a binding signature or digest(cfg). */
export function migrationInstanceDigest(cfg: InstanceConfig): string {
  return keccak256Hex({
    domain: "ares/migration-instance/v1",
    migrationId: cfg.migrationId,
    sourceLedgerId: cfg.sourceLedgerId,
    targetLedgerId: cfg.targetLedgerId,
    application: cfg.application ?? null,
    scope: cfg.scope,
    cutoffHeight: cfg.cutoffHeight,
    confirmationBufferDepth: cfg.confirmationBufferDepth,
    identityMap: cfg.identityMap,
    migrationGranularity:
      cfg.migrationGranularity ?? DEFAULT_MIGRATION_GRANULARITY,
    referencePolicy: cfg.referencePolicy ?? {},
    committee: cfg.committee,
    endorsementQuorumSize: cfg.endorsementQuorumSize,
  });
}

export function migrationInvitation(
  cfg: InstanceConfig & {
    readonly migratorAddress: string;
    readonly deltaAMs?: number;
  },
): IMigrationInvitation & { readonly migratorAddress: string };
export function migrationInvitation(
  cfg: InstanceConfig & {
    readonly migratorAddress?: string;
    readonly deltaAMs?: number;
  },
): IMigrationInvitation;
export function migrationInvitation(
  cfg: InstanceConfig & {
    readonly migratorAddress?: string;
    readonly deltaAMs?: number;
  },
): IMigrationInvitation {
  const {
    migrationId,
    sourceLedgerId,
    targetLedgerId,
    migratorAddress,
    deltaAMs,
  } = cfg;
  return {
    migrationId,
    sourceLedgerId,
    targetLedgerId,
    ...(migratorAddress === undefined ? {} : { migratorAddress }),
    ...(deltaAMs === undefined
      ? {}
      : {
          endorsementQuorumSize: cfg.endorsementQuorumSize,
          deltaAMs,
        }),
    instanceDigest: migrationInstanceDigest(cfg),
  };
}

type BindingConfig = InstanceConfig &
  Pick<
    AresConfig,
    "migratorAddress" | "targetKeyBindings" | "timeouts" | "budgets"
  >;
type ControllerReadback = Pick<
  IMigratorInspection,
  "migratorAddress" | "approverKeys" | "threshold" | "globalTimeoutHeight"
>;

/** B1 checks the *authorized* controllers, not the members that happened to vote.
 * The invitation, source keyring and target readback must be independently trusted.
 * A rejection alone attributes no fault to the purported signer.
 */
export function evaluateB1Bindings(
  config: BindingConfig,
  expectedInstance: IMigrationInvitation,
  sourceKeyring: PublicKeyring,
  inspection: ControllerReadback,
  configSignerIds: readonly string[] = [],
): {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly unboundSigners?: readonly string[];
} {
  const reject = (reason: string) => ({ ok: false, reasons: [reason] });
  try {
    for (const field of [
      "migrationId",
      "sourceLedgerId",
      "targetLedgerId",
    ] as const) {
      if (
        typeof expectedInstance[field] !== "string" ||
        !expectedInstance[field].length ||
        config[field] !== expectedInstance[field]
      ) {
        return reject("unexpected-instance");
      }
    }
    if (
      typeof config.migratorAddress !== "string" ||
      !config.migratorAddress.length
    ) {
      return reject("unexpected-instance");
    }
    if (
      expectedInstance.migratorAddress !== undefined &&
      (!expectedInstance.migratorAddress.length ||
        config.migratorAddress !== expectedInstance.migratorAddress)
    ) {
      return reject("unexpected-instance");
    }
    if (
      expectedInstance.endorsementQuorumSize !== undefined &&
      config.endorsementQuorumSize !== expectedInstance.endorsementQuorumSize
    ) {
      return reject("unexpected-instance");
    }
    if (
      expectedInstance.deltaAMs !== undefined &&
      timeoutsOf(config).deltaAMs !== expectedInstance.deltaAMs
    ) {
      return reject("unexpected-instance");
    }
    if (expectedInstance.instanceDigest !== migrationInstanceDigest(config))
      return reject("unexpected-instance-digest");
    if (
      inspection.migratorAddress !== config.migratorAddress ||
      (expectedInstance.migratorAddress !== undefined &&
        inspection.migratorAddress !== expectedInstance.migratorAddress)
    )
      return reject("unexpected-migrator");
    if (
      inspection.globalTimeoutHeight !== undefined &&
      config.timeouts?.deltaGHeight !== undefined &&
      inspection.globalTimeoutHeight !== timeoutsOf(config).deltaGHeight
    ) {
      return reject("wrong-global-timeout");
    }
    const members = new Set(config.committee);
    if (
      !Array.isArray(config.committee) ||
      members.size !== config.committee.length ||
      !members.size
    )
      return reject("invalid-committee");
    if (
      inspection.threshold !== endorsementQuorumOf(members.size) ||
      inspection.threshold !== config.endorsementQuorumSize
    )
      return reject("wrong-threshold");
    const bindings = config.targetKeyBindings;
    if (
      !Array.isArray(bindings) ||
      bindings.length < inspection.threshold ||
      bindings.length > members.size
    )
      return reject("incomplete-bindings");
    const knownSources = config.committee.filter((id) =>
      Object.hasOwn(sourceKeyring, id),
    );
    const sources = new Set(
      knownSources.map((id) => controllerAddress(sourceKeyring[id])),
    );
    if (sources.size !== knownSources.length)
      return reject("duplicate-source-key");
    const controllers = new Set<string>();
    const participants = new Set<string>();
    for (const { memberId, targetKey, signature } of bindings) {
      if (
        !members.delete(memberId) ||
        !Object.hasOwn(sourceKeyring, memberId) ||
        typeof targetKey !== "string" ||
        !isValidTargetControllerId(targetKey) ||
        controllers.has(targetKey) ||
        sources.has(targetKey)
      )
        return reject("invalid-target-key-binding");
      if (
        typeof signature !== "string" ||
        !/^[0-9a-f]{128}$/.test(signature) ||
        !verifyDigestHex(
          bindingDigest(expectedInstance, memberId, targetKey),
          Buffer.from(signature, "hex"),
          sourceKeyring[memberId],
        )
      )
        return reject("invalid-binding-signature");
      controllers.add(targetKey);
      participants.add(memberId);
    }
    if (
      !Array.isArray(inspection.approverKeys) ||
      inspection.approverKeys.length !== controllers.size
    )
      return reject("wrong-controllers");
    for (const key of inspection.approverKeys) {
      if (!controllers.delete(key)) return reject("wrong-controllers");
    }
    const unboundSigners = [
      ...new Set(configSignerIds.filter((id) => !participants.has(id))),
    ];
    if (unboundSigners.length)
      return { ...reject("config-signer-without-binding"), unboundSigners };
    return { ok: true, reasons: [] };
  } catch {
    return reject("malformed-binding-evidence");
  }
}
