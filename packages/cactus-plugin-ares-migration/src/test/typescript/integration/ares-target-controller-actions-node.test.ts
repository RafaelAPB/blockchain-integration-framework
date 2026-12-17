import { existsSync } from "node:fs";
import {
  bytesToHex,
  hexToBytes,
} from "../../../main/typescript/ledgers/evm/hex";
import {
  ESCROW_SIGNATURES,
  encodeView,
} from "../../../main/typescript/ledgers/evm/escrow-calls";
import {
  FetchLike,
  JsonRpcClient,
} from "../../../main/typescript/ledgers/evm/json-rpc-client";
import { signerFromKey } from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import { JsonRpcTargetLedger } from "../../../main/typescript/ledgers/evm/json-rpc-target-ledger";
import { singleEntryBatchOf } from "../../../main/typescript/migration/target-ledger";
import { buildEscrowFixture } from "../utils/escrow-fixture";
import {
  ESCROW_ARTIFACT_PATH,
  LocalEvmNode,
  escrowCreationCode,
  findAnvil,
  fund,
  startLocalEvmNode,
} from "../utils/local-evm-node";

const describeWithNode =
  findAnvil() && existsSync(ESCROW_ARTIFACT_PATH) ? describe : describe.skip;

describeWithNode("independent EVM controller observation", () => {
  let node: LocalEvmNode;
  const fixture = buildEscrowFixture();
  const signers = Object.fromEntries(
    fixture.members.map((id, i) => [
      id,
      signerFromKey(hexToBytes(fixture.memberKeys[i])),
    ]),
  );
  const writer = signerFromKey(hexToBytes(`0x${"04".padStart(64, "0")}`));
  const { cStar, dStar, transactions } = fixture.cases[0];

  beforeAll(async () => {
    node = await startLocalEvmNode();
    const rpc = new JsonRpcClient({ url: node.url });
    for (const account of [...Object.values(signers), writer])
      await fund(rpc, account.address, 10n);
  });
  afterAll(async () => node?.stop());

  async function deploy() {
    const { ledger } = await JsonRpcTargetLedger.deploy(
      {
        ledgerId: "local",
        url: node.url,
        chainId: node.chainId,
        committee: fixture.members,
        quorum: 2,
        signers,
        writer,
      },
      escrowCreationCode(),
    );
    return ledger;
  }

  // This port submitted no transaction and has none of the controller keys.
  function observer(address: string, fetchImpl?: FetchLike) {
    return new JsonRpcTargetLedger({
      ledgerId: "local",
      url: node.url,
      chainId: node.chainId,
      escrowAddress: address,
      committee: ["observer"],
      quorum: 1,
      signers: { observer: writer },
      writer,
      fetchImpl,
    });
  }

  it("observes external prepares, raw approval keys and the immutable commit at one head", async () => {
    const target = await deploy();
    const migratorAddress = target.escrowAddress();
    await target.prepare("M3", dStar, cStar, 2, 1);
    const external = observer(migratorAddress);
    const losing = {
      cStar: dStar,
      dStar: cStar,
      leafCount: 2,
      depth: 1,
      controllers: [signers.M3.address],
    };
    expect(await external.readControllerActions()).toEqual({
      ledgerId: "local",
      migratorAddress,
      prepares: [losing],
      approvals: null,
      commit: null,
    });
    await target.prepare("M1", cStar, dStar, 1, 0);
    await target.prepare("M2", cStar, dStar, 1, 0);
    const interleaved = observer(migratorAddress, async (url, init) => {
      if (JSON.parse(init.body).method === "eth_getLogs")
        await target.approve("M2", cStar, dStar);
      return fetch(url, init);
    });
    // The approval mined during the historical read must appear only on a fresh read.
    expect((await interleaved.readControllerActions()).approvals).toEqual({
      cStar,
      dStar,
      controllers: [],
    });
    expect(
      (await external.readControllerActions()).approvals?.controllers,
    ).toEqual([signers.M2.address]);
    await target.storeBatch(cStar, dStar, singleEntryBatchOf(transactions[0]));
    await target.approve("M1", cStar, dStar);
    await target.commit();
    await expect(target.approve("M3", cStar, dStar)).rejects.toThrow();
    const controllers = [signers.M2.address, signers.M1.address];
    expect(await external.readControllerActions()).toMatchObject({
      ledgerId: "local",
      migratorAddress,
      prepares: [
        losing,
        {
          cStar,
          dStar,
          leafCount: 1,
          depth: 0,
          controllers: [signers.M1.address, signers.M2.address],
        },
      ],
      approvals: { cStar, dStar, controllers },
      commit: { cStar, dStar, approvers: controllers, transactionCount: 1 },
    });
    expect(await target.approvals()).toEqual(["M2", "M1"]);
  });

  it("retains the raw commit when the prepare history cannot be read", async () => {
    const target = await deploy();
    const migratorAddress = target.escrowAddress();
    const views = [ESCROW_SIGNATURES.phase, ESCROW_SIGNATURES.commitRecord].map(
      (name) => bytesToHex(encodeView(name)),
    );
    const missing = observer(migratorAddress, async (url, init) => {
      const { method, params } = JSON.parse(init.body);
      if (method === "eth_getLogs") throw new Error("History unavailable");
      if (method === "eth_call" && !views.includes(params[0].data))
        throw new Error("Only commit state is available");
      return fetch(url, init);
    });
    const instance = { ledgerId: "local", migratorAddress };
    expect(await missing.readControllerCommit()).toEqual({
      ...instance,
      commit: null,
    });
    await target.prepare("M1", cStar, dStar, 1, 0);
    await target.prepare("M2", cStar, dStar, 1, 0);
    await target.storeBatch(cStar, dStar, singleEntryBatchOf(transactions[0]));
    await target.approve("M2", cStar, dStar);
    await target.approve("M1", cStar, dStar);
    await target.commit();
    await expect(missing.readControllerActions()).rejects.toThrow(
      "History unavailable",
    );
    expect(await missing.readControllerCommit()).toEqual({
      ...instance,
      commit: {
        cStar,
        dStar,
        approvers: [signers.M2.address, signers.M1.address],
        transactionCount: 1,
      },
    });
  });

  it("reports a missing instance only when the pinned node read finds no code", async () => {
    await expect(
      observer(writer.address).readControllerActions(),
    ).rejects.toMatchObject({
      name: "MigratorInspectionRefusal",
      reason: "missing-migrator",
    });
  });

  it("rejects a truncated history that omits an accepted vote on a known tuple", async () => {
    const target = await deploy();
    await target.prepare("M1", cStar, dStar, 1, 0);
    await target.prepare("M2", cStar, dStar, 1, 0);
    const partial = observer(target.escrowAddress(), async (url, init) => {
      const response = await fetch(url, init);
      if (JSON.parse(init.body).method !== "eth_getLogs") return response;
      const page = (await response.json()) as { result: unknown[] };
      return new Response(
        JSON.stringify({ ...page, result: page.result.slice(0, 1) }),
      );
    });
    await expect(partial.readControllerActions()).rejects.toThrow(
      "Prepare history differs",
    );
  });
});
