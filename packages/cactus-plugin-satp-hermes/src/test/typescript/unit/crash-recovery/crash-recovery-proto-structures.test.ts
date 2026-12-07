/**
 * Wire shape of the crash-recovery service
 * (draft-belchior-satp-gateway-recovery-06 §5.3): six RPCs, each answered by
 * a receipt, and field numbers that never reuse what upstream's proto used
 * for something else.
 */
import {
  CrashRecoveryService,
  RecoverRequestSchema,
  RecoverResponseSchema,
  RecoverSuccessResponseSchema,
  RecoverUpdateAckRequestSchema,
  RecoverUpdateAckResponseSchema,
  RecoverUpdateResponseSchema,
  RollbackAckRequestSchema,
  RollbackAckResponseSchema,
  RollbackRequestSchema,
  RollbackResponseSchema,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/service/crash_recovery_pb";

function fields(schema: {
  fields: readonly { localName: string; number: number }[];
}) {
  return Object.fromEntries(schema.fields.map((f) => [f.localName, f.number]));
}

describe("crash-recovery proto", () => {
  it("has one RPC per message of the draft", () => {
    expect(Object.keys(CrashRecoveryService.method).sort()).toEqual([
      "recover",
      "recoverSuccess",
      "recoverUpdate",
      "recoverUpdateAck",
      "rollback",
      "rollbackAck",
    ]);
  });

  it.each([
    ["RecoverResponse", RecoverResponseSchema],
    ["RecoverUpdateResponse", RecoverUpdateResponseSchema],
    ["RecoverUpdateAckResponse", RecoverUpdateAckResponseSchema],
    ["RecoverSuccessResponse", RecoverSuccessResponseSchema],
    ["RollbackResponse", RollbackResponseSchema],
    ["RollbackAckResponse", RollbackAckResponseSchema],
  ])("%s is a receipt and carries no result", (_name, schema) => {
    expect(Object.keys(fields(schema)).sort()).toEqual([
      "received",
      "serverSignature",
      "sessionId",
    ]);
  });

  it("keeps upstream's field numbers on the two responses that became receipts", () => {
    // Upstream: RecoverResponse 2-4 carried the logs, RollbackResponse 2-5
    // the peer's result. Those numbers are reserved, not reused.
    expect(fields(RecoverResponseSchema)).toEqual({
      sessionId: 1,
      serverSignature: 5,
      received: 6,
    });
    expect(fields(RollbackResponseSchema)).toEqual({
      sessionId: 1,
      serverSignature: 6,
      received: 7,
    });
  });

  it("keeps upstream's field numbers on RECOVER and ROLLBACK", () => {
    expect(fields(RecoverRequestSchema)).toMatchObject({
      sessionId: 1,
      sequenceNumber: 4,
      isBackup: 5,
      clientSignature: 8,
      contextId: 9,
    });
    expect(fields(RollbackRequestSchema)).toMatchObject({
      sessionId: 1,
      success: 3,
      actionsPerformed: 4,
      proofs: 5,
      clientSignature: 6,
      contextId: 7,
    });
  });

  it("carries the peer's rollback result, bound to its ROLLBACK, in ROLLBACK-ACK", () => {
    expect(fields(RollbackAckRequestSchema)).toMatchObject({
      success: 4,
      actionsPerformed: 5,
      proofs: 6,
      senderSignature: 7,
      hashRollbackMessage: 8,
      failedActions: 9,
    });
  });

  it("carries the stored entries' hashes in RECOVER-UPDATE-ACK", () => {
    expect(fields(RecoverUpdateAckRequestSchema)).toMatchObject({
      hashRecoverUpdateMessage: 4,
      success: 5,
      entriesChanged: 7,
    });
  });
});
