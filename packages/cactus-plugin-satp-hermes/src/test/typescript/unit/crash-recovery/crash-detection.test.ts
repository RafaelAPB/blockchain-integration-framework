import { create } from "@bufbuild/protobuf";
import {
  classifySession,
  DEFAULT_CRASH_RECOVERY_TIMINGS,
  maxRecoveryAttempts,
  recoveryStepTimeoutMs,
  stalenessThresholdMs,
  type ICrashDetectionInput,
} from "../../../../main/typescript/core/crash-management/crash-detection";
import { CrashStatus } from "../../../../main/typescript/core/types";
import {
  SessionDataSchema,
  State,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";

const NOW = 1_800_000_000_000;

function input(
  overrides: Partial<ICrashDetectionInput> = {},
): ICrashDetectionInput {
  return {
    state: State.ONGOING,
    held: false,
    reconstructedAfterRestart: false,
    awaitingExternalDecision: false,
    lastLog: { operation: "done", timestampMs: NOW - 1_000 },
    nowMs: NOW,
    staleAfterMs: 30_000,
    ...overrides,
  };
}

const stale = { timestampMs: NOW - 60_000 };

describe("classifySession", () => {
  it.each([State.COMPLETED, State.REJECTED, State.RECOVERED])(
    "leaves a concluded session alone (state %i), however old its log",
    (state) => {
      expect(
        classifySession(
          input({
            state,
            reconstructedAfterRestart: true,
            lastLog: { operation: "exec", ...stale },
          }),
        ),
      ).toBe(CrashStatus.IDLE);
    },
  );

  it("leaves a held session alone", () => {
    expect(
      classifySession(input({ held: true, reconstructedAfterRestart: true })),
    ).toBe(CrashStatus.IDLE);
  });

  it("recovers a session rebuilt after a restart, whatever its last operation", () => {
    for (const operation of ["init", "exec", "done"]) {
      expect(
        classifySession(
          input({
            reconstructedAfterRestart: true,
            lastLog: { operation, timestampMs: NOW },
          }),
        ),
      ).toBe(CrashStatus.IN_RECOVERY);
    }
  });

  it("rolls back a live session whose counterparty stayed silent past the timeout", () => {
    expect(
      classifySession(input({ lastLog: { operation: "done", ...stale } })),
    ).toBe(CrashStatus.IN_ROLLBACK);
  });

  it("waits while the counterparty is within the timeout", () => {
    expect(classifySession(input())).toBe(CrashStatus.IDLE);
  });

  it.each(["init", "exec", "fail"])(
    "does not time out a live session whose own step is %s, however long it takes",
    (operation) => {
      expect(classifySession(input({ lastLog: { operation, ...stale } }))).toBe(
        CrashStatus.IDLE,
      );
    },
  );

  it("does not time out a session waiting on an external decision", () => {
    expect(
      classifySession(
        input({
          awaitingExternalDecision: true,
          lastLog: { operation: "done", ...stale },
        }),
      ),
    ).toBe(CrashStatus.IDLE);
  });

  it("reports a log timestamp it cannot read instead of guessing", () => {
    expect(
      classifySession(
        input({ lastLog: { operation: "done", timestampMs: Number.NaN } }),
      ),
    ).toBe(CrashStatus.ERROR);
  });

  it("does nothing for a session with no log", () => {
    expect(classifySession(input({ lastLog: undefined }))).toBe(
      CrashStatus.IDLE,
    );
  });
});

describe("recovery timing", () => {
  const gateway = { timeoutMs: 20_000, maxRetries: 4 };
  const session = (init: Record<string, unknown>) =>
    create(SessionDataSchema, init as never);

  it("defaults to 60 seconds and 3 attempts", () => {
    expect(DEFAULT_CRASH_RECOVERY_TIMINGS).toEqual({
      timeoutMs: 60_000,
      maxRetries: 3,
    });
  });

  it("uses the gateway's timing for a session that sets none", () => {
    const data = session({ lockExpirationTime: BigInt(300_000) });
    expect(stalenessThresholdMs(data, gateway)).toBe(20_000);
    expect(recoveryStepTimeoutMs(data, gateway, NOW)).toBe(20_000);
    expect(maxRecoveryAttempts(data, gateway)).toBe(4);
  });

  it("prefers the timing the session itself carries", () => {
    const data = session({ maxTimeout: "45000", maxRetries: "5" });
    expect(stalenessThresholdMs(data, gateway)).toBe(45_000);
    expect(recoveryStepTimeoutMs(data, gateway, NOW)).toBe(45_000);
    expect(maxRecoveryAttempts(data, gateway)).toBe(5);
  });

  it("ignores a session timing that is not a positive number", () => {
    const data = session({ maxTimeout: "soon", maxRetries: "0" });
    expect(stalenessThresholdMs(data, gateway)).toBe(20_000);
    expect(maxRecoveryAttempts(data, gateway)).toBe(4);
  });

  it("never waits past the moment the asset lock expires", () => {
    const data = session({ lockAssertionExpiration: BigInt(NOW + 5_000) });
    expect(recoveryStepTimeoutMs(data, gateway, NOW)).toBe(5_000);
  });

  it("still gives a step one second when the lock already expired", () => {
    const data = session({ lockAssertionExpiration: BigInt(NOW - 5_000) });
    expect(recoveryStepTimeoutMs(data, gateway, NOW)).toBe(1_000);
  });
});
