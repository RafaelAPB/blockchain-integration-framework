import { existsSync } from "node:fs";
import {
  buildEvalNodeScenario,
  nodeAccount,
  nodeMemberSigner,
} from "../experiments/scenarios/eval-node-scenario";
import { JsonRpcClient } from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { contractAddress } from "../../../main/typescript/ledgers/evm/legacy-transaction";
import { AresMigrationRun } from "../../../main/typescript/protocol/run";
import {
  ESCROW_ARTIFACT_PATH,
  LOCAL_CHAIN_ID,
  LocalEvmNode,
  contractCreationCode,
  escrowCreationCode,
  findAnvil,
  fund,
  startLocalEvmNode,
} from "../utils/local-evm-node";

const describeNode =
  findAnvil() && existsSync(ESCROW_ARTIFACT_PATH) ? describe : describe.skip;

describeNode("Agreement over a live EVM migrator", () => {
  let node: LocalEvmNode;
  let rpc: JsonRpcClient;
  beforeAll(async () => {
    node = await startLocalEvmNode();
    rpc = new JsonRpcClient({ url: node.url });
    for (const signer of [
      nodeAccount("issuer"),
      nodeAccount("writer"),
      nodeMemberSigner("M1"),
      nodeMemberSigner("M2"),
      nodeMemberSigner("M3"),
    ]) {
      await fund(rpc, signer.address, 10n);
    }
  });
  afterAll(async () => node?.stop());

  async function scene(bindingMembers?: readonly string[]) {
    return buildEvalNodeScenario(
      {
        direction: "besu-to-fabric",
        contracts: 1,
        keys: 1,
        committeeSize: bindingMembers ? 4 : 2,
        quorumSize: bindingMembers ? 3 : 2,
        conflicts: 0,
        abortAt: undefined,
        migrationGranularity: "digest",
      },
      {
        url: node.url,
        bindingMembers,
        chainId: LOCAL_CHAIN_ID,
        kvStoreCreationCode: contractCreationCode("AresKVStore"),
        escrowCreationCode: escrowCreationCode(),
      },
    );
  }
  it("leader deploys and finalizes; only the three binding participants sign votes", async () => {
    const participants = ["M1", "M2", "M3"];
    const s = await scene(participants);
    const leader = nodeMemberSigner("M1").address;
    const nonce = await rpc.call<string>("eth_getTransactionCount", [
      leader,
      "pending",
    ]);
    expect(s.config.migratorAddress).toBe(
      contractAddress(leader, BigInt(nonce)),
    );
    expect(
      await rpc.call("eth_getCode", [s.config.migratorAddress, "latest"]),
    ).toBe("0x");
    const result = await new AresMigrationRun({
      ...s,
      sourceAnchor: s.source.anchor,
      targetLedger: s.target.target,
    }).execute();
    expect(result.status).toBe("committed");
    const addresses = participants.map((id) => nodeMemberSigner(id).address);
    expect(result.evidence.configEndorsements.map((e) => e.memberId)).toEqual(
      participants,
    );
    expect(result.evidence.migratorInspections?.M1).toMatchObject({
      fresh: true,
      approverKeys: addresses,
      threshold: 3,
      runtimeCodeDigest: s.config.escrowCodeDigest,
    });
    if (s.target.facade.kind !== "node") throw new Error("not a node");
    for (const act of ["prepare", "approve", "stageBatch", "commit"]) {
      const costs = s.target.facade
        .node!.entryPointCosts()
        .filter((c) => c.entryPoint === act);
      const senders = await Promise.all(
        costs.map(
          async ({ receipt }) =>
            (
              await rpc.call<{ from: string }>("eth_getTransactionByHash", [
                receipt.transactionHash,
              ])
            ).from,
        ),
      );
      if (act === "prepare" || act === "approve")
        expect(senders).toEqual(addresses);
      else {
        expect(senders.length).toBeGreaterThan(0);
        expect(new Set(senders)).toEqual(new Set([leader]));
      }
      expect(senders).not.toContain(nodeAccount("writer").address);
    }
  });
  it("refuses a false code pin even when config and local pin agree; detects an open escrow with one prepare", async () => {
    const s = await scene();
    const wrong = `0x${"11".repeat(32)}`;
    const result = await new AresMigrationRun({
      ...s,
      config: { ...s.config, escrowCodeDigest: wrong },
      members: s.members.map((m) => ({
        ...m,
        expectedRuntimeCodeDigest: wrong,
      })),
      sourceAnchor: s.source.anchor,
      targetLedger: s.target.target,
    }).execute();
    expect(result).toMatchObject({
      status: "aborted",
      phase: "agreement",
      evidence: {
        configEndorsements: [],
        migratorRefusals: {
          M1: "unexpected-runtime-digest",
          M2: "unexpected-runtime-digest",
        },
      },
    });
    await s.target.target.prepare(
      "M1",
      `0x${"aa".repeat(32)}`,
      `0x${"bb".repeat(32)}`,
      1,
      0,
    );
    expect(await s.target.target.isPrepared()).toBe(false);
    expect((await s.target.target.inspectMigrator()).fresh).toBe(false);
  });
});
