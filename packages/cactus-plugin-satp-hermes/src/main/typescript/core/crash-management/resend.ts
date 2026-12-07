/**
 * Sending a request of the forward flow again while the counterparty
 * cannot answer it yet.
 *
 * A server answers a request it received before with its stored response,
 * or runs the step again when it stopped before answering
 * (`replayAnsweredRequest` in `stage-handlers/handler-utils.ts`). Sending
 * the same request again is therefore safe, and it is how a transfer gets
 * past a crash of either gateway (draft-belchior-satp-gateway-recovery-06
 * §5; core-16 §5.4.1 notes that requests are not idempotent).
 */
import { Code, ConnectError } from "@connectrpc/connect";

export interface IResendOptions {
  /** How long after the first send a request may still be sent. */
  windowMs: number;
  /** Wait between two sends. */
  intervalMs: number;
  /** Checked before each further send; `false` stops sending. */
  shouldContinue?: () => boolean;
  /** Called with each `Unavailable` answer that is followed by a send. */
  onUnavailable?: (error: ConnectError, attempt: number) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Sends a request, and sends it again for as long as the answer is
 * `Unavailable`: the counterparty's process is down (connect-node maps a
 * refused or timed-out connection to it), or the counterparty is
 * recovering the session, waits for it to be resumed, or is still
 * processing an earlier delivery of the request.
 *
 * @throws The last error when it is not `Unavailable`, when the next send
 *   would fall after the window, or when `shouldContinue` returns `false`.
 */
export async function sendWhileUnavailable<T>(
  send: () => Promise<T>,
  options: IResendOptions,
): Promise<T> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + options.windowMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      const unavailable = ConnectError.from(error);
      if (
        unavailable.code !== Code.Unavailable ||
        now() + options.intervalMs > deadline
      ) {
        throw error;
      }
      options.onUnavailable?.(unavailable, attempt);
      await sleep(options.intervalMs);
      if (options.shouldContinue?.() === false) {
        throw error;
      }
    }
  }
}
