/*
 * The baseline of a run on a local EVM node: the migration a single
 * trusted operator runs (baseline.ts) over the source the run read, which
 * the report of the cell holds its runs against. It is the lower bound of
 * what moving that state costs: the same state, copied without views,
 * proofs, signatures, a quorum or an escrow.
 *
 * The baseline reads the state of every contract of the source at the
 * cut-off height of the run, straight through its capability, without a
 * view and without a proof, under the keys of the scope, and writes it to
 * a plain store (AresPlainStore) it deploys on the node for that alone,
 * one transaction per key. It runs once the run is over: the run closed
 * the source, and the state at the cut-off height is history, which the
 * node still serves.
 *
 * The store waits for the receipt of each write as the escrow of the run
 * waited for its transactions: the pause between two readings and the wait
 * are read off the facade of the node, which carries what the scenario used.
 * Timed beside the run, the baseline has to wait as the run does, or its
 * time would measure the waiting more than the writing. Its requests reach
 * the node as those of the escrow of the run do, for the same reason.
 *
 * The deployment of the store is not timed; the baseline is the copy. The
 * reading of the store back is neither: the keys are read several to a
 * request, what took a request a key before.
 */

import {
  BaselineSource,
  runBaselineMigration,
} from "../../../../main/typescript/migration/baseline";
import { AresRunOutcome } from "../../../../main/typescript/protocol/run";
import { capabilitySourceOf } from "../../../../main/typescript/ledgers/adapter-registry";
import { parseFabricGetAllOutput } from "../../../../main/typescript/ledgers/fabric/fabric-client";
import { namespacedKey } from "../../../../main/typescript/ledgers/simulated/simulated-kv-core";
import { BuiltEvalScenario } from "../scenarios/eval-scenario";
import {
  NODE_READ_BATCH_SIZE,
  nodeAccount,
} from "../scenarios/eval-node-scenario";
import { JsonRpcKvStore } from "../../../../main/typescript/ledgers/evm/json-rpc-kv-store";
import { JsonRpcMigrationToken } from "../../../../main/typescript/ledgers/evm/json-rpc-capable";
import {
  contractCreationCode,
  plainStoreCreationCode,
} from "../../utils/local-evm-node";

/** The outcome of a run that committed: a baseline is taken after a run, never without one. */
type CommittedRun = Extract<AresRunOutcome, { status: "committed" }>;

/** What the single-operator baseline cost over the source of one run on a node. */
export interface EvalBaselineResult {
  /**
   * How long the baseline took end to end, in milliseconds: from its
   * first read of the source to the receipt of its last write. The
   * deployment of the store is outside.
   */
  readonly latencyMs: number;
  /** The entries of the state it copied: those of the scope. */
  readonly entries: number;
  /** The transactions it wrote: one per entry. */
  readonly txCount: number;
  /** The gas of those transactions, by their receipts. */
  readonly gasTotal: number;
  /**
   * Whether the store holds the scope of the migration after the baseline,
   * key for key and value for value, and wrote no other key.
   */
  readonly finalStateEqualsScope: boolean;
  /** Native ERC-20 single-operator mint baseline latency (ms), when `ASSET=token`. */
  readonly tokenLatencyMs?: number;
  /** Native ERC-20 single-operator mint baseline total gas, when `ASSET=token`. */
  readonly tokenGasTotal?: number;
}

/**
 * The source of the baseline over the contracts of a scenario on a node:
 * the state of each contract at a height as its capability reads it
 * (capability.ts), without a view and without a proof, under the keys of
 * the scope. One token alone is the whole source and keeps the keys of its
 * holders as they are; several contracts qualify theirs by name, since an
 * address may hold several tokens, and a namespace qualifies its keys
 * always (capabilitySourceOf). So the state the baseline reads is the
 * scope, key for key: what the scenario expects its target to hold.
 */
export function baselineSourceOf(scenario: BuiltEvalScenario): BaselineSource {
  if (scenario.source.facade.kind === "fabric") {
    const fabricFacade = scenario.source.facade.fabric;
    return {
      ledgerId: scenario.source.ledgerId,
      readState: async (height) => {
        const state = new Map<string, string>();
        for (const deployment of scenario.sourceDescriptor.contracts.kv) {
          const response = await fabricFacade.transact({
            channelName: deployment.channelName ?? "mychannel",
            contractName: deployment.contractId,
            invocationType: "CALL",
            methodName: "GetAll",
            atHeight: height,
            params: [],
          });
          const parsed = parseFabricGetAllOutput(response.functionOutput);
          for (const [key, value] of Object.entries(parsed.entries)) {
            state.set(namespacedKey(deployment.name, key), value);
          }
        }
        return state;
      },
    };
  }
  const operator = nodeAccount("issuer").address;
  const namespaces = scenario.sourceDescriptor.contracts.kv.map(
    (deployment) => ({
      domain: deployment.name,
      contract: scenario.source.capability(deployment.name, operator),
    }),
  );
  const tokens = (scenario.token?.tokens ?? []).map((token) => ({
    domain: token.namespace,
    contract: scenario.source.capability(token.namespace, operator),
  }));
  const wholeSource = "contract" in capabilitySourceOf({ namespaces, tokens });
  return {
    ledgerId: scenario.source.ledgerId,
    readState: async (height) => {
      const state = new Map<string, string>();
      for (const { domain, contract } of [...namespaces, ...tokens]) {
        for (const [key, value] of (await contract.state(height)).entries) {
          state.set(wholeSource ? key : `${domain}/${key}`, value);
        }
      }
      return state;
    },
  };
}

/**
 * Takes the baseline of a run that committed on a local EVM node: deploys
 * a plain store on the node, in the writer's name, waiting for the receipt
 * of every write as the escrow of the run waited for its transactions; times
 * the migration a single operator runs from the source of the scenario at
 * the cut-off height of the run into that store, one transaction per key;
 * then reads the store back, key by key, and says whether it holds what the
 * scenario expects its target to hold.
 */
export async function measureNodeBaseline(
  scenario: BuiltEvalScenario,
  committed: CommittedRun,
): Promise<EvalBaselineResult> {
  const facade = scenario.target.facade;
  if (facade.kind !== "node") {
    throw new Error(
      `measureNodeBaseline: the target of the scenario is not a ledger on a node (${scenario.target.facade.kind})`,
    );
  }
  // How the scenario waited for a receipt is on the facade of its node. A
  // node that says none gives the baseline no way to wait as the run did:
  // it would fall back to another pause and time that instead.
  const { receiptWaiting } = facade;
  if (receiptWaiting === undefined) {
    throw new Error(
      `measureNodeBaseline: the node of the scenario (${facade.url}) says not how it waits for the receipt of a transaction, so the baseline cannot wait as the escrow of the run did`,
    );
  }
  const { store } = await JsonRpcKvStore.deploy(
    {
      ledgerId: scenario.target.ledgerId,
      url: facade.url,
      chainId: facade.chainId,
      writer: nodeAccount("writer"),
      transport: scenario.measuredTransport ?? "fetch",
      receiptWaiting,
      readBatchSize: NODE_READ_BATCH_SIZE,
    },
    plainStoreCreationCode(),
  );
  // The run read the source at its cut-off height: the baseline reads the
  // same state, where the run left it. Timed from the first read of the
  // source to the receipt of the last write.
  const height = committed.evidence.config.cutoffHeight;
  const source = baselineSourceOf(scenario);
  const startedNs = process.hrtime.bigint();
  const { state } = await runBaselineMigration({
    source,
    target: store,
    height,
  });
  const latencyMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;
  const receipts = store.writeReceipts();
  const scope = scenario.expectedFinalState;
  // The store holds the scope when it wrote as many keys as the scope
  // names, and serves each of them the value the scope holds.
  const keys = Object.keys(scope);
  const served = await store.getMany(keys);
  const finalStateEqualsScope =
    receipts.length === keys.length &&
    keys.every((key, index) => served[index] === scope[key]);

  // Native ERC-20 baseline series (Part G): when migrating tokens on a local
  // node, measure direct single-operator `mint(holder, balance)` onto fresh
  // target ERC-20 contracts without an escrow.
  let tokenLatencyMs: number | undefined;
  let tokenGasTotal: number | undefined;
  if (scenario.token !== null) {
    try {
      const tokenCode = contractCreationCode("AresMigrationToken");
      const writer = nodeAccount("writer");
      const targetTokens: JsonRpcMigrationToken[] = [];
      for (let i = 0; i < scenario.token.tokens.length; i += 1) {
        const deployed = await JsonRpcMigrationToken.deploy(
          {
            ledgerId: scenario.target.ledgerId,
            url: facade.url,
            chainId: facade.chainId,
            deployer: writer,
            issuer: writer,
            probeRecipient: nodeAccount("issuer").address,
            receiptWaiting,
          },
          tokenCode,
        );
        targetTokens.push(deployed.token);
      }
      const tokenStartNs = process.hrtime.bigint();
      let mintedGas = 0;
      for (let tIdx = 0; tIdx < scenario.token.tokens.length; tIdx += 1) {
        const srcToken = scenario.token.tokens[tIdx];
        const dstToken = targetTokens[tIdx];
        for (const holder of srcToken.holders) {
          const mintReceipt = await dstToken.mint(
            holder.address,
            holder.balance,
          );
          mintedGas += Number(mintReceipt.gasUsed);
        }
      }
      tokenLatencyMs =
        Number(process.hrtime.bigint() - tokenStartNs) / 1_000_000;
      tokenGasTotal = mintedGas;
    } catch {
      // Leave optional native ERC-20 baseline omitted when mock RPC nodes
      // in unit tests serve only AresPlainStore selectors.
    }
  }

  return {
    latencyMs,
    entries: state.size,
    txCount: receipts.length,
    gasTotal: receipts.reduce(
      (sum, receipt) => sum + Number(receipt.gasUsed),
      0,
    ),
    finalStateEqualsScope,
    ...(tokenLatencyMs === undefined ? {} : { tokenLatencyMs }),
    ...(tokenGasTotal === undefined ? {} : { tokenGasTotal }),
  };
}
