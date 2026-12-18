import { merkleRootOf } from "../../../main/typescript/cryptography/merkle";
import { isValidTargetControllerId } from "../../../main/typescript/evidence/judge-bindings";
import {
  ConnectorFabricLedgerFacade,
  IFabricConnectorLike,
} from "../../../main/typescript/ledgers/fabric/connector-fabric-facade";
import { EscrowDisciplineError } from "../../../main/typescript/migration/target-ledger";
import { AresExtractionError } from "../../../main/typescript/views/ledger-reader";
import { cleanDockerLeftovers } from "../experiments/eval-campaign/clean";
import { maxWorkersForSelection } from "../experiments/eval-campaign/hardware";
import { Run } from "../experiments/eval-campaign/process";
import { experimentOf } from "../experiments/utils/experiments";
import { selectCells } from "../experiments/utils/eval-runner";

describe("Real-ledger Fabric facade, x509 controller IDs, RAM worker cap, and Docker clean", () => {
  test("isValidTargetControllerId accepts EVM addresses and Fabric x509 client identities, and rejects invalid strings", () => {
    expect(isValidTargetControllerId(`0x${"ab".repeat(20)}`)).toBe(true);
    expect(
      isValidTargetControllerId(
        "x509::CN=ares-member-1,OU=client::CN=ca.org1.example.com,O=org1.example.com",
      ),
    ).toBe(true);
    expect(isValidTargetControllerId(`0x${"AB".repeat(20)}`)).toBe(false);
    expect(isValidTargetControllerId("x509::missing-issuer")).toBe(false);
    expect(isValidTargetControllerId("x509::::CN=issuer")).toBe(false);
    expect(isValidTargetControllerId("M1")).toBe(false);
  });

  test("ConnectorFabricLedgerFacade prefixes multi-tenant namespaces, verifies Snapshot height via qscc, and maps escrow violations", async () => {
    const calls: Array<{
      methodName: string;
      params: string[];
      keychainRef: string;
    }> = [];
    const entries = { "rec-1": "val-1", nonce: "1" };
    const snapRoot = merkleRootOf([
      { key: "rec-1", value: "val-1" },
      { key: "nonce", value: "1" },
    ]);

    const mockConnector: IFabricConnectorLike = {
      transact: async (req) => {
        calls.push({
          methodName: req.methodName,
          params: req.params,
          keychainRef: req.signingCredential.keychainRef,
        });
        if (req.methodName === "Status") {
          return { functionOutput: "FROZEN", transactionId: "" };
        }
        if (req.methodName === "GetSnapshot") {
          return {
            functionOutput: JSON.stringify({
              root: snapRoot,
              entryCount: 2,
              txId: "snap-tx-42",
            }),
            transactionId: "",
          };
        }
        if (req.methodName === "GetAll") {
          return {
            functionOutput: JSON.stringify({ entries, root: snapRoot }),
            transactionId: "",
          };
        }
        if (req.methodName === "Approve") {
          throw new Error(
            "Peer endorsement failed: not-a-member: caller is not an escrow controller",
          );
        }
        return { functionOutput: "OK", transactionId: "tx-1" };
      },
      getChainInfo: async () => ({ height: 6 }),
      getBlock: async () => ({ cactiFullEvents: { blockNumber: 4 } }),
    };

    const facade = new ConnectorFabricLedgerFacade({
      ledgerId: "fabric-src-test",
      connector: mockConnector,
      deployedContractName: "ares-kv",
      channelName: "mychannel",
      runNamespacePrefix: "s0_r1",
      escrowContractId: "ares-escrow",
      defaultCredential: { keychainId: "kc", keychainRef: "admin" },
      memberCredentials: {
        "x509::CN=M1::CN=CA": { keychainId: "kc", keychainRef: "m1" },
      },
      kvDeployments: [
        { namespaceName: "satp-oracle", contractId: "ares-kv-satp-oracle" },
      ],
    });

    // Height coordinate space: chain height 6 -> 0-based latest block 5.
    expect(await facade.getLedgerHeight()).toBe(5);
    expect(await facade.blockNumberOfTx("snap-tx-42")).toBe(4);

    // Reading at height 3 (before snapshot block 4) fails closed; at height 4 succeeds!
    await expect(
      facade.transact({
        channelName: "mychannel",
        contractName: "ares-kv-satp-oracle",
        invocationType: "CALL",
        methodName: "GetAll",
        params: [],
        atHeight: 3,
      }),
    ).rejects.toBeInstanceOf(AresExtractionError);

    const res = await facade.transact({
      channelName: "mychannel",
      contractName: "ares-kv-satp-oracle",
      invocationType: "CALL",
      methodName: "GetAll",
      params: [],
      atHeight: 4,
    });
    expect(JSON.parse(res.functionOutput)).toEqual({ entries, root: snapRoot });
    expect(calls[0]?.params[0]).toBe("s0_r1:ares-kv-satp-oracle");

    // Escrow violations map cleanly to EscrowDisciplineError, using the member credential.
    await expect(
      facade.transact({
        channelName: "mychannel",
        contractName: "ares-escrow",
        invocationType: "SEND",
        methodName: "Approve",
        params: ["0x00", "0x00"],
        signer: "x509::CN=M1::CN=CA",
      }),
    ).rejects.toThrow(EscrowDisciplineError);
    expect(calls.at(-1)).toMatchObject({
      methodName: "Approve",
      params: ["s0_r1:ares-escrow", "0x00", "0x00"],
      keychainRef: "m1",
    });
  });

  test("maxWorkersForSelection caps workers by RAM and forces 1 worker for multiprocess blocks", () => {
    const gib = 1024 ** 3;
    const evmFabricCells = selectCells(experimentOf(4), {
      ledger: "evm-fabric",
    });
    expect(maxWorkersForSelection(6, evmFabricCells, 15.8 * gib)).toMatchObject(
      { workers: 3 },
    );
    expect(maxWorkersForSelection(6, evmFabricCells, 20.0 * gib)).toMatchObject(
      { workers: 4 },
    );

    const fabricFabricCells = selectCells(experimentOf(4), {
      ledger: "fabric-fabric",
    });
    expect(
      maxWorkersForSelection(6, fabricFabricCells, 15.8 * gib),
    ).toMatchObject({ workers: 3 });

    const mpCells = experimentOf(2).cells.filter(
      (c) => c.memberExecutionMode === "multiprocess",
    );
    expect(maxWorkersForSelection(4, mpCells, 64 * gib)).toMatchObject({
      workers: 1,
    });
  });

  test("cleanDockerLeftovers lists Ares containers and networks in dry-run and removes them with --apply", () => {
    const invocations: string[][] = [];
    const mockDocker: Run = (_cmd, args) => {
      invocations.push([...args]);
      if (args[0] === "ps" && args.includes("label=ares.managed=true")) {
        return {
          exitCode: 0,
          signal: null,
          stdout:
            "c111\tares-anvil-123\tghcr.io/foundry-rs/foundry:v1.5.1\tUp 2 minutes\n",
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "ps" && !args.includes("-aq")) {
        return {
          exitCode: 0,
          signal: null,
          stdout:
            "c111\tares-anvil-123\tghcr.io/foundry-rs/foundry:v1.5.1\tUp 2 minutes\n" +
            "c222\tcompiler-tmp\tghcr.io/hyperledger-cacti/cactus-connector-fabric-cli:latest\tExited (0) 1 minute ago\n",
          stderr: "",
          timedOut: false,
        };
      }
      if (args[0] === "network" && args[1] === "ls") {
        return {
          exitCode: 0,
          signal: null,
          stdout: "n111\tares-fabric-net-999\nn222\tbridge\n",
          stderr: "",
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
      };
    };

    const dry = cleanDockerLeftovers({
      apply: false,
      dockerExecutable: "docker",
      run: mockDocker,
    });
    expect(dry.code).toBe(0);
    expect(dry.removedContainers).toEqual([]);
    expect(dry.lines.join("\n")).toContain("ares-anvil-123");
    expect(dry.lines.join("\n")).toContain("ares-fabric-net-999");

    invocations.length = 0;
    const applied = cleanDockerLeftovers({
      apply: true,
      dockerExecutable: "docker",
      run: mockDocker,
    });
    expect(applied.code).toBe(0);
    expect(applied.removedContainers.map((c) => c.id)).toEqual([
      "c111",
      "c222",
    ]);
    expect(applied.removedNetworks.map((n) => n.id)).toEqual(["n111"]);
    expect(invocations).toContainEqual(["rm", "-f", "-v", "c111"]);
    expect(invocations).toContainEqual(["rm", "-f", "-v", "c222"]);
    expect(invocations).toContainEqual(["network", "rm", "n111"]);
  });
});
