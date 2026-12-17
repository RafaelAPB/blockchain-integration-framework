/*
 * The run's public log holds the agreement, authenticated headers, closure
 * and signed protocol records. The closure selects the first header of
 * each publisher in the agreement membership at that point. Conflicting
 * and late headers remain evidence, never additional inputs to the merge.
 *
 * The port assumes one authenticated total order. RunLog implements that
 * assumption only in one process, in memory: no persistence or consensus.
 * The order is the array index in records(); the log never stores openings.
 */

import { keccak256Hex } from "../cryptography/canonical";
import { AresConfig, digestConfig } from "../protocol/ares-cfg";
import { copyArtifact } from "./artifact-copy";
import {
  Endorsement,
  PublicKeyring,
  evaluateEndorsements,
  verifyDigestHex,
} from "../cryptography/crypto";
import {
  ViewHeader,
  ViewRejectionReason,
  authenticateSignedView,
  viewHeaderDigest,
} from "../views/ledger-reader";
import { SignedProtocolRecord, protocolRecordDigest } from "./protocol-record";

/**
 * What Agreement produced: the configuration, the endorsements that bind the
 * committee to it, and the signature of the leader on both.
 */
export interface AgreementRecord {
  readonly config: AresConfig;
  readonly cfgDigest: string;
  readonly endorsements: readonly Endorsement[];
  /** The member that signed the record: the first of the committee. */
  readonly leaderId: string;
  /** The leader's signature, over {@link agreementRecordDigest}. */
  readonly signature: Uint8Array;
}

/**
 * What the agreement record commits to, and what the signature of its
 * leader verifies against: digest(cfg), with the endorsements P on it. The
 * members of the committee are in the configuration.
 */
export function agreementRecordDigest(
  cfgDigest: string,
  endorsements: readonly Endorsement[],
): string {
  return keccak256Hex({
    domain: "ares/agreement-record",
    cfgDigest,
    endorsements: endorsements.map((endorsement) => ({
      memberId: endorsement.memberId,
      signature: `0x${Buffer.from(endorsement.signature).toString("hex")}`,
    })),
  });
}

export interface ISignedViewHeader {
  readonly header: ViewHeader;
  readonly signature: Uint8Array;
}

/** Project, don't spread: a SignedView is structurally a signed header. */
export function signedHeaderOf(view: ISignedViewHeader): ISignedViewHeader {
  const { readerId, height, stateRoot, viewRoot, cfgDigest, openingDigest } =
    view.header;
  return {
    header: {
      readerId,
      height,
      stateRoot,
      viewRoot,
      ...(openingDigest === undefined ? {} : { openingDigest }),
      ...(cfgDigest === undefined ? {} : { cfgDigest }),
    },
    signature: Uint8Array.from(view.signature),
  };
}

export interface IViewClosurePayload {
  readonly cfgDigest: string;
  readonly agreementDigest: string;
  readonly leaderId: string;
  /** Exactly the first authenticated headers, in publication order. */
  readonly headerDigests: readonly string[];
}

export interface IViewClosure extends IViewClosurePayload {
  readonly signature: Uint8Array;
}

export function viewClosureDigest(closure: IViewClosurePayload): string {
  const { cfgDigest, agreementDigest, leaderId, headerDigests } = closure;
  return keccak256Hex({
    domain: "ares/view-closure",
    cfgDigest,
    agreementDigest,
    leaderId,
    headerDigests,
  });
}

export type RunLogRecord =
  | { readonly kind: "agreement"; readonly record: AgreementRecord }
  | { readonly kind: "header"; readonly record: ISignedViewHeader }
  | { readonly kind: "closure"; readonly record: IViewClosure }
  | { readonly kind: "protocol"; readonly record: SignedProtocolRecord };

export type ViewPublication =
  | { readonly outcome: "first" | "late" | "repeated" }
  | { readonly outcome: "equivocation"; readonly first: ISignedViewHeader }
  | {
      readonly outcome: "refused";
      readonly reason: ViewRejectionReason;
      readonly detail: string;
    };

/** Two authenticated publications for the same protocol record slot. */
export class RunLogRecordConflictError extends Error {
  constructor(
    public readonly memberId: string,
    public readonly slot: string,
    public readonly firstDigest: string,
    public readonly conflictingDigest: string,
  ) {
    super(
      `RunLog: conflicting protocol record in ${slot}: kept ${firstDigest}, refused ${conflictingDigest}`,
    );
    this.name = "RunLogRecordConflictError";
  }
}

export interface IRunLog {
  /** Updates the expected config digest when Agreement dynamically populates bindings/migratorAddress before step 1.6. */
  bindExpectedConfig?(config: AresConfig): void;
  publishAgreement(record: AgreementRecord): void;
  readonly agreement: AgreementRecord | null;
  agreedMembers(): readonly string[];
  publishHeader(header: ISignedViewHeader): ViewPublication;
  firstHeaders(): readonly ISignedViewHeader[];
  closurePayload(): IViewClosurePayload;
  publishClosure(closure: IViewClosure): void;
  readonly closure: IViewClosure | null;
  /** While open, a repeated signed payload is idempotent; a conflict raises RunLogRecordConflictError. */
  publishRecord(record: SignedProtocolRecord): void;
  protocolRecords(): readonly SignedProtocolRecord[];
  records(): readonly RunLogRecord[];
}

export class RunLog implements IRunLog {
  private agreementRecord: AgreementRecord | null = null;
  private readonly firstByMember = new Map<string, ISignedViewHeader>();
  private readonly seenHeaders = new Set<string>();
  private readonly publications: RunLogRecord[] = [];
  private readonly recordDigests = new Map<string, string>();
  private viewClosure: IViewClosure | null = null;
  private committed = false;
  private readonly keyring: PublicKeyring;
  private expectedDigest?: string;
  private readonly invitees: readonly string[];
  private members: readonly string[] = [];

  /** Config binds even pre-agreement aborts to this run and its invitees. */
  constructor(keyring: PublicKeyring, config?: AresConfig) {
    this.keyring = copyArtifact(keyring);
    this.invitees = [...(config?.committee ?? [])];
    if (config !== undefined) {
      this.expectedDigest = digestConfig(config);
    }
  }

  public bindExpectedConfig(config: AresConfig): void {
    this.assertOpen();
    if (this.agreementRecord !== null || this.publications.length > 0) {
      throw new Error(
        "RunLog: cannot rebind expected config after publication",
      );
    }
    this.expectedDigest = digestConfig(config);
  }

  /**
   * Publish the agreement once. Only an abort of a configured invitee
   * can be recorded before this point.
   */
  public publishAgreement(record: AgreementRecord): void {
    this.assertOpen();
    if (this.agreementRecord !== null) {
      throw new Error("RunLog: the agreement record is published once");
    }
    if (
      record.cfgDigest !== digestConfig(record.config) ||
      (this.expectedDigest !== undefined &&
        record.cfgDigest !== this.expectedDigest)
    ) {
      throw new Error("RunLog: agreement configuration digest mismatch");
    }
    const leader = record.config.committee[0];
    const publicKey = this.keyring[record.leaderId];
    const signedByTheLeader =
      record.leaderId === leader &&
      publicKey !== undefined &&
      verifyDigestHex(
        agreementRecordDigest(record.cfgDigest, record.endorsements),
        record.signature,
        publicKey,
      );
    if (!signedByTheLeader) {
      throw new Error(
        `RunLog: the agreement record is not signed by the leader ${String(leader)}`,
      );
    }
    const membership = evaluateEndorsements(
      record.cfgDigest,
      record.cfgDigest,
      record.endorsements,
      this.keyring,
      record.config.endorsementQuorumSize,
      new Set(record.config.committee),
    );
    if (
      !membership.quorumMet ||
      !membership.valid.some((member) => member.memberId === leader)
    ) {
      throw new Error("RunLog: agreement lacks quorum or leader endorsement");
    }
    this.members = membership.valid.map(({ memberId }) => memberId);
    this.agreementRecord = copyArtifact(record);
    this.publications.push({ kind: "agreement", record: this.agreementRecord });
  }

  /** What Agreement produced, once it is published. */
  public get agreement(): AgreementRecord | null {
    return copyArtifact(this.agreementRecord);
  }

  /**
   * The members of the agreement record: those whose endorsement of its
   * configuration verifies. Their views are the only ones the log takes.
   */
  public agreedMembers(): readonly string[] {
    return [...this.members];
  }

  public publishHeader(value: ISignedViewHeader): ViewPublication {
    this.assertOpen();
    // Reuse signature/structure checks without reading or retaining entries.
    const authentication = authenticateSignedView(
      { header: value?.header, signature: value?.signature, entries: [] },
      this.keyring,
    );
    if (!authentication.accepted) {
      return {
        outcome: "refused",
        reason: authentication.reason,
        detail: authentication.detail,
      };
    }
    const header = signedHeaderOf(value);
    const digest = viewHeaderDigest(header.header);
    if (digest !== viewHeaderDigest(value.header)) {
      return {
        outcome: "refused",
        reason: "malformed-view",
        detail: "view header contains fields outside the signed header schema",
      };
    }
    if (!this.members.includes(header.header.readerId)) {
      return {
        outcome: "refused",
        reason: "reader-outside-agreement",
        detail: `member ${header.header.readerId} is not in the agreement record of the run`,
      };
    }
    if (header.header.cfgDigest !== this.agreementRecord?.cfgDigest) {
      return {
        outcome: "refused",
        reason: "wrong-config",
        detail: "view header does not bind the agreed configuration",
      };
    }
    if (this.seenHeaders.has(digest)) {
      return { outcome: "repeated" };
    }
    this.seenHeaders.add(digest);
    this.publications.push({ kind: "header", record: header });
    const first = this.firstByMember.get(header.header.readerId);
    if (first !== undefined) {
      return { outcome: "equivocation", first: copyArtifact(first) };
    }
    if (this.viewClosure !== null) {
      return { outcome: "late" };
    }
    this.firstByMember.set(header.header.readerId, header);
    return { outcome: "first" };
  }

  /** Frozen upon closure. Later publications remain visible in records(). */
  public firstHeaders(): readonly ISignedViewHeader[] {
    return [...this.firstByMember.values()].map(signedHeaderOf);
  }

  public closurePayload(): IViewClosurePayload {
    const agreement = this.agreementRecord;
    if (agreement === null) {
      throw new Error("RunLog: cannot close headers before agreement");
    }
    return {
      cfgDigest: agreement.cfgDigest,
      agreementDigest: agreementRecordDigest(
        agreement.cfgDigest,
        agreement.endorsements,
      ),
      leaderId: agreement.leaderId,
      headerDigests: [...this.firstByMember.values()].map(({ header }) =>
        viewHeaderDigest(header),
      ),
    };
  }

  public publishClosure(closure: IViewClosure): void {
    this.assertOpen();
    const expected = this.closurePayload();
    const digest = viewClosureDigest(expected);
    if (
      this.viewClosure !== null ||
      viewClosureDigest(closure) !== digest ||
      !verifyDigestHex(
        digest,
        closure.signature,
        this.keyring[expected.leaderId],
      )
    ) {
      throw new Error("RunLog: invalid or repeated leader closure");
    }
    this.viewClosure = {
      ...expected,
      signature: Uint8Array.from(closure.signature),
    };
    this.publications.push({ kind: "closure", record: this.viewClosure });
  }

  public get closure(): IViewClosure | null {
    return copyArtifact(this.viewClosure);
  }

  public publishRecord(record: SignedProtocolRecord): void {
    this.assertOpen();
    const agreement = this.agreementRecord;
    const leader = agreement?.leaderId;
    const cfgDigest = agreement?.cfgDigest ?? this.expectedDigest;
    if (
      record.cfgDigest !== cfgDigest ||
      (agreement === null && record.kind !== "abort") ||
      (record.kind !== "challenge" &&
        record.kind !== "abort" &&
        record.kind !== "c-star-vote" &&
        record.kind !== "d-star-vote" &&
        record.memberId !== leader) ||
      !(agreement === null ? this.invitees : this.members).includes(
        record.memberId,
      )
    ) {
      throw new Error("RunLog: unauthorized protocol record for this run");
    }
    const digest = protocolRecordDigest(record.cfgDigest, record);
    if (
      !verifyDigestHex(digest, record.signature, this.keyring[record.memberId])
    ) {
      throw new Error("RunLog: invalid protocol record signature");
    }
    const slot = JSON.stringify([
      record.kind,
      record.memberId,
      ...(record.kind === "checkpoint" ? [record.index] : []),
    ]);
    const prior = this.recordDigests.get(slot);
    if (prior === digest) {
      return;
    }
    if (prior !== undefined) {
      throw new RunLogRecordConflictError(record.memberId, slot, prior, digest);
    }
    this.recordDigests.set(slot, digest);
    this.publications.push({ kind: "protocol", record: copyArtifact(record) });
    this.committed = record.kind === "commit";
  }

  public protocolRecords(): readonly SignedProtocolRecord[] {
    return this.publications.flatMap((item) =>
      item.kind === "protocol" ? [copyArtifact(item.record)] : [],
    );
  }

  public records(): readonly RunLogRecord[] {
    return copyArtifact(this.publications);
  }

  private assertOpen(): void {
    if (this.committed) {
      throw new Error("RunLog: publication closed by commit");
    }
  }
}
