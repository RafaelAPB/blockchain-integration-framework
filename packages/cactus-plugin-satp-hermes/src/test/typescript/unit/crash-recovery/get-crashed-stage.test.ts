/**
 * Unit tests for getCrashedStage — the stage detection that selects the
 * rollback strategy via RollbackStrategyFactory.
 *
 * Regression tests for the stage-1 completeness criterion: the INIT-ACCEPT
 * flow never sets transferProposalRejectMessageHash, so requiring it made
 * every session crashed in stage 2 or 3 classify as SATP_STAGE_1 and run the
 * stage-1 rollback strategy (no unlock / no mint-back).
 */
import "jest-extended";
import { create } from "@bufbuild/protobuf";
import {
  SATPStage,
  SessionDataSchema,
  type SessionData,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import {
  MessageStagesHashesSchema,
  Stage0HashesSchema,
  Stage1HashesSchema,
  Stage2HashesSchema,
  Stage3HashesSchema,
  type MessageStagesHashes,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { getCrashedStage } from "../../../../main/typescript/core/session-utils";

function makeSessionData(): SessionData {
  return create(SessionDataSchema, { id: "crash-stage-test-session" });
}

function completeStage0(): MessageStagesHashes {
  return create(MessageStagesHashesSchema, {
    stage0: create(Stage0HashesSchema, {
      newSessionRequestMessageHash: "hash",
      newSessionResponseMessageHash: "hash",
      preSatpTransferRequestMessageHash: "hash",
      preSatpTransferResponseMessageHash: "hash",
    }),
  });
}

describe("getCrashedStage", () => {
  it("returns SATP_STAGE_0 when stage 0 is incomplete", () => {
    const sessionData = makeSessionData();
    sessionData.hashes = create(MessageStagesHashesSchema, {
      stage0: create(Stage0HashesSchema, {
        newSessionRequestMessageHash: "hash",
      }),
    });

    expect(getCrashedStage(sessionData)).toBe(SATPStage.SATP_STAGE_0);
  });

  it("returns SATP_STAGE_1 for a crash after stage 0 (INIT-ACCEPT flow)", () => {
    const sessionData = makeSessionData();
    sessionData.hashes = completeStage0();
    sessionData.hashes.stage1 = create(Stage1HashesSchema, {
      transferProposalRequestMessageHash: "hash",
    });

    expect(getCrashedStage(sessionData)).toBe(SATPStage.SATP_STAGE_1);
  });

  it("returns SATP_STAGE_2 for an INIT-ACCEPT crash after stage 1", () => {
    const sessionData = makeSessionData();
    sessionData.hashes = completeStage0();
    // No transferProposalRejectMessageHash — this hash is only ever set on
    // the INIT-REJECT flow, so stage-1 completeness must not require it.
    sessionData.hashes.stage1 = create(Stage1HashesSchema, {
      transferProposalRequestMessageHash: "hash",
      transferProposalReceiptMessageHash: "hash",
      transferCommenceRequestMessageHash: "hash",
      transferCommenceResponseMessageHash: "hash",
    });

    expect(getCrashedStage(sessionData)).toBe(SATPStage.SATP_STAGE_2);
  });

  it("returns SATP_STAGE_3 for a crash after stage 2 completed", () => {
    const sessionData = makeSessionData();
    sessionData.hashes = completeStage0();
    sessionData.hashes.stage1 = create(Stage1HashesSchema, {
      transferProposalRequestMessageHash: "hash",
      transferProposalReceiptMessageHash: "hash",
      transferCommenceRequestMessageHash: "hash",
      transferCommenceResponseMessageHash: "hash",
    });
    sessionData.hashes.stage2 = create(Stage2HashesSchema, {
      lockAssertionRequestMessageHash: "hash",
      lockAssertionReceiptMessageHash: "hash",
    });

    expect(getCrashedStage(sessionData)).toBe(SATPStage.SATP_STAGE_3);
  });

  it("classifies an INIT-REJECT concluded session as SATP_STAGE_1", () => {
    const sessionData = makeSessionData();
    sessionData.hashes = completeStage0();
    sessionData.hashes.stage1 = create(Stage1HashesSchema, {
      transferProposalRequestMessageHash: "hash",
      transferProposalReceiptMessageHash: "hash",
      transferProposalRejectMessageHash: "hash",
    });

    // The transfer was rejected before any lock, so the safe rollback is the
    // stage-1 strategy (session cleanup only, no ledger operations).
    expect(getCrashedStage(sessionData)).toBe(SATPStage.SATP_STAGE_1);
  });

  it("returns SATP_STAGE_UNSPECIFIED for a session crashed after stage 3", () => {
    const sessionData = makeSessionData();
    sessionData.hashes = completeStage0();
    sessionData.hashes.stage1 = create(Stage1HashesSchema, {
      transferProposalRequestMessageHash: "hash",
      transferProposalReceiptMessageHash: "hash",
      transferCommenceRequestMessageHash: "hash",
      transferCommenceResponseMessageHash: "hash",
    });
    sessionData.hashes.stage2 = create(Stage2HashesSchema, {
      lockAssertionRequestMessageHash: "hash",
      lockAssertionReceiptMessageHash: "hash",
    });
    sessionData.hashes.stage3 = create(Stage3HashesSchema, {
      commitPreparationRequestMessageHash: "hash",
      commitReadyResponseMessageHash: "hash",
      commitFinalAssertionRequestMessageHash: "hash",
      commitFinalAcknowledgementReceiptResponseMessageHash: "hash",
      transferCompleteMessageHash: "hash",
      transferCompleteResponseMessageHash: "hash",
    });

    expect(getCrashedStage(sessionData)).toBe(SATPStage.SATP_STAGE_UNSPECIFIED);
  });

  it("keeps an incomplete INIT-ACCEPT stage 1 at SATP_STAGE_1", () => {
    const sessionData = makeSessionData();
    sessionData.hashes = completeStage0();
    // Receipt arrived but commence response has not — still inside stage 1.
    sessionData.hashes.stage1 = create(Stage1HashesSchema, {
      transferProposalRequestMessageHash: "hash",
      transferProposalReceiptMessageHash: "hash",
      transferCommenceRequestMessageHash: "hash",
    });

    expect(getCrashedStage(sessionData)).toBe(SATPStage.SATP_STAGE_1);
  });

  it("keeps a mid-stage-2 session at SATP_STAGE_2", () => {
    const sessionData = makeSessionData();
    sessionData.hashes = completeStage0();
    sessionData.hashes.stage1 = create(Stage1HashesSchema, {
      transferProposalRequestMessageHash: "hash",
      transferProposalReceiptMessageHash: "hash",
      transferCommenceRequestMessageHash: "hash",
      transferCommenceResponseMessageHash: "hash",
    });
    sessionData.hashes.stage2 = create(Stage2HashesSchema, {
      lockAssertionRequestMessageHash: "hash",
    });

    expect(getCrashedStage(sessionData)).toBe(SATPStage.SATP_STAGE_2);
  });
});
