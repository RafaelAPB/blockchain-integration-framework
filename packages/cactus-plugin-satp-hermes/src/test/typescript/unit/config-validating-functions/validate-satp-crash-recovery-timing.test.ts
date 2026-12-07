import { validateSatpCrashRecoveryTiming } from "../../../../main/typescript/services/validation/config-validating-functions/validate-satp-crash-recovery-timing";

describe("validateSatpCrashRecoveryTiming", () => {
  const validate = (configValue: unknown) =>
    validateSatpCrashRecoveryTiming({
      configValue,
      field: "crashRecoveryTimeoutMs",
    });

  it("leaves an absent value to the gateway default", () => {
    expect(validate(undefined)).toBeUndefined();
    expect(validate(null)).toBeUndefined();
  });

  it("accepts a positive integer", () => {
    expect(validate(250)).toBe(250);
  });

  it.each([0, -1, 1.5, "60000", Number.NaN, true])(
    "rejects %p and names the field",
    (value) => {
      expect(() => validate(value)).toThrow(/config\.crashRecoveryTimeoutMs/);
    },
  );
});
