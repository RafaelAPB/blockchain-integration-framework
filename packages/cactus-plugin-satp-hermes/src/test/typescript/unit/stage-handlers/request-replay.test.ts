/**
 * A request that reaches a server twice. The server answers the repeat with
 * the response it gave the first time and runs nothing, so a client that
 * lost a response, or was rebuilt from its log, can send its request again
 * without a step, or its ledger action, happening twice. A request that a
 * stopped process received and never answered runs again.
 */
import "jest-extended";
import {
  create,
  type DescMessage,
  type Message,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import { Code, ConnectError, type ConnectRouter } from "@connectrpc/connect";
import { replayAnsweredRequest } from "../../../../main/typescript/core/stage-handlers/handler-utils";
import { Stage0SATPHandler } from "../../../../main/typescript/core/stage-handlers/stage0-handler";
import { Stage1SATPHandler } from "../../../../main/typescript/core/stage-handlers/stage1-handler";
import { Stage2SATPHandler } from "../../../../main/typescript/core/stage-handlers/stage2-handler";
import { Stage3SATPHandler } from "../../../../main/typescript/core/stage-handlers/stage3-handler";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import {
  saveHash,
  saveMessageInSessionData,
} from "../../../../main/typescript/core/session-utils";
import { MessageType } from "../../../../main/typescript/generated/proto/cacti/satp/v13/common/message_pb";
import {
  NewSessionRequestSchema,
  NewSessionResponseSchema,
  PreSATPTransferRequestSchema,
  PreSATPTransferResponseSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_0_pb";
import {
  TransferCommenceRequestSchema,
  TransferCommenceResponseSchema,
  TransferProposalRequestSchema,
  TransferProposalResponseSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_1_pb";
import {
  LockAssertionRequestSchema,
  LockAssertionResponseSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_2_pb";
import {
  CommitFinalAssertionRequestSchema,
  CommitFinalAssertionResponseSchema,
  CommitPreparationRequestSchema,
  CommitPreparationResponseSchema,
  TransferCompleteRequestSchema,
  TransferCompleteResponseSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/stage_3_pb";
import {
  State,
  type SessionData,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import type { SATPHandlerOptions } from "../../../../main/typescript/types/satp-protocol";
import { getHash } from "../../../../main/typescript/utils/gateway-utils";

const monitorService = MonitorService.createOrGetMonitorService({
  enabled: false,
});

type StageHandler = new (options: SATPHandlerOptions) => {
  setupRouter(router: ConnectRouter): void;
};

interface IStep {
  rpc: string;
  implementation: string;
  handler: StageHandler;
  requestType: MessageType;
  requestSchema: DescMessage;
  responseType: MessageType;
  responseSchema: DescMessage;
  /** Stage 0 carries the session id on the message, later stages in `common`. */
  sessionIdInCommon: boolean;
}

const step = (
  rpc: string,
  handler: StageHandler,
  requestType: MessageType,
  requestSchema: DescMessage,
  responseType: MessageType,
  responseSchema: DescMessage,
  sessionIdInCommon = true,
): IStep => ({
  rpc,
  implementation: `${rpc[0].toUpperCase()}${rpc.slice(1)}Implementation`,
  handler,
  requestType,
  requestSchema,
  responseType,
  responseSchema,
  sessionIdInCommon,
});

/** The eight requests a server answers, core-16 Figure 2 and stage 0. */
const STEPS: IStep[] = [
  step(
    "newSession",
    Stage0SATPHandler,
    MessageType.NEW_SESSION_REQUEST,
    NewSessionRequestSchema,
    MessageType.NEW_SESSION_RESPONSE,
    NewSessionResponseSchema,
    false,
  ),
  step(
    "preSATPTransfer",
    Stage0SATPHandler,
    MessageType.PRE_SATP_TRANSFER_REQUEST,
    PreSATPTransferRequestSchema,
    MessageType.PRE_SATP_TRANSFER_RESPONSE,
    PreSATPTransferResponseSchema,
    false,
  ),
  step(
    "transferProposal",
    Stage1SATPHandler,
    MessageType.INIT_PROPOSAL,
    TransferProposalRequestSchema,
    MessageType.INIT_RECEIPT,
    TransferProposalResponseSchema,
  ),
  step(
    "transferCommence",
    Stage1SATPHandler,
    MessageType.TRANSFER_COMMENCE_REQUEST,
    TransferCommenceRequestSchema,
    MessageType.TRANSFER_COMMENCE_RESPONSE,
    TransferCommenceResponseSchema,
  ),
  step(
    "lockAssertion",
    Stage2SATPHandler,
    MessageType.LOCK_ASSERT,
    LockAssertionRequestSchema,
    MessageType.ASSERTION_RECEIPT,
    LockAssertionResponseSchema,
  ),
  step(
    "commitPreparation",
    Stage3SATPHandler,
    MessageType.COMMIT_PREPARE,
    CommitPreparationRequestSchema,
    MessageType.COMMIT_READY,
    CommitPreparationResponseSchema,
  ),
  step(
    "commitFinalAssertion",
    Stage3SATPHandler,
    MessageType.COMMIT_FINAL,
    CommitFinalAssertionRequestSchema,
    MessageType.ACK_COMMIT_FINAL,
    CommitFinalAssertionResponseSchema,
  ),
  step(
    "transferComplete",
    Stage3SATPHandler,
    MessageType.COMMIT_TRANSFER_COMPLETE,
    TransferCompleteRequestSchema,
    MessageType.COMMIT_TRANSFER_COMPLETE_RESPONSE,
    TransferCompleteResponseSchema,
  ),
];

function newServerSession(): SATPSession {
  return new SATPSession({
    contextID: "context",
    server: true,
    client: false,
    monitorService,
  });
}

function messageOf(
  schema: DescMessage,
  sessionId: string,
  inCommon: boolean,
  hashPrevMessage = "",
): Message {
  const init = inCommon
    ? { common: { sessionId }, hashPrevMessage }
    : { sessionId, hashPrevMessage };
  return create(schema, init as MessageInitShape<DescMessage>);
}

/** The session as it is once the server received `request`. */
function receive(sessionData: SessionData, s: IStep, request: Message): void {
  saveHash(sessionData, s.requestType, getHash(request));
}

/** The session as it is once the server answered with `response`. */
function answer(sessionData: SessionData, response: Message): void {
  saveMessageInSessionData(
    sessionData,
    response as Parameters<typeof saveMessageInSessionData>[1],
  );
}

describe("replayAnsweredRequest", () => {
  const lock = STEPS.find((s) => s.rpc === "lockAssertion")!;
  let session: SATPSession;
  let sessionData: SessionData;
  let request: Message;
  let response: Message;

  const replay = (received: Message = request, running = false) =>
    replayAnsweredRequest(
      session,
      received,
      lock.requestType,
      lock.responseType,
      lock.responseSchema,
      running,
    );
  const refusal = (received?: Message, running = false): ConnectError => {
    try {
      replay(received, running);
    } catch (error) {
      return error as ConnectError;
    }
    throw new Error("the request was not refused");
  };

  beforeEach(() => {
    session = newServerSession();
    sessionData = session.getServerSessionData();
    request = messageOf(lock.requestSchema, sessionData.id, true);
    response = messageOf(lock.responseSchema, sessionData.id, true);
  });

  it("leaves a request the session has not received to the handler", () => {
    expect(replay()).toBeUndefined();
  });

  it("leaves a request for a session this gateway does not serve to the handler", () => {
    session = new SATPSession({
      contextID: "context",
      server: false,
      client: true,
      monitorService,
    });

    expect(replay()).toBeUndefined();
    expect(
      replayAnsweredRequest(
        undefined,
        request,
        lock.requestType,
        lock.responseType,
        lock.responseSchema,
        false,
      ),
    ).toBeUndefined();
  });

  it.each([
    ["ONGOING", State.ONGOING],
    ["COMPLETED", State.COMPLETED],
  ])(
    "returns the stored response to a repeated request while the session is %s",
    (_name, state) => {
      receive(sessionData, lock, request);
      answer(sessionData, response);
      sessionData.state = state;

      expect(replay()).toBe(response);
    },
  );

  it("refuses a repeated request while its first delivery is processed, to be sent again later", () => {
    receive(sessionData, lock, request);

    expect(refusal(request, true).code).toBe(Code.Unavailable);
  });

  it("leaves a request that a stopped process received and did not answer to the handler", () => {
    receive(sessionData, lock, request);

    expect(replay()).toBeUndefined();
  });

  it.each([
    ["REJECTED", State.REJECTED],
    ["ERROR", State.ERROR],
    ["COMPLETED", State.COMPLETED],
  ])(
    "refuses a request received and not answered once the session is %s",
    (_name, state) => {
      receive(sessionData, lock, request);
      sessionData.state = state;

      expect(refusal().code).toBe(Code.FailedPrecondition);
    },
  );

  it("refuses a different request for a step that was already received", () => {
    receive(sessionData, lock, request);
    answer(sessionData, response);
    const other = messageOf(lock.requestSchema, sessionData.id, true, "other");

    expect(refusal(other).code).toBe(Code.FailedPrecondition);
  });

  it("refuses every request while the session is being recovered, to be sent again later", () => {
    sessionData.state = State.RECOVERING;
    expect(refusal().code).toBe(Code.Unavailable);

    receive(sessionData, lock, request);
    answer(sessionData, response);
    expect(refusal().code).toBe(Code.Unavailable);
  });

  it("refuses every request of a recovered session until it is resumed, to be sent again later", () => {
    sessionData.state = State.RECOVERED;
    expect(refusal().code).toBe(Code.Unavailable);

    receive(sessionData, lock, request);
    expect(refusal().code).toBe(Code.Unavailable);

    answer(sessionData, response);
    expect(refusal().code).toBe(Code.Unavailable);

    sessionData.state = State.ONGOING;
    expect(replay()).toBe(response);
  });

  it.each([
    ["REJECTED", State.REJECTED],
    ["ERROR", State.ERROR],
  ])("does not repeat a response once the session is %s", (_name, state) => {
    receive(sessionData, lock, request);
    answer(sessionData, response);
    sessionData.state = state;

    expect(refusal().code).toBe(Code.FailedPrecondition);
  });

  it("changes nothing in the session when it refuses", () => {
    receive(sessionData, lock, request);
    sessionData.state = State.RECOVERING;
    const before = getHash(sessionData);

    refusal();

    expect(getHash(sessionData)).toBe(before);
  });
});

describe("the server RPCs", () => {
  type Rpc = (request: Message) => Promise<Message>;

  function serve(s: IStep, sessions: Map<string, SATPSession>) {
    const handler = new s.handler({
      sessions,
      serverService: {},
      clientService: {},
      bridgeClient: {},
      pubkeys: new Map(),
      gatewayId: "gateway",
      loggerOptions: { label: "request-replay-test", level: "WARN" },
      stage: "test",
      monitorService,
    } as unknown as SATPHandlerOptions);
    const implementation = jest
      .spyOn(handler as unknown as Record<string, Rpc>, s.implementation)
      .mockResolvedValue(messageOf(s.responseSchema, "from-the-handler", true));
    let served: Record<string, Rpc> = {};
    handler.setupRouter({
      service: (_service: unknown, registered: Record<string, Rpc>) => {
        served = registered;
      },
    } as unknown as ConnectRouter);
    return { rpc: served[s.rpc], implementation };
  }

  it.each(STEPS)(
    "$rpc answers a repeated request with the stored response and does not run the step",
    async (s) => {
      const session = newServerSession();
      const sessionData = session.getServerSessionData();
      const request = messageOf(
        s.requestSchema,
        sessionData.id,
        s.sessionIdInCommon,
      );
      const response = messageOf(s.responseSchema, sessionData.id, true);
      receive(sessionData, s, request);
      answer(sessionData, response);
      const { rpc, implementation } = serve(
        s,
        new Map([[sessionData.id, session]]),
      );

      await expect(rpc(request)).resolves.toBe(response);

      expect(implementation).not.toHaveBeenCalled();
    },
  );

  it.each(STEPS)(
    "$rpc refuses a request that arrives while its first delivery is processed, and runs the step once",
    async (s) => {
      const session = newServerSession();
      const sessionData = session.getServerSessionData();
      const request = messageOf(
        s.requestSchema,
        sessionData.id,
        s.sessionIdInCommon,
      );
      const response = messageOf(s.responseSchema, sessionData.id, true);
      const { rpc, implementation } = serve(
        s,
        new Map([[sessionData.id, session]]),
      );
      let finish!: (answered: Message) => void;
      implementation.mockReturnValueOnce(
        new Promise<Message>((resolve) => {
          finish = resolve;
        }),
      );

      const first = rpc(request);
      await expect(rpc(request)).rejects.toMatchObject({
        code: Code.Unavailable,
      });
      finish(response);

      await expect(first).resolves.toBe(response);
      expect(implementation).toHaveBeenCalledOnce();
    },
  );

  it.each(STEPS)(
    "$rpc runs again a request that a stopped process received and did not answer",
    async (s) => {
      const session = newServerSession();
      const sessionData = session.getServerSessionData();
      const request = messageOf(
        s.requestSchema,
        sessionData.id,
        s.sessionIdInCommon,
      );
      receive(sessionData, s, request);
      const { rpc, implementation } = serve(
        s,
        new Map([[sessionData.id, session]]),
      );

      await rpc(request);

      expect(implementation).toHaveBeenCalledExactlyOnceWith(request);
    },
  );

  it("no longer counts a step as processed once it throws", async () => {
    const lock = STEPS.find((s) => s.rpc === "lockAssertion")!;
    const session = newServerSession();
    const sessionData = session.getServerSessionData();
    const request = messageOf(lock.requestSchema, sessionData.id, true);
    const { rpc, implementation } = serve(
      lock,
      new Map([[sessionData.id, session]]),
    );
    implementation.mockRejectedValueOnce(new Error("the step failed"));

    await expect(rpc(request)).rejects.toThrow("the step failed");
    await rpc(request);

    expect(implementation).toHaveBeenCalledTimes(2);
  });

  it.each(STEPS)("$rpc runs the step for a first request", async (s) => {
    const session = newServerSession();
    const sessionData = session.getServerSessionData();
    const request = messageOf(
      s.requestSchema,
      sessionData.id,
      s.sessionIdInCommon,
    );
    const { rpc, implementation } = serve(
      s,
      new Map([[sessionData.id, session]]),
    );

    await rpc(request);

    expect(implementation).toHaveBeenCalledExactlyOnceWith(request);
  });
});
