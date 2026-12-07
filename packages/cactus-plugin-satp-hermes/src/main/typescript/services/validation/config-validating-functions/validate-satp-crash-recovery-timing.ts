/**
 * Validates an optional crash-recovery timing value (a timeout in
 * milliseconds, or a retry count): absent, or a positive integer.
 */
export function validateSatpCrashRecoveryTiming(opts: {
  readonly configValue: unknown;
  /** Config field name, for the error message. */
  readonly field: string;
}): number | undefined {
  if (opts.configValue === undefined || opts.configValue === null) {
    return undefined;
  }
  if (
    typeof opts.configValue !== "number" ||
    !Number.isInteger(opts.configValue) ||
    opts.configValue <= 0
  ) {
    throw new TypeError(
      `Invalid config.${opts.field}: ${JSON.stringify(
        opts.configValue,
      )}. Expected a positive integer.`,
    );
  }
  return opts.configValue;
}
