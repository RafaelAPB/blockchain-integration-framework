import {
  AresConfig,
  AresConfigError,
  DEFAULT_RUN_BUDGETS,
  digestConfig,
  validateAresConfig,
} from "../../../main/typescript/protocol/ares-cfg";
import { keccak256Hex } from "../../../main/typescript/cryptography/canonical";
import {
  generateMemberKeyPair,
  signDigestHex,
  verifyDigestHex,
} from "../../../main/typescript/cryptography/crypto";
import { InMemoryLedger } from "../../../main/typescript/ledgers/in-memory-ledger";
import { AresExtractionError } from "../../../main/typescript/views/ledger-reader";
import { CapabilityReader } from "../../../main/typescript/ledgers/capability";
import {
  JsonRpcCapability,
  kvStoreProbe,
} from "../../../main/typescript/ledgers/evm/json-rpc-capable";
import { JsonRpcClient } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { BesuLedgerReader } from "../../../main/typescript/ledgers/besu/BesuLedgerReader";
import { SimulatedBesuLedger } from "../../../main/typescript/ledgers/besu/simulated-besu-ledger";
import { FabricLedgerReader } from "../../../main/typescript/ledgers/fabric/FabricLedgerReader";
import { SimulatedFabricLedger } from "../../../main/typescript/ledgers/fabric/simulated-fabric-ledger";
import { AresMigrationRun } from "../../../main/typescript/protocol/run";
import { makeCommittee, makeConfig } from "../utils/ares-test-harness";

const member = { memberIds: ["M1"], quorumSize: 1 };
const cfg = makeConfig({ ...member, scope: ["key"] });
const readerId = "M1";
const keyPair = generateMemberKeyPair(readerId);
const address = `0x${"12".repeat(20)}`;

describe("endorsed time limits", () => {
  test("signs effective defaults explicitly; changing any one limit invalidates the signature", () => {
    const digest = digestConfig(cfg);
    const signature = signDigestHex(digest, keyPair.privateKey);
    expect(digest).toBe(keccak256Hex({ ...cfg, budgets: DEFAULT_RUN_BUDGETS }));
    expect(digest).not.toBe(keccak256Hex(cfg));
    for (const [name, ms] of Object.entries(DEFAULT_RUN_BUDGETS)) {
      expect(digestConfig({ ...cfg, budgets: { [name]: ms } })).toBe(digest);
      const other = digestConfig({ ...cfg, budgets: { [name]: ms + 1 } });
      expect(verifyDigestHex(other, signature, keyPair.publicKey)).toBe(false);
    }
  });

  test("refuses malformed timers and values outside the timer range before signing", () => {
    for (const budgets of [
      null,
      [],
      "1",
      { typoMs: 1 },
      { portCallMs: undefined },
      ...[0, -1, 0.1, "10", NaN, Infinity, 2 ** 31].map((roundMs) => ({
        roundMs,
      })),
    ]) {
      const invalid = { ...cfg, budgets } as AresConfig;
      expect(() => validateAresConfig(invalid)).toThrow(AresConfigError);
      expect(() => digestConfig(invalid)).toThrow(AresConfigError);
    }
    expect(() =>
      validateAresConfig({
        ...cfg,
        budgets: { portCallMs: 1, stagingMs: 2 ** 31 - 1 },
      }),
    ).not.toThrow();
  });

  test("run timers use a snapshot of cfg and refuse legacy runtime overrides", () => {
    const { members, pubKeyring, ledger, target } = makeCommittee(member);
    const budgets = { portCallMs: 75, roundMs: 25 };
    const opts = {
      config: { ...cfg, budgets },
      members,
      pubKeyring,
      sourceAnchor: ledger,
      targetLedger: target,
    };
    const run = new AresMigrationRun(opts);
    budgets.portCallMs = budgets.roundMs = 999;
    expect(run.budgetOf("call").ms).toBe(75);
    expect(run.budgetOf("extraction").ms).toBe(25);
    const legacy = { ...opts, budgets };
    expect(() => new AresMigrationRun(legacy)).toThrow(/config\.budgets/);
  });
});

describe("wait for h+r before reading state at h", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test("mock blocks, not elapsed time, confirm the cut-off", async () => {
    const ledger = new InMemoryLedger({ ledgerId: cfg.sourceLedgerId });
    const reader = ledger.createReader({
      readerId,
      keyPair,
      visibility: { kind: "public" },
    });
    const cutoffHeight = ledger.appendBlock({ key: "at cutoff" });
    const reads = jest.spyOn(ledger, "treeFor");
    const view = reader.extractView({
      ...cfg,
      cutoffHeight,
      confirmationBufferDepth: 2,
    });
    ledger.appendBlock({ key: "later" });
    await jest.advanceTimersByTimeAsync(500);
    expect(reads).not.toHaveBeenCalled();
    ledger.appendBlock({});
    await jest.advanceTimersByTimeAsync(50);
    expect(await view).toMatchObject({
      header: { height: cutoffHeight },
      entries: [{ key: "key", value: "at cutoff" }],
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each(["besu", "fabric"] as const)(
    "%s signs the historical KV value after confirmation",
    async (kind) => {
      const deployment = { name: "domain", contractId: "kv", address };
      const options = { readerId, keyPair, deployments: [deployment] };
      const besu = new SimulatedBesuLedger({
        ledgerId: cfg.sourceLedgerId,
        kvDeployments: [{ address, namespaceName: "domain" }],
        escrowAddress: "escrow",
      });
      const fabric = new SimulatedFabricLedger({
        ledgerId: cfg.sourceLedgerId,
        kvDeployments: [{ contractId: "kv", namespaceName: "domain" }],
        escrowContractId: "escrow",
      });
      const [core, reader] =
        kind === "besu"
          ? ([
              besu.simulatedCore,
              new BesuLedgerReader({ ...options, facade: besu }),
            ] as const)
          : ([
              fabric.simulatedCore,
              new FabricLedgerReader({ ...options, facade: fabric }),
            ] as const);
      await core.putBatch("domain", { key: "cutoff" });
      const cutoffHeight = core.currentHeight;
      const reads =
        kind === "besu"
          ? jest.spyOn(besu, "invokeContract")
          : jest.spyOn(fabric, "transact");
      const view = reader.extractView({
        ...cfg,
        scope: ["domain/key"],
        cutoffHeight,
        confirmationBufferDepth: 1,
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(reads).not.toHaveBeenCalled();
      await core.putBatch("domain", { key: "new" });
      await jest.advanceTimersByTimeAsync(50);
      expect(await view).toMatchObject({
        header: { height: cutoffHeight },
        entries: [{ key: "domain/key", value: "cutoff" }],
      });
    },
  );

  function evmReader() {
    const contract = new JsonRpcCapability({
      ledgerId: cfg.sourceLedgerId,
      url: "http://unused.invalid",
      chainId: 1,
      contractAddress: address,
      operator: { address, privateKey: keyPair.privateKey },
      probe: kvStoreProbe(),
    });
    const snapshot = jest.spyOn(contract, "snapshotState").mockResolvedValue({
      taken: false,
      height: 0,
      root: null,
      entryCount: 0,
    });
    return {
      reader: new CapabilityReader({ readerId, keyPair, contract }),
      snapshot,
    };
  }

  test("uses the actual eth_blockNumber quantity, not a snapshot or receipt height", async () => {
    const h = 22_345_678;
    const rpc = jest
      .spyOn(JsonRpcClient.prototype, "call")
      .mockResolvedValueOnce(`0x${(h + 11).toString(16)}`)
      .mockResolvedValueOnce(`0x${(h + 12).toString(16)}`);
    const { reader, snapshot } = evmReader();
    const result = expect(
      reader.extractView({
        ...cfg,
        cutoffHeight: h,
        confirmationBufferDepth: 12,
      }),
    ).rejects.toThrow("no snapshot");
    await jest.advanceTimersByTimeAsync(0);
    expect(snapshot).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(50);
    await result;
    expect(rpc.mock.calls).toEqual([["eth_blockNumber"], ["eth_blockNumber"]]);
    expect(snapshot).toHaveBeenCalledWith(h);
  });

  test.each([
    [35, 200, Infinity, 35],
    [200, 30, Infinity, 30],
    [200, 200, 15, 15],
  ])(
    "stalled EVM tip: call %i, round %i, remaining %s expires at %i ms",
    async (portCallMs, roundMs, left, expected) => {
      let reply!: (tip: string) => void;
      const rpc = jest.spyOn(JsonRpcClient.prototype, "call").mockReturnValue(
        new Promise<string>((resolve) => {
          reply = resolve;
        }),
      );
      const { reader, snapshot } = evmReader();
      const start = performance.now();
      const result = reader.extractView(
        { ...cfg, budgets: { portCallMs, roundMs } },
        start + left,
      );
      const failure = jest.fn();
      void result.catch(failure);
      await jest.advanceTimersByTimeAsync(expected - 1);
      expect(failure).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await expect(result).rejects.toBeInstanceOf(AresExtractionError);
      reply("0x2000000");
      await jest.advanceTimersByTimeAsync(500);
      expect(snapshot).not.toHaveBeenCalled();
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  test("even at depth zero a responsive but stationary head below h times out and stops polling", async () => {
    const rpc = jest
      .spyOn(JsonRpcClient.prototype, "call")
      .mockResolvedValue("0x0");
    const { reader, snapshot } = evmReader();
    const failure = expect(
      reader.extractView({
        ...cfg,
        cutoffHeight: 1,
        confirmationBufferDepth: 0,
        budgets: { roundMs: 40 },
      }),
    ).rejects.toThrow("confirmation buffer");
    await jest.advanceTimersByTimeAsync(40);
    await failure;
    const count = rpc.mock.calls.length;
    expect(count).toBeGreaterThan(1);
    await jest.advanceTimersByTimeAsync(500);
    expect(rpc).toHaveBeenCalledTimes(count);
    expect(snapshot).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});
