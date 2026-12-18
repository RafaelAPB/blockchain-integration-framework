/*
 * Step 0 standalone Proof of Concept for real-ledger evaluation:
 *
 * 1. FabricTestLedgerV1 (1 org `Org1MSP`, 1 peer, 1 orderer, LevelDB, no CA,
 *    50ms orderer BatchTimeout, `FABRIC_25_LTS_AIO_IMAGE_VERSION`) + single
 *    `ares-kv` deployment via `PluginLedgerConnectorFabric`:
 *    - Exercises `Put` / `GetAll` / `GetRoot` across two KV namespaces and
 *      proves strict key, root, and freeze isolation.
 *    - Exercises `InitEscrow` / `Prepare` / `StoreBatch` / `Approve` / `Commit`
 *      across two escrow namespaces (with distinct member X.509 identities) and
 *      proves strict escrow state isolation.
 *    - Reports ledger start time, chaincode deploy time, submit & evaluate
 *      latencies, and container RAM / CPU.
 *
 * 2. Foundry Anvil 1.5.1 in Docker (pinned by multi-arch digest, explicit CPU &
 *    RAM limits, tmpfs `--cache-path`):
 *    - Deploys `AresEscrow` and `AresMigrationToken` from `dist/foundry/out`,
 *      sends and reads transactions on each.
 *    - Compares container start/stop latency against `anvil_reset` and proves
 *      `anvil_reset` leaves zero residual chain state behind.
 *
 * Automatically skipped when Docker or compiled Foundry artifacts are absent.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

import {
  JsonRpcClient,
  JsonRpcMigrationToken,
  JsonRpcTargetLedger,
  keccak256Hashing,
  merkleRootOf,
  normalizeAddress,
  quantityOf,
  signerFromKey,
  singleEntryBatch,
} from "../../../main/typescript";
import {
  listManagedAnvilContainers,
  startDockerAnvilNode,
} from "../utils/docker-anvil-node";
import { buildEscrowFixture } from "../utils/escrow-fixture";
import {
  listManagedFabricContainers,
  startFabricBlockLedger,
} from "../utils/fabric-aio-ledger";
import {
  ESCROW_ARTIFACT_PATH,
  contractCreationCode,
  escrowCreationCode,
  fund,
} from "../utils/local-evm-node";

function hasDockerDaemon(): boolean {
  const probe = spawnSync(
    "docker",
    ["info", "--format", "{{.ServerVersion}}"],
    {
      timeout: 8_000,
      stdio: "ignore",
    },
  );
  return probe.status === 0;
}

const CAN_RUN = hasDockerDaemon() && existsSync(ESCROW_ARTIFACT_PATH);
const describeRealLedgers = CAN_RUN ? describe : describe.skip;

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function deterministicSigner(tag: string) {
  return signerFromKey(
    keccak256Hashing.keccak256([Buffer.from(`ares-poc:${tag}`, "utf8")]),
  );
}

describeRealLedgers("Step 0 PoC: Real Fabric + Docker Anvil ledgers", () => {
  jest.setTimeout(10 * 60 * 1000);

  test("FabricTestLedgerV1 (1 org, LevelDB, no CA) deploys multi-tenant ares-kv once and isolates KV and escrow namespaces", async () => {
    const fabric = await startFabricBlockLedger({
      memberIds: ["M1", "M2"],
      batchTimeout: "50ms",
      blockLabel: "step0-poc-fabric",
    });

    try {
      const m1 = fabric.members.get("M1");
      const m2 = fabric.members.get("M2");
      expect(m1).toBeDefined();
      expect(m2).toBeDefined();
      expect(m1?.clientIdentityId).not.toBe(m2?.clientIdentityId);

      // ---- 1. Two KV namespaces on the same deployed chaincode ----
      const submitPutA1 = await fabric.submit("Put", [
        "kv-alpha",
        "shared",
        "alpha-val",
      ]);
      await fabric.submit("Put", ["kv-alpha", "only-alpha", "a-only"]);

      await fabric.submit("Put", ["kv-beta", "shared", "beta-val"]);
      await fabric.submit("Put", ["kv-beta", "only-beta", "b-only"]);

      const evalGetAllA = await fabric.evaluate("GetAll", ["kv-alpha"]);
      const evalGetAllB = await fabric.evaluate("GetAll", ["kv-beta"]);
      const rootA = await fabric.evaluate("GetRoot", ["kv-alpha"]);
      const rootB = await fabric.evaluate("GetRoot", ["kv-beta"]);

      const parsedA = JSON.parse(evalGetAllA.output) as {
        entries: Record<string, string>;
        root: string;
      };
      const parsedB = JSON.parse(evalGetAllB.output) as {
        entries: Record<string, string>;
        root: string;
      };

      expect(parsedA.entries).toEqual({
        shared: "alpha-val",
        "only-alpha": "a-only",
      });
      expect(parsedB.entries).toEqual({
        shared: "beta-val",
        "only-beta": "b-only",
      });
      expect(parsedA.root).toBe(rootA.output);
      expect(parsedB.root).toBe(rootB.output);
      expect(rootA.output).not.toBe(rootB.output);
      expect(rootA.output).toBe(
        merkleRootOf([
          { key: "only-alpha", value: "a-only" },
          { key: "shared", value: "alpha-val" },
        ]),
      );

      // Freezing kv-alpha does not affect kv-beta:
      await fabric.submit("Freeze", ["kv-alpha"]);
      await expect(
        fabric.submit("Put", ["kv-alpha", "extra", "refused"]),
      ).rejects.toThrow(/namespace-migrated/);
      await fabric.submit("Put", ["kv-beta", "after-alpha-freeze", "ok"]);
      const evalGetAllBAfter = await fabric.evaluate("GetAll", ["kv-beta"]);
      expect(
        (
          JSON.parse(evalGetAllBAfter.output) as {
            entries: Record<string, string>;
          }
        ).entries["after-alpha-freeze"],
      ).toBe("ok");

      // ---- 2. Two Escrow namespaces on the same deployed chaincode ----
      const fixture = buildEscrowFixture();
      const plan1 = fixture.cases[0];
      const plan2 = fixture.cases[1];
      if (plan1 === undefined || plan2 === undefined) {
        throw new Error("expected at least two escrow fixture plans");
      }
      const committeeIdentities = [m1!.clientIdentityId, m2!.clientIdentityId];

      for (const [escrowNs, plan] of [
        ["escrow-one", plan1],
        ["escrow-two", plan2],
      ] as const) {
        await fabric.submit("InitEscrow", [
          escrowNs,
          JSON.stringify(committeeIdentities),
          "2",
          "packed",
          "",
        ]);
        await fabric.submit(
          "Prepare",
          [
            escrowNs,
            plan.cStar,
            plan.dStar,
            String(plan.leafCount),
            String(plan.depth),
          ],
          "M1",
        );
        await fabric.submit(
          "Prepare",
          [
            escrowNs,
            plan.cStar,
            plan.dStar,
            String(plan.leafCount),
            String(plan.depth),
          ],
          "M2",
        );

        for (const tx of plan.transactions) {
          const batch = singleEntryBatch(
            keccak256Hashing,
            tx,
            tx.index,
            tx.proof,
            "packed",
          );
          await fabric.submit("StoreBatch", [
            escrowNs,
            plan.cStar,
            plan.dStar,
            String(batch.firstIndex),
            String(batch.blockSize),
            batch.blockRoot,
            JSON.stringify(batch.entries),
            JSON.stringify(batch.proof),
          ]);
        }

        await fabric.submit(
          "Approve",
          [escrowNs, plan.cStar, plan.dStar],
          "M1",
        );
        await fabric.submit(
          "Approve",
          [escrowNs, plan.cStar, plan.dStar],
          "M2",
        );
        await fabric.submit("Commit", [escrowNs]);
      }

      const finalOneRaw = await fabric.evaluate("FinalGetAll", ["escrow-one"]);
      const finalTwoRaw = await fabric.evaluate("FinalGetAll", ["escrow-two"]);
      const finalOne = JSON.parse(finalOneRaw.output) as Record<string, string>;
      const finalTwo = JSON.parse(finalTwoRaw.output) as Record<string, string>;

      expect(finalOne).toEqual(
        Object.fromEntries(plan1.transactions.map((tx) => [tx.key, tx.value])),
      );
      expect(finalTwo).toEqual(
        Object.fromEntries(plan2.transactions.map((tx) => [tx.key, tx.value])),
      );
      expect(finalOne).not.toEqual(finalTwo);

      const channelHeight = await fabric.getChannelHeight();
      expect(channelHeight).toBeGreaterThan(2);

      const resources = await fabric.readResources();
      console.log(
        JSON.stringify(
          {
            poc: "fabric",
            image: fabric.info.image,
            repoDigest: fabric.info.repoDigest,
            ordererBatch: fabric.info.ordererBatch,
            startMs: Math.round(fabric.info.startMs),
            deployMs: Math.round(fabric.info.deployMs),
            oneSubmitMs: Number(submitPutA1.durationMs.toFixed(2)),
            oneEvaluateMs: Number(evalGetAllA.durationMs.toFixed(2)),
            channelHeight,
            memUsageMiB: formatMiB(resources.memUsageBytes),
            peakMemMiB: formatMiB(resources.peakMemBytes),
            cpuPercent: resources.cpuPercent,
            cpuUsageSec:
              resources.cpuUsageUsec === null
                ? null
                : Number((resources.cpuUsageUsec / 1e6).toFixed(2)),
          },
          null,
          2,
        ),
      );
    } finally {
      await fabric.stop();
    }

    expect(await listManagedFabricContainers()).toEqual([]);
  });

  test("Anvil 1.5.1 in Docker deploys AresEscrow and AresMigrationToken, transacts on both, and resets cleanly via anvil_reset", async () => {
    const anvil = await startDockerAnvilNode({
      cpus: "2",
      memory: "2g",
      tmpfsSize: "512m",
      blockLabel: "step0-poc-anvil",
    });

    try {
      const rpc = new JsonRpcClient({ url: anvil.url });
      const issuer = deterministicSigner("issuer");
      const holder = deterministicSigner("holder");
      const probeRecipient = deterministicSigner("probe");
      const writer = deterministicSigner("writer");
      const m1 = deterministicSigner("M1");
      const m2 = deterministicSigner("M2");

      for (const acct of [issuer, writer, m1, m2]) {
        await fund(rpc, acct.address, 100n);
      }

      // 1. Deploy AresMigrationToken, mint + snapshot, and read back state:
      const { token } = await JsonRpcMigrationToken.deploy(
        {
          ledgerId: "poc-anvil",
          url: anvil.url,
          chainId: anvil.chainId,
          issuer,
          deployer: issuer,
          probeRecipient: probeRecipient.address,
        },
        contractCreationCode("AresMigrationToken"),
      );
      const mintT0 = performance.now();
      await token.mint(holder.address, 777n);
      const mintTxMs = performance.now() - mintT0;

      const readT0 = performance.now();
      const tokenState = await token.state();
      const tokenReadMs = performance.now() - readT0;
      expect(tokenState.entries.get(normalizeAddress(holder.address))).toBe(
        "777",
      );

      // 2. Deploy AresEscrow, send Prepare from M1 & M2, and read back state:
      const { ledger: escrow } = await JsonRpcTargetLedger.deploy(
        {
          ledgerId: "poc-anvil",
          url: anvil.url,
          chainId: anvil.chainId,
          committee: ["M1", "M2"],
          quorum: 2,
          migrationGranularity: "packed",
          signers: { M1: m1, M2: m2 },
          writer,
        },
        escrowCreationCode(),
      );
      const fixture = buildEscrowFixture();
      const plan = fixture.cases[0]!;
      const prepT0 = performance.now();
      await escrow.prepare(
        "M1",
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
      );
      await escrow.prepare(
        "M2",
        plan.cStar,
        plan.dStar,
        plan.leafCount,
        plan.depth,
      );
      const prepareMs = performance.now() - prepT0;
      expect(await escrow.isPrepared()).toBe(true);
      expect(
        await escrow.preparers(
          plan.cStar,
          plan.dStar,
          plan.leafCount,
          plan.depth,
        ),
      ).toEqual(["M1", "M2"]);

      const resources = await anvil.readResources();

      // 3. Verify `anvil_reset` wipes all blocks, deployed code, and balances:
      const escrowAddress = escrow.escrowAddress();
      expect(
        await rpc.call<string>("eth_getCode", [escrowAddress, "latest"]),
      ).not.toBe("0x");
      const resetT0 = performance.now();
      await anvil.reset();
      const resetMs = performance.now() - resetT0;

      expect(
        quantityOf(await rpc.call<string>("eth_blockNumber"), "blockNumber"),
      ).toBe(0n);
      expect(
        await rpc.call<string>("eth_getCode", [escrowAddress, "latest"]),
      ).toBe("0x");
      expect(
        await rpc.call<string>("eth_getCode", [token.contractId, "latest"]),
      ).toBe("0x");
      expect(
        quantityOf(
          await rpc.call<string>("eth_getBalance", [issuer.address, "latest"]),
          "issuer balance after reset",
        ),
      ).toBe(0n);

      // 4. Measure cold start + stop of a second Anvil container for comparison:
      const secondStartT0 = performance.now();
      const second = await startDockerAnvilNode({
        cpus: "2",
        memory: "2g",
        tmpfsSize: "512m",
        blockLabel: "step0-poc-anvil-2",
      });
      const secondStartMs = performance.now() - secondStartT0;
      const secondStopT0 = performance.now();
      await second.stop();
      const secondStopMs = performance.now() - secondStopT0;

      console.log(
        JSON.stringify(
          {
            poc: "anvil",
            image: anvil.info.image,
            repoDigest: anvil.info.repoDigest,
            limits: {
              cpus: anvil.info.cpus,
              memory: anvil.info.memory,
              tmpfsSize: anvil.info.tmpfsSize,
            },
            startMs: Number(anvil.info.startMs.toFixed(2)),
            secondContainerStartMs: Number(secondStartMs.toFixed(2)),
            secondContainerStopMs: Number(secondStopMs.toFixed(2)),
            anvilResetMs: Number(resetMs.toFixed(2)),
            tokenMintTxMs: Number(mintTxMs.toFixed(2)),
            tokenStateReadMs: Number(tokenReadMs.toFixed(2)),
            escrowTwoPreparesMs: Number(prepareMs.toFixed(2)),
            memUsageMiB: formatMiB(resources.memUsageBytes),
            peakMemMiB: formatMiB(resources.peakMemBytes),
            cpuPercent: resources.cpuPercent,
            cpuUsageSec:
              resources.cpuUsageUsec === null
                ? null
                : Number((resources.cpuUsageUsec / 1e6).toFixed(3)),
          },
          null,
          2,
        ),
      );
    } finally {
      await anvil.stop();
    }

    expect(await listManagedAnvilContainers()).toEqual([]);
  });
});
