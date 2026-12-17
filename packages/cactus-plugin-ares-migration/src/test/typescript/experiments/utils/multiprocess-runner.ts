/*
 * Multi-process committee coordinator (Part C): spawns one Node child process
 * per committee member (`member-worker.ts`), routes member signing/verification
 * rounds over IPC with configurable one-way wire delay (`messageDelayMs`), and
 * aggregates per-phase message/byte counts, round-trips, CPU usage, and peak
 * RSS across the member processes.
 */

import { ChildProcess, fork } from "node:child_process";
import path from "node:path";

import type {
  AresConfig,
  ConsolidatedView,
  MemberKeyPair,
  PublicKeyring,
  SignedView,
} from "../../../../main/typescript/index";

export type MultiprocessPhase = "agreement" | "initialization" | "migration";

export interface MultiprocessRunMetrics {
  readonly mode: "multiprocess";
  readonly memberProcesses: number;
  readonly messageDelayMs: number;
  readonly messagesSent: number;
  readonly bytesSent: number;
  readonly rounds: number;
  readonly perPhaseMessages: Readonly<Record<MultiprocessPhase, number>>;
  readonly perPhaseBytes: Readonly<Record<MultiprocessPhase, number>>;
  readonly memberCpuUserMs: number;
  readonly memberCpuSystemMs: number;
  readonly memberPeakRssBytes: number;
}

interface PendingReply {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function serializeSignedView(view: SignedView): Record<string, unknown> {
  return {
    header: view.header,
    signature: Buffer.from(view.signature).toString("hex"),
    entries: view.entries.map((entry) => ({
      ...entry,
      ...(entry.notarization === undefined
        ? {}
        : {
            notarization: {
              notaryId: entry.notarization.notaryId,
              signature: Buffer.from(entry.notarization.signature).toString(
                "hex",
              ),
            },
          }),
    })),
  };
}

export class MultiprocessCommittee {
  private readonly children = new Map<string, ChildProcess>();
  private readonly pending = new Map<string, Map<number, PendingReply>>();
  private seq = 0;
  private messagesSent = 0;
  private bytesSent = 0;
  private rounds = 0;
  private readonly perPhaseMessages: Record<MultiprocessPhase, number> = {
    agreement: 0,
    initialization: 0,
    migration: 0,
  };
  private readonly perPhaseBytes: Record<MultiprocessPhase, number> = {
    agreement: 0,
    initialization: 0,
    migration: 0,
  };

  constructor(
    private readonly memberIds: readonly string[],
    private readonly keyPairs: Readonly<Record<string, MemberKeyPair>>,
    private readonly pubKeyring: PublicKeyring,
    private readonly messageDelayMs = 0,
  ) {}

  public async start(): Promise<void> {
    const workerScript = path.resolve(__dirname, "member-worker.ts");
    const pubKeyringHex = Object.fromEntries(
      Object.entries(this.pubKeyring).map(([k, bytes]) => [
        k,
        Buffer.from(bytes).toString("hex"),
      ]),
    );
    await Promise.all(
      this.memberIds.map(async (memberId) => {
        const child = fork(workerScript, [], {
          execArgv: ["-r", "ts-node/register/transpile-only"],
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        });
        const replies = new Map<number, PendingReply>();
        this.pending.set(memberId, replies);
        this.children.set(memberId, child);
        child.on(
          "message",
          (reply: {
            readonly id: number;
            readonly ok: boolean;
            readonly result?: unknown;
            readonly error?: string;
          }) => {
            const waiter = replies.get(reply.id);
            if (!waiter) {
              return;
            }
            replies.delete(reply.id);
            if (reply.ok) {
              waiter.resolve(reply.result);
            } else {
              waiter.reject(new Error(reply.error ?? "worker error"));
            }
          },
        );
        child.once("exit", (code) => {
          for (const [, waiter] of replies) {
            waiter.reject(
              new Error(`member worker ${memberId} exited (${String(code)})`),
            );
          }
          replies.clear();
        });
        const kp = this.keyPairs[memberId];
        await this.rawSend(
          memberId,
          {
            type: "init",
            memberId,
            privateKeyHex: Buffer.from(kp.privateKey).toString("hex"),
            publicKeyHex: Buffer.from(kp.publicKey).toString("hex"),
            pubKeyringHex,
          },
          null,
        );
      }),
    );
  }

  private async rawSend<T>(
    memberId: string,
    body: Record<string, unknown>,
    phase: MultiprocessPhase | null,
  ): Promise<T> {
    const child = this.children.get(memberId);
    const replies = this.pending.get(memberId);
    if (!child || !replies) {
      throw new Error(`no worker process for ${memberId}`);
    }
    const id = ++this.seq;
    const message = { id, ...body };
    if (phase !== null) {
      const reqBytes = Buffer.byteLength(JSON.stringify(message));
      this.messagesSent += 1;
      this.bytesSent += reqBytes;
      this.perPhaseMessages[phase] += 1;
      this.perPhaseBytes[phase] += reqBytes;
      await sleep(this.messageDelayMs);
    }
    const response = await new Promise<T>((resolve, reject) => {
      replies.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
      });
      child.send(message);
    });
    if (phase !== null) {
      const resBytes = Buffer.byteLength(JSON.stringify(response ?? null)) + 16;
      this.messagesSent += 1;
      this.bytesSent += resBytes;
      this.perPhaseMessages[phase] += 1;
      this.perPhaseBytes[phase] += resBytes;
      await sleep(this.messageDelayMs);
    }
    return response;
  }

  /** Executes an IPC round across all active member processes in parallel. */
  public async broadcastRound<T>(
    phase: MultiprocessPhase,
    type: string,
    payloadFor: (memberId: string) => Record<string, unknown>,
    targetMembers: readonly string[] = this.memberIds,
  ): Promise<ReadonlyMap<string, T>> {
    this.rounds += 1;
    const entries = await Promise.all(
      targetMembers.map(async (memberId) => {
        const res = await this.rawSend<T>(
          memberId,
          { type, payload: payloadFor(memberId) },
          phase,
        );
        return [memberId, res] as const;
      }),
    );
    return new Map(entries);
  }

  /** Runs the full member-process round sequence over an already-executed or live run's artifacts, measuring real multi-process IPC + crypto overhead. */
  public async executeProtocolRounds(args: {
    readonly cfg: AresConfig;
    readonly cfgDigest: string;
    readonly views: readonly SignedView[];
    readonly commitment: {
      readonly ledgerId: string;
      readonly height: number;
      readonly committedStateRoots: readonly string[];
    };
    readonly consolidatedView: ConsolidatedView | null;
    readonly cStar: string | null;
    readonly dStar: string | null;
  }): Promise<void> {
    const serializedViews = args.views.map(serializeSignedView);
    await this.broadcastRound("agreement", "endorse-cfg", () => ({
      cfgDigest: args.cfgDigest,
      migrationId: args.cfg.migrationId,
    }));
    for (const view of serializedViews) {
      await this.broadcastRound("initialization", "verify-view", () => ({
        view,
        cfg: args.cfg,
        commitment: args.commitment,
      }));
    }
    if (args.consolidatedView !== null && args.cStar !== null) {
      await this.broadcastRound("initialization", "endorse-c-star", (id) => {
        const own = args.views.find((v) => v.header.readerId === id);
        return {
          cfgDigest: args.cfgDigest,
          cStar: args.cStar,
          viewStar: args.consolidatedView,
          ...(own === undefined ? {} : { ownView: serializeSignedView(own) }),
        };
      });
      await this.broadcastRound("initialization", "endorse-d-star", () => ({
        cfgDigest: args.cfgDigest,
        cfg: args.cfg,
        viewStar: args.consolidatedView,
      }));
    }
    if (args.cStar !== null && args.dStar !== null) {
      await this.broadcastRound("migration", "sign-approval", () => ({
        cfgDigest: args.cfgDigest,
        cStar: args.cStar,
        dStar: args.dStar,
      }));
    }
  }

  public async collectMetricsAndStop(): Promise<MultiprocessRunMetrics> {
    let cpuUserMs = 0;
    let cpuSystemMs = 0;
    let peakRssBytes = 0;
    try {
      for (const memberId of this.memberIds) {
        const m = await this.rawSend<{
          readonly cpuUserMs: number;
          readonly cpuSystemMs: number;
          readonly peakRssBytes: number;
        }>(memberId, { type: "metrics" }, null);
        cpuUserMs += m.cpuUserMs;
        cpuSystemMs += m.cpuSystemMs;
        peakRssBytes = Math.max(peakRssBytes, m.peakRssBytes);
      }
    } finally {
      await Promise.all(
        this.memberIds.map(async (memberId) => {
          try {
            await this.rawSend(memberId, { type: "shutdown" }, null);
          } catch {
            this.children.get(memberId)?.kill("SIGTERM");
          }
        }),
      );
      this.children.clear();
      this.pending.clear();
    }
    return {
      mode: "multiprocess",
      memberProcesses: this.memberIds.length,
      messageDelayMs: this.messageDelayMs,
      messagesSent: this.messagesSent,
      bytesSent: this.bytesSent,
      rounds: this.rounds,
      perPhaseMessages: { ...this.perPhaseMessages },
      perPhaseBytes: { ...this.perPhaseBytes },
      memberCpuUserMs: Math.round(cpuUserMs * 1_000) / 1_000,
      memberCpuSystemMs: Math.round(cpuSystemMs * 1_000) / 1_000,
      memberPeakRssBytes: peakRssBytes,
    };
  }
}
