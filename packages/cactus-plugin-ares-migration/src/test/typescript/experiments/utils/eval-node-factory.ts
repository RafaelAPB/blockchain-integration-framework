/*
 * The scenario factory of a cell on a local EVM node: what the default
 * factory of the reporter builds when LEDGER=node.
 *
 * Each call starts a fresh node (Foundry's anvil), gives a balance to the
 * deterministic accounts of the scenario, builds the scenario over the node
 * through buildEvalNodeScenario, and hands the node back with the scenario:
 * its `dispose` stops the node. A fresh node per run keeps the runs of a
 * cell comparable. On a node that several scenarios share, a run slows down
 * as the state of the node grows, and the runs would measure the node as
 * much as the protocol.
 *
 * The node needs anvil and the compiled contracts (`yarn run
 * build:contracts`). Without either, the factory fails before it starts a
 * node, with a message that names what is missing.
 *
 * A caller that holds a node of its own, a suite for one, passes it in
 * `node`: the factory then uses that node, funds the accounts as usual, and
 * leaves the node to the caller, who stops it.
 *
 * A scenario of the factory waits a minute for the receipt of a
 * transaction (RECEIPT_WAIT_MS), where the builder allows ten seconds on
 * its own: a cell of the evaluation may run on a machine busy with other
 * work, and a transaction that is slow must not fail it.
 *
 * The requests of a slot that no measured number passes through, those of
 * the seeding for one, reach the node over the connections the http module
 * of Node keeps open (NODE_TRANSPORT), where the builder alone leaves them
 * to the global fetch: the same request costs about a third there, and
 * what is sent, what is read and how a receipt is waited for are the same
 * over the two.
 *
 * The requests that a reported number passes through, those of the escrow
 * of a run and of the baseline beside it, keep the global fetch
 * (NODE_MEASURED_TRANSPORT): every figure the reports hold so far was
 * measured through it, and a run whose requests are answered sooner
 * measures lower. A cell whose reports accept that names the other
 * transport in its scenario options, and may let the run batch its reads
 * too (readBatchSize).
 */

import { existsSync } from "fs";

import {
  BuiltEvalScenario,
  EvalScenarioVariables,
  evalMemberIdsOf,
} from "../scenarios/eval-scenario";
import {
  EvalNodeScenarioOptions,
  buildEvalNodeScenario,
  nodeAccount,
  nodeMemberSigner,
} from "../scenarios/eval-node-scenario";
import {
  JsonRpcClient,
  JsonRpcTransport,
} from "../../../../main/typescript/ledgers/evm/json-rpc-client";
import {
  ESCROW_ARTIFACT_PATH,
  LocalEvmNode,
  contractCreationCode,
  escrowCreationCode,
  findAnvil,
  fund,
  startLocalEvmNode,
} from "../../utils/local-evm-node";

export interface NodeScenarioFactoryOptions {
  /**
   * A local node the caller started. When it is given, the factory builds
   * over it and the scenario it returns has no `dispose`: the node is the
   * caller's to stop.
   */
  readonly node?: LocalEvmNode;
  /** What else the builder takes: the confirmation buffer, the seeding, the receipt readings. */
  readonly scenario?: Omit<
    EvalNodeScenarioOptions,
    | "url"
    | "chainId"
    | "escrowCreationCode"
    | "tokenCreationCode"
    | "kvStoreCreationCode"
  >;
}

/** The balance the factory gives to each account of a scenario, in ether. A local node mints it; no network is involved. */
const ACCOUNT_BALANCE_ETHER = 1_000n;

/**
 * How long the factory lets the readings of a receipt go on, in
 * milliseconds: a minute, where the builder of a scenario allows ten
 * seconds on its own. On a machine busy with other work the node can take
 * longer than that to mine a transaction: a slow one must not fail the
 * cell, and a lost one is reported a minute later. The facade of the node
 * carries the wait, so that the baseline of the cell waits the same.
 */
export const RECEIPT_WAIT_MS = 60_000;

/**
 * How the requests of a slot that no measured number passes through reach
 * the node: over the connections the http module of Node keeps open. The
 * same request to a local node costs about a third of what the global
 * fetch costs, and the seeding of a thousand entries is almost three
 * thousand of them.
 */
export const NODE_TRANSPORT: JsonRpcTransport = "http";

/**
 * How the requests that a reported number passes through reach the node:
 * those of the escrow of a run, of its claims and of the baseline beside
 * it. The global fetch, through which every figure of the reports so far
 * was measured; over the kept connections the same run is answered sooner
 * and would measure lower.
 */
export const NODE_MEASURED_TRANSPORT: JsonRpcTransport = "fetch";

/** The accounts of a scenario that send transactions on the node: the issuer, the writer, and the account of every member. */
function sendingAccounts(variables: EvalScenarioVariables): readonly {
  readonly address: string;
}[] {
  return [
    nodeAccount("issuer"),
    nodeAccount("writer"),
    ...evalMemberIdsOf(variables.committeeSize).map(nodeMemberSigner),
  ];
}

/** Throws, before a node is started, when the node cannot run a scenario: anvil absent, or the contracts not compiled. */
function requireNodePrerequisites(): void {
  if (findAnvil() === null) {
    throw new Error(
      "a cell on the local node needs anvil (Foundry) on the PATH; the simulated pair needs nothing",
    );
  }
  if (!existsSync(ESCROW_ARTIFACT_PATH)) {
    throw new Error(
      "a cell on the local node needs the compiled contracts: run `yarn run build:contracts` first",
    );
  }
}

/**
 * Builds the scenario of a cell on a local EVM node. With a node of its
 * own, the factory starts one per call; when the build fails, it stops the
 * node it started, so that nothing stays behind.
 */
export async function nodeScenarioFactory(
  variables: EvalScenarioVariables,
  options: NodeScenarioFactoryOptions = {},
): Promise<BuiltEvalScenario> {
  const ownNode = options.node === undefined;
  if (ownNode) {
    requireNodePrerequisites();
  }
  const estimatedEntries =
    (variables.asset ?? "oracle") === "token"
      ? (variables.holdersPerContract ?? 10) * variables.contracts
      : variables.keys + variables.contracts;
  const node: LocalEvmNode =
    options.node ??
    (await startLocalEvmNode(
      undefined,
      estimatedEntries >= 1_000
        ? { maxPersistedStates: Math.max(4_096, estimatedEntries * 3) }
        : undefined,
    ));
  try {
    const rpc = new JsonRpcClient({ url: node.url });
    for (const account of sendingAccounts(variables)) {
      await fund(rpc, account.address, ACCOUNT_BALANCE_ETHER);
    }
    const scenario = await buildEvalNodeScenario(variables, {
      url: node.url,
      chainId: node.chainId,
      escrowCreationCode: escrowCreationCode(),
      tokenCreationCode: contractCreationCode("AresMigrationToken"),
      kvStoreCreationCode: contractCreationCode("AresKVStore"),
      transport: NODE_TRANSPORT,
      measuredTransport: NODE_MEASURED_TRANSPORT,
      receiptWaitMs: RECEIPT_WAIT_MS,
      ...options.scenario,
    });
    if (!ownNode) {
      return scenario;
    }
    return {
      ...scenario,
      dispose: async () => {
        await node.stop();
      },
    };
  } catch (error) {
    if (ownNode) {
      await node.stop();
    }
    throw error;
  }
}
