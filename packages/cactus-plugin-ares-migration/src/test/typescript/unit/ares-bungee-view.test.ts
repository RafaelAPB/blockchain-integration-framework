import {
  Proof,
  Snapshot,
  State,
  Transaction,
  TransactionProof,
  View,
} from "@hyperledger-cacti/cactus-plugin-bungee-hermes/view-model";
import {
  IBungeeHeightSnapshot,
  signBungeeSnapshot,
} from "../../../main/typescript/views/bungee-view";
import { generateMemberKeyPair } from "../../../main/typescript/cryptography/crypto";
import { acceptSignedView } from "../../../main/typescript/views/ledger-reader";
import { buildMerkleTree } from "../../../main/typescript/cryptography/merkle";
import { AresConfig } from "../../../main/typescript/protocol/ares-cfg";

describe("BUNGEE snapshot at the Ares cut-off", () => {
  const cfg: AresConfig = {
    migrationId: "snapshot-run",
    sourceLedgerId: "source",
    targetLedgerId: "target",
    committee: ["M1"],
    scope: ["k1"],
    cutoffHeight: 8,
    confirmationBufferDepth: 0,
    endorsementQuorumSize: 1,
    identityMap: {},
    escrowCodeDigest: "fixture",
  };
  const signer = generateMemberKeyPair("M1");
  const committed = buildMerkleTree([
    { key: "k1", value: "latest" },
    { key: "other", value: "not projected" },
  ]);
  const history = ["old-write", "last-write"].map(
    (id, i) =>
      new Transaction(
        id,
        String(100 + i),
        new TransactionProof(new Proof({ creator: "owner" }), id),
      ),
  );
  const state = new State("k1", ["old", "latest"], history);
  const original = new Snapshot("snapshot", signer.memberId, [
    new State("other", ["not projected"], []),
    state,
  ]);
  const snapshot = new View(
    "creator",
    "100",
    "101",
    original,
    "view",
  ).getSnapshot();
  const source: IBungeeHeightSnapshot = {
    snapshot,
    sourceLedgerId: cfg.sourceLedgerId,
    height: cfg.cutoffHeight,
    stateRoot: committed.root,
    openingFor: (key) => ({ proof: committed.proofs[key] }),
  };

  it("projects the latest in-scope BUNGEE value without pruning the source snapshot", () => {
    const view = signBungeeSnapshot(cfg, source, signer);
    expect(view.entries.map(({ key, value }) => [key, value])).toEqual([
      ["k1", "latest"],
    ]);
    expect(
      acceptSignedView(
        view,
        cfg,
        {
          ledgerId: cfg.sourceLedgerId,
          height: cfg.cutoffHeight,
          committedStateRoots: [committed.root],
        },
        { M1: signer.publicKey },
      ),
    ).toEqual({ accepted: true });
    expect(snapshot.getStateBins()).toHaveLength(2);
    expect(state.getValues()).toEqual(["old", "latest"]);
    expect(state.getTransactions().map((tx) => tx.getId())).toEqual([
      "old-write",
      "last-write",
    ]);
  });

  it("refuses a stale snapshot or an opening for another state before signing", () => {
    expect(() =>
      signBungeeSnapshot(cfg, { ...source, height: source.height + 1 }, signer),
    ).toThrow(/cut-off/);
    expect(() =>
      signBungeeSnapshot(
        cfg,
        {
          ...source,
          openingFor: () => ({ proof: committed.proofs.other }),
        },
        signer,
      ),
    ).toThrow(/cut-off proof/);
  });
});
