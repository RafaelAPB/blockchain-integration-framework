/**
 * A transfer that crash recovery left RECOVERED continues when the
 * application asks for it: `SATPManager.resume` sets the session back to
 * ONGOING and the client sends its last stored request again, for as long
 * as the counterparty answers `Unavailable`. A real manager and
 * orchestrator on SQLite; the counterparty is a set of fake stage clients.
 */
import "jest-extended";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  JsObjectSigner,
  Secp256k1Keys,
} from "@hyperledger-cacti/cactus-common";
import { LedgerType } from "@hyperledger-cacti/cactus-core-api";
import { SATP_CORE_VERSION } from "../../../../main/typescript/core/constants";
import { buildTerminalStateLogEntry } from "../../../../main/typescript/core/crash-management/recovery-messages";
import { SessionNotResumableError } from "../../../../main/typescript/core/errors/crash-recovery-errors";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import { saveMessageInSessionData } from "../../../../main/typescript/core/session-utils";
import {
  GatewayCredential,
  SupportedSigningAlgorithms,
  type Address,
  type GatewayIdentity,
} from "../../../../main/typescript/core/types";
import type { SATPCrossChainManager } from "../../../../main/typescript/cross-chain-mechanisms/satp-cc-manager";
import { KnexAuditEntryRepository } from "../../../../main/typescript/database/repository/knex-audit-repository";
import { KnexLocalLogRepository } from "../../../../main/typescript/database/repository/knex-local-log-repository";
import {
  AssetSchema,
  MessageType,
  NetworkIdSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import {
  NewSessionRequestSchema,
  PreSATPTransferRequestSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_0_pb";
import {
  TransferCommenceRequestSchema,
  TransferProposalRequestSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_1_pb";
import {
  LockAssertionRequestSchema,
  type LockAssertionRequest,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_2_pb";
import {
  State,
  Type,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { GatewayOrchestrator } from "../../../../main/typescript/services/gateway/gateway-orchestrator";
import { SATPManager } from "../../../../main/typescript/services/gateway/satp-manager";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import { TransactError } from "../../../../main/typescript/core/errors/satp-errors";
import { bufArray2HexStr } from "../../../../main/typescript/utils/gateway-utils";

const monitorService = MonitorService.createOrGetMonitorService({
  logLevel: "silent",
  enabled: false,
});
const RECIPIENT_NETWORK_ID = "recipient-network";
const COUNTERPARTY_ID = "counterparty-gateway";
const sqlite = {
  client: "sqlite3",
  connection: ":memory:",
  useNullAsDefault: true,
};

function identity(id: string, pubKey: string): GatewayIdentity {
  return {
    id,
    name: id,
    version: [{ Core: SATP_CORE_VERSION, Architecture: "v09", Crash: "v06" }],
    address: "http://localhost" as Address,
    connectedDLTs: [],
    credentials: {
      [GatewayCredential.CLAIM_SIGNATURE]: {
        purpose: GatewayCredential.CLAIM_SIGNATURE,
        algorithm: SupportedSigningAlgorithms.SECP256K1,
        publicKey: pubKey,
      },
    },
  };
}

const unavailable = () => new ConnectError("down", Code.Unavailable);

describe("SATPManager.resume", () => {
  let localRepository: KnexLocalLogRepository;
  let auditRepository: KnexAuditEntryRepository;
  let manager: SATPManager;
  let sessions: Map<string, SATPSession>;
  /** The counterparty's answers to lock-assertion, one per delivery. */
  let lockAssertion: jest.Mock<Promise<never>, [LockAssertionRequest]>;
  let otherStageCalls: jest.Mock;

  beforeEach(async () => {
    localRepository = new KnexLocalLogRepository(sqlite);
    auditRepository = new KnexAuditEntryRepository(sqlite);
    await Promise.all([localRepository.migrate(), auditRepository.migrate()]);

    const ours = Secp256k1Keys.generateKeyPairsBuffer();
    const theirs = Secp256k1Keys.generateKeyPairsBuffer();
    const signer = new JsObjectSigner({ privateKey: ours.privateKey });
    const pubKey = bufArray2HexStr(ours.publicKey);
    const orchestrator = new GatewayOrchestrator({
      logLevel: "silent",
      localGateway: identity("our-gateway", pubKey),
      counterPartyGateways: [],
      signer,
      monitorService,
    });
    orchestrator.addGateways([
      identity(COUNTERPARTY_ID, bufArray2HexStr(theirs.publicKey)),
    ]);
    lockAssertion = jest.fn();
    otherStageCalls = jest.fn(async () => {
      throw new Error("not the request to send again");
    });
    const otherStage = new Proxy({}, { get: () => otherStageCalls });
    orchestrator.getChannels().set(COUNTERPARTY_ID, {
      fromGatewayID: "our-gateway",
      toGatewayID: COUNTERPARTY_ID,
      sessions: new Map(),
      connectedDLTs: [
        { id: RECIPIENT_NETWORK_ID, ledgerType: LedgerType.Fabric2 },
      ],
      clients: new Map([
        ["0", otherStage],
        ["1", otherStage],
        ["2", { lockAssertion }],
        ["3", otherStage],
      ]),
    } as never);

    sessions = new Map();
    manager = new SATPManager({
      logLevel: "silent",
      ourGateway: orchestrator.ourGateway,
      sessions,
      signer,
      pubKey,
      ccManager: {
        getClientBridgeManagerInterface: () => ({}),
      } as unknown as SATPCrossChainManager,
      orchestrator,
      localRepository,
      auditRepository,
      monitorService,
      resendIntervalMs: 1,
    });
  });

  afterEach(async () => {
    await Promise.all([localRepository.destroy(), auditRepository.destroy()]);
  });

  /** A client session recovered after it sent lock-assertion. */
  function recoveredAfterLockAssertion(): {
    session: SATPSession;
    stored: LockAssertionRequest;
  } {
    const session = new SATPSession({
      contextID: "context",
      server: false,
      client: true,
      monitorService,
    });
    const sessionData = session.getClientSessionData();
    sessionData.role = Type.CLIENT;
    sessionData.state = State.RECOVERED;
    sessionData.receiverAsset = create(AssetSchema, {
      networkId: create(NetworkIdSchema, { id: RECIPIENT_NETWORK_ID }),
    });
    for (const schema of [
      NewSessionRequestSchema,
      PreSATPTransferRequestSchema,
      TransferProposalRequestSchema,
      TransferCommenceRequestSchema,
    ]) {
      saveMessageInSessionData(sessionData, create(schema) as never);
    }
    const stored = create(LockAssertionRequestSchema, {});
    saveMessageInSessionData(sessionData, stored);
    sessions.set(session.getSessionId(), session);
    return { session, stored };
  }

  it("sends the last stored request again while the counterparty is unavailable", async () => {
    const { session, stored } = recoveredAfterLockAssertion();
    const refused = new ConnectError("no", Code.Internal);
    lockAssertion
      .mockRejectedValueOnce(unavailable())
      .mockRejectedValueOnce(unavailable())
      .mockRejectedValueOnce(refused);

    await expect(manager.resume(session.getSessionId())).rejects.toThrow(
      TransactError,
    );

    expect(lockAssertion).toHaveBeenCalledTimes(3);
    for (const [request] of lockAssertion.mock.calls) {
      expect(request).toBe(stored);
    }
    expect(otherStageCalls).not.toHaveBeenCalled();
    expect(session.getClientSessionData().state).toBe(State.ONGOING);
    const latest = await localRepository.readLastestLog(session.getSessionId());
    expect(latest.key).toBe(
      buildTerminalStateLogEntry(session.getClientSessionData()).key,
    );
    expect(JSON.parse(latest.data).state).toBe(State.ONGOING);
  });

  it("stops sending once the session leaves ONGOING", async () => {
    const { session } = recoveredAfterLockAssertion();
    lockAssertion.mockImplementation(async () => {
      const calls = lockAssertion.mock.calls.length;
      if (calls === 2) {
        session.getClientSessionData().state = State.RECOVERING;
      }
      // Ends a loop that does not stop, so that it fails on the count below.
      throw calls < 5 ? unavailable() : new ConnectError("no", Code.Internal);
    });

    await expect(manager.resume(session.getSessionId())).rejects.toThrow(
      TransactError,
    );

    expect(lockAssertion).toHaveBeenCalledTimes(2);
  });

  it.each(
    [State.ONGOING, State.RECOVERING, State.COMPLETED, State.ERROR].map(
      (state) => [State[state], state] as const,
    ),
  )("refuses a session that is %s", async (_name, state) => {
    const { session } = recoveredAfterLockAssertion();
    session.getClientSessionData().state = state;

    await expect(manager.resume(session.getSessionId())).rejects.toThrow(
      SessionNotResumableError,
    );
    expect(lockAssertion).not.toHaveBeenCalled();
    expect(session.getClientSessionData().state).toBe(state);
  });

  it("refuses a session whose transfer is still running, and not after it ends", async () => {
    const { session } = recoveredAfterLockAssertion();
    session.getClientSessionData().state = State.ONGOING;
    let answer!: (error: Error) => void;
    lockAssertion.mockReturnValueOnce(
      new Promise<never>((_resolve, reject) => {
        answer = reject;
      }),
    );
    const running = manager.transfer(session, MessageType.ASSERTION_RECEIPT);
    await new Promise((resolve) => setImmediate(resolve));
    session.getClientSessionData().state = State.RECOVERED;

    await expect(manager.resume(session.getSessionId())).rejects.toThrow(
      /still running/,
    );

    answer(new ConnectError("no", Code.Internal));
    await expect(running).rejects.toThrow(TransactError);
    expect(lockAssertion).toHaveBeenCalledTimes(1);

    lockAssertion.mockRejectedValueOnce(new ConnectError("no", Code.Internal));
    await expect(manager.resume(session.getSessionId())).rejects.toThrow(
      TransactError,
    );
    expect(lockAssertion).toHaveBeenCalledTimes(2);
  });
});
