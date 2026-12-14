import {
  AresConfig,
  confirmationHeightOf,
  runBudgetsOf,
} from "../protocol/ares-cfg";

/** Typed failure of an extraction a reader must not sign. */
export class AresExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AresExtractionError";
  }
}

function sourceHeight(tip: number | bigint): bigint {
  if ((typeof tip !== "bigint" && !Number.isSafeInteger(tip)) || tip < 0) {
    throw new AresExtractionError("source returned an invalid block height");
  }
  return BigInt(tip);
}

/** One synchronous observation, for callers that check rather than wait. */
export function assertCutOffConfirmed(
  cfg: AresConfig,
  tip: number | bigint,
): void {
  if (sourceHeight(tip) < confirmationHeightOf(cfg)) {
    throw new AresExtractionError(
      `the cut-off height ${cfg.cutoffHeight} has ${BigInt(tip) - BigInt(cfg.cutoffHeight)} block(s) above it, the configuration asks for a confirmation buffer of ${cfg.confirmationBufferDepth}`,
    );
  }
}

/** Classified as an expired reader call by the run, not a crashing reader. */
export class ConfirmationWaitExpired extends AresExtractionError {}

/** The tip may advance, stall, or never answer. Only a timely observation opens extraction. */
export async function waitForCutOff(
  cfg: AresConfig,
  readHeight: () => number | bigint | Promise<number | bigint>,
  roundDeadline = Infinity,
): Promise<void> {
  const { portCallMs, roundMs } = runBudgetsOf(cfg);
  const limit = Math.min(portCallMs, roundMs);
  const deadline = Math.min(roundDeadline, performance.now() + limit);
  const remaining = () => deadline - performance.now();
  const expired = () =>
    new ConfirmationWaitExpired(
      `cut-off height ${cfg.cutoffHeight} did not reach its confirmation buffer of ${cfg.confirmationBufferDepth} within the extraction budget`,
    );
  if (!(remaining() > 0)) {
    throw expired();
  }
  const required = confirmationHeightOf(cfg);
  let active = true;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const poll = async (): Promise<void> => {
    while (active && remaining() > 0) {
      const tip = await readHeight();
      // The watchdog may have given up a stalled RPC. Do not start the
      // snapshot read (or another poll) when its late answer finally lands.
      if (!active || remaining() <= 0) break;
      if (sourceHeight(tip) >= required) {
        return;
      }
      await new Promise<void>((resolve) => {
        retry = setTimeout(resolve, Math.min(50, Math.max(1, limit / 4)));
      });
    }
    throw expired();
  };
  try {
    await Promise.race([
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(expired()), Math.ceil(remaining()));
      }),
      poll(),
    ]);
  } finally {
    active = false;
    clearTimeout(timeout);
    clearTimeout(retry);
  }
}
