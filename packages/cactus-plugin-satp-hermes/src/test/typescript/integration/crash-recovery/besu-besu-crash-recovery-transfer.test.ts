/**
 * End-to-end crash recovery between two gateways, each a production
 * CrashManager with its own Temporal worker, local log and HTTP server
 * hosting its crash handler. The test only writes local log rows, sets up
 * ledger state and starts the gateways; it never starts or signals a
 * workflow.
 *
 *   1) The client gateway restarts with a session it crashed in. It rebuilds
 *      the session from its log and runs RECOVER, RECOVER-UPDATE,
 *      RECOVER-UPDATE-ACK and RECOVER-SUCCESS with the server gateway
 *      (draft-belchior-satp-gateway-recovery-06 §5.1).
 *   2) The client gateway locked an asset on Besu and the server gateway
 *      stays silent past the session timeout. The client unlocks the asset
 *      on the ledger and runs ROLLBACK and ROLLBACK-ACK with the server
 *      (§5.2). The owner's balance proves the unlock ran.
 *   3) The server gateway restarts with a session it crashed in and runs
 *      the same recovery exchange as the crashed gateway: recovery does not
 *      depend on which side of the transfer crashed.
 */
import "jest-extended";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import os from "node:os";
import path from "path";
import fs from "node:fs";
import express from "express";
import { expressConnectMiddleware } from "@connectrpc/connect-express";
import {
  JsObjectSigner,
  LogLevelDesc,
  LoggerProvider,
  Secp256k1Keys,
} from "@hyperledger-cacti/cactus-common";
import {
  pruneDockerContainersIfGithubAction,
  Containers,
} from "@hyperledger-cacti/cactus-test-tooling";
import {
  ClaimFormat,
  NetworkIdSchema,
  TokenType,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import {
  ERCTokenStandard,
  TokenType as TokenTypeMain,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import { create } from "@bufbuild/protobuf";
import { stringify as safeStableStringify } from "safe-stable-stringify";
import type { WorkflowClient } from "@temporalio/client";
import {
  MessageStagesHashesSchema,
  SessionDataSchema,
  Stage0HashesSchema,
  Stage1HashesSchema,
  Stage2HashesSchema,
  State,
  Type,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { BesuTestEnvironment, cleanupEnvs, runCleanup } from "../../test-utils";
import {
  startTemporalForTests,
  type ITemporalForTests,
} from "../../temporal-for-tests";
import { SupportedContractTypes as SupportedBesuContractTypes } from "../../environments/besu-test-environment";
import { LedgerType } from "@hyperledger-cacti/cactus-core-api";
import { EthContractInvocationType } from "@hyperledger-cacti/cactus-plugin-ledger-connector-besu";
import { Knex, knex } from "knex";
import { v4 as uuidv4 } from "uuid";
import { EvmFungibleAsset } from "../../../../main/typescript/cross-chain-mechanisms/bridge/ontology/assets/evm-asset";
import type { Amount } from "../../../../main/typescript/cross-chain-mechanisms/bridge/ontology/assets/asset";
import { BridgeManager } from "../../../../main/typescript/cross-chain-mechanisms/bridge/bridge-manager";
import { KnexLocalLogRepository as LocalLogRepository } from "../../../../main/typescript/database/repository/knex-local-log-repository";
import { createMigrationSource } from "../../../../main/typescript/database/knex-migration-source";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import { assetToProto } from "../../../../main/typescript/core/stage-services/service-utils";
import type { CrashRecoveryHandler } from "../../../../main/typescript/core/crash-management/crash-handler";
import {
  CrashManager,
  type ICrashRecoveryManagerOptions,
} from "../../../../main/typescript/services/gateway/crash-manager";
import { rollbackWorkflowId } from "../../../../main/typescript/temporal/workflow-ids";
import { GatewayOrchestrator } from "../../../../main/typescript/services/gateway/gateway-orchestrator";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import type {
  Address,
  GatewayIdentity,
} from "../../../../main/typescript/core/types";
import {
  COUNTERPARTY_LOG_TYPE_PREFIX,
  SupportedSigningAlgorithms,
} from "../../../../main/typescript/core/types";
import {
  SATP_CORE_VERSION,
  SATP_ARCHITECTURE_VERSION,
  SATP_CRASH_VERSION,
} from "../../../../main/typescript/core/constants";
import { getSatpLogKey } from "../../../../main/typescript/utils/gateway-utils";
import type { SessionData } from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";

const logLevel: LogLevelDesc = "INFO";
const log = LoggerProvider.getOrCreate({
  level: logLevel,
  label: "SATP-Hermes crash-recovery e2e",
});

const TIMEOUT = 900_000; // 15 minutes

// The client gateway serves the Besu ledger; the server gateway is reached
// through this id. Each gateway resolves its channel to the other by the
// counterparty's network id in the session.
const SERVER_NETWORK_ID = `${BesuTestEnvironment.BESU_NETWORK_ID}-server`;
const TASK_QUEUE_BASE = "satp-crash-recovery-e2e";

const SQLITE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "satp-e2e-"));
const sqliteFiles: string[] = [];

let besuEnv: BesuTestEnvironment;
let temporal: ITemporalForTests;
let monitorService: MonitorService;
let bridgeManager: BridgeManager;
const knexClients: Knex[] = [];
const httpServers: Server[] = [];
let workflowClient: WorkflowClient;

const networkId = {
  id: BesuTestEnvironment.BESU_NETWORK_ID,
  ledgerType: LedgerType.Besu2X,
};

function makeFungibleAsset(amount: number): EvmFungibleAsset {
  return {
    id: besuEnv.defaultAsset.id,
    referenceId: besuEnv.defaultAsset.referenceId,
    type: TokenType.NONSTANDARD_FUNGIBLE,
    owner: besuEnv.getTestOwnerAccount(),
    contractName: besuEnv.defaultAsset.contractName,
    contractAddress: besuEnv.getTestFungibleContractAddress(),
    network: networkId,
    amount: amount as Amount,
    ercTokenStandard: ERCTokenStandard.ERC_TOKEN_STANDARD_ERC20,
  } as EvmFungibleAsset;
}

async function assertOwnerBalance(amount: number): Promise<void> {
  const response = await besuEnv["connector"].invokeContract({
    contractName: besuEnv.getTestFungibleContractName(),
    contractAddress: besuEnv.getTestFungibleContractAddress(),
    contractAbi: besuEnv.getTestFungibleContractAbi(),
    invocationType: EthContractInvocationType.Call,
    methodName: "balanceOf",
    params: [besuEnv.getTestOwnerAccount()],
    signingCredential: besuEnv.getTestOwnerSigningCredential(),
  });
  expect(String(response?.callOutput)).toBe(String(amount));
}

/**
 * A fresh local log DB on its own SQLite file, migrated, returned as the
 * production repository. Mirrors knexLocalInstance but isolated per side.
 */
async function makeLocalLogRepository(
  label: string,
): Promise<LocalLogRepository> {
  const migrationSource = await createMigrationSource();
  const filename = path.join(SQLITE_DIR, `.e2e-${label}-${uuidv4()}.sqlite3`);
  sqliteFiles.push(filename);
  const config = {
    client: "sqlite3",
    connection: { filename },
  } as Knex.Config;
  const knexClient = knex({
    ...config,
    migrations: { migrationSource },
  });
  await knexClient.migrate.latest();
  knexClients.push(knexClient);
  return new LocalLogRepository(config);
}

function makeKeyPair(): { signer: JsObjectSigner; pubKeyHex: string } {
  const keyPairs = Secp256k1Keys.generateKeyPairsBuffer();
  return {
    signer: new JsObjectSigner({
      privateKey: new Uint8Array(keyPairs.privateKey),
    }),
    pubKeyHex: Buffer.from(keyPairs.publicKey).toString("hex"),
  };
}

function makeGatewayIdentity(
  id: string,
  pubKeyHex: string,
  connectedDLTs: Array<{ id: string; ledgerType: LedgerType }>,
): GatewayIdentity {
  return {
    id,
    version: [
      {
        Core: SATP_CORE_VERSION,
        Architecture: SATP_ARCHITECTURE_VERSION,
        Crash: SATP_CRASH_VERSION,
      },
    ],
    address: "http://localhost" as Address,
    gatewayServerPort: 0, // replaced with the ephemeral port before use
    gatewayClientPort: 0,
    connectedDLTs,
    identificationCredential: {
      signingAlgorithm: SupportedSigningAlgorithms.SECP256K1,
      pubKey: pubKeyHex,
    },
  };
}

/**
 * Hosts a production CrashRecoveryHandler on a real express + connect-rpc
 * HTTP server under /crash — exactly how gateway-orchestrator mounts it.
 */
function startCrashServer(handler: CrashRecoveryHandler): Promise<Server> {
  const app = express();
  app.use(
    expressConnectMiddleware({
      routes: handler.setupRouter.bind(handler),
      requestPathPrefix: "/crash",
    }),
  );
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

/** Stage-2 crash hashes: stage 0 + stage 1 (INIT-ACCEPT path) complete. */
function stage2CrashHashes() {
  return create(MessageStagesHashesSchema, {
    stage0: create(Stage0HashesSchema, {
      newSessionRequestMessageHash: "hash",
      newSessionResponseMessageHash: "hash",
      preSatpTransferRequestMessageHash: "hash",
      preSatpTransferResponseMessageHash: "hash",
    }),
    stage1: create(Stage1HashesSchema, {
      transferProposalRequestMessageHash: "hash",
      transferProposalReceiptMessageHash: "hash",
      transferCommenceRequestMessageHash: "hash",
      transferCommenceResponseMessageHash: "hash",
    }),
    stage2: create(Stage2HashesSchema, {
      lockAssertionRequestMessageHash: "hash",
    }),
  });
}

async function waitFor(
  cond: () => Promise<boolean> | boolean,
  timeoutMs: number,
  intervalMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor: condition not met within ${timeoutMs} ms`);
}

/**
 * The gateway under test gives up on a silent counterparty after five
 * seconds. The other one waits ten minutes, so it never acts on its own.
 */
const ACTING_TIMEOUT_MS = 5_000;
const PASSIVE_TIMEOUT_MS = 600_000;
/** Older than the session timeout: the counterparty has been silent. */
const stale = () => String(Date.now() - 60_000);

/**
 * One side's view of a session that stopped in stage 2, after the lock
 * assertion was sent.
 */
function makeSessionSnapshot(
  role: Type.CLIENT | Type.SERVER,
  ids: { sessionId: string; contextId: string },
  pubKeys: { client: string; server: string },
): SessionData {
  return create(SessionDataSchema, {
    id: ids.sessionId,
    transferContextId: ids.contextId,
    version: SATP_CORE_VERSION,
    role,
    state: State.ONGOING,
    senderGatewayNetworkId: BesuTestEnvironment.BESU_NETWORK_ID,
    recipientGatewayNetworkId: SERVER_NETWORK_ID,
    clientGatewayPubkey: pubKeys.client,
    serverGatewayPubkey: pubKeys.server,
    lastSequenceNumber: BigInt(role === Type.CLIENT ? 2 : 3),
    hashes: stage2CrashHashes(),
    // A session always names the network of its asset: the transact
    // request is refused without it, and rollback finds the bridge by it.
    senderAsset: {
      ...assetToProto(makeFungibleAsset(100), networkId),
      networkId: create(NetworkIdSchema, {
        id: networkId.id,
        type: networkId.ledgerType,
      }),
    },
  });
}

/**
 * Writes a log row the way the forward flow does: the key convention of
 * getSatpLogKey, a numeric millisecond timestamp, and
 * safeStableStringify(sessionData) as the snapshot.
 */
async function writeLogRow(
  repo: LocalLogRepository,
  snapshot: SessionData,
  type: string,
  operation: string,
  timestamp: string,
): Promise<void> {
  await repo.create({
    sessionId: snapshot.id,
    type,
    key: getSatpLogKey(snapshot.id, type, operation),
    operation,
    timestamp,
    data: safeStableStringify(snapshot) as string,
    sequenceNumber: Number(snapshot.lastSequenceNumber),
  });
}

interface IGatewaySide {
  manager: CrashManager;
  sessions: Map<string, SATPSession>;
  repo: LocalLogRepository;
  orchestrator: GatewayOrchestrator;
  identity: GatewayIdentity;
  pubKeyHex: string;
  http: Server;
}

/**
 * One gateway: a CrashManager over its own orchestrator, log, session map
 * and task queue, with its crash handler served over HTTP.
 */
async function makeGatewaySide(
  label: string,
  reachableNetworkId: string,
  recoveryTimeoutMs: number,
): Promise<IGatewaySide> {
  const keys = makeKeyPair();
  const identity = makeGatewayIdentity(`test-gw-${label}`, keys.pubKeyHex, [
    { id: reachableNetworkId, ledgerType: LedgerType.Besu2X },
  ]);
  const orchestrator = new GatewayOrchestrator({
    logLevel,
    localGateway: identity,
    signer: keys.signer,
    monitorService,
    enableCrashRecovery: true,
  });
  const sessions = new Map<string, SATPSession>();
  const repo = await makeLocalLogRepository(label);
  const opts: ICrashRecoveryManagerOptions = {
    instanceId: identity.id,
    logLevel,
    localRepository: repo,
    ccManager: {
      getClientBridgeManagerInterface: () => bridgeManager,
    } as never,
    orchestrator,
    signer: keys.signer,
    monitorService,
    sessions,
    recoveryTimeoutMs,
    maxRecoveryRetries: 2,
    temporalWorkflowClient: workflowClient,
    temporalNativeConnection: temporal.nativeConnection,
    temporalNamespace: temporal.namespace,
    // Temporal rejects two workers on one queue with different bundles, and
    // a gateway must never run another gateway's activities.
    temporalTaskQueue: `${TASK_QUEUE_BASE}-${label}-${uuidv4().slice(0, 8)}`,
  };
  const manager = new CrashManager(opts);

  const http = await startCrashServer(
    (manager as unknown as { crashRecoveryHandler: CrashRecoveryHandler })
      .crashRecoveryHandler,
  );
  const port = (http.address() as AddressInfo).port;
  identity.gatewayServerPort = port;
  identity.gatewayClientPort = port;

  return {
    manager,
    sessions,
    repo,
    orchestrator,
    identity,
    pubKeyHex: keys.pubKeyHex,
    http,
  };
}

/** Two gateways with a channel to each other. */
async function setupGatewayMesh(
  scenario: string,
  acting: "client" | "server" = "client",
): Promise<{ client: IGatewaySide; server: IGatewaySide }> {
  const client = await makeGatewaySide(
    `client-${scenario}`,
    BesuTestEnvironment.BESU_NETWORK_ID,
    acting === "client" ? ACTING_TIMEOUT_MS : PASSIVE_TIMEOUT_MS,
  );
  const server = await makeGatewaySide(
    `server-${scenario}`,
    SERVER_NETWORK_ID,
    acting === "server" ? ACTING_TIMEOUT_MS : PASSIVE_TIMEOUT_MS,
  );
  await client.orchestrator.addGatewayAndCreateChannel(server.identity);
  await server.orchestrator.addGatewayAndCreateChannel(client.identity);
  httpServers.push(client.http, server.http);
  return { client, server };
}

async function shutdownGatewayMesh(mesh: {
  client: IGatewaySide;
  server: IGatewaySide;
}): Promise<void> {
  for (const side of [mesh.client, mesh.server]) {
    side.manager.stopScheduler();
    await side.manager.shutdownTemporalWorker();
  }
}

beforeAll(async () => {
  await pruneDockerContainersIfGithubAction({ logLevel });

  monitorService = MonitorService.createOrGetMonitorService({
    logLevel,
    enabled: false,
  });

  besuEnv = await BesuTestEnvironment.setupTestEnvironment({ logLevel }, [
    {
      assetType: SupportedBesuContractTypes.FUNGIBLE,
      contractName: "SATPContract",
    },
  ]);
  await besuEnv.deployAndSetupContracts(ClaimFormat.BUNGEE);
  log.info("Besu ledger started");

  await besuEnv.mintTokens("200", TokenTypeMain.NONSTANDARD_FUNGIBLE);
  await assertOwnerBalance(200);

  bridgeManager = new BridgeManager({
    logLevel,
    monitorService,
    ontologyOptions: {
      ontologiesPath: path.join(__dirname, "../../../ontologies"),
    },
  });
  await bridgeManager.deployLeaf(besuEnv.createBesuConfig());

  temporal = await startTemporalForTests(logLevel);
  workflowClient = temporal.workflowClient;
  log.info(`Workflows run on ${temporal.description}`);
}, TIMEOUT);

afterAll(async () => {
  await runCleanup(log, [...cleanupEnvs({ besuEnv })]);
  for (const server of httpServers) {
    server.close();
  }
  await temporal?.stop();
  for (const c of knexClients) {
    await c?.destroy();
  }
  await pruneDockerContainersIfGithubAction({ logLevel }).catch(async () => {
    await Containers.logDiagnostics({ logLevel });
    fail("Pruning didn't throw OK");
  });
  for (const f of sqliteFiles) {
    fs.rmSync(f, { force: true });
  }
  fs.rmSync(SQLITE_DIR, { recursive: true, force: true });
}, TIMEOUT);

describe("Besu-Besu crash recovery between two gateways", () => {
  jest.setTimeout(TIMEOUT);

  let ownerBalance = 200;

  it("recovers a session the client gateway crashed in", async () => {
    const mesh = await setupGatewayMesh("recovery");
    const { client, server } = mesh;
    const ids = { sessionId: uuidv4(), contextId: uuidv4() };
    const pubKeys = { client: client.pubKeyHex, server: server.pubKeyHex };

    // The client died after logging the start of its stage-2 step. Its
    // session exists only in its log.
    await writeLogRow(
      client.repo,
      makeSessionSnapshot(Type.CLIENT, ids, pubKeys),
      "stage2",
      "init",
      stale(),
    );

    // The server kept running: its session is in memory, and its log is one
    // entry ahead of the client's.
    const serverSnapshot = makeSessionSnapshot(Type.SERVER, ids, pubKeys);
    server.sessions.set(
      ids.sessionId,
      SATPSession.recreateSession(serverSnapshot, monitorService),
    );
    await writeLogRow(
      server.repo,
      serverSnapshot,
      "stage2",
      "done",
      String(Date.now()),
    );

    await server.manager.startTemporalWorker();
    await client.manager.startTemporalWorker();

    expect(client.sessions.has(ids.sessionId)).toBeTrue();
    await waitFor(
      () =>
        client.sessions.get(ids.sessionId)!.getClientSessionData().state ===
        State.RECOVERED,
      120_000,
    );

    // The server's entry reached the client, stored apart from its own log.
    const received = (
      await client.repo.fetchLogsFromSequence(ids.sessionId, -1)
    ).filter((row) => row.type.startsWith(COUNTERPARTY_LOG_TYPE_PREFIX));
    expect(received).toHaveLength(1);
    expect(received[0].sequenceNumber).toBe(3);

    // Nothing was rolled back on either side.
    await assertOwnerBalance(ownerBalance);
    expect(
      server.sessions.get(ids.sessionId)!.getServerSessionData().state,
    ).toBe(State.ONGOING);

    await shutdownGatewayMesh(mesh);
  });

  it("unlocks the asset on Besu and rolls back with the server when the server stays silent", async () => {
    // What stage 2 does on the source ledger: lock 100 tokens in the bridge.
    const asset = makeFungibleAsset(100);
    const leaf = bridgeManager.getBridgeEndPoint(
      networkId,
      ClaimFormat.DEFAULT,
    );
    const approveAddress = await leaf.getApproveAddress(
      TokenType.NONSTANDARD_FUNGIBLE,
    );
    await besuEnv.giveRoleToBridge(approveAddress);
    await besuEnv.approveAssets(
      approveAddress,
      "100",
      TokenTypeMain.NONSTANDARD_FUNGIBLE,
    );
    const executionLayer = bridgeManager.getSATPExecutionLayer(
      networkId,
      ClaimFormat.DEFAULT,
    );
    await executionLayer.wrapAsset(asset);
    await executionLayer.lockAsset(asset);
    ownerBalance -= 100;
    await assertOwnerBalance(ownerBalance);

    const mesh = await setupGatewayMesh("rollback");
    const { client, server } = mesh;
    const ids = { sessionId: uuidv4(), contextId: uuidv4() };
    const pubKeys = { client: client.pubKeyHex, server: server.pubKeyHex };

    // Neither gateway crashed. The client finished its step long ago and
    // its log records the lock; the server never answered.
    const clientSnapshot = makeSessionSnapshot(Type.CLIENT, ids, pubKeys);
    client.sessions.set(
      ids.sessionId,
      SATPSession.recreateSession(clientSnapshot, monitorService),
    );
    for (const operation of ["init", "exec", "done"]) {
      await writeLogRow(
        client.repo,
        clientSnapshot,
        "lock-asset",
        operation,
        String(Date.now() - 120_000),
      );
    }
    await writeLogRow(client.repo, clientSnapshot, "stage2", "done", stale());

    const serverSnapshot = makeSessionSnapshot(Type.SERVER, ids, pubKeys);
    server.sessions.set(
      ids.sessionId,
      SATPSession.recreateSession(serverSnapshot, monitorService),
    );
    await writeLogRow(
      server.repo,
      serverSnapshot,
      "stage2",
      "done",
      String(Date.now()),
    );

    await server.manager.startTemporalWorker();
    await client.manager.startTemporalWorker();

    // The client is REJECTED as soon as its own unlock is done; the server
    // only once it handled ROLLBACK.
    await waitFor(
      () =>
        client.sessions.get(ids.sessionId)!.getClientSessionData().state ===
          State.REJECTED &&
        server.sessions.get(ids.sessionId)!.getServerSessionData().state ===
          State.REJECTED,
      180_000,
    );
    // The client's rollback workflow ends well only on the server's
    // ROLLBACK-ACK; without it the workflow fails and the session is held.
    await workflowClient
      .getHandle(rollbackWorkflowId(client.identity.id, ids.sessionId))
      .result();
    expect(
      client.sessions.get(ids.sessionId)!.getClientSessionData().state,
    ).toBe(State.REJECTED);

    // The 100 tokens are back with the owner: the unlock ran on the ledger.
    ownerBalance += 100;
    await assertOwnerBalance(ownerBalance);

    await shutdownGatewayMesh(mesh);
  });

  it("recovers a session the server gateway crashed in", async () => {
    const mesh = await setupGatewayMesh("server-recovery", "server");
    const { client, server } = mesh;
    const ids = { sessionId: uuidv4(), contextId: uuidv4() };
    const pubKeys = { client: client.pubKeyHex, server: server.pubKeyHex };

    // The server died after logging the start of its stage-2 step. Its
    // session exists only in its log.
    await writeLogRow(
      server.repo,
      makeSessionSnapshot(Type.SERVER, ids, pubKeys),
      "stage2",
      "init",
      stale(),
    );

    // The client kept running: its session is in memory, and its log is one
    // entry ahead of the server's.
    const clientSnapshot = makeSessionSnapshot(Type.CLIENT, ids, pubKeys);
    clientSnapshot.lastSequenceNumber = BigInt(4);
    client.sessions.set(
      ids.sessionId,
      SATPSession.recreateSession(clientSnapshot, monitorService),
    );
    await writeLogRow(
      client.repo,
      clientSnapshot,
      "stage2",
      "done",
      String(Date.now()),
    );

    await client.manager.startTemporalWorker();
    await server.manager.startTemporalWorker();

    expect(server.sessions.has(ids.sessionId)).toBeTrue();
    await waitFor(
      () =>
        server.sessions.get(ids.sessionId)!.getServerSessionData().state ===
        State.RECOVERED,
      120_000,
    );

    // The client's entry reached the server, stored apart from its own log.
    const received = (
      await server.repo.fetchLogsFromSequence(ids.sessionId, -1)
    ).filter((row) => row.type.startsWith(COUNTERPARTY_LOG_TYPE_PREFIX));
    expect(received).toHaveLength(1);
    expect(received[0].sequenceNumber).toBe(4);

    // Nothing was rolled back on either side.
    await assertOwnerBalance(ownerBalance);
    expect(
      client.sessions.get(ids.sessionId)!.getClientSessionData().state,
    ).toBe(State.ONGOING);

    await shutdownGatewayMesh(mesh);
  });
});
