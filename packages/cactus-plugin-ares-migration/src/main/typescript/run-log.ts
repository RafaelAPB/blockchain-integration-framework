/*
 * The run's log, the single place a run's shared artifacts are published.
 *
 * It holds the agreement record, and then exactly one signed view header
 * per member of that record. The record carries the signature of the leader,
 * the first of the committee: the log refuses any other, as it refuses a
 * view its reader's key does not sign. Every member reads the same headers,
 * so all correct members merge the same views; a view that reached a member
 * by message without being published here is not in the log, and never
 * enters a merge.
 *
 * A member publishes its view after extracting. The log keeps the FIRST
 * header a member publishes: publishing the same header again changes
 * nothing, and a second, different header of the same member is kept aside
 * as evidence against it (member equivocation) without replacing the first.
 * A view whose header the member's own key does not sign is refused: it is
 * no publication of that member, so nobody can publish in its name. A view
 * of a member outside the agreement record is refused too: the members of
 * a run are the members that agreed to its configuration, and a member
 * that did not agrees to no view of it.
 *
 * The log is in memory and holds no timing: the run reads it synchronously
 * between its asynchronous ledger calls.
 */

import { keccak256Hex } from "./canonical";
import { AresConfig } from "./ares-cfg";
import {
  Endorsement,
  PublicKeyring,
  evaluateEndorsements,
  verifyDigestHex,
} from "./crypto";
import {
  SignedView,
  ViewRejectionReason,
  authenticateSignedView,
  canonicalViewOrder,
  viewHeaderDigest,
} from "./ledger-reader";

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

/** What a publication to the log amounts to. */
export type ViewPublication =
  /** The member's first header: the log now holds it. */
  | { readonly outcome: "first"; readonly view: SignedView }
  /** The member's header again: nothing changed. */
  | { readonly outcome: "repeated"; readonly view: SignedView }
  /**
   * A second, different header of a member: kept as evidence, while the
   * first header stands.
   */
  | {
      readonly outcome: "equivocation";
      readonly view: SignedView;
      readonly first: SignedView;
    }
  /**
   * Not signed by the member it names, or published by a member outside
   * the agreement record: the log refuses it.
   */
  | {
      readonly outcome: "refused";
      readonly view: SignedView;
      readonly reason: ViewRejectionReason;
      readonly detail: string;
    };

export class RunLog {
  private agreementRecord: AgreementRecord | null = null;
  private readonly firstByMember = new Map<string, SignedView>();
  private readonly secondHeaders: SignedView[] = [];

  constructor(private readonly keyring: PublicKeyring) {}

  /**
   * Records what Agreement produced. Once: the committee is agreed before
   * anything else is published. The record must carry the signature of the
   * leader, the first of the committee: the log refuses any other.
   */
  public publishAgreement(record: AgreementRecord): void {
    if (this.agreementRecord !== null) {
      throw new Error("RunLog: the agreement record is published once");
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
    this.agreementRecord = record;
  }

  /** What Agreement produced, once it is published. */
  public get agreement(): AgreementRecord | null {
    return this.agreementRecord;
  }

  /**
   * The members of the agreement record: those whose endorsement of its
   * configuration verifies. Their views are the only ones the log takes.
   */
  public agreedMembers(): readonly string[] {
    if (this.agreementRecord === null) {
      return [];
    }
    const { config, cfgDigest, endorsements } = this.agreementRecord;
    return evaluateEndorsements(
      cfgDigest,
      cfgDigest,
      endorsements,
      this.keyring,
      config.endorsementQuorumSize,
    ).valid.map((endorsement) => endorsement.memberId);
  }

  /** Publishes a signed view in the name of the member its header names. */
  public publishView(view: SignedView): ViewPublication {
    const authentication = authenticateSignedView(view, this.keyring);
    if (!authentication.accepted) {
      return {
        outcome: "refused",
        view,
        reason: authentication.reason,
        detail: authentication.detail,
      };
    }
    if (!this.agreedMembers().includes(view.header.readerId)) {
      // Kept by the run as evidence; the log does not hold it, and no merge
      // ever sees it.
      return {
        outcome: "refused",
        view,
        reason: "reader-outside-agreement",
        detail: `member ${view.header.readerId} is not in the agreement record of the run; it agreed to no configuration, and its view enters no merge`,
      };
    }
    const first = this.firstByMember.get(view.header.readerId);
    if (first === undefined) {
      this.firstByMember.set(view.header.readerId, view);
      return { outcome: "first", view };
    }
    if (viewHeaderDigest(first.header) === viewHeaderDigest(view.header)) {
      return { outcome: "repeated", view };
    }
    this.secondHeaders.push(view);
    return { outcome: "equivocation", view, first };
  }

  /** The views of the log: the first view each member published, in canonical order. */
  public views(): readonly SignedView[] {
    return canonicalViewOrder([...this.firstByMember.values()]);
  }

  /** Second, different headers members published, in publication order: evidence of member equivocation. */
  public equivocations(): readonly SignedView[] {
    return [...this.secondHeaders];
  }

  /** The members given that published no view header. */
  public absentMembers(committee: readonly string[]): readonly string[] {
    return committee.filter((memberId) => !this.firstByMember.has(memberId));
  }
}
