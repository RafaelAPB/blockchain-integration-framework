/**
 * Two complete gateways, a Besu ledger, an Ethereum ledger and a Temporal
 * service. Unlike besu-besu-crash-recovery-transfer.test.ts, nothing here
 * is written into a log by the test: the sessions, their log rows and the
 * ledger state all come from the forward flow of a real transfer.
 *
 *   1) A transfer completes with crash recovery enabled on both gateways.
 *   2) Each gateway accepts a control message the other one signed. Both
 *      refuse unsigned control messages (`strictControlMessageAuth`), so
 *      the signature crossed the connection and verified.
 *   3) The source gateway is lost after it locked the asset and comes back
 *      on the same log. It recovers the session with the destination
 *      gateway (draft-belchior-satp-gateway-recovery-06 §5.1). The transfer
 *      is not continued, so the destination gateway times out and both roll
 *      back (§5.2): the owner has the locked amount again.
 *
 * A lost gateway is stood in for inside this process: its servers and its
 * Temporal worker are shut down and the step it was in never continues. It
 * is not a killed operating-system process.
 */
import "jest-extended";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LogLevelDesc,
  LoggerProvider,
  Secp256k1Keys,
} from "@hyperledger-cacti/cactus-common";
import {
  IPluginFactoryOptions,
  LedgerType,
  PluginImportType,
} from "@hyperledger-cacti/cactus-core-api";
import { PluginRegistry } from "@hyperledger-cacti/cactus-core";
import { Knex, knex } from "knex";
import { v4 as uuidv4 } from "uuid";
import {
  PluginFactorySATPGateway,
  SATPGateway,
  SATPGatewayConfig,
  TokenType,
} from "../../../../main/typescript";
import {
  SATP_ARCHITECTURE_VERSION,
  SATP_CORE_VERSION,
  SATP_CRASH_VERSION,
} from "../../../../main/typescript/core/constants";
import type {
  Address,
  GatewayIdentity,
} from "../../../../main/typescript/core/types";
import { createMigrationSource } from "../../../../main/typescript/database/knex-migration-source";
import {
  ClaimFormat,
  TokenType as TokenTypeMain,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import { State } from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import { SupportedContractTypes as SupportedBesuContractTypes } from "../../environments/besu-test-environment";
import { SupportedContractTypes as SupportedEthereumContractTypes } from "../../environments/ethereum-test-environment";
import {
  startTemporalForTests,
  type ITemporalForTests,
} from "../../temporal-for-tests";
import {
  BesuTestEnvironment,
  EthereumTestEnvironment,
  cleanupEnvs,
  getFreePorts,
  getTransactRequest,
  runCleanup,
} from "../../test-utils";

const logLevel: LogLevelDesc = "INFO";
const log = LoggerProvider.getOrCreate({
  level: logLevel,
  label: "SATP-Hermes gateway crash e2e",
});
const monitorService = MonitorService.createOrGetMonitorService({
  enabled: false,
});

const TIMEOUT = 900_000;
const TRANSFER_AMOUNT = "100";
/**
 * Long enough for the slowest step of a transfer on these ledgers, so a
 * gateway that is only waiting for a ledger is not taken for a lost one.
 */
const RECOVERY_TIMEOUT_MS = 20_000;

const SQLITE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "satp-gw-e2e-"));

let besuEnv: BesuTestEnvironment;
let ethereumEnv: EthereumTestEnvironment;
let temporal: ITemporalForTests;
const gateways: SATPGateway[] = [];
/** What the beneficiary holds on Ethereum after the scenarios run so far. */
let received = 0;

function makeIdentity(
  id: string,
  network: { id: string; ledgerType: LedgerType },
  ports: number[],
): GatewayIdentity {
  return {
    id,
    name: id,
    version: [
      {
        Core: SATP_CORE_VERSION,
        Architecture: SATP_ARCHITECTURE_VERSION,
        Crash: SATP_CRASH_VERSION,
      },
    ],
    connectedDLTs: [network],
    proofID: `${id}-proof`,
    address: "http://localhost" as Address,
    gatewayServerPort: ports[0],
    gatewayClientPort: ports[1],
    gatewayOapiPort: ports[2],
  } as GatewayIdentity;
}

/** A migrated SQLite file that outlives the gateway using it. */
async function makeLocalLog(label: string): Promise<Knex.Config> {
  const config: Knex.Config = {
    client: "sqlite3",
    connection: {
      filename: path.join(SQLITE_DIR, `${label}-${uuidv4()}.sqlite3`),
    },
    useNullAsDefault: true,
  };
  const client = knex({
    ...config,
    migrations: { migrationSource: await createMigrationSource() },
  });
  await client.migrate.latest();
  await client.destroy();
  return config;
}

async function startGateway(options: SATPGatewayConfig): Promise<SATPGateway> {
  const factoryOptions: IPluginFactoryOptions = {
    pluginImportType:
      PluginImportType.OrgHyperledgerCactusPluginImportTypeLocal,
  };
  const gateway = await new PluginFactorySATPGateway(factoryOptions).create(
    options,
  );
  await gateway.startup();
  gateways.push(gateway);
  return gateway;
}

async function stopGateway(gateway: SATPGateway): Promise<void> {
  const index = gateways.indexOf(gateway);
  if (index >= 0) {
    gateways.splice(index, 1);
  }
  await gateway.shutdown();
}

interface IGatewayPair {
  source: SATPGateway;
  destination: SATPGateway;
  sourceOptions: SATPGatewayConfig;
}

/** A source gateway on Besu and a destination gateway on Ethereum. */
async function startGatewayPair(label: string): Promise<IGatewayPair> {
  const ports = await getFreePorts(6);
  const sourceIdentity = makeIdentity(
    `source-gateway-${label}`,
    { id: BesuTestEnvironment.BESU_NETWORK_ID, ledgerType: LedgerType.Besu2X },
    ports.slice(0, 3),
  );
  const destinationIdentity = makeIdentity(
    `destination-gateway-${label}`,
    {
      id: EthereumTestEnvironment.ETH_NETWORK_ID,
      ledgerType: LedgerType.Ethereum,
    },
    ports.slice(3, 6),
  );
  const common = {
    logLevel,
    ontologyPath: path.join(__dirname, "../../../ontologies"),
    monitorService,
    enableCrashRecovery: true,
    temporalAddress: temporal.address as SATPGatewayConfig["temporalAddress"],
    temporalNamespace: temporal.namespace,
    crashRecoveryTimeoutMs: RECOVERY_TIMEOUT_MS,
    crashRecoveryMaxRetries: 2,
    strictControlMessageAuth: true,
  };
  const sourceOptions: SATPGatewayConfig = {
    ...common,
    instanceId: uuidv4(),
    gid: sourceIdentity,
    keyPair: Secp256k1Keys.generateKeyPairsBuffer(),
    ccConfig: { bridgeConfig: [besuEnv.createBesuConfig()] },
    counterPartyGateways: [destinationIdentity],
    localRepository: await makeLocalLog(`source-${label}`),
    pluginRegistry: new PluginRegistry({ plugins: [] }),
  };
  const destinationOptions: SATPGatewayConfig = {
    ...common,
    instanceId: uuidv4(),
    gid: destinationIdentity,
    keyPair: Secp256k1Keys.generateKeyPairsBuffer(),
    ccConfig: { bridgeConfig: [ethereumEnv.createEthereumConfig()] },
    counterPartyGateways: [sourceIdentity],
    localRepository: await makeLocalLog(`destination-${label}`),
    pluginRegistry: new PluginRegistry({ plugins: [] }),
  };
  const source = await startGateway(sourceOptions);
  const destination = await startGateway(destinationOptions);
  return { source, destination, sourceOptions };
}

/**
 * What the owner does before a transfer: lets each bridge move the tokens.
 * Returns the address of the source bridge, which holds a locked asset.
 */
async function approveBridges(pair: IGatewayPair): Promise<string> {
  const source = await pair.source.BLODispatcherInstance!.GetApproveAddress({
    networkId: besuEnv.network,
    tokenType: TokenType.NonstandardFungible,
  });
  await besuEnv.giveRoleToBridge(source.approveAddress);
  await besuEnv.approveAssets(
    source.approveAddress,
    TRANSFER_AMOUNT,
    TokenTypeMain.NONSTANDARD_FUNGIBLE,
  );
  const destination =
    await pair.destination.BLODispatcherInstance!.GetApproveAddress({
      networkId: ethereumEnv.network,
      tokenType: TokenType.NonstandardFungible,
    });
  await ethereumEnv.giveRoleToBridge(destination.approveAddress);
  return source.approveAddress;
}

function besuBalanceIs(account: string, amount: string): Promise<void> {
  return besuEnv.checkBalance(
    besuEnv.getTestFungibleContractName(),
    besuEnv.getTestFungibleContractAddress(),
    besuEnv.getTestFungibleContractAbi(),
    account,
    amount,
    besuEnv.getTestOwnerSigningCredential(),
  );
}

function ethereumOwnerBalanceIs(amount: string): Promise<void> {
  return ethereumEnv.checkBalance(
    ethereumEnv.getTestFungibleContractName(),
    ethereumEnv.getTestFungibleContractAddress(),
    ethereumEnv.getTestFungibleContractAbi(),
    ethereumEnv.getTestOwnerAccount(),
    amount,
    ethereumEnv.getTestOwnerSigningCredential(),
  );
}

function sessionState(
  gateway: SATPGateway,
  sessionId: string,
): State | undefined {
  const session = gateway
    .BLODispatcherInstance!.satpManager!.getSessions()
    .get(sessionId);
  if (!session) {
    return undefined;
  }
  return session.hasClientSessionData()
    ? session.getClientSessionData().state
    : session.getServerSessionData().state;
}

async function waitFor(
  what: string,
  cond: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`waitFor: ${what} not met within ${timeoutMs} ms`);
}

beforeAll(async () => {
  besuEnv = await BesuTestEnvironment.setupTestEnvironment({ logLevel }, [
    {
      assetType: SupportedBesuContractTypes.FUNGIBLE,
      contractName: "SATPContract",
    },
  ]);
  await besuEnv.deployAndSetupContracts(ClaimFormat.BUNGEE);
  ethereumEnv = await EthereumTestEnvironment.setupTestEnvironment(
    { logLevel },
    [
      {
        assetType: SupportedEthereumContractTypes.FUNGIBLE,
        contractName: "SATPContract",
      },
    ],
  );
  await ethereumEnv.deployAndSetupContracts(ClaimFormat.BUNGEE);
  temporal = await startTemporalForTests(logLevel);
  log.info(`Workflows run on ${temporal.description}`);
}, TIMEOUT);

afterEach(async () => {
  for (const gateway of [...gateways]) {
    await stopGateway(gateway).catch((err) =>
      log.warn(`gateway shutdown failed: ${err}`),
    );
  }
}, TIMEOUT);

afterAll(async () => {
  await runCleanup(log, [...cleanupEnvs({ besuEnv, ethereumEnv })]);
  await temporal?.stop();
  fs.rmSync(SQLITE_DIR, { recursive: true, force: true });
}, TIMEOUT);

describe("two gateways with crash recovery enabled, Besu to Ethereum", () => {
  jest.setTimeout(TIMEOUT);

  it("completes a transfer", async () => {
    await besuEnv.mintTokens(
      TRANSFER_AMOUNT,
      TokenTypeMain.NONSTANDARD_FUNGIBLE,
    );
    const pair = await startGatewayPair("complete");
    const sourceBridge = await approveBridges(pair);

    const response = await pair.source.BLODispatcherInstance!.Transact(
      getTransactRequest(
        "complete",
        besuEnv,
        ethereumEnv,
        TRANSFER_AMOUNT,
        TRANSFER_AMOUNT,
      ),
    );

    expect(sessionState(pair.source, response.sessionID)).toBe(State.COMPLETED);
    expect(sessionState(pair.destination, response.sessionID)).toBe(
      State.COMPLETED,
    );
    await besuBalanceIs(besuEnv.getTestOwnerAccount(), "0");
    await besuBalanceIs(sourceBridge, "0");
    received += Number(TRANSFER_AMOUNT);
    await ethereumOwnerBalanceIs(String(received));
  });

  it("accepts on each gateway a control message signed by the other", async () => {
    await besuEnv.mintTokens(
      TRANSFER_AMOUNT,
      TokenTypeMain.NONSTANDARD_FUNGIBLE,
    );
    const pair = await startGatewayPair("control");
    await approveBridges(pair);
    const { sessionID } = await pair.source.BLODispatcherInstance!.Transact(
      getTransactRequest(
        "control",
        besuEnv,
        ethereumEnv,
        TRANSFER_AMOUNT,
        TRANSFER_AMOUNT,
      ),
    );
    received += Number(TRANSFER_AMOUNT);

    // An Error message changes nothing on the receiver, which only answers
    // whether it took the message.
    for (const sender of [pair.source, pair.destination]) {
      const ack =
        await sender.BLODispatcherInstance!.satpManager!.errorTransfer(
          sessionID,
          { errorType: "test", errorSeverity: "info" },
        );
      expect(ack).toMatchObject({ sessionId: sessionID, accepted: true });
    }
  });

  it("recovers, then rolls back, when the source gateway is lost after the lock and comes back", async () => {
    await besuEnv.mintTokens(
      TRANSFER_AMOUNT,
      TokenTypeMain.NONSTANDARD_FUNGIBLE,
    );
    const pair = await startGatewayPair("lost-source");
    const sourceBridge = await approveBridges(pair);
    const sourceManager = pair.source.BLODispatcherInstance!.satpManager!;

    // The source gateway stops for good where it would build
    // commit-preparation: it has locked the asset and holds the
    // destination's receipt for the lock assertion.
    const stopped = new Promise<void>((resolve) => {
      jest
        .spyOn(
          sourceManager.getStageHandlers()!.stage3,
          "CommitPreparationRequest",
        )
        .mockImplementation(() => {
          resolve();
          return new Promise(() => undefined);
        });
    });
    // The transfer never returns once the gateway is lost. If it ends
    // before that, it failed on the way to the lock.
    const endedEarly = pair.source
      .BLODispatcherInstance!.Transact(
        getTransactRequest(
          "lost-source",
          besuEnv,
          ethereumEnv,
          TRANSFER_AMOUNT,
          TRANSFER_AMOUNT,
        ),
      )
      .then(
        () => "completed",
        (err) => `failed: ${err}`,
      );
    expect(await Promise.race([stopped, endedEarly])).toBeUndefined();

    const [sessionId] = [...sourceManager.getSessions().keys()];
    await besuBalanceIs(besuEnv.getTestOwnerAccount(), "0");
    await besuBalanceIs(sourceBridge, TRANSFER_AMOUNT);

    // The wrapper contract a gateway deploys is known only to its process.
    // The one that comes back has to be told, or it deploys another one and
    // cannot reach what the first one locked.
    const leaf = (
      pair.source as unknown as {
        SATPCCManager: {
          getClientBridgeManagerInterface(): {
            getBridgeEndPoint(
              id: { id: string; ledgerType: LedgerType },
              claimFormat: ClaimFormat,
            ): { wrapperContractName: string; wrapperContractAddress: string };
          };
        };
      }
    ).SATPCCManager.getClientBridgeManagerInterface().getBridgeEndPoint(
      besuEnv.network,
      ClaimFormat.DEFAULT,
    );
    await stopGateway(pair.source);

    const comeBack = await startGateway({
      ...pair.sourceOptions,
      ccConfig: {
        bridgeConfig: [
          {
            ...besuEnv.createBesuConfig(),
            wrapperContractName: leaf.wrapperContractName,
            wrapperContractAddress: leaf.wrapperContractAddress,
          } as ReturnType<BesuTestEnvironment["createBesuConfig"]>,
        ],
      },
      pluginRegistry: new PluginRegistry({ plugins: [] }),
    });

    // It rebuilt the session from its log and recovered it.
    const seen = new Set<State | undefined>();
    await waitFor(
      "both gateways rolled back",
      () => {
        seen.add(sessionState(comeBack, sessionId));
        return (
          sessionState(comeBack, sessionId) === State.REJECTED &&
          sessionState(pair.destination, sessionId) === State.REJECTED
        );
      },
      6 * RECOVERY_TIMEOUT_MS,
    );
    expect(seen).toContain(State.RECOVERED);

    // The lock is undone on the ledger and nothing was minted.
    await besuBalanceIs(besuEnv.getTestOwnerAccount(), TRANSFER_AMOUNT);
    await besuBalanceIs(sourceBridge, "0");
    await ethereumOwnerBalanceIs(String(received));
  });
});
