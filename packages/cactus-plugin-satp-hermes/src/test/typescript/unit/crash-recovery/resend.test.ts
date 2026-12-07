/**
 * The client sends a request of the forward flow again while the
 * counterparty answers `Unavailable`, within a window, on a fake clock.
 */
import "jest-extended";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  sendWhileUnavailable,
  type IResendOptions,
} from "../../../../main/typescript/core/crash-management/resend";

describe("sendWhileUnavailable", () => {
  let nowMs: number;
  let sentAt: number[];
  const options = (more: Partial<IResendOptions> = {}): IResendOptions => ({
    windowMs: 5_000,
    intervalMs: 1_000,
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    ...more,
  });
  /** A counterparty that answers with `answers` in turn, then the last. */
  const counterparty =
    (...answers: (Error | string)[]) =>
    async (): Promise<string> => {
      sentAt.push(nowMs);
      if (sentAt.length > 100) {
        throw new Error("sent without end");
      }
      const answer = answers[Math.min(sentAt.length, answers.length) - 1];
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    };
  const unavailable = () => new ConnectError("down", Code.Unavailable);

  beforeEach(() => {
    nowMs = 0;
    sentAt = [];
  });

  it("sends again after each Unavailable answer until it gets a response", async () => {
    const response = await sendWhileUnavailable(
      counterparty(unavailable(), unavailable(), "response"),
      options(),
    );

    expect(response).toBe("response");
    expect(sentAt).toEqual([0, 1_000, 2_000]);
  });

  it.each([
    ["FailedPrecondition", new ConnectError("no", Code.FailedPrecondition)],
    ["Internal", new ConnectError("no", Code.Internal)],
    ["an error that is not a ConnectError", new TypeError("no")],
  ])("does not send again after %s", async (_name, error) => {
    await expect(
      sendWhileUnavailable(counterparty(error, "response"), options()),
    ).rejects.toBe(error);
    expect(sentAt).toEqual([0]);
  });

  it("sends nothing after the window and throws the last answer", async () => {
    const last = unavailable();
    const answers = [...Array(5)].map(unavailable);

    await expect(
      sendWhileUnavailable(counterparty(...answers, last), options()),
    ).rejects.toBe(last);
    expect(sentAt).toEqual([0, 1_000, 2_000, 3_000, 4_000, 5_000]);
  });

  it("stops when the session no longer allows it", async () => {
    let ongoing = true;
    const last = unavailable();

    await expect(
      sendWhileUnavailable(
        counterparty(unavailable(), last, "response"),
        options({
          shouldContinue: () => ongoing,
          onUnavailable: (_error, attempt) => {
            ongoing = attempt < 2;
          },
        }),
      ),
    ).rejects.toBe(last);
    expect(sentAt).toEqual([0, 1_000]);
  });
});
