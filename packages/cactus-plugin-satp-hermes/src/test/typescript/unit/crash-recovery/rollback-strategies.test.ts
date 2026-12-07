/**
 * The per-stage rollback strategies against two balance-tracking fake
 * ledgers: for a crash after every ledger step of core-16 Figure 2, for
 * either gateway deciding to roll back first, and for steps whose outcome
 * the log does not record and the ledger has to settle.
 */
import "jest-extended";
import { create } from "@bufbuild/protobuf";
import {
  JsObjectSigner,
  Secp256k1Keys,
} from "@hyperledger-cacti/cactus-common";
import { saveExchangeHash } from "../../../../main/typescript/core/crash-management/recovery-messages";
import { LedgerActionStatus } from "../../../../main/typescript/core/crash-management/ledger-actions";
import {
  ROLLBACK_STATUS,
  RollbackAction,
  toRollbackOutcome,
  type ILedgerActionLog,
  type IRollbackStrategyDeps,
} from "../../../../main/typescript/core/crash-management/rollback/base-rollback-strategy";
import { RollbackStrategyFactory } from "../../../../main/typescript/core/crash-management/rollback/rollback-strategy-factory";
import { Stage0RollbackStrategy } from "../../../../main/typescript/core/crash-management/rollback/stage0-rollback-strategy";
import { Stage1RollbackStrategy } from "../../../../main/typescript/core/crash-management/rollback/stage1-rollback-strategy";
import { Stage2RollbackStrategy } from "../../../../main/typescript/core/crash-management/rollback/stage2-rollback-strategy";
import { Stage3RollbackStrategy } from "../../../../main/typescript/core/crash-management/rollback/stage3-rollback-strategy";
import { describeError } from "../../../../main/typescript/core/errors/crash-recovery-errors";
import { SATPLoggerProvider } from "../../../../main/typescript/core/satp-logger-provider";
import { SATPSession } from "../../../../main/typescript/core/satp-session";
import { ROLLBACK_LOG_TYPE_PREFIX } from "../../../../main/typescript/core/types";
import type { BridgeManagerClientInterface } from "../../../../main/typescript/cross-chain-mechanisms/bridge/interfaces/bridge-manager-client-interface";
import { LeafError } from "../../../../main/typescript/cross-chain-mechanisms/common/errors";
import { KnexLocalLogRepository } from "../../../../main/typescript/database/repository/knex-local-log-repository";
import type { RollbackState } from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/crash_recovery_pb";
import {
  Stage0HashesSchema,
  Stage3HashesSchema,
  Type,
  type SessionData,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { MonitorService } from "../../../../main/typescript/services/monitoring/monitor";
import { bufArray2HexStr } from "../../../../main/typescript/utils/gateway-utils";
import {
  FakeLedger,
  insertLedgerActionLog,
  makeCommitStageFixture,
  makeStageFixture,
  RECIPIENT_NETWORK_ID,
  SENDER_NETWORK_ID,
  TRANSFER_AMOUNT,
  type StageFixture,
} from "./two-gateway-connect-harness";

const monitorService = MonitorService.createOrGetMonitorService({
  logLevel: "silent",
  enabled: false,
});
monitorService.init();
const log = SATPLoggerProvider.getOrCreate(
  { level: "silent", label: "rollback-strategies-test" },
  monitorService,
);

const { NOT_STARTED, DONE, FAILED, UNKNOWN } = LedgerActionStatus;

interface ISide {
  ledger: FakeLedger;
  repository: KnexLocalLogRepository;
  sessions: Map<string, SATPSession>;
  session: SATPSession;
  sessionData: SessionData;
  /** The network of every bridge the rollback asked for, in order. */
  networks: string[];
  rollBack: () => Promise<RollbackState>;
}

interface IScenario {
  client: ISide;
  server: ISide;
}

const asset = { amount: TRANSFER_AMOUNT };

/** The ledger steps of a transfer, in the order core-16 Figure 2 runs them. */
const FORWARD_STEPS: Array<{
  name: string;
  side: "client" | "server";
  type: string;
  apply: (ledger: FakeLedger) => Promise<unknown>;
}> = [
  {
    name: "wrap on the source (stage 0)",
    side: "client",
    type: "wrap-token-client",
    apply: (l) => l.executionLayer.wrapAsset(),
  },
  {
    name: "wrap on the destination (stage 0)",
    side: "server",
    type: "wrap-token-server",
    apply: (l) => l.executionLayer.wrapAsset(),
  },
  {
    name: "lock (2.1)",
    side: "client",
    type: "lock-asset",
    apply: (l) => l.executionLayer.lockAsset(asset),
  },
  {
    name: "mint (3.2)",
    side: "server",
    type: "mint-asset",
    apply: (l) => l.executionLayer.mintAsset(asset),
  },
  {
    name: "burn (3.4)",
    side: "client",
    type: "burn-asset",
    apply: (l) => l.executionLayer.burnAsset(asset),
  },
  {
    name: "assign (3.6)",
    side: "server",
    type: "assign-asset",
    apply: (l) => l.executionLayer.assignAsset(asset),
  },
];
const WRAP_STEPS = 2;
const LOCK_STEP = 2;
const MINT_STEP = 3;
const BURN_STEP = 4;
const ASSIGN_STEP = 5;

const repositories: KnexLocalLogRepository[] = [];

function newKeys() {
  const pair = Secp256k1Keys.generateKeyPairsBuffer();
  return {
    pubKey: bufArray2HexStr(pair.publicKey),
    signer: new JsObjectSigner({ privateKey: pair.privateKey }),
  };
}

async function makeSide(
  sessionData: SessionData,
  ownerBalance: number,
): Promise<ISide> {
  const repository = new KnexLocalLogRepository({
    client: "sqlite3",
    connection: ":memory:",
    useNullAsDefault: true,
  });
  await repository.migrate();
  repositories.push(repository);
  const ledger = new FakeLedger();
  ledger.owner = ownerBalance;
  const session = SATPSession.recreateSession(sessionData, monitorService);
  const sessions = new Map([[sessionData.id, session]]);
  const networks: string[] = [];
  const factory = new RollbackStrategyFactory({
    bridgeManager: {
      getSATPExecutionLayer: (networkId: { id: string }) => {
        networks.push(networkId.id);
        return ledger.executionLayer;
      },
    } as unknown as BridgeManagerClientInterface,
    logRepository: repository,
    log,
    monitorService,
    sessions,
  });
  return {
    ledger,
    repository,
    sessions,
    session,
    sessionData,
    networks,
    rollBack: () =>
      factory.createStrategy(sessionData).execute(session, sessionData.role),
  };
}

/**
 * The session data both gateways hold once `stepsDone` ledger steps ran:
 * the stage each side stopped in follows from the messages exchanged.
 */
function fixtureAfter(stepsDone: number): StageFixture {
  if (stepsDone <= LOCK_STEP) {
    const fixture = makeStageFixture(2, newKeys(), newKeys());
    if (stepsDone < WRAP_STEPS) {
      fixture.clientSessionData.hashes!.stage0 = create(Stage0HashesSchema, {});
      fixture.serverSessionData.hashes!.stage0 = create(Stage0HashesSchema, {});
    }
    return fixture;
  }
  return makeCommitStageFixture(newKeys(), newKeys());
}

/**
 * A transfer whose first `stepsDone` ledger steps completed, optionally
 * with the next one started and never logged as finished.
 */
async function transferAfter(
  stepsDone: number,
  options: {
    /** The next step was started; `true` if it also reached the ledger. */
    nextStepReachedLedger?: boolean;
    commitFinalDelivered?: boolean;
  } = {},
): Promise<IScenario> {
  const inFlight = options.nextStepReachedLedger !== undefined;
  const fixture = fixtureAfter(inFlight ? stepsDone + 1 : stepsDone);
  if (options.commitFinalDelivered) {
    fixture.serverSessionData.hashes!.stage3 = create(Stage3HashesSchema, {
      commitFinalAssertionRequestMessageHash: "h14",
    });
  }
  const scenario: IScenario = {
    client: await makeSide(fixture.clientSessionData, TRANSFER_AMOUNT),
    server: await makeSide(fixture.serverSessionData, 0),
  };

  for (const [index, step] of FORWARD_STEPS.entries()) {
    const side = scenario[step.side];
    if (index < stepsDone) {
      await step.apply(side.ledger);
      await insertLedgerActionLog(
        side.repository,
        side.sessionData,
        step.type,
        ["init", "exec", "done"],
      );
    } else if (index === stepsDone && inFlight) {
      if (options.nextStepReachedLedger) {
        await step.apply(side.ledger);
      }
      await insertLedgerActionLog(
        side.repository,
        side.sessionData,
        step.type,
        ["init", "exec"],
      );
    }
  }
  scenario.client.ledger.calls.length = 0;
  scenario.server.ledger.calls.length = 0;
  return scenario;
}

/**
 * One gateway rolls back; only if that completed does it send ROLLBACK,
 * after which the other rolls back too. Returns both statuses; the second
 * is undefined when no ROLLBACK was sent.
 */
async function rollBack(
  scenario: IScenario,
  initiator: "client" | "server",
): Promise<{ first: string; second?: string }> {
  const first = scenario[initiator];
  const second = scenario[initiator === "client" ? "server" : "client"];
  const firstState = await first.rollBack();
  if (firstState.status !== ROLLBACK_STATUS.COMPLETED) {
    return { first: firstState.status };
  }
  await saveExchangeHash(
    second.repository,
    second.sessionData,
    "rollback-received",
    "hash-of-the-rollback",
  );
  return { first: firstState.status, second: (await second.rollBack()).status };
}

function assetTotal(scenario: IScenario): number {
  return scenario.client.ledger.owner + scenario.server.ledger.beneficiary;
}

/** Another session of the same gateway, still open, moving the same asset. */
function addOpenSessionOnSameAsset(side: ISide): void {
  const other = makeStageFixture(2, newKeys(), newKeys());
  const data =
    side.sessionData.role === Type.CLIENT
      ? other.clientSessionData
      : other.serverSessionData;
  side.sessions.set(data.id, SATPSession.recreateSession(data, monitorService));
}

afterAll(async () => {
  await Promise.all(repositories.map((repository) => repository.destroy()));
});

describe("rollback strategies", () => {
  describe.each(["client", "server"] as const)(
    "when the %s rolls back first",
    (initiator) => {
      it.each([0, 1, 2, 3, 4])(
        "restores the asset to its owner after %i completed ledger steps",
        async (stepsDone) => {
          const scenario = await transferAfter(stepsDone);

          const result = await rollBack(scenario, initiator);

          expect(result).toEqual({
            first: ROLLBACK_STATUS.COMPLETED,
            second: ROLLBACK_STATUS.COMPLETED,
          });
          expect(scenario.client.ledger.owner).toBe(TRANSFER_AMOUNT);
          expect(scenario.client.ledger.locked).toBe(0);
          expect(scenario.server.ledger.minted).toBe(0);
          expect(scenario.server.ledger.beneficiary).toBe(0);
          // Both ledgers are as they were before the session.
          expect(scenario.client.ledger.wrapped).toBeFalse();
          expect(scenario.server.ledger.wrapped).toBeFalse();
        },
      );

      it.each([0, 1, 2, 3, 4, 5, 6])(
        "never leaves more than one copy of the asset after %i completed ledger steps",
        async (stepsDone) => {
          const scenario = await transferAfter(stepsDone);

          const result = await rollBack(scenario, initiator);

          expect(assetTotal(scenario)).toBeLessThanOrEqual(TRANSFER_AMOUNT);
          // An asset that is not with its owner or the beneficiary is
          // always reported by at least one side.
          if (assetTotal(scenario) < TRANSFER_AMOUNT) {
            expect([result.first, result.second]).not.toEqual([
              ROLLBACK_STATUS.COMPLETED,
              ROLLBACK_STATUS.COMPLETED,
            ]);
          }
        },
      );

      it.each([0, 1, 2, 3, 4, 5, 6])(
        "does nothing on the ledger when run again after %i completed ledger steps",
        async (stepsDone) => {
          const scenario = await transferAfter(stepsDone);
          await rollBack(scenario, initiator);
          const clientCalls = [...scenario.client.ledger.calls];
          const serverCalls = [...scenario.server.ledger.calls];

          await rollBack(scenario, initiator);

          expect(scenario.client.ledger.calls).toEqual(clientCalls);
          expect(scenario.server.ledger.calls).toEqual(serverCalls);
        },
      );
    },
  );

  describe("after the source asset was burned", () => {
    it("the client refuses and sends no ROLLBACK", async () => {
      const scenario = await transferAfter(BURN_STEP + 1);

      expect(await rollBack(scenario, "client")).toEqual({
        first: ROLLBACK_STATUS.REFUSED,
      });
      expect(scenario.client.ledger.calls).toEqual([]);
      expect(scenario.server.ledger.minted).toBe(TRANSFER_AMOUNT);
    });

    it("a server that never saw commit-final burns, and the client then holds for re-issue", async () => {
      const scenario = await transferAfter(BURN_STEP + 1);

      expect(await rollBack(scenario, "server")).toEqual({
        first: ROLLBACK_STATUS.COMPLETED,
        second: ROLLBACK_STATUS.HELD,
      });
      // Nothing is minted on the source automatically.
      expect(scenario.client.ledger.calls).toEqual([]);
      expect(assetTotal(scenario)).toBe(0);
    });

    it("a server that saw commit-final refuses", async () => {
      const scenario = await transferAfter(BURN_STEP + 1, {
        commitFinalDelivered: true,
      });

      expect(await rollBack(scenario, "server")).toEqual({
        first: ROLLBACK_STATUS.REFUSED,
      });
      expect(scenario.server.ledger.minted).toBe(TRANSFER_AMOUNT);
    });

    it("both refuse once the asset was assigned", async () => {
      const scenario = await transferAfter(FORWARD_STEPS.length);

      expect(await rollBack(scenario, "client")).toEqual({
        first: ROLLBACK_STATUS.REFUSED,
      });
      expect(await rollBack(scenario, "server")).toEqual({
        first: ROLLBACK_STATUS.REFUSED,
      });
      expect(scenario.server.ledger.beneficiary).toBe(TRANSFER_AMOUNT);
    });
  });

  describe("a ledger step that was started and whose outcome is not in the log", () => {
    it.each([
      [LOCK_STEP, "client"],
      [MINT_STEP, "server"],
    ] as const)(
      "is not compensated when the ledger shows step %i never took effect",
      async (step, sideName) => {
        const scenario = await transferAfter(step, {
          nextStepReachedLedger: false,
        });
        const side = scenario[sideName];

        const state = await side.rollBack();

        expect(state.status).toBe(ROLLBACK_STATUS.COMPLETED);
        expect(side.ledger.calls).toEqual(["unwrapAsset"]);
      },
    );

    it.each([
      [LOCK_STEP, "client", "unlockAsset"],
      [MINT_STEP, "server", "burnAsset"],
    ] as const)(
      "is compensated when the ledger shows step %i took effect",
      async (step, sideName, compensation) => {
        const scenario = await transferAfter(step, {
          nextStepReachedLedger: true,
        });
        const side = scenario[sideName];

        const state = await side.rollBack();

        expect(state.status).toBe(ROLLBACK_STATUS.COMPLETED);
        expect(side.ledger.calls).toEqual([compensation, "unwrapAsset"]);
        expect(side.ledger.locked + side.ledger.minted).toBe(0);
      },
    );

    it("unlocks when the ledger shows the burn never took effect", async () => {
      const scenario = await transferAfter(BURN_STEP, {
        nextStepReachedLedger: false,
      });

      const state = await scenario.client.rollBack();

      expect(state.status).toBe(ROLLBACK_STATUS.COMPLETED);
      expect(scenario.client.ledger.calls).toEqual([
        "unlockAsset",
        "unwrapAsset",
      ]);
      expect(scenario.client.ledger.owner).toBe(TRANSFER_AMOUNT);
    });

    it("refuses when the ledger shows the burn took effect", async () => {
      const scenario = await transferAfter(BURN_STEP, {
        nextStepReachedLedger: true,
      });

      const state = await scenario.client.rollBack();

      expect(state.status).toBe(ROLLBACK_STATUS.REFUSED);
      expect(scenario.client.ledger.calls).toEqual([]);
    });

    it("refuses when the ledger shows the assignment took effect", async () => {
      const scenario = await transferAfter(ASSIGN_STEP, {
        nextStepReachedLedger: true,
      });
      // commit-final is what triggers the assignment; without its hash the
      // ledger is the only evidence.
      scenario.server.sessionData.hashes!.stage3 = create(Stage3HashesSchema, {
        commitPreparationRequestMessageHash: "h12",
        commitReadyResponseMessageHash: "h13",
      });

      const state = await scenario.server.rollBack();

      expect(state.status).toBe(ROLLBACK_STATUS.REFUSED);
      expect(scenario.server.ledger.beneficiary).toBe(TRANSFER_AMOUNT);
    });

    it("holds when what the bridge holds may belong to another open session", async () => {
      const scenario = await transferAfter(LOCK_STEP, {
        nextStepReachedLedger: true,
      });
      addOpenSessionOnSameAsset(scenario.client);

      const state = await scenario.client.rollBack();

      expect(state.status).toBe(ROLLBACK_STATUS.HELD);
      expect(scenario.client.ledger.calls).toEqual([]);
      expect(scenario.client.ledger.locked).toBe(TRANSFER_AMOUNT);
    });

    it("still concludes that nothing was locked when another open session shares the asset", async () => {
      const scenario = await transferAfter(LOCK_STEP, {
        nextStepReachedLedger: false,
      });
      addOpenSessionOnSameAsset(scenario.client);

      const state = await scenario.client.rollBack();

      expect(state.status).toBe(ROLLBACK_STATUS.COMPLETED);
      expect(scenario.client.ledger.calls).toEqual([]);
    });
  });

  describe("the ledger is checked before a compensation", () => {
    it("does not unlock an asset the log says was locked but the bridge no longer holds", async () => {
      const scenario = await transferAfter(LOCK_STEP + 1);
      // Released outside this rollback, for instance by an operator.
      await scenario.client.ledger.executionLayer.unlockAsset(asset);
      scenario.client.ledger.calls.length = 0;

      const state = await scenario.client.rollBack();

      expect(state.status).toBe(ROLLBACK_STATUS.COMPLETED);
      expect(scenario.client.ledger.calls).toEqual(["unwrapAsset"]);
      expect(scenario.client.ledger.owner).toBe(TRANSFER_AMOUNT);
    });

    it.each([
      ["took effect", true, ["unwrapAsset"]],
      ["did not take effect", false, ["unlockAsset", "unwrapAsset"]],
    ] as const)(
      "resolves a compensation that an earlier run started and that %s",
      async (_what, tookEffect, calls) => {
        const scenario = await transferAfter(LOCK_STEP + 1);
        const { client } = scenario;
        await insertLedgerActionLog(
          client.repository,
          client.sessionData,
          `${ROLLBACK_LOG_TYPE_PREFIX}${RollbackAction.UNLOCK_ASSET}`,
          ["init", "exec"],
        );
        if (tookEffect) {
          await client.ledger.executionLayer.unlockAsset(asset);
          client.ledger.calls.length = 0;
        }

        const first = await client.rollBack();
        const second = await client.rollBack();

        expect(first.status).toBe(ROLLBACK_STATUS.COMPLETED);
        expect(second.status).toBe(ROLLBACK_STATUS.COMPLETED);
        expect(client.ledger.calls).toEqual(calls);
        expect(client.ledger.owner).toBe(TRANSFER_AMOUNT);
      },
    );

    it("changes nothing when the ledger cannot be read, and works once it can", async () => {
      const scenario = await transferAfter(LOCK_STEP + 1);
      const { client } = scenario;
      client.ledger.unreadable = true;

      await expect(client.rollBack()).rejects.toThrow("ledger unreachable");
      expect(client.ledger.calls).toEqual([]);

      client.ledger.unreadable = false;
      expect((await client.rollBack()).status).toBe(ROLLBACK_STATUS.COMPLETED);
      expect(client.ledger.calls).toEqual(["unlockAsset", "unwrapAsset"]);
    });
  });

  describe("the wrap", () => {
    it("is left in place while the bridge still holds some of the asset", async () => {
      const scenario = await transferAfter(LOCK_STEP + 1);
      const { client } = scenario;
      // Held for something other than this session.
      client.ledger.locked += 50;

      const state = await client.rollBack();

      expect(state.status).toBe(ROLLBACK_STATUS.COMPLETED);
      expect(client.ledger.calls).toEqual(["unlockAsset"]);
      expect(client.ledger.wrapped).toBeTrue();
      // The counterparty is told what was undone, not what was left.
      expect(toRollbackOutcome(state)).toMatchObject({
        completed: true,
        actionsPerformed: [RollbackAction.UNLOCK_ASSET],
        failedActions: [],
      });
    });

    it("is left in place while another open session uses the asset", async () => {
      const scenario = await transferAfter(LOCK_STEP + 1);
      const { client } = scenario;
      addOpenSessionOnSameAsset(client);

      const state = await client.rollBack();

      expect(state.status).toBe(ROLLBACK_STATUS.COMPLETED);
      expect(client.ledger.calls).toEqual(["unlockAsset"]);
      expect(client.ledger.wrapped).toBeTrue();
    });
  });

  describe("the ledger a gateway compensates on", () => {
    const onlyNetwork = (side: ISide) => [...new Set(side.networks)];

    it("is the source network for the client and the destination network for the server", async () => {
      const scenario = await transferAfter(MINT_STEP + 1);

      await rollBack(scenario, "client");

      expect(scenario.client.ledger.calls).toEqual([
        "unlockAsset",
        "unwrapAsset",
      ]);
      expect(onlyNetwork(scenario.client)).toEqual([SENDER_NETWORK_ID]);
      expect(scenario.server.ledger.calls).toEqual([
        "burnAsset",
        "unwrapAsset",
      ]);
      expect(onlyNetwork(scenario.server)).toEqual([RECIPIENT_NETWORK_ID]);
    });

    it("is the same when only the stage-0 wrap is undone", async () => {
      const scenario = await transferAfter(WRAP_STEPS);
      // Both wrapped, and stage 0 never completed.
      for (const side of [scenario.client, scenario.server]) {
        side.sessionData.hashes!.stage0 = create(Stage0HashesSchema, {});
      }

      await rollBack(scenario, "server");

      expect(scenario.client.ledger.calls).toEqual(["unwrapAsset"]);
      expect(onlyNetwork(scenario.client)).toEqual([SENDER_NETWORK_ID]);
      expect(scenario.server.ledger.calls).toEqual(["unwrapAsset"]);
      expect(onlyNetwork(scenario.server)).toEqual([RECIPIENT_NETWORK_ID]);
    });
  });

  describe("a compensation that fails", () => {
    it("is reported and not retried by a later run", async () => {
      const scenario = await transferAfter(LOCK_STEP + 1);
      scenario.client.ledger.failNext = "unlockAsset";

      const first = await scenario.client.rollBack();
      const second = await scenario.client.rollBack();

      expect(first.status).toBe(ROLLBACK_STATUS.FAILED);
      expect(second.status).toBe(ROLLBACK_STATUS.FAILED);
      expect(scenario.client.ledger.calls).toEqual(["unlockAsset"]);
      expect(scenario.client.ledger.locked).toBe(TRANSFER_AMOUNT);
    });

    it("is described with the cause a bridge error keeps apart from its message", () => {
      const error = new LeafError("no bridge endpoint for network besu-1");

      expect(String(error)).not.toContain("besu-1");
      expect(describeError(error)).toContain(
        "no bridge endpoint for network besu-1",
      );
    });
  });

  describe("a log that does not fit the stage the session stopped in", () => {
    it("holds a session that stopped in stage 1 but whose log records a lock", async () => {
      const fixture = makeStageFixture(1, newKeys(), newKeys());
      const client = await makeSide(fixture.clientSessionData, 0);
      client.ledger.locked = TRANSFER_AMOUNT;
      await insertLedgerActionLog(
        client.repository,
        client.sessionData,
        "lock-asset",
        ["init", "exec", "done"],
      );

      const state = await client.rollBack();

      // Closing the session as rolled back would leave the asset locked.
      expect(state.status).toBe(ROLLBACK_STATUS.HELD);
      expect(client.ledger.calls).toEqual([]);
    });
  });
});

describe("RollbackStrategyFactory", () => {
  const factory = new RollbackStrategyFactory({ log } as IRollbackStrategyDeps);
  const stoppedIn = (stage: 1 | 2 | 3) =>
    makeStageFixture(stage, newKeys(), newKeys()).clientSessionData;
  const withoutStage0 = () => {
    const sessionData = stoppedIn(1);
    sessionData.hashes!.stage0 = create(Stage0HashesSchema, {});
    return sessionData;
  };

  it.each<[string, () => SessionData, new (...args: never[]) => unknown]>([
    ["stage 0 did not complete", withoutStage0, Stage0RollbackStrategy],
    ["stage 1 did not complete", () => stoppedIn(1), Stage1RollbackStrategy],
    ["stage 2 did not complete", () => stoppedIn(2), Stage2RollbackStrategy],
    ["stage 3 did not complete", () => stoppedIn(3), Stage3RollbackStrategy],
    [
      // The stage-3 strategy is the one that refuses a finished transfer.
      "every stage completed",
      () => makeStageFixture(3, newKeys(), newKeys()).serverSessionData,
      Stage3RollbackStrategy,
    ],
  ])("picks the strategy of the stage when %s", (_when, session, expected) => {
    expect(factory.createStrategy(session())).toBeInstanceOf(expected);
  });
});

describe("what each stage's strategy decides", () => {
  const deps = {} as IRollbackStrategyDeps;
  const logOf = (overrides: Partial<ILedgerActionLog>): ILedgerActionLog => ({
    wrap: NOT_STARTED,
    lock: NOT_STARTED,
    burn: NOT_STARTED,
    mint: NOT_STARTED,
    assign: NOT_STARTED,
    ...overrides,
  });
  const facts = { commitFinalSeen: false, peerRolledBack: false };
  const compensate = (...actions: RollbackAction[]) => ({
    kind: "compensate",
    actions,
  });

  it.each([
    ["stage 0", new Stage0RollbackStrategy(deps)],
    ["stage 1", new Stage1RollbackStrategy(deps)],
  ])(
    "%s undoes the wrap this session made, and nothing else",
    (_n, strategy) => {
      for (const role of [Type.CLIENT, Type.SERVER]) {
        expect(strategy.decide(role, logOf({ wrap: DONE }))).toEqual(
          compensate(RollbackAction.UNWRAP_ASSET),
        );
        // A wrap that failed, never ran or cannot be attributed is left alone.
        for (const wrap of [NOT_STARTED, FAILED, UNKNOWN]) {
          expect(strategy.decide(role, logOf({ wrap }))).toEqual(compensate());
        }
      }
    },
  );

  it("stage 2 unlocks on the source, then either side undoes its wrap", () => {
    const strategy = new Stage2RollbackStrategy(deps);
    expect(
      strategy.decide(Type.CLIENT, logOf({ wrap: DONE, lock: DONE })),
    ).toEqual(
      compensate(RollbackAction.UNLOCK_ASSET, RollbackAction.UNWRAP_ASSET),
    );
    expect(strategy.decide(Type.CLIENT, logOf({ lock: DONE }))).toEqual(
      compensate(RollbackAction.UNLOCK_ASSET),
    );
    for (const lock of [NOT_STARTED, FAILED]) {
      expect(strategy.decide(Type.CLIENT, logOf({ lock }))).toEqual(
        compensate(),
      );
    }
    expect(strategy.decide(Type.CLIENT, logOf({ lock: UNKNOWN })).kind).toBe(
      "hold",
    );
    expect(strategy.decide(Type.SERVER, logOf({ wrap: DONE }))).toEqual(
      compensate(RollbackAction.UNWRAP_ASSET),
    );
  });

  describe("stage 3", () => {
    const strategy = new Stage3RollbackStrategy(deps);

    it.each<[string, Partial<ILedgerActionLog>, object, object]>([
      [
        "lock done",
        { lock: DONE },
        {},
        compensate(RollbackAction.UNLOCK_ASSET),
      ],
      [
        "lock done, wrapped",
        { wrap: DONE, lock: DONE },
        {},
        compensate(RollbackAction.UNLOCK_ASSET, RollbackAction.UNWRAP_ASSET),
      ],
      [
        "burn done, wrapped",
        { wrap: DONE, lock: DONE, burn: DONE },
        {},
        { kind: "past-point-of-no-return" },
      ],
      ["lock failed", { lock: FAILED }, {}, compensate()],
      [
        "lock done, burn failed",
        { lock: DONE, burn: FAILED },
        {},
        compensate(RollbackAction.UNLOCK_ASSET),
      ],
      [
        "burn done",
        { lock: DONE, burn: DONE },
        {},
        { kind: "past-point-of-no-return" },
      ],
      [
        "burn done and the peer rolled back",
        { lock: DONE, burn: DONE },
        { peerRolledBack: true },
        { kind: "hold" },
      ],
      ["burn unsettled", { lock: DONE, burn: UNKNOWN }, {}, { kind: "hold" }],
      ["lock unsettled", { lock: UNKNOWN }, {}, { kind: "hold" }],
    ])("on the source: %s", (_name, log, extraFacts, expected) => {
      expect(
        strategy.decide(Type.CLIENT, logOf(log), { ...facts, ...extraFacts }),
      ).toMatchObject(expected);
    });

    it.each<[string, Partial<ILedgerActionLog>, object, object]>([
      [
        "mint done",
        { mint: DONE },
        {},
        compensate(RollbackAction.BURN_MINTED_ASSET),
      ],
      [
        "mint done, wrapped",
        { wrap: DONE, mint: DONE },
        {},
        compensate(
          RollbackAction.BURN_MINTED_ASSET,
          RollbackAction.UNWRAP_ASSET,
        ),
      ],
      ["mint failed", { mint: FAILED }, {}, compensate()],
      [
        "mint done, assign failed",
        { mint: DONE, assign: FAILED },
        {},
        compensate(RollbackAction.BURN_MINTED_ASSET),
      ],
      [
        "commit-final seen",
        { mint: DONE },
        { commitFinalSeen: true },
        { kind: "past-point-of-no-return" },
      ],
      [
        "assign done",
        { mint: DONE, assign: DONE },
        {},
        { kind: "past-point-of-no-return" },
      ],
      [
        "assign unsettled",
        { mint: DONE, assign: UNKNOWN },
        {},
        { kind: "hold" },
      ],
      ["mint unsettled", { mint: UNKNOWN }, {}, { kind: "hold" }],
    ])("on the destination: %s", (_name, log, extraFacts, expected) => {
      expect(
        strategy.decide(Type.SERVER, logOf(log), { ...facts, ...extraFacts }),
      ).toMatchObject(expected);
    });
  });
});
