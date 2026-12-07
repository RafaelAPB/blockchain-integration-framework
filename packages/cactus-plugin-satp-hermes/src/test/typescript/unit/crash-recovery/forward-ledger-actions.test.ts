/**
 * The ledger actions of the forward flow when their step runs again after
 * the gateway stopped during it: each stage service reads its log and, when
 * the log cannot tell, a fake ledger, before it calls the bridge.
 */
import "jest-extended";
import {
  JsObjectSigner,
  Secp256k1Keys,
} from "@hyperledger-cacti/cactus-common";
import {
  LedgerActionStatus,
  readLedgerActionStatus,
  type LedgerAction,
} from "../../../../main/typescript/core/crash-management/ledger-actions";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import { Stage0ClientService } from "../../../../main/typescript/core/stage-services/client/stage0-client-service";
import { Stage2ClientService } from "../../../../main/typescript/core/stage-services/client/stage2-client-service";
import { Stage3ClientService } from "../../../../main/typescript/core/stage-services/client/stage3-client-service";
import {
  SATPServiceType,
  type ISATPServiceOptions,
} from "../../../../main/typescript/core/stage-services/satp-service";
import { Stage0ServerService } from "../../../../main/typescript/core/stage-services/server/stage0-server-service";
import { Stage3ServerService } from "../../../../main/typescript/core/stage-services/server/stage3-server-service";
import type { BridgeManagerClientInterface } from "../../../../main/typescript/cross-chain-mechanisms/bridge/interfaces/bridge-manager-client-interface";
import { GatewayPersistence } from "../../../../main/typescript/database/gateway-persistence";
import { KnexAuditEntryRepository } from "../../../../main/typescript/database/repository/knex-audit-repository";
import { KnexLocalLogRepository } from "../../../../main/typescript/database/repository/knex-local-log-repository";
import { KnexRemoteLogRepository } from "../../../../main/typescript/database/repository/knex-remote-log-repository";
import {
  ClaimFormat,
  LockType,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import {
  Type,
  type SessionData,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import {
  bufArray2HexStr,
  getSatpLogKey,
} from "../../../../main/typescript/utils/gateway-utils";
import {
  FakeLedger,
  insertLedgerActionLog,
  makeCommitStageFixture,
  TRANSFER_AMOUNT,
} from "./two-gateway-connect-harness";

const monitorService = MonitorService.createOrGetMonitorService({
  logLevel: "silent",
  enabled: false,
});
monitorService.init();

const { NOT_STARTED, DONE, FAILED, UNKNOWN } = LedgerActionStatus;

/** Written long before any row a step writes now. */
const EARLIER = "1";

interface IClaim {
  receipt: string;
  proof: string;
  signature: string;
}

interface IActionCase {
  name: string;
  action: LedgerAction;
  role: Type.CLIENT | Type.SERVER;
  type: string;
  /** The bridge call the fake ledger records. */
  call: string;
  run: (options: ISATPServiceOptions, session: SATPSession) => Promise<void>;
  claim: (data: SessionData) => IClaim | undefined;
  /** The ledger before the action took effect. */
  before: (ledger: FakeLedger) => void;
  /** The ledger once it did. */
  after: (ledger: FakeLedger) => void;
}

const ACTIONS: IActionCase[] = [
  {
    name: "client wrap",
    action: "wrap",
    role: Type.CLIENT,
    type: "wrap-token-client",
    call: "wrapAsset",
    run: (o, s) => new Stage0ClientService(o).wrapToken(s),
    claim: (d) => d.senderWrapAssertionClaim,
    before: (l) => (l.wrapped = false),
    after: (l) => (l.wrapped = true),
  },
  {
    name: "server wrap",
    action: "wrap",
    role: Type.SERVER,
    type: "wrap-token-server",
    call: "wrapAsset",
    run: (o, s) => new Stage0ServerService(o).wrapToken(s),
    claim: (d) => d.receiverWrapAssertionClaim,
    before: (l) => (l.wrapped = false),
    after: (l) => (l.wrapped = true),
  },
  {
    name: "lock",
    action: "lock",
    role: Type.CLIENT,
    type: "lock-asset",
    call: "lockAsset",
    run: (o, s) => new Stage2ClientService(o).lockAsset(s),
    claim: (d) => d.lockAssertionClaim,
    before: (l) => (l.owner = TRANSFER_AMOUNT),
    after: (l) => (l.locked = TRANSFER_AMOUNT),
  },
  {
    name: "mint",
    action: "mint",
    role: Type.SERVER,
    type: "mint-asset",
    call: "mintAsset",
    run: (o, s) => new Stage3ServerService(o).mintAsset(s),
    claim: (d) => d.mintAssertionClaim,
    before: (l) => (l.minted = 0),
    after: (l) => (l.minted = TRANSFER_AMOUNT),
  },
  {
    name: "burn",
    action: "burn",
    role: Type.CLIENT,
    type: "burn-asset",
    call: "burnAsset",
    run: (o, s) => new Stage3ClientService(o).burnAsset(s),
    claim: (d) => d.burnAssertionClaim,
    before: (l) => (l.locked = TRANSFER_AMOUNT),
    after: (l) => (l.locked = 0),
  },
  {
    name: "assign",
    action: "assign",
    role: Type.SERVER,
    type: "assign-asset",
    call: "assignAsset",
    run: (o, s) => new Stage3ServerService(o).assignAsset(s),
    claim: (d) => d.assignmentAssertionClaim,
    before: (l) => (l.minted = TRANSFER_AMOUNT),
    after: (l) => (l.beneficiary = TRANSFER_AMOUNT),
  },
];

const closers: Array<() => Promise<void>> = [];

afterAll(async () => {
  for (const close of closers) {
    await close();
  }
});

function newKeys() {
  const pair = Secp256k1Keys.generateKeyPairsBuffer();
  return {
    pubKey: bufArray2HexStr(pair.publicKey),
    signer: new JsObjectSigner({ privateKey: pair.privateKey }),
  };
}

const sqlite = {
  client: "sqlite3",
  connection: ":memory:",
  useNullAsDefault: true,
};

async function newPersistence() {
  const local = new KnexLocalLogRepository(sqlite);
  const remote = new KnexRemoteLogRepository(sqlite);
  const audit = new KnexAuditEntryRepository(sqlite);
  await Promise.all([local.migrate(), remote.migrate(), audit.migrate()]);
  closers.push(
    () => local.destroy(),
    () => remote.destroy(),
    () => audit.destroy(),
  );
  const keys = newKeys();
  const dbLogger = new GatewayPersistence({
    localRepository: local,
    remoteRepository: remote,
    auditRepository: audit,
    signer: keys.signer,
    pubKey: keys.pubKey,
    logLevel: "silent",
    monitorService,
  });
  return { local, remote, dbLogger, signer: keys.signer };
}

/** Fills the fields `SATPSession.verify` requires of a negotiated session. */
function negotiated(data: SessionData): SessionData {
  data.digitalAssetId = "token-1";
  data.senderGatewayOwnerId = "sender-owner";
  data.receiverGatewayOwnerId = "receiver-owner";
  data.signatureAlgorithm = "ECDSA";
  data.lockType = LockType.TIME_LOCK;
  data.lockExpirationTime = BigInt(60_000);
  return data;
}

function sessionDataOf(role: Type.CLIENT | Type.SERVER): SessionData {
  const fixture = makeCommitStageFixture(newKeys(), newKeys());
  return negotiated(
    role === Type.CLIENT
      ? fixture.clientSessionData
      : fixture.serverSessionData,
  );
}

interface IGateway {
  ledger: FakeLedger;
  local: KnexLocalLogRepository;
  session: SATPSession;
  sessionData: SessionData;
  sessions: Map<string, SATPSession>;
  /** Runs the step with the gateway's session map, or without one. */
  runStep: (withSessions?: boolean) => Promise<void>;
  status: () => Promise<LedgerActionStatus>;
}

/**
 * A gateway rebuilt from its log after it stopped during the step of
 * `testCase`: `earlierRows` are the rows the earlier run wrote.
 */
async function rebuiltGateway(
  testCase: IActionCase,
  earlierRows: string[],
): Promise<IGateway> {
  const { local, dbLogger, signer } = await newPersistence();
  const ledger = new FakeLedger();
  const sessionData = sessionDataOf(testCase.role);
  const session = SATPSession.recreateSession(sessionData, monitorService);
  const sessions = new Map([[sessionData.id, session]]);
  if (earlierRows.length > 0) {
    await insertLedgerActionLog(
      local,
      sessionData,
      testCase.type,
      earlierRows,
      EARLIER,
    );
  }
  const bridgeManager = {
    getSATPExecutionLayer: () => ledger.executionLayer,
  } as unknown as BridgeManagerClientInterface;
  return {
    ledger,
    local,
    session,
    sessionData,
    sessions,
    runStep: (withSessions = true) =>
      testCase.run(
        {
          serviceName: `${testCase.name}-service`,
          stage: "0",
          loggerOptions: { level: "silent", label: testCase.name },
          signer,
          serviceType:
            testCase.role === Type.CLIENT
              ? SATPServiceType.Client
              : SATPServiceType.Server,
          bridgeManager,
          dbLogger,
          claimFormat: ClaimFormat.DEFAULT,
          monitorService,
          sessions: withSessions ? sessions : undefined,
        },
        session,
      ),
    status: () => readLedgerActionStatus(local, sessionData.id, testCase.type),
  };
}

describe.each(ACTIONS)("$name, run again after a crash", (testCase) => {
  /** Where the bridge holds the asset whether or not the action ran. */
  const ambiguous =
    testCase.action === "burn" || testCase.action === "assign"
      ? testCase.before
      : testCase.after;

  it("calls the bridge when the earlier run stopped before calling it", async () => {
    const gateway = await rebuiltGateway(testCase, ["init"]);
    testCase.before(gateway.ledger);

    await gateway.runStep();

    expect(gateway.ledger.calls).toEqual([testCase.call]);
    const claim = testCase.claim(gateway.sessionData)!;
    expect(claim.receipt).toBe(`${testCase.call}-receipt`);
    expect(await gateway.status()).toBe(DONE);
  });

  it("does not call the bridge when the log records the action done", async () => {
    const gateway = await rebuiltGateway(testCase, ["init", "exec", "done"]);
    testCase.after(gateway.ledger);

    await gateway.runStep();

    expect(gateway.ledger.calls).toEqual([]);
    const claim = testCase.claim(gateway.sessionData)!;
    expect(JSON.parse(claim.receipt)).toEqual({
      recovered: true,
      action: testCase.action,
      assetId: "token-1",
      evidence: "log",
    });
    expect(claim.proof).toBe("bridge-proof");
    expect(claim.signature).not.toBeEmpty();
  });

  it.each([
    ["was cut off", ["init", "exec"]],
    ["threw", ["init", "exec", "fail"]],
  ])(
    "does not call the bridge when the earlier call %s and the ledger shows it took effect",
    async (_, rows) => {
      const gateway = await rebuiltGateway(testCase, rows);
      testCase.after(gateway.ledger);

      await gateway.runStep();

      expect(gateway.ledger.calls).toEqual([]);
      const claim = testCase.claim(gateway.sessionData)!;
      expect(JSON.parse(claim.receipt)).toMatchObject({ evidence: "ledger" });
      expect(await gateway.status()).toBe(DONE);
    },
  );

  it("calls the bridge again when the ledger shows the earlier call did not take effect", async () => {
    const gateway = await rebuiltGateway(testCase, ["init", "exec"]);
    testCase.before(gateway.ledger);

    await gateway.runStep();

    expect(gateway.ledger.calls).toEqual([testCase.call]);
    expect(testCase.claim(gateway.sessionData)!.receipt).toBe(
      `${testCase.call}-receipt`,
    );
    expect(await gateway.status()).toBe(DONE);
  });

  it.each([
    ["another open session uses the same asset", true],
    ["the service has no session map", false],
  ])(
    "fails without writing to the log when %s and the ledger cannot tell",
    async (_, withSessions) => {
      const gateway = await rebuiltGateway(testCase, ["init", "exec"]);
      ambiguous(gateway.ledger);
      const other = SATPSession.recreateSession(
        sessionDataOf(testCase.role),
        monitorService,
      );
      gateway.sessions.set(other.getSessionId(), other);

      await expect(gateway.runStep(withSessions)).rejects.toThrow(
        "cannot be attributed to this session",
      );

      expect(gateway.ledger.calls).toEqual([]);
      expect(await gateway.status()).toBe(UNKNOWN);
      const init = await gateway.local.readById(
        getSatpLogKey(gateway.sessionData.id, testCase.type, "init"),
      );
      expect(init.timestamp).toBe(EARLIER);
    },
  );
});

describe("readLedgerActionStatus", () => {
  const type = "lock-asset";
  let local: KnexLocalLogRepository;
  let sessionData: SessionData;

  beforeEach(async () => {
    ({ local } = await newPersistence());
    sessionData = sessionDataOf(Type.CLIENT);
  });

  const write = (operation: string, timestamp: string) =>
    insertLedgerActionLog(local, sessionData, type, [operation], timestamp);
  const status = () => readLedgerActionStatus(local, sessionData.id, type);

  it("reads each stage of an action's rows", async () => {
    expect(await status()).toBe(NOT_STARTED);
    await write("init", "1");
    expect(await status()).toBe(NOT_STARTED);
    await write("exec", "2");
    expect(await status()).toBe(UNKNOWN);
    await write("fail", "2");
    expect(await status()).toBe(FAILED);
    await write("done", "3");
    expect(await status()).toBe(DONE);
  });

  it("does not count a failure older than the last call", async () => {
    await write("exec", "1");
    await write("fail", "2");
    await write("exec", "3");

    expect(await status()).toBe(UNKNOWN);
  });
});

describe("a log row written again", () => {
  it("replaces the earlier row in the local and the remote log", async () => {
    const { local, remote, dbLogger } = await newPersistence();
    const sessionData = sessionDataOf(Type.CLIENT);
    const row = (data: string) => ({
      sessionId: sessionData.id,
      type: "lock-asset",
      operation: "exec",
      data,
      sequenceNumber: 1,
    });
    const key = getSatpLogKey(sessionData.id, "lock-asset", "exec");

    await dbLogger.persistLogEntry(row("first run"));
    const firstHash = (await remote.readById(key)).hash;
    await dbLogger.persistLogEntry(row("second run"));

    expect((await local.readById(key)).data).toBe("second run");
    expect((await remote.readById(key)).hash).not.toBe(firstHash);
  });
});
