/*
 * Child-process worker for one Ares committee member (Part C multi-process
 * execution mode). Holds the member's private key in its own OS address space
 * and executes cryptographic signing, view verification, and plan derivation
 * over IPC messages.
 */

import {
  AresConfig,
  ConsolidatedView,
  IMigrationInvitation,
  PublicKeyring,
  SignedView,
  acceptSignedView,
  approvalDigest,
  bindTargetKey,
  buildPlanWithDigest,
  digestOfEscrowLabel,
  missingOwnViewKeys,
  roundStatementDigest,
  signDigestHex,
  signEndorsement,
} from "../../../../main/typescript/index";

interface WorkerInitMessage {
  readonly id: number;
  readonly type: "init";
  readonly memberId: string;
  readonly privateKeyHex: string;
  readonly publicKeyHex: string;
  readonly pubKeyringHex: Readonly<Record<string, string>>;
}

interface WorkerActionMessage {
  readonly id: number;
  readonly type:
    | "bind-target-key"
    | "endorse-cfg"
    | "verify-view"
    | "endorse-c-star"
    | "endorse-d-star"
    | "sign-approval"
    | "metrics"
    | "shutdown";
  readonly payload?: Record<string, unknown>;
}

type WorkerMessage = WorkerInitMessage | WorkerActionMessage;

let memberId = "";
let privateKey: Buffer = Buffer.alloc(0);
let publicKey: Uint8Array = new Uint8Array(0);
let pubKeyring: PublicKeyring = {};

function reviveSignedView(raw: SignedView): SignedView {
  return {
    ...raw,
    signature:
      raw.signature instanceof Uint8Array
        ? raw.signature
        : new Uint8Array(Buffer.from(String(raw.signature), "hex")),
    entries: raw.entries.map((entry) => ({
      ...entry,
      ...(entry.notarization === undefined
        ? {}
        : {
            notarization: {
              notaryId: entry.notarization.notaryId,
              signature:
                entry.notarization.signature instanceof Uint8Array
                  ? entry.notarization.signature
                  : new Uint8Array(
                      Buffer.from(String(entry.notarization.signature), "hex"),
                    ),
            },
          }),
    })),
  };
}

function peakRssBytes(): number {
  const raw = process.resourceUsage().maxRSS;
  return process.platform === "darwin" ? raw : raw * 1024;
}

process.on("message", (msg: WorkerMessage) => {
  try {
    if (msg.type === "init") {
      memberId = msg.memberId;
      privateKey = Buffer.from(msg.privateKeyHex, "hex");
      publicKey = new Uint8Array(Buffer.from(msg.publicKeyHex, "hex"));
      pubKeyring = Object.fromEntries(
        Object.entries(msg.pubKeyringHex).map(([k, hex]) => [
          k,
          new Uint8Array(Buffer.from(hex, "hex")),
        ]),
      );
      process.send?.({ id: msg.id, ok: true });
      return;
    }

    const payload = msg.payload ?? {};
    switch (msg.type) {
      case "bind-target-key": {
        const invitation = payload.invitation as IMigrationInvitation;
        const targetKey = String(payload.targetKey);
        const binding = bindTargetKey(
          invitation,
          { memberId, privateKey, publicKey },
          targetKey,
        );
        process.send?.({ id: msg.id, ok: true, result: binding });
        return;
      }
      case "endorse-cfg": {
        const cfgDigest = String(payload.cfgDigest);
        const signedDigest = String(payload.signedDigest ?? cfgDigest);
        const migrationId = String(payload.migrationId);
        const sig = signEndorsement(cfgDigest, signedDigest, privateKey);
        const stmtSig = signDigestHex(
          roundStatementDigest(migrationId, cfgDigest, memberId, {
            round: "cfg",
            digest: signedDigest,
          }),
          privateKey,
        );
        process.send?.({
          id: msg.id,
          ok: true,
          result: {
            signatureHex: Buffer.from(sig).toString("hex"),
            statementSigHex: Buffer.from(stmtSig).toString("hex"),
          },
        });
        return;
      }
      case "verify-view": {
        const view = reviveSignedView(payload.view as SignedView);
        const cfg = payload.cfg as AresConfig;
        const commitment = payload.commitment as {
          readonly ledgerId: string;
          readonly height: number;
          readonly committedStateRoots: readonly string[];
        };
        const ownViewRoot =
          typeof payload.ownViewRoot === "string"
            ? payload.ownViewRoot
            : undefined;
        const acceptance = acceptSignedView(
          view,
          cfg,
          commitment,
          pubKeyring,
          undefined,
          ownViewRoot,
        );
        process.send?.({ id: msg.id, ok: true, result: acceptance });
        return;
      }
      case "endorse-c-star": {
        const cfgDigest = String(payload.cfgDigest);
        const cStar = String(payload.cStar);
        const viewStar = payload.viewStar as ConsolidatedView;
        const ownView = payload.ownView
          ? reviveSignedView(payload.ownView as SignedView)
          : undefined;
        if (ownView !== undefined) {
          const missing = missingOwnViewKeys(viewStar, ownView);
          if (missing.length > 0) {
            process.send?.({
              id: msg.id,
              ok: true,
              result: { withheld: true, missing },
            });
            return;
          }
        }
        const sig = signEndorsement(cfgDigest, cStar, privateKey);
        process.send?.({
          id: msg.id,
          ok: true,
          result: {
            withheld: false,
            signatureHex: Buffer.from(sig).toString("hex"),
          },
        });
        return;
      }
      case "endorse-d-star": {
        const cfgDigest = String(payload.cfgDigest);
        const cfg = payload.cfg as AresConfig;
        const viewStar = payload.viewStar as ConsolidatedView;
        const plan = buildPlanWithDigest(viewStar, cfg);
        const computedDStar = digestOfEscrowLabel(plan.tree.root);
        const sig = signEndorsement(cfgDigest, computedDStar, privateKey);
        process.send?.({
          id: msg.id,
          ok: true,
          result: {
            dStar: computedDStar,
            leafCount: plan.tree.leafCount,
            signatureHex: Buffer.from(sig).toString("hex"),
          },
        });
        return;
      }
      case "sign-approval": {
        const cfgDigest = String(payload.cfgDigest);
        const cStar = String(payload.cStar);
        const dStar = String(payload.dStar);
        const sig = signDigestHex(
          approvalDigest(cfgDigest, cStar, dStar),
          privateKey,
        );
        process.send?.({
          id: msg.id,
          ok: true,
          result: { signatureHex: Buffer.from(sig).toString("hex") },
        });
        return;
      }
      case "metrics": {
        const cpu = process.cpuUsage();
        process.send?.({
          id: msg.id,
          ok: true,
          result: {
            cpuUserMs: Math.round(cpu.user / 100) / 10,
            cpuSystemMs: Math.round(cpu.system / 100) / 10,
            peakRssBytes: peakRssBytes(),
          },
        });
        return;
      }
      case "shutdown": {
        process.send?.({ id: msg.id, ok: true });
        setImmediate(() => process.exit(0));
        return;
      }
    }
  } catch (error) {
    process.send?.({
      id: msg.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
