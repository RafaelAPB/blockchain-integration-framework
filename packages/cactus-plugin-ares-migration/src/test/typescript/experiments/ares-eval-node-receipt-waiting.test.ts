/*
 * How a cell on a local EVM node waits for the receipt of a transaction: one
 * waiting per scenario, and every client of the scenario takes it.
 *
 * The builder of a scenario makes the waiting its options name into one
 * value (nodeReceiptWaitingOf) and hands it to every client the scenario
 * uses: the seeding and the escrow, as the pause and as many readings as
 * the wait holds; the deployment of the source contracts and the
 * capabilities a run writes through, the decommission and the probe write;
 * and the facade of its node, for whatever is timed beside its runs. The
 * store of the baseline takes it off the facade for its deployment and for
 * each of its writes. A source contract told no waiting keeps the defaults
 * of a client of the node, as it always did. The factory of a cell asks the
 * builder for a minute, where the builder allows ten seconds on its own.
 * The seeding of a token has one mint in flight at a time: the next goes
 * out once the node gave the receipt of the one before, unless the caller
 * names a greater number.
 *
 * No node is started here. The node of the tests is served behind the
 * global fetch: it answers what a client needs to send a transaction, and
 * serves the receipt of each at the reading a test names. The clock of the
 * tests moves only as a test turns it, so that the pause between two
 * readings of a receipt shows as it is, whatever the machine is doing. What
 * a cell does on a real node is checked by the suites on the node.
 */

import { runtimeCodeDigest } from "../../../main/typescript/protocol/code-digests";
import {
  BuiltEvalScenario,
  EvalScenarioVariables,
} from "./scenarios/eval-scenario";
import * as evalNodeScenario from "./scenarios/eval-node-scenario";
import {
  LedgerDescriptor,
  NodeLedgerBinding,
  nodeAdapterSetFor,
} from "../../../main/typescript/ledgers/adapter-registry";
import { MigrationCapableContract } from "../../../main/typescript/ledgers/capability";
import { JsonRpcTargetLedger } from "../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import {
  JsonRpcCapability,
  JsonRpcKvNamespace,
  JsonRpcMigrationToken,
} from "../../../main/typescript/ledgers/evm/json-rpc-capable";
import { EvmReceipt } from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import * as jsonRpcEscrow from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import * as httpTransport from "../../../main/typescript/ledgers/evm/http-transport";
import * as jsonRpcClient from "../../../main/typescript/ledgers/evm/json-rpc-client";
import {
  JsonRpcKvStore,
  ReceiptWaiting,
  receiptAttemptsOf,
} from "../../../main/typescript/ledgers/evm/json-rpc-kv-store";
import { JsonRpcError } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import {
  contractAddress,
  keccak256,
} from "../../../main/typescript/ledgers/evm/legacy-transaction";
import {
  bytesToHex,
  hexToBytes,
  toQuantity,
} from "../../../main/typescript/ledgers/evm/hex";
import { EvalEnvVariables } from "./utils/eval-reporter";
import * as localEvmNode from "../utils/local-evm-node";

/** A small cell, fast enough for the unit tier. */
function smallCell(
  overrides: Partial<EvalEnvVariables> = {},
): EvalEnvVariables {
  return {
    direction: "besu-to-fabric",
    keys: 4,
    contracts: 1,
    committeeSize: 1,
    quorumSize: 1,
    runs: 1,
    warmups: 0,
    seed: 1,
    conflicts: 0,
    abortAt: undefined,
    ...overrides,
  };
}

/** A receipt of a transaction on a node, as a ledger of the test reports it: the gas given, under a hash of its own. */
function receiptOf(gasUsed: bigint, index: number): EvmReceipt {
  return {
    transactionHash: `0x${(index + 1).toString(16).padStart(64, "0")}`,
    status: "success",
    blockNumber: BigInt(index + 1),
    blockHash: `0x${"ab".repeat(32)}`,
    gasUsed,
    gasPrice: 1n,
    fee: gasUsed,
    contractAddress: null,
  };
}

/** The URL of the node the tests name: no test of the unit tier reaches a node. */
const NODE_URL = "http://node.test";

/** The account that writes on the node of a scenario, as the scenarios name it. */
const NODE_WRITER = evalNodeScenario.nodeAccount("writer");

/** The account that issues the source contracts of a scenario, as the scenarios name it. */
const NODE_ISSUER = evalNodeScenario.nodeAccount("issuer");

/** The waiting the options of the builder of a scenario on a node may name. */
type ScenarioWaiting = Pick<
  Parameters<typeof evalNodeScenario.buildEvalNodeScenario>[1],
  "receiptPauseMs" | "receiptWaitMs"
>;

/** The variables of a scenario of one token of two holders, on the node of the test. */
const TOKEN_VARIABLES: EvalScenarioVariables = {
  direction: "besu-to-fabric",
  asset: "token",
  keys: 0,
  contracts: 1,
  holdersPerContract: 2,
  committeeSize: 1,
  quorumSize: 1,
  conflicts: 0,
  abortAt: undefined,
};

/** The variables of a scenario of the oracle, three records in one namespace, on the node of the test. */
const ORACLE_VARIABLES: EvalScenarioVariables = {
  direction: "fabric-to-besu",
  asset: "oracle",
  keys: 3,
  contracts: 1,
  committeeSize: 1,
  quorumSize: 1,
  conflicts: 0,
  abortAt: undefined,
};

/**
 * Watches the clients of a node that the code of a test constructs: every
 * adapter that signs for a node builds one (json-rpc-escrow.ts), and tells
 * it how to wait. Returns what each was told, in the order of their
 * construction, until the mocks of the test are restored.
 */
function watchClients(): jsonRpcEscrow.JsonRpcEscrowOptions[] {
  const Client = jsonRpcEscrow.JsonRpcEscrow;
  const constructed: jsonRpcEscrow.JsonRpcEscrowOptions[] = [];
  jest
    .spyOn(jsonRpcEscrow, "JsonRpcEscrow")
    .mockImplementation(function (options) {
      constructed.push(options);
      return new Client(options);
    });
  return constructed;
}

/** A request a node of the test took: its method, the time it came in, and, for the reading of a receipt, the transaction of the receipt. */
interface NodeRequest {
  readonly method: string;
  readonly at: number;
  readonly hash?: string;
}

/**
 * A node of the test behind the global fetch, mining nothing on its own: it
 * answers what a client needs to send a transaction, under the hash of the
 * transaction; holds the receipt of each transaction back until a given
 * reading; and reports, for the first transaction, the address it creates,
 * as a node reports the contract a deployment creates. Every request is
 * recorded with the time it came in. Returns the record, and what puts the
 * fetch of the runtime back.
 */
function serveSlowNodeOverFetch(options: {
  /** The account of the first transaction: the address it creates is the one the client works out for the store. */
  readonly deployer: string;
  /** The reading, counted from one, at which the receipt of a transaction is served. */
  readonly receiptAtReading: number;
  readonly omitReceiptHash?: boolean;
}): { readonly requests: NodeRequest[]; readonly restore: () => void } {
  const fetchOf = globalThis.fetch;
  const requests: NodeRequest[] = [];
  /** The transactions the node took, in order, with the readings each has had. */
  const taken: { readonly hash: string; readings: number }[] = [];
  globalThis.fetch = (async (
    _url: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const request = JSON.parse(init?.body as string) as {
      id: number;
      method: string;
      params: unknown[];
    };
    requests.push({
      method: request.method,
      at: Date.now(),
      ...(request.method === "eth_getTransactionReceipt"
        ? { hash: request.params[0] as string }
        : {}),
    });
    const answer = (result: unknown) => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ jsonrpc: "2.0", id: request.id, result }),
    });
    switch (request.method) {
      case "eth_chainId": {
        return answer("0x1");
      }
      case "eth_blockNumber": {
        return answer("0x1");
      }
      case "evm_mine": {
        return answer(null);
      }
      case "eth_getTransactionCount": {
        return answer(toQuantity(BigInt(taken.length)));
      }
      case "eth_estimateGas": {
        return answer("0x100000");
      }
      case "eth_gasPrice": {
        return answer("0x1");
      }
      case "eth_sendRawTransaction": {
        const [raw] = request.params as [string];
        const hash = bytesToHex(keccak256(hexToBytes(raw)));
        taken.push({ hash, readings: 0 });
        return answer(hash);
      }
      case "eth_getTransactionReceipt": {
        const [hash] = request.params as [string];
        const index = taken.findIndex(
          (transaction) => transaction.hash === hash,
        );
        const transaction = taken[index];
        if (transaction === undefined) {
          throw new Error(`the node of the test holds no transaction ${hash}`);
        }
        transaction.readings += 1;
        if (transaction.readings < options.receiptAtReading) {
          return answer(null);
        }
        return answer({
          transactionHash: options.omitReceiptHash ? undefined : hash,
          status: "0x1",
          blockNumber: "0x1",
          blockHash: `0x${"ab".repeat(32)}`,
          gasUsed: "0x5208",
          effectiveGasPrice: "0x1",
          contractAddress:
            index === 0 ? contractAddress(options.deployer, 0n) : null,
        });
      }
      default: {
        throw new Error(
          `the node of the test answers nothing for ${request.method}`,
        );
      }
    }
  }) as unknown as typeof fetch;
  return {
    requests,
    restore: () => {
      globalThis.fetch = fetchOf;
    },
  };
}

test.each([false, true])(
  "Agreement CREATE gas needs its own confirmed receipt (missing hash: %s)",
  async (omitReceiptHash) => {
    const { requests, restore } = serveSlowNodeOverFetch({
      deployer: NODE_WRITER.address,
      receiptAtReading: 1,
      omitReceiptHash,
    });
    try {
      const address = contractAddress(NODE_WRITER.address, 0n);
      const options = {
        url: NODE_URL,
        chainId: 1,
        ledgerId: "target",
        escrowAddress: address,
        committee: ["M1"],
        quorum: 1,
        signers: { M1: NODE_WRITER },
        writer: NODE_WRITER,
      };
      const ledger = JsonRpcTargetLedger.reserve(options, Uint8Array.of(0));
      expect(ledger.deploymentReceipt).toBeNull();
      await ledger.deployMigrator();
      await ledger.deployMigrator();
      if (omitReceiptHash) {
        expect(ledger.deploymentReceipt).toBeNull();
      } else {
        expect(ledger.deploymentReceipt).toMatchObject({
          status: "success",
          contractAddress: address,
          gasUsed: 21_000n,
          transactionHash: requests.find(
            (request) => request.method === "eth_getTransactionReceipt",
          )?.hash,
        });
      }
      expect(
        requests.filter(
          (request) => request.method === "eth_sendRawTransaction",
        ),
      ).toHaveLength(1);
      expect(ledger.entryPointCosts()).toEqual([]);
      expect(new JsonRpcTargetLedger(options).deploymentReceipt).toBeNull();
    } finally {
      restore();
    }
  },
);

/**
 * The times of the readings of a receipt among the requests of a node,
 * counted from the first of them, over the requests after the one at
 * `after`.
 */
function receiptReadingsAt(
  requests: readonly NodeRequest[],
  after = 0,
): number[] {
  const readings = requests
    .slice(after)
    .filter((request) => request.method === "eth_getTransactionReceipt");
  const first = readings[0]?.at ?? 0;
  return readings.map((request) => request.at - first);
}

/**
 * The pauses the readings of receipts waited on a node of the test, in the
 * order they ended: one for every reading of a receipt that came after
 * another reading of the same receipt. Transactions awaited together are
 * read one after another, so their pauses interleave.
 */
function receiptPausesOn(requests: readonly NodeRequest[]): number[] {
  const readAt = new Map<string, number>();
  const pauses: number[] = [];
  for (const request of requests) {
    if (
      request.method !== "eth_getTransactionReceipt" ||
      request.hash === undefined
    ) {
      continue;
    }
    const before = readAt.get(request.hash);
    if (before !== undefined) {
      pauses.push(request.at - before);
    }
    readAt.set(request.hash, request.at);
  }
  return pauses;
}

/**
 * Settles a promise on the clock of the test: runs the timers it asks for,
 * as it asks for them. A promise that asks for none settles at once; one
 * that never settles is given up. Its rejection is the caller's to expect,
 * and raises no alarm of its own while the clock is still turning.
 */
async function settleOnFakeClock<T>(pending: Promise<T>): Promise<T> {
  let settled = false;
  const tracked = pending.then(
    (value) => {
      settled = true;
      return { value };
    },
    (error: unknown) => {
      settled = true;
      return { error };
    },
  );
  for (let rounds = 0; !settled && rounds < 5_000; rounds += 1) {
    await jest.runAllTimersAsync();
  }
  if (!settled) {
    throw new Error("the promise did not settle on the clock of the test");
  }
  const outcome = await tracked;
  if ("error" in outcome) {
    throw outcome.error;
  }
  return outcome.value;
}

/** Stands in for the deployment of the escrow of the target: what is looked at is what it was told, not what it builds. */
function stubEscrowDeployment() {
  const escrowAddress = `0x${"ab".repeat(20)}`;
  const escrow = {
    ledgerId: evalNodeScenario.NODE_TARGET_LEDGER_ID,
    escrowAddress: () => escrowAddress,
  } as unknown as JsonRpcTargetLedger;
  return jest.spyOn(JsonRpcTargetLedger, "reserve").mockReturnValue(escrow);
}

/**
 * Among the requests of a node of the test, the sends that came after
 * another send and before the node served any receipt in between:
 * transactions that were in flight together. A transaction is in flight
 * from its send to its receipt; the node of the test serves the receipt of
 * a transaction at the reading `receiptAtReading`, counted from one. A
 * client reads for the receipt of a transaction as soon as it sent it, so
 * a reading that was not served tells of nothing: only a served one does.
 */
function sendsInFlightTogether(
  requests: readonly NodeRequest[],
  receiptAtReading: number,
): number {
  let together = 0;
  let sentBefore = false;
  let servedSinceSend = false;
  const readingsOf = new Map<string, number>();
  for (const request of requests) {
    if (
      request.method === "eth_getTransactionReceipt" &&
      request.hash !== undefined
    ) {
      const readings = (readingsOf.get(request.hash) ?? 0) + 1;
      readingsOf.set(request.hash, readings);
      if (readings >= receiptAtReading) {
        servedSinceSend = true;
      }
    } else if (request.method === "eth_sendRawTransaction") {
      if (sentBefore && !servedSinceSend) {
        together += 1;
      }
      sentBefore = true;
      servedSinceSend = false;
    }
  }
  return together;
}

describe("The store of the baseline on a node: how it waits for the receipt of a transaction", () => {
  // The clock of the test moves only as the test turns it, so that the
  // pause between two readings of a receipt shows as it is, whatever the
  // machine is doing.
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  /** Deploys a store on the node of the test, told how to wait for its receipts or told nothing, in the name of the writer of a scenario. */
  const deployStore = (
    receiptWaiting?: ReceiptWaiting,
  ): Promise<{
    readonly store: JsonRpcKvStore;
    readonly receipt: EvmReceipt;
  }> =>
    JsonRpcKvStore.deploy(
      {
        ledgerId: "node",
        url: NODE_URL,
        chainId: 1,
        writer: NODE_WRITER,
        ...(receiptWaiting === undefined ? {} : { receiptWaiting }),
      },
      new Uint8Array(),
    );

  test("told nothing, it waits as a client of the node does by default: a reading every 50 ms, 200 readings, and the transaction is lost", async () => {
    // The receipt would come one reading after the default budget ends.
    const node = serveSlowNodeOverFetch({
      deployer: NODE_WRITER.address,
      receiptAtReading: 201,
    });
    try {
      const deployment = settleOnFakeClock(deployStore());
      await expect(deployment).rejects.toThrow(JsonRpcError);
      await expect(deployment).rejects.toThrow(
        /^evm: no receipt for 0x[0-9a-f]{64} after 200 attempts$/,
      );
      const readings = receiptReadingsAt(node.requests);
      expect(readings).toHaveLength(200);
      expect(readings[1]).toBe(50);
      expect(readings[199]).toBe(9_950);
    } finally {
      node.restore();
    }
  });

  test("takes the pause it is told, for its deployment and for each of its writes alike: the pause of the escrow of a scenario, 2 ms", async () => {
    const node = serveSlowNodeOverFetch({
      deployer: NODE_WRITER.address,
      receiptAtReading: 3,
    });
    try {
      const { store } = await settleOnFakeClock(
        deployStore({ receiptPauseMs: 2, receiptWaitMs: 60_000 }),
      );
      // The deployment: three readings, 2 ms apart.
      expect(receiptReadingsAt(node.requests)).toEqual([0, 2, 4]);
      // Each write waits as the deployment did: three readings of its own,
      // 2 ms apart, and a receipt.
      for (const [key, value] of [
        ["a", "1"],
        ["b", "2"],
      ]) {
        const before = node.requests.length;
        await settleOnFakeClock(store.put(key, value));
        expect(receiptReadingsAt(node.requests, before)).toEqual([0, 2, 4]);
      }
      expect(store.writeReceipts()).toHaveLength(2);
    } finally {
      node.restore();
    }
  });

  test("reads as long as it is told: a wait of a minute carries it past the 200 readings a client allows by default", async () => {
    // The receipt comes at the 201st reading, one reading after the default
    // budget ends: at ten seconds on the clock.
    const node = serveSlowNodeOverFetch({
      deployer: NODE_WRITER.address,
      receiptAtReading: 201,
    });
    try {
      const { store, receipt } = await settleOnFakeClock(
        deployStore({ receiptPauseMs: 50, receiptWaitMs: 60_000 }),
      );
      const readings = receiptReadingsAt(node.requests);
      expect(readings).toHaveLength(201);
      expect(readings[200]).toBe(10_000);
      expect(receipt.contractAddress).toBe(store.storeAddress());
    } finally {
      node.restore();
    }
  });

  test("reads no longer than it is told: a wait of four readings loses a transaction whose receipt comes at the fifth", async () => {
    const node = serveSlowNodeOverFetch({
      deployer: NODE_WRITER.address,
      receiptAtReading: 5,
    });
    try {
      // 35 ms hold three pauses and a half: four readings, the last of them
      // at 30 ms.
      const deployment = settleOnFakeClock(
        deployStore({ receiptPauseMs: 10, receiptWaitMs: 35 }),
      );
      await expect(deployment).rejects.toThrow(
        /^evm: no receipt for 0x[0-9a-f]{64} after 4 attempts$/,
      );
      expect(receiptReadingsAt(node.requests)).toEqual([0, 10, 20, 30]);
    } finally {
      node.restore();
    }
  });

  test.each([
    {
      name: "a pause of zero",
      receiptWaiting: { receiptPauseMs: 0, receiptWaitMs: 60_000 },
    },
    {
      name: "a negative pause",
      receiptWaiting: { receiptPauseMs: -2, receiptWaitMs: 60_000 },
    },
    {
      name: "a pause that is not a number",
      receiptWaiting: { receiptPauseMs: Number.NaN, receiptWaitMs: 60_000 },
    },
    {
      name: "a pause without end",
      receiptWaiting: {
        receiptPauseMs: Number.POSITIVE_INFINITY,
        receiptWaitMs: 60_000,
      },
    },
    {
      name: "a wait of zero",
      receiptWaiting: { receiptPauseMs: 2, receiptWaitMs: 0 },
    },
    {
      name: "a negative wait",
      receiptWaiting: { receiptPauseMs: 2, receiptWaitMs: -1 },
    },
    {
      name: "a wait that is not a number",
      receiptWaiting: { receiptPauseMs: 2, receiptWaitMs: Number.NaN },
    },
    {
      name: "a wait without end",
      receiptWaiting: {
        receiptPauseMs: 2,
        receiptWaitMs: Number.POSITIVE_INFINITY,
      },
    },
  ])(
    "refuses $name before anything reaches the node",
    async ({ receiptWaiting }) => {
      const node = serveSlowNodeOverFetch({
        deployer: NODE_WRITER.address,
        receiptAtReading: 1,
      });
      try {
        const deployment = settleOnFakeClock(deployStore(receiptWaiting));
        await expect(deployment).rejects.toThrow(
          "evm: the waiting for a receipt is a positive pause and a positive number of milliseconds to read for",
        );
        expect(node.requests).toEqual([]);
      } finally {
        node.restore();
      }
    },
  );
});

describe("How a scenario on a node waits for the receipt of a transaction", () => {
  test("every client of the scenario takes the one value: the builder hands the seeding and the escrow the same pause and the same readings, and the facade of the node says it", async () => {
    // The clock of the test, and a node that serves each receipt at its
    // third reading: the pause between two readings shows on the clock.
    jest.useFakeTimers();
    const node = serveSlowNodeOverFetch({
      deployer: NODE_WRITER.address,
      receiptAtReading: 3,
    });
    // The deployments stand in for deployed contracts: what is looked at is
    // what the clients were told as they waited, not what they built.
    const escrowAddress = `0x${"ab".repeat(20)}`;
    const escrow = {
      ledgerId: evalNodeScenario.NODE_TARGET_LEDGER_ID,
      escrowAddress: () => escrowAddress,
    } as unknown as JsonRpcTargetLedger;
    const escrowDeployed = jest
      .spyOn(JsonRpcTargetLedger, "reserve")
      .mockReturnValue(escrow);
    jest.spyOn(JsonRpcMigrationToken, "deploy").mockResolvedValue({
      token: {
        contractAddress: `0x${"11".repeat(20)}`,
      } as unknown as JsonRpcMigrationToken,
      receipt: receiptOf(0n, 98),
    });
    /** Builds the scenario of a token of two holders on the node of the test, waiting as told. */
    const build = (
      waiting: Pick<
        Parameters<typeof evalNodeScenario.buildEvalNodeScenario>[1],
        "receiptPauseMs" | "receiptWaitMs"
      >,
    ): Promise<BuiltEvalScenario> =>
      settleOnFakeClock(
        evalNodeScenario.buildEvalNodeScenario(
          {
            direction: "besu-to-fabric",
            asset: "token",
            keys: 0,
            contracts: 1,
            holdersPerContract: 2,
            committeeSize: 1,
            quorumSize: 1,
            conflicts: 0,
            abortAt: undefined,
          },
          {
            url: NODE_URL,
            chainId: 1,
            escrowCreationCode: new Uint8Array([1]),
            expectedRuntimeCodeDigest: runtimeCodeDigest(new Uint8Array([1])),
            tokenCreationCode: new Uint8Array([2]),
            ...waiting,
          },
        ),
      );
    try {
      // A minute, at the pause of the scenario.
      const scenario = await build({ receiptWaitMs: 60_000 });
      // The escrow of the target: the pause, and as many readings as the
      // wait holds.
      expect(escrowDeployed).toHaveBeenCalledTimes(1);
      expect(escrowDeployed).toHaveBeenCalledWith(
        expect.objectContaining({ receiptPauseMs: 2, receiptAttempts: 30_000 }),
        expect.anything(),
      );
      // The seeding: two mints sent together and a snapshot, each read
      // again after one pause, for every reading but its first.
      expect(receiptPausesOn(node.requests)).toEqual([2, 2, 2, 2, 2, 2]);
      // The facade of the node says the same waiting, for whatever is timed
      // beside the runs of the cell.
      const facade = scenario.target.facade;
      if (facade.kind !== "node") {
        throw new Error("expected the facade of a node");
      }
      expect(facade.receiptWaiting).toEqual({
        receiptPauseMs: 2,
        receiptWaitMs: 60_000,
      });

      // Another pause: every client takes that one too.
      escrowDeployed.mockClear();
      const before = node.requests.length;
      const paused = await build({ receiptPauseMs: 7, receiptWaitMs: 60_000 });
      expect(escrowDeployed).toHaveBeenCalledWith(
        expect.objectContaining({ receiptPauseMs: 7, receiptAttempts: 8_572 }),
        expect.anything(),
      );
      expect(receiptPausesOn(node.requests.slice(before))).toEqual([
        7, 7, 7, 7, 7, 7,
      ]);
      const pausedFacade = paused.target.facade;
      if (pausedFacade.kind !== "node") {
        throw new Error("expected the facade of a node");
      }
      expect(pausedFacade.receiptWaiting).toEqual({
        receiptPauseMs: 7,
        receiptWaitMs: 60_000,
      });
    } finally {
      jest.useRealTimers();
      node.restore();
      jest.restoreAllMocks();
    }
  });

  test("by default: the pause of 2 ms, and as long as a client of the node allows by default, ten seconds, which is 5,000 readings", () => {
    expect(evalNodeScenario.nodeReceiptWaitingOf({})).toEqual({
      receiptPauseMs: 2,
      receiptWaitMs: 10_000,
      receiptAttempts: 5_000,
    });
  });

  test("as long as it is told: a minute is 30,000 readings at the default pause", () => {
    expect(
      evalNodeScenario.nodeReceiptWaitingOf({ receiptWaitMs: 60_000 }),
    ).toEqual({
      receiptPauseMs: 2,
      receiptWaitMs: 60_000,
      receiptAttempts: 30_000,
    });
  });

  test("at the pause it is told, with readings enough to cover the wait, the count rounded up", () => {
    const waiting = evalNodeScenario.nodeReceiptWaitingOf({
      receiptPauseMs: 7,
      receiptWaitMs: 60_000,
    });
    expect(waiting).toEqual({
      receiptPauseMs: 7,
      receiptWaitMs: 60_000,
      receiptAttempts: 8_572,
    });
    expect(
      evalNodeScenario.nodeReceiptWaitingOf({
        receiptPauseMs: 20,
        receiptWaitMs: 60_000,
      }).receiptAttempts,
    ).toBe(3_000);
    // A wait shorter than the pause still gets its reading.
    expect(
      evalNodeScenario.nodeReceiptWaitingOf({
        receiptPauseMs: 50,
        receiptWaitMs: 10,
      }).receiptAttempts,
    ).toBe(1);
  });

  test.each([
    {
      name: "a pause of zero",
      options: { receiptPauseMs: 0 },
      refused:
        /the pause between two readings of a receipt is a positive number of milliseconds/,
    },
    {
      name: "a negative pause",
      options: { receiptPauseMs: -2 },
      refused:
        /the pause between two readings of a receipt is a positive number of milliseconds/,
    },
    {
      name: "a pause that is not a number",
      options: { receiptPauseMs: Number.NaN },
      refused:
        /the pause between two readings of a receipt is a positive number of milliseconds/,
    },
    {
      name: "a pause without end",
      options: { receiptPauseMs: Number.POSITIVE_INFINITY },
      refused:
        /the pause between two readings of a receipt is a positive number of milliseconds/,
    },
    {
      name: "a wait of zero",
      options: { receiptWaitMs: 0 },
      refused: /the wait for a receipt is a positive number of milliseconds/,
    },
    {
      name: "a negative wait",
      options: { receiptWaitMs: -1 },
      refused: /the wait for a receipt is a positive number of milliseconds/,
    },
    {
      name: "a wait that is not a number",
      options: { receiptWaitMs: Number.NaN },
      refused: /the wait for a receipt is a positive number of milliseconds/,
    },
    {
      name: "a wait without end",
      options: { receiptWaitMs: Number.POSITIVE_INFINITY },
      refused: /the wait for a receipt is a positive number of milliseconds/,
    },
  ])(
    "refuses $name, before anything reaches the node",
    ({ options, refused }) => {
      expect(() => evalNodeScenario.nodeReceiptWaitingOf(options)).toThrow(
        refused,
      );
      // The builder of the scenario says it in its own name.
      expect(() => evalNodeScenario.nodeReceiptWaitingOf(options)).toThrow(
        /^buildEvalNodeScenario: /,
      );
    },
  );
});

describe("How the requests of a scenario on a node reach it", () => {
  /**
   * The node of the test with its deployments standing in for deployed
   * contracts, and the record of what every client was told as to how its
   * requests travel. The kept connections stand in for the global fetch
   * behind which the node of the test is served: a client told to keep its
   * connections reaches it like the others.
   */
  async function nodeWatchingTransports() {
    jest.useFakeTimers();
    const node = serveSlowNodeOverFetch({
      deployer: NODE_WRITER.address,
      receiptAtReading: 1,
    });
    jest.spyOn(httpTransport, "httpTransportOf").mockReturnValue(null);
    /** The final state the ledger of the escrow of the test answers a reader with. */
    const settled = new Map([["holder:1", "5"]]);
    const escrow = {
      ledgerId: evalNodeScenario.NODE_TARGET_LEDGER_ID,
      escrowAddress: () => `0x${"ab".repeat(20)}`,
      settledFinalState: jest.fn().mockResolvedValue(settled),
    } as unknown as JsonRpcTargetLedger;
    const escrowDeployed = jest
      .spyOn(JsonRpcTargetLedger, "reserve")
      .mockReturnValue(escrow);
    jest.spyOn(JsonRpcMigrationToken, "deploy").mockResolvedValue({
      token: {
        contractAddress: `0x${"11".repeat(20)}`,
      } as unknown as JsonRpcMigrationToken,
      receipt: receiptOf(0n, 98),
    });
    const Escrow = jsonRpcEscrow.JsonRpcEscrow;
    const Client = jsonRpcClient.JsonRpcClient;
    const escrowClients: jsonRpcEscrow.JsonRpcEscrowOptions[] = [];
    const bareClients: jsonRpcClient.JsonRpcClientOptions[] = [];
    jest
      .spyOn(jsonRpcEscrow, "JsonRpcEscrow")
      .mockImplementation(function (options) {
        escrowClients.push(options);
        return new Escrow(options);
      });
    jest
      .spyOn(jsonRpcClient, "JsonRpcClient")
      .mockImplementation(function (options) {
        bareClients.push(options);
        return new Client(options);
      });
    /** Builds the scenario of a token of two holders on the node of the test, told what `how` names. */
    const build = (
      how: Pick<
        Parameters<typeof evalNodeScenario.buildEvalNodeScenario>[1],
        "transport" | "measuredTransport" | "readBatchSize"
      >,
    ): Promise<BuiltEvalScenario> =>
      settleOnFakeClock(
        evalNodeScenario.buildEvalNodeScenario(TOKEN_VARIABLES, {
          url: NODE_URL,
          chainId: 1,
          escrowCreationCode: new Uint8Array([1]),
          expectedRuntimeCodeDigest: runtimeCodeDigest(new Uint8Array([1])),
          tokenCreationCode: new Uint8Array([2]),
          ...how,
        }),
      );
    return {
      build,
      escrowClients,
      bareClients,
      escrowDeployed,
      settled,
      restore: () => {
        jest.useRealTimers();
        node.restore();
        jest.restoreAllMocks();
      },
    };
  }

  test("told nothing, every client keeps the global fetch, the escrow of the run reads a view a request, and the scenario carries the transport of what is measured and the reading of the ledger for a reader outside a run", async () => {
    const watched = await nodeWatchingTransports();
    try {
      const scenario = await watched.build({});
      // The seeding and the clients of the source contracts alike: the
      // global fetch. (The capability the registry builds over the source
      // is handed none, and keeps the global fetch as it always did.)
      expect(watched.escrowClients.length).toBeGreaterThan(1);
      expect(
        watched.escrowClients.filter(
          (client) => (client.transport ?? "fetch") !== "fetch",
        ),
      ).toEqual([]);
      expect(
        watched.bareClients.filter(
          (client) => (client.transport ?? "fetch") !== "fetch",
        ),
      ).toEqual([]);
      expect(watched.escrowDeployed).toHaveBeenCalledWith(
        expect.objectContaining({ transport: "fetch", readBatchSize: 1 }),
        expect.anything(),
      );
      // What is timed beside the runs reaches the node as the escrow does.
      expect(scenario.measuredTransport).toBe("fetch");
      // What the harness reads once a run is over: the reading of the ledger.
      expect(await scenario.settledFinalState?.()).toBe(watched.settled);
      expect(
        (scenario.target.facade as { node?: JsonRpcTargetLedger }).node
          ?.settledFinalState,
      ).toHaveBeenCalledTimes(1);
    } finally {
      watched.restore();
    }
  });

  test("told the kept connections, the requests that no measured number passes through take them, the seeding's; the escrow of the run takes the transport named for what is measured, which is the other one when none is named", async () => {
    const watched = await nodeWatchingTransports();
    try {
      const named = await watched.build({
        transport: "http",
        measuredTransport: "fetch",
        readBatchSize: 7,
      });
      // The seeding is built first: its client and its bare client keep
      // their connections.
      expect(watched.escrowClients[0]).toMatchObject({ transport: "http" });
      expect(watched.bareClients[0]).toMatchObject({ transport: "http" });
      expect(watched.escrowDeployed).toHaveBeenCalledWith(
        expect.objectContaining({
          transport: "fetch",
          readBatchSize: 7,
          receiptPauseMs: 2,
        }),
        expect.anything(),
      );
      expect(named.measuredTransport).toBe("fetch");

      // The transport of what is measured, not named: the one of the scenario.
      watched.escrowDeployed.mockClear();
      const unnamed = await watched.build({ transport: "http" });
      expect(watched.escrowDeployed).toHaveBeenCalledWith(
        expect.objectContaining({ transport: "http", readBatchSize: 1 }),
        expect.anything(),
      );
      expect(unnamed.measuredTransport).toBe("http");
    } finally {
      watched.restore();
    }
  });
});

describe("The factory of a cell on a local node: what it asks of the builder of its scenario", () => {
  /** A node the caller holds, standing for one the factory started: the factory builds over it, and leaves it to the caller. */
  const node: localEvmNode.LocalEvmNode = {
    url: NODE_URL,
    chainId: 1,
    stop: async () => undefined,
  };

  /** What the builder hands back in the place of a scenario: the tests look at what it was asked, not at what it builds. */
  const scenario = {} as BuiltEvalScenario;

  /** The builder of a scenario on a node, standing in for the real one, asked for what it was asked. */
  let built: jest.SpyInstance<
    Promise<BuiltEvalScenario>,
    Parameters<typeof evalNodeScenario.buildEvalNodeScenario>
  >;
  /** The factory as it is: the tests ask it for what it hands the builder. */
  let factory: (typeof import("./utils/eval-node-factory"))["nodeScenarioFactory"];

  beforeEach(() => {
    // Nothing the factory does before the build reaches a node or a file:
    // no funding, no creation code read, and no scenario built.
    jest.spyOn(localEvmNode, "fund").mockResolvedValue(undefined);
    jest
      .spyOn(localEvmNode, "escrowCreationCode")
      .mockReturnValue(new Uint8Array());
    jest
      .spyOn(localEvmNode, "contractCreationCode")
      .mockReturnValue(new Uint8Array());
    built = jest
      .spyOn(evalNodeScenario, "buildEvalNodeScenario")
      .mockResolvedValue(scenario);
    factory = jest.requireActual<typeof import("./utils/eval-node-factory")>(
      "./utils/eval-node-factory",
    ).nodeScenarioFactory;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("a minute for the receipt of a transaction, where the builder allows ten seconds on its own", async () => {
    const variables = smallCell({ ledger: "evm-evm" });

    // Over the node of the caller, the factory hands back what the builder
    // built, and stops nothing.
    expect(await factory(variables, { node })).toBe(scenario);

    expect(built).toHaveBeenCalledTimes(1);
    expect(built).toHaveBeenCalledWith(
      variables,
      expect.objectContaining({
        url: NODE_URL,
        chainId: 1,
        receiptWaitMs: 60_000,
      }),
    );
    // The wait is the factory's to name, once.
    expect(
      jest.requireActual<typeof import("./utils/eval-node-factory")>(
        "./utils/eval-node-factory",
      ).RECEIPT_WAIT_MS,
    ).toBe(60_000);
  });

  test("unless the caller names another wait for the scenario of the cell", async () => {
    await factory(smallCell({ ledger: "evm-evm" }), {
      node,
      scenario: { receiptWaitMs: 5_000, receiptPauseMs: 7 },
    });

    expect(built).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ receiptWaitMs: 5_000, receiptPauseMs: 7 }),
    );
  });

  test("the requests that no measured number passes through over the kept connections, and those that a reported number passes through over the global fetch, as every figure of the reports so far was", async () => {
    await factory(smallCell({ ledger: "evm-evm" }), { node });
    const naming = jest.requireActual<
      typeof import("./utils/eval-node-factory")
    >("./utils/eval-node-factory");

    expect(built).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        transport: "http",
        measuredTransport: "fetch",
      }),
    );
    expect(naming.NODE_TRANSPORT).toBe("http");
    expect(naming.NODE_MEASURED_TRANSPORT).toBe("fetch");
  });

  test("unless the caller names other transports for the scenario of the cell, and a batch for the reads of the run", async () => {
    await factory(smallCell({ ledger: "evm-evm" }), {
      node,
      scenario: { measuredTransport: "http", readBatchSize: 100 },
    });

    expect(built).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        transport: "http",
        measuredTransport: "http",
        readBatchSize: 100,
      }),
    );
  });
});

describe("The source contracts of a scenario on a node take the waiting of the scenario", () => {
  // The clock of the test moves only as the test turns it, and the node of
  // the test serves each receipt at its third reading: the pause between
  // two readings shows on the clock.
  let node: ReturnType<typeof serveSlowNodeOverFetch>;
  beforeEach(() => {
    jest.useFakeTimers();
    node = serveSlowNodeOverFetch({
      deployer: NODE_ISSUER.address,
      receiptAtReading: 3,
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    node.restore();
    jest.restoreAllMocks();
  });

  /** Builds the scenario of the variables on the node of the test, its source contracts deployed for real, waiting as told. */
  function build(
    variables: EvalScenarioVariables,
    waiting: ScenarioWaiting = {},
  ): Promise<BuiltEvalScenario> {
    return settleOnFakeClock(
      evalNodeScenario.buildEvalNodeScenario(variables, {
        url: NODE_URL,
        chainId: 1,
        escrowCreationCode: new Uint8Array([1]),
        expectedRuntimeCodeDigest: runtimeCodeDigest(new Uint8Array([1])),
        tokenCreationCode: new Uint8Array([2]),
        kvStoreCreationCode: new Uint8Array([3]),
        ...waiting,
      }),
    );
  }

  /** Sends what a run writes to its source through a capability of the source, in the order the anchor writes it, and says at what pauses their receipts were read. */
  async function closesAtPausesOf(
    contract: MigrationCapableContract,
  ): Promise<number[]> {
    const before = node.requests.length;
    await settleOnFakeClock(contract.decommission());
    await settleOnFakeClock(contract.probeWrite());
    return receiptPausesOn(node.requests.slice(before));
  }

  test.each([
    {
      said: "by default: 2 ms, and ten seconds",
      waiting: {},
      pause: 2,
      wait: 10_000,
      readings: 5_000,
    },
    {
      said: "by the minute the factory of a cell asks for",
      waiting: { receiptWaitMs: 60_000 },
      pause: 2,
      wait: 60_000,
      readings: 30_000,
    },
    {
      said: "by the value a caller names",
      waiting: { receiptPauseMs: 7, receiptWaitMs: 5_000 },
      pause: 7,
      wait: 5_000,
      readings: 715,
    },
  ])(
    "a token: its deployment and the capability of its source are told the same waiting as the escrow, $said",
    async ({ waiting, pause, wait, readings }) => {
      const clients = watchClients();
      const escrowDeployed = stubEscrowDeployment();

      const scenario = await build(TOKEN_VARIABLES, waiting);

      // The escrow of the target: the pause, and as many readings as the
      // wait holds.
      expect(escrowDeployed).toHaveBeenCalledWith(
        expect.objectContaining({
          receiptPauseMs: pause,
          receiptAttempts: readings,
        }),
        expect.anything(),
      );
      // Every client of the scenario was told the same: the seeding, the
      // deployment of the source contract, the token as it was deployed,
      // and the capability the registry builds over the source, through
      // which a run writes. None of them keeps the defaults of a client.
      expect(clients.length).toBeGreaterThanOrEqual(4);
      for (const client of clients) {
        expect(client).toMatchObject({
          url: NODE_URL,
          chainId: 1,
          receiptPauseMs: pause,
          receiptAttempts: readings,
        });
        // Told no transport, a client keeps the global fetch, as the
        // capability the registry builds always does.
        expect(client.transport ?? "fetch").toBe("fetch");
      }
      // The facade of the node says the same waiting.
      const facade = scenario.target.facade;
      if (facade.kind !== "node") {
        throw new Error("expected the facade of a node");
      }
      expect(facade.receiptWaiting).toEqual({
        receiptPauseMs: pause,
        receiptWaitMs: wait,
      });
      // What a run writes to its source is read again at the pause of the
      // scenario: the decommission, then the probe write.
      const [token] = scenario.token?.tokens ?? [];
      if (token === undefined) {
        throw new Error("expected the token of the scenario");
      }
      const source = scenario.source.capability(
        token.namespace,
        NODE_ISSUER.address,
      );
      expect(await closesAtPausesOf(source)).toEqual([
        pause,
        pause,
        pause,
        pause,
      ]);
    },
  );

  test("a KV namespace of the oracle likewise: its deployment and the capability of its source are told the same waiting as the escrow", async () => {
    const clients = watchClients();
    const escrowDeployed = stubEscrowDeployment();

    const scenario = await build(ORACLE_VARIABLES);

    expect(escrowDeployed).toHaveBeenCalledWith(
      expect.objectContaining({ receiptPauseMs: 2, receiptAttempts: 5_000 }),
      expect.anything(),
    );
    expect(clients.length).toBeGreaterThanOrEqual(4);
    for (const client of clients) {
      expect(client).toMatchObject({
        url: NODE_URL,
        chainId: 1,
        receiptPauseMs: 2,
        receiptAttempts: 5_000,
      });
      expect(client.transport ?? "fetch").toBe("fetch");
    }
    const [namespace] = scenario.sourceDescriptor.contracts.kv;
    if (namespace === undefined) {
      throw new Error("expected the namespace of the scenario");
    }
    const source = scenario.source.capability(
      namespace.name,
      NODE_ISSUER.address,
    );
    expect(await closesAtPausesOf(source)).toEqual([2, 2, 2, 2]);
  });
});

/** How a contract of a source is deployed on the node of the test: told a waiting, or told nothing. */
type DeploySource = (told: {
  readonly receiptWaiting?: ReceiptWaiting;
}) => Promise<JsonRpcCapability>;

/** The contracts of a source on a node, each with how it is deployed: told a waiting, or told nothing. */
const SOURCE_CONTRACTS: readonly {
  readonly name: string;
  readonly deploy: DeploySource;
}[] = [
  {
    name: "a token",
    deploy: (told) =>
      JsonRpcMigrationToken.deploy(
        {
          ledgerId: "source",
          url: NODE_URL,
          chainId: 1,
          issuer: NODE_ISSUER,
          probeRecipient: NODE_WRITER.address,
          deployer: NODE_ISSUER,
          ...told,
        },
        new Uint8Array(),
      ).then((deployed) => deployed.token),
  },
  {
    name: "a KV namespace",
    deploy: (told) =>
      JsonRpcKvNamespace.deploy(
        {
          ledgerId: "source",
          url: NODE_URL,
          chainId: 1,
          operator: NODE_ISSUER,
          deployer: NODE_ISSUER,
          ...told,
        },
        new Uint8Array(),
      ).then((deployed) => deployed.store),
  },
];

/** What a run writes to its source through a contract, in the order the anchor writes it: the decommission, then the probe write. */
const writesOf = (contract: {
  decommission(): Promise<unknown>;
  probeWrite(): Promise<unknown>;
}): (() => Promise<unknown>)[] => [
  () => contract.decommission(),
  () => contract.probeWrite(),
];

describe("The seeding of a token has one mint in flight: the next goes out once the node gave the receipt of the one before", () => {
  // The clock of the test moves only as the test turns it, and the node of
  // the test serves each receipt at its third reading: a mint sent before
  // the node served the receipt of the one before shows as a send with no
  // reading of a receipt in between.
  let node: ReturnType<typeof serveSlowNodeOverFetch>;
  /** The reading, counted from one, at which the node of the test serves a receipt. */
  const receiptAtReading = 3;
  beforeEach(() => {
    jest.useFakeTimers();
    node = serveSlowNodeOverFetch({
      deployer: NODE_ISSUER.address,
      receiptAtReading,
    });
    stubEscrowDeployment();
  });
  afterEach(() => {
    jest.useRealTimers();
    node.restore();
    jest.restoreAllMocks();
  });

  /** What the tests ask of the builder beside the waiting: how many transactions the seeding has in flight. */
  type SeedingOptions = Pick<
    Parameters<typeof evalNodeScenario.buildEvalNodeScenario>[1],
    "receiptPauseMs" | "receiptWaitMs" | "seedConcurrency"
  >;

  /** Builds the scenario of the variables on the node of the test, its source contracts deployed for real, as told. */
  function build(
    variables: EvalScenarioVariables,
    options: SeedingOptions = {},
  ): Promise<BuiltEvalScenario> {
    return settleOnFakeClock(
      evalNodeScenario.buildEvalNodeScenario(variables, {
        url: NODE_URL,
        chainId: 1,
        escrowCreationCode: new Uint8Array([1]),
        expectedRuntimeCodeDigest: runtimeCodeDigest(new Uint8Array([1])),
        tokenCreationCode: new Uint8Array([2]),
        kvStoreCreationCode: new Uint8Array([3]),
        ...options,
      }),
    );
  }

  /** The variables of a scenario of one token of a number of holders, on the node of the test. */
  const tokenOf = (holders: number): EvalScenarioVariables => ({
    ...TOKEN_VARIABLES,
    holdersPerContract: holders,
  });

  test("by default: each transaction of the scenario is sent once the node served the receipt of the one before, so no two were in flight together", async () => {
    const scenario = await build(tokenOf(6));

    // The six mints and the snapshot were sent and mined ...
    expect(scenario.sourceSeedTxCount).toBe(7);
    // ... the deployment of the token before them: one send at a time, each
    // followed by the readings of its receipt up to the one that served it.
    expect(
      node.requests.filter(
        (request) => request.method === "eth_sendRawTransaction",
      ),
    ).toHaveLength(8);
    expect(sendsInFlightTogether(node.requests, receiptAtReading)).toBe(0);
  });

  test("told a number by the caller, that many mints are in flight together, and no more", async () => {
    await build(tokenOf(6), { seedConcurrency: 3 });

    // Three runners take the first three mints together: two sends follow
    // another with no receipt served in between. Each mint after them goes
    // out once the node served the receipt of one of the three.
    const together = sendsInFlightTogether(node.requests, receiptAtReading);
    expect(together).toBeGreaterThan(0);
    expect(together).toBeLessThanOrEqual(2);
  });
});

describe("A source contract told no waiting keeps the defaults of a client of the node; told one, it takes it", () => {
  // The clock of the test moves only as the test turns it; the node of the
  // test serves each receipt at the third reading, unless a test serves the
  // node afresh.
  let node: ReturnType<typeof serveSlowNodeOverFetch>;
  beforeEach(() => {
    jest.useFakeTimers();
    node = serveSlowNodeOverFetch({
      deployer: NODE_ISSUER.address,
      receiptAtReading: 3,
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    node.restore();
  });

  /** Serves the node of the test afresh, each receipt at the reading given. */
  function serveNodeAgain(receiptAtReading: number): void {
    node.restore();
    node = serveSlowNodeOverFetch({
      deployer: NODE_ISSUER.address,
      receiptAtReading,
    });
  }

  test.each(SOURCE_CONTRACTS)(
    "told nothing, $name has its deployment, its decommission and its probe write read every 50 ms, for three readings",
    async ({ deploy }) => {
      const contract = await settleOnFakeClock(deploy({}));
      expect(receiptReadingsAt(node.requests)).toEqual([0, 50, 100]);
      for (const write of writesOf(contract)) {
        const before = node.requests.length;
        await settleOnFakeClock(write());
        expect(receiptReadingsAt(node.requests, before)).toEqual([0, 50, 100]);
      }
    },
  );

  test.each(SOURCE_CONTRACTS)(
    "told nothing, $name loses a transaction whose receipt comes after the 200 readings a client allows",
    async ({ deploy }) => {
      serveNodeAgain(201);
      const deployment = settleOnFakeClock(deploy({}));
      await expect(deployment).rejects.toThrow(
        /^evm: no receipt for 0x[0-9a-f]{64} after 200 attempts$/,
      );
      const readings = receiptReadingsAt(node.requests);
      expect(readings).toHaveLength(200);
      expect(readings[199]).toBe(9_950);
    },
  );

  test.each(SOURCE_CONTRACTS)(
    "told a waiting, $name takes it: the pause it names, and readings for as long as its wait",
    async ({ deploy }) => {
      serveNodeAgain(201);
      const contract = await settleOnFakeClock(
        deploy({
          receiptWaiting: { receiptPauseMs: 2, receiptWaitMs: 60_000 },
        }),
      );
      // The deployment was read one more time than a client allows by
      // default, 2 ms apart: at 400 ms on the clock. What the contract sends
      // afterwards is read as long: each write one reading past the 200 a
      // client allows.
      const readings = receiptReadingsAt(node.requests);
      expect(readings).toHaveLength(201);
      expect(readings[200]).toBe(400);
      for (const write of writesOf(contract)) {
        const before = node.requests.length;
        await settleOnFakeClock(write());
        const ofWrite = receiptReadingsAt(node.requests, before);
        expect(ofWrite).toHaveLength(201);
        expect(ofWrite[200]).toBe(400);
      }
    },
  );

  test.each(SOURCE_CONTRACTS)(
    "refuses a waiting that is not a positive pause and a positive wait before anything reaches the node: $name",
    async ({ deploy }) => {
      for (const receiptWaiting of [
        { receiptPauseMs: 0, receiptWaitMs: 60_000 },
        { receiptPauseMs: 2, receiptWaitMs: 0 },
        { receiptPauseMs: Number.NaN, receiptWaitMs: 60_000 },
        { receiptPauseMs: 2, receiptWaitMs: Number.POSITIVE_INFINITY },
      ]) {
        const deployment = settleOnFakeClock(deploy({ receiptWaiting }));
        await expect(deployment).rejects.toThrow(
          "evm: the waiting for a receipt is a positive pause and a positive number of milliseconds to read for",
        );
      }
      expect(node.requests).toEqual([]);
    },
  );
});

describe("The capabilities the registry builds over a node take the waiting of the binding", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("told one, each tells its client the pause and the readings; told none, each leaves its client to the defaults of a client, as before", () => {
    const descriptor: LedgerDescriptor = {
      kind: "besu",
      ledgerId: "node-source",
      endpoints: [NODE_URL],
      contracts: {
        kv: [
          {
            name: "satp-oracle",
            contractId: "ares-kv-satp-oracle",
            address: `0x${"11".repeat(20)}`,
          },
        ],
        tokens: [
          {
            name: "ares-token",
            contractId: "ares-token",
            address: `0x${"12".repeat(20)}`,
            issuer: NODE_ISSUER.address,
          },
        ],
        escrow: { contractId: "AresEscrow" },
      },
    };
    const binding: NodeLedgerBinding = {
      url: NODE_URL,
      chainId: 1,
      operator: NODE_ISSUER,
      probeRecipient: NODE_WRITER.address,
    };
    // Told nothing, a binding outside the evaluation: the clients are told
    // neither a pause nor a count of readings.
    const untold = watchClients();
    nodeAdapterSetFor(descriptor, binding);
    expect(untold).toEqual([
      { url: NODE_URL, chainId: 1 },
      { url: NODE_URL, chainId: 1 },
    ]);
    jest.restoreAllMocks();
    // Told the waiting of a scenario: the namespace and the token alike.
    const told = watchClients();
    nodeAdapterSetFor(descriptor, {
      ...binding,
      receiptWaiting: { receiptPauseMs: 2, receiptWaitMs: 60_000 },
    });
    expect(told).toEqual([
      { url: NODE_URL, chainId: 1, receiptPauseMs: 2, receiptAttempts: 30_000 },
      { url: NODE_URL, chainId: 1, receiptPauseMs: 2, receiptAttempts: 30_000 },
    ]);
  });
});

describe("The readings a waiting holds: enough to cover its wait, rounded up, and one at the least", () => {
  test("the wait over the pause, rounded up: a wait that ends between two readings is read to its end", () => {
    // What the escrow, the store and the source contracts are told above,
    // each as a client of the node takes it.
    expect(receiptAttemptsOf({ receiptPauseMs: 50, receiptWaitMs: 200 })).toBe(
      4,
    );
    expect(receiptAttemptsOf({ receiptPauseMs: 50, receiptWaitMs: 201 })).toBe(
      5,
    );
    expect(receiptAttemptsOf({ receiptPauseMs: 7, receiptWaitMs: 5_000 })).toBe(
      715,
    );
    expect(
      receiptAttemptsOf({ receiptPauseMs: 2, receiptWaitMs: 60_000 }),
    ).toBe(30_000);
  });

  test("one reading at the least, whatever the wait: shorter than a pause, nothing, or less than nothing", () => {
    expect(receiptAttemptsOf({ receiptPauseMs: 50, receiptWaitMs: 1 })).toBe(1);
    expect(receiptAttemptsOf({ receiptPauseMs: 50, receiptWaitMs: 0 })).toBe(1);
    expect(receiptAttemptsOf({ receiptPauseMs: 50, receiptWaitMs: -20 })).toBe(
      1,
    );
  });
});
