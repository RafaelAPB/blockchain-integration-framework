/*
 * Minimal, single-organization (`Org1MSP`), single-peer, single-orderer,
 * LevelDB, CA-less (`cryptogen`) Fabric 2.5 LTS test ledger wrapped in
 * `FabricTestLedgerV1` (`@hyperledger-cacti/cactus-test-tooling`) and accessed
 * through `PluginLedgerConnectorFabric` (`@hyperledger-cacti/cactus-plugin-ledger-connector-fabric`).
 *
 * Design:
 * - Boots `ghcr.io/hyperledger-cacti/cactus-fabric2-all-in-one:v2.1.0`
 *   (`FABRIC_25_LTS_AIO_IMAGE_VERSION`, Fabric `2.5.6`) inside an isolated
 *   per-block Docker bridge network (`ares-fabric-net-<pid>-<rand>`), avoiding
 *   DNS alias and host port collisions across parallel blocks.
 * - Strips unused components before `supervisord` launches the inner network:
 *   skips CouchDB image loads, skips the online `/install-fabric.sh` GitHub
 *   re-download (binaries and samples are already baked into `v2.1.0`), removes
 *   `Org2MSP` (`peer0.org2`), skips all 3 CA containers by generating `Admin` +
 *   `User1..User32` X.509 MSP credentials offline via `cryptogen`, lowers the
 *   Raft orderer `BatchTimeout` (default `50ms`), and skips the sample Go
 *   `basic` chaincode build + `sleep 10`.
 * - Attaches the running container to `FabricTestLedgerV1` via its native
 *   `start({ omitPull: true, setContainer: true, containerID })` lifecycle,
 *   deploys the multi-tenant `ares-kv` TypeScript chaincode once per block with
 *   endorsement policy `OR('Org1MSP.member')`, removes the temporary
 *   `cactus-connector-fabric-cli` compiler container, and registers all member
 *   signing credentials in `PluginKeychainMemory`.
 */

import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { LogLevelDesc } from "@hyperledger-cacti/cactus-common";
import { PluginRegistry } from "@hyperledger-cacti/cactus-core";
import { PluginKeychainMemory } from "@hyperledger-cacti/cactus-plugin-keychain-memory";
import {
  ChainCodeProgrammingLanguage,
  ConnectionProfile,
  DefaultEventHandlerStrategy,
  FabricContractInvocationType,
  FabricSigningCredential,
  FileBase64,
  PluginLedgerConnectorFabric,
} from "@hyperledger-cacti/cactus-plugin-ledger-connector-fabric";
import {
  Containers,
  DEFAULT_FABRIC_2_AIO_IMAGE_NAME,
  FABRIC_25_LTS_AIO_FABRIC_VERSION,
  FABRIC_25_LTS_AIO_IMAGE_VERSION,
  FABRIC_25_LTS_FABRIC_SAMPLES_ENV_INFO_ORG_1,
  FabricTestLedgerV1,
  STATE_DATABASE,
} from "@hyperledger-cacti/cactus-test-tooling";
import Docker from "dockerode";
import type { X509Identity } from "fabric-network";

import {
  ARES_MANAGED_LABEL,
  ContainerResourceSample,
  sampleContainerResources,
} from "./docker-anvil-node";

export const FABRIC_AIO_IMAGE = `${DEFAULT_FABRIC_2_AIO_IMAGE_NAME}:${FABRIC_25_LTS_AIO_IMAGE_VERSION}`;
export const ARES_FABRIC_ROLE_LABEL = "ares.role=fabric";
export const ARES_FABRIC_CONTAINER_PREFIX = "ares-fabric-";
export const ARES_FABRIC_NETWORK_PREFIX = "ares-fabric-net-";
export const DEFAULT_FABRIC_CHANNEL = "mychannel";
export const DEFAULT_ARES_KV_CONTRACT_NAME = "ares-kv";
export const DEFAULT_ORDERER_BATCH_TIMEOUT = "50ms";
export const DEFAULT_ORDERER_MAX_MESSAGE_COUNT = 10;
export const DEFAULT_ORDERER_PREFERRED_MAX_BYTES = "512 KB";
export const DEFAULT_ORDERER_ABSOLUTE_MAX_BYTES = "99 MB";
export const DEFAULT_ORG1_ENDORSEMENT_POLICY = "OR('Org1MSP.member')";

const CHAINCODE_DIR = path.resolve(
  __dirname,
  "../../../main/typescript/chaincode/ares-kv/chaincode-typescript",
);

export interface OrdererBatchSettings {
  readonly batchTimeout: string;
  readonly maxMessageCount: number;
  readonly preferredMaxBytes: string;
  readonly absoluteMaxBytes: string;
}

export interface FabricBlockLedgerManifestInfo {
  readonly containerName: string;
  readonly containerId: string;
  readonly networkName: string;
  readonly image: string;
  readonly imageId: string;
  readonly repoDigest: string;
  readonly fabricVersion: string;
  readonly stateDatabase: STATE_DATABASE;
  readonly orgList: readonly string[];
  readonly endorsementPolicy: string;
  readonly ordererBatch: OrdererBatchSettings;
  readonly startMs: number;
  readonly deployMs: number;
}

export interface EnrolledFabricMember {
  readonly memberId: string;
  readonly keychainRef: string;
  readonly credential: FabricSigningCredential;
  /** Exact `ctx.clientIdentity.getID()` string observed by `ares-kv`. */
  readonly clientIdentityId: string;
}

export interface StartFabricBlockLedgerOptions {
  readonly memberIds?: readonly string[];
  readonly userCount?: number;
  readonly batchTimeout?: string;
  readonly contractName?: string;
  readonly logLevel?: LogLevelDesc;
  readonly cpus?: number;
  readonly memoryBytes?: number;
  readonly blockLabel?: string;
}

export interface FabricBlockLedger {
  readonly ledger: FabricTestLedgerV1;
  readonly connector: PluginLedgerConnectorFabric;
  readonly keychain: PluginKeychainMemory;
  readonly channelName: string;
  readonly contractName: string;
  readonly adminCredential: FabricSigningCredential;
  readonly adminClientIdentityId: string;
  readonly members: ReadonlyMap<string, EnrolledFabricMember>;
  readonly info: FabricBlockLedgerManifestInfo;
  /** Evaluates a read-only (`CALL`) transaction on `ares-kv`. */
  evaluate(
    methodName: string,
    params: readonly string[],
    signerMemberId?: string,
  ): Promise<{ readonly output: string; readonly durationMs: number }>;
  /** Submits a state-changing (`SEND`) transaction on `ares-kv`. */
  submit(
    methodName: string,
    params: readonly string[],
    signerMemberId?: string,
  ): Promise<{
    readonly output: string;
    readonly transactionId: string;
    readonly durationMs: number;
  }>;
  /** Queries current channel block height via `qscc.GetChainInfo`. */
  getChannelHeight(): Promise<number>;
  /** Samples current + kernel-peak RAM and CPU of the Fabric AIO container. */
  readResources(): Promise<ContainerResourceSample>;
  /** Tears down connector monitors, container, anonymous volumes, and bridge network. */
  stop(): Promise<void>;
}

function runDockerCli(
  args: readonly string[],
  timeoutMs = 120_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      [...args],
      { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = `${stderr.trim()} ${error.message}`.trim();
          reject(
            new Error(
              `docker ${args.slice(0, 4).join(" ")} failed: ${detail.slice(-1500)}`,
            ),
          );
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

/**
 * Builds the minimal `/run-fabric-network.sh` + `/healthcheck.sh` override for
 * `cactus-fabric2-all-in-one:v2.1.0`:
 * - Runs `/fabric-samples/bin/orderer` and `/fabric-samples/bin/peer` directly
 *   inside the `FabricTestLedgerV1` container (no nested `dockerd` / DinD,
 *   no `Privileged: true`, no `docker load` of multi-GB image tarballs).
 * - 1 org (`Org1MSP`), 1 peer (`peer0.org1.example.com`), 1 orderer (`orderer.example.com`)
 * - LevelDB (`goleveldb`, zero CouchDB containers)
 * - No CA containers (`cryptogen` mints `Admin` + `User1..UserN` offline in <0.1s)
 * - Lowered Raft `BatchTimeout`
 * - Quiet peer/orderer logging (`WARN`)
 */
function minimalFabricBootScript(
  userCount: number,
  batchTimeout: string,
): string {
  return [
    "mkdir -p /opt/ares-node-builder/bin",
    "cat <<'ARES_DET' > /opt/ares-node-builder/bin/detect",
    "#!/bin/sh",
    "export PATH=/usr/local/bin:/usr/bin:/bin",
    "set -eu",
    '[ "$(jq -r .type "$2/metadata.json")" = "node" ]',
    "ARES_DET",
    "cat <<'ARES_BLD' > /opt/ares-node-builder/bin/build",
    "#!/bin/sh",
    "export PATH=/usr/local/bin:/usr/bin:/bin",
    "exec >>/var/log/ares-cc.log 2>&1",
    "set -eux",
    'if [ -f "$1/package.json" ]; then SRC="$1"; else SRC="$1/src"; fi',
    'mkdir -p "$3/src"',
    'cp -a "$SRC/." "$3/src/"',
    'cd "$3/src"',
    "[ -d node_modules ] || npm install --omit=dev",
    "[ -d dist ] || npm run build",
    "ARES_BLD",
    "cat <<'ARES_RUN' > /opt/ares-node-builder/bin/run",
    "#!/bin/sh",
    "export PATH=/usr/local/bin:/usr/bin:/bin",
    "exec >>/var/log/ares-cc.log 2>&1",
    "set -eux",
    'CC_JSON="$2/chaincode.json"',
    'export CORE_CHAINCODE_ID_NAME="$(jq -r .chaincode_id "$CC_JSON")"',
    'PEER_ADDR="$(jq -r .peer_address "$CC_JSON")"',
    'CLIENT_CERT="$(jq -r \'.client_cert // empty\' "$CC_JSON")"',
    'if [ -n "$CLIENT_CERT" ]; then',
    "  export CORE_PEER_TLS_ENABLED=true",
    '  jq -j .root_cert "$CC_JSON" > "$2/peer.crt"',
    '  jq -j .client_cert "$CC_JSON" | base64 | tr -d \'\\n\' > "$2/client.crt"',
    '  jq -j .client_key "$CC_JSON" | base64 | tr -d \'\\n\' > "$2/client.key"',
    '  export CORE_PEER_TLS_ROOTCERT_FILE="$2/peer.crt"',
    '  export CORE_TLS_CLIENT_CERT_PATH="$2/client.crt"',
    '  export CORE_TLS_CLIENT_KEY_PATH="$2/client.key"',
    '  export CORE_TLS_CLIENT_CERT_FILE="$2/client.crt"',
    '  export CORE_TLS_CLIENT_KEY_FILE="$2/client.key"',
    "else",
    "  export CORE_PEER_TLS_ENABLED=false",
    "fi",
    'cd "$1/src"',
    'exec node ./node_modules/fabric-shim/cli start --peer.address "$PEER_ADDR"',
    "ARES_RUN",
    "chmod +x /opt/ares-node-builder/bin/detect /opt/ares-node-builder/bin/build /opt/ares-node-builder/bin/run",
    "cat <<'ARES_SUP' > /etc/supervisord.conf",
    "[supervisord]",
    "logfile=/var/log/supervisord.log",
    "loglevel=warn",
    "[program:sshd]",
    "command=/usr/sbin/sshd -D",
    "autostart=true",
    "autorestart=true",
    "[program:fabric-network]",
    "command=/run-fabric-network.sh",
    "autostart=true",
    "autorestart=false",
    "stdout_logfile=/var/log/fabric-boot.log",
    "stderr_logfile=/var/log/fabric-boot.log",
    "ARES_SUP",
    "cat <<'ARES_HC' > /healthcheck.sh",
    "#!/bin/sh",
    "test -f /tmp/ares-fabric-ready",
    "ARES_HC",
    "chmod +x /healthcheck.sh",
    "cat <<'ARES_BOOT' > /run-fabric-network.sh",
    "#!/bin/bash",
    "set -euo pipefail",
    "export PATH=/fabric-samples/bin:$PATH",
    "cd /fabric-samples/test-network",
    `sed -i 's/Count: 1$/Count: ${userCount}/' organizations/cryptogen/crypto-config-org1.yaml`,
    "cryptogen generate --config=./organizations/cryptogen/crypto-config-org1.yaml --output=organizations",
    "cryptogen generate --config=./organizations/cryptogen/crypto-config-orderer.yaml --output=organizations",
    "sed -i '/^ORG=2/,$d' organizations/ccp-generate.sh",
    "bash ./organizations/ccp-generate.sh",
    "sed -i '/- \\*Org2/d' configtx/configtx.yaml",
    `sed -i 's/BatchTimeout: 2s/BatchTimeout: ${batchTimeout}/' configtx/configtx.yaml`,
    "mkdir -p /var/hyperledger/production/orderer /var/hyperledger/production/peer0 channel-artifacts",
    "FABRIC_CFG_PATH=$PWD/configtx configtxgen -profile ChannelUsingRaft -outputBlock ./channel-artifacts/mychannel.block -channelID mychannel",
    'yq \'.vm.endpoint = "" | .chaincode.externalBuilders = [{"name":"ares_node_builder","path":"/opt/ares-node-builder"}]\' --inplace /fabric-samples/test-network/compose/docker/peercfg/core.yaml',
    "ORD_MSP=/fabric-samples/test-network/organizations/ordererOrganizations/example.com/orderers/orderer.example.com/msp",
    "ORD_TLS=/fabric-samples/test-network/organizations/ordererOrganizations/example.com/orderers/orderer.example.com/tls",
    "FABRIC_CFG_PATH=/fabric-samples/config \\",
    "  FABRIC_LOGGING_SPEC=WARN \\",
    "  ORDERER_GENERAL_LISTENADDRESS=0.0.0.0 \\",
    "  ORDERER_GENERAL_LISTENPORT=7050 \\",
    "  ORDERER_GENERAL_LOCALMSPID=OrdererMSP \\",
    "  ORDERER_GENERAL_LOCALMSPDIR=$ORD_MSP \\",
    "  ORDERER_GENERAL_TLS_ENABLED=true \\",
    "  ORDERER_GENERAL_TLS_PRIVATEKEY=$ORD_TLS/server.key \\",
    "  ORDERER_GENERAL_TLS_CERTIFICATE=$ORD_TLS/server.crt \\",
    '  ORDERER_GENERAL_TLS_ROOTCAS="[$ORD_TLS/ca.crt]" \\',
    "  ORDERER_GENERAL_CLUSTER_CLIENTCERTIFICATE=$ORD_TLS/server.crt \\",
    "  ORDERER_GENERAL_CLUSTER_CLIENTPRIVATEKEY=$ORD_TLS/server.key \\",
    '  ORDERER_GENERAL_CLUSTER_ROOTCAS="[$ORD_TLS/ca.crt]" \\',
    "  ORDERER_GENERAL_BOOTSTRAPMETHOD=none \\",
    "  ORDERER_CHANNELPARTICIPATION_ENABLED=true \\",
    "  ORDERER_ADMIN_TLS_ENABLED=true \\",
    "  ORDERER_ADMIN_TLS_CERTIFICATE=$ORD_TLS/server.crt \\",
    "  ORDERER_ADMIN_TLS_PRIVATEKEY=$ORD_TLS/server.key \\",
    '  ORDERER_ADMIN_TLS_ROOTCAS="[$ORD_TLS/ca.crt]" \\',
    '  ORDERER_ADMIN_TLS_CLIENTROOTCAS="[$ORD_TLS/ca.crt]" \\',
    "  ORDERER_ADMIN_LISTENADDRESS=0.0.0.0:7053 \\",
    "  ORDERER_OPERATIONS_LISTENADDRESS=127.0.0.1:9443 \\",
    "  ORDERER_FILELEDGER_LOCATION=/var/hyperledger/production/orderer \\",
    "  orderer >/var/log/orderer.log 2>&1 &",
    "PEER_DIR=/fabric-samples/test-network/organizations/peerOrganizations/org1.example.com/peers/peer0.org1.example.com",
    "FABRIC_CFG_PATH=/fabric-samples/test-network/compose/docker/peercfg \\",
    "  FABRIC_LOGGING_SPEC=WARN \\",
    "  CORE_LEDGER_STATE_STATEDATABASE=goleveldb \\",
    "  CORE_PEER_TLS_ENABLED=true \\",
    "  CORE_PEER_PROFILE_ENABLED=false \\",
    "  CORE_PEER_TLS_CERT_FILE=$PEER_DIR/tls/server.crt \\",
    "  CORE_PEER_TLS_KEY_FILE=$PEER_DIR/tls/server.key \\",
    "  CORE_PEER_TLS_ROOTCERT_FILE=$PEER_DIR/tls/ca.crt \\",
    "  CORE_PEER_ID=peer0.org1.example.com \\",
    "  CORE_PEER_ADDRESS=peer0.org1.example.com:7051 \\",
    "  CORE_PEER_LISTENADDRESS=0.0.0.0:7051 \\",
    "  CORE_PEER_CHAINCODEADDRESS=localhost:7052 \\",
    "  CORE_PEER_CHAINCODELISTENADDRESS=0.0.0.0:7052 \\",
    "  CORE_PEER_GOSSIP_BOOTSTRAP=peer0.org1.example.com:7051 \\",
    "  CORE_PEER_GOSSIP_EXTERNALENDPOINT=peer0.org1.example.com:7051 \\",
    "  CORE_PEER_LOCALMSPID=Org1MSP \\",
    "  CORE_PEER_MSPCONFIGPATH=$PEER_DIR/msp \\",
    "  CORE_PEER_FILESYSTEMPATH=/var/hyperledger/production/peer0 \\",
    "  CORE_OPERATIONS_LISTENADDRESS=127.0.0.1:9444 \\",
    "  CORE_CHAINCODE_EXECUTETIMEOUT=300s \\",
    "  peer node start >/var/log/peer0.log 2>&1 &",
    "ORD_CA=/fabric-samples/test-network/organizations/ordererOrganizations/example.com/tlsca/tlsca.example.com-cert.pem",
    "for i in $(seq 1 60); do",
    '  if osnadmin channel join --channelID mychannel --config-block ./channel-artifacts/mychannel.block -o localhost:7053 --ca-file "$ORD_CA" --client-cert "$ORD_TLS/server.crt" --client-key "$ORD_TLS/server.key" >/dev/null 2>&1; then break; fi',
    "  sleep 0.25",
    "done",
    "ADMIN_MSP=/fabric-samples/test-network/organizations/peerOrganizations/org1.example.com/users/Admin@org1.example.com/msp",
    "for i in $(seq 1 60); do",
    "  if FABRIC_CFG_PATH=/fabric-samples/config CORE_PEER_TLS_ENABLED=true CORE_PEER_LOCALMSPID=Org1MSP CORE_PEER_TLS_ROOTCERT_FILE=$PEER_DIR/tls/ca.crt CORE_PEER_MSPCONFIGPATH=$ADMIN_MSP CORE_PEER_ADDRESS=localhost:7051 peer channel join -b ./channel-artifacts/mychannel.block >/dev/null 2>&1; then break; fi",
    "  sleep 0.25",
    "done",
    "FABRIC_CFG_PATH=/fabric-samples/config CORE_PEER_TLS_ENABLED=true CORE_PEER_LOCALMSPID=Org1MSP CORE_PEER_TLS_ROOTCERT_FILE=$PEER_DIR/tls/ca.crt CORE_PEER_MSPCONFIGPATH=$ADMIN_MSP CORE_PEER_ADDRESS=localhost:7051 peer channel getinfo -c mychannel >/dev/null",
    "touch /tmp/ares-fabric-ready",
    "tail -f /dev/null",
    "ARES_BOOT",
    "chmod +x /run-fabric-network.sh",
    "exec /usr/bin/supervisord --configuration /etc/supervisord.conf --nodaemon",
  ].join("\n");
}

/**
 * `@hyperledger-cacti/cactus-test-tooling` (`getPeerOrgCertsAndConfig`) and
 * `@hyperledger-cacti/cactus-plugin-ledger-connector-fabric` (`deployContract`)
 * both call `node-temp`'s process-global `temp.track()` + `temp.cleanup*()`.
 * Serializing their host temp-dir window prevents concurrent Fabric startups
 * (e.g. `fabric-fabric` or `workers > 1`) from deleting each other's temp dirs.
 */
let fabricHostTempQueue: Promise<void> = Promise.resolve();
async function withFabricHostTempLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = fabricHostTempQueue;
  let release!: () => void;
  fabricHostTempQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function collectChaincodeSourceFiles(): FileBase64[] {
  const files: FileBase64[] = [];
  for (const rootFile of ["package.json", "tsconfig.json"]) {
    const body = readFileSync(path.join(CHAINCODE_DIR, rootFile)).toString(
      "base64",
    );
    files.push({ filename: `./${rootFile}`, filepath: "./", body });
  }
  const srcDir = path.join(CHAINCODE_DIR, "src");
  for (const entry of readdirSync(srcDir).sort()) {
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) {
      continue;
    }
    const body = readFileSync(path.join(srcDir, entry)).toString("base64");
    files.push({ filename: `./${entry}`, filepath: "./src/", body });
  }
  return files;
}

async function pullX509IdentityFromContainer(
  container: Docker.Container,
  userDirInContainer: string,
  mspId = "Org1MSP",
): Promise<X509Identity> {
  const certPem = await Containers.pullFile(
    container,
    `${userDirInContainer}/msp/signcerts/cert.pem`,
  ).catch(async () => {
    const userBase = path.posix.basename(userDirInContainer);
    return Containers.pullFile(
      container,
      `${userDirInContainer}/msp/signcerts/${userBase}-cert.pem`,
    );
  });
  const privateKeyPem = await Containers.pullFile(
    container,
    `${userDirInContainer}/msp/keystore/priv_sk`,
  );
  return {
    type: "X.509",
    mspId,
    credentials: {
      certificate: certPem,
      privateKey: privateKeyPem,
    },
  };
}

async function waitForHealthyContainer(
  containerName: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await runDockerCli(
      [
        "inspect",
        "--format",
        "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}",
        containerName,
      ],
      15_000,
    );
    const [runState, healthState] = status.split("|");
    if (healthState === "healthy") {
      return;
    }
    if (runState !== "running" && runState !== "created") {
      const logs = await runDockerCli(
        ["logs", "--tail", "80", containerName],
        15_000,
      ).catch(() => "");
      throw new Error(
        `Fabric container ${containerName} exited (${status}):\n${logs}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const logs = await runDockerCli(
    ["logs", "--tail", "80", containerName],
    15_000,
  ).catch(() => "");
  throw new Error(
    `Fabric container ${containerName} did not become healthy in ${timeoutMs}ms:\n${logs}`,
  );
}

/** Removes sibling containers (`cactus-connector-fabric-cli` and `dev-peer0...` chaincodes) on `networkName`. */
async function cleanupSiblingContainersOnNetwork(
  docker: Docker,
  networkName: string,
  onlyCompiler = false,
): Promise<void> {
  const infos = await docker.listContainers({
    all: true,
    filters: JSON.stringify({ network: [networkName] }),
  });
  for (const info of infos) {
    const names = (info.Names ?? []).map((n) => n.replace(/^\//, ""));
    const isCompiler = info.Image.includes("cactus-connector-fabric-cli");
    const isChaincode = names.some((n) => n.startsWith("dev-peer"));
    if (onlyCompiler ? !isCompiler : !isCompiler && !isChaincode) {
      continue;
    }
    const container = docker.getContainer(info.Id);
    await container.remove({ force: true, v: true }).catch(() => undefined);
    if (isChaincode && info.Image.startsWith("dev-peer")) {
      await docker
        .getImage(info.Image)
        .remove({ force: true })
        .catch(() => undefined);
    }
  }
}

/** Starts a minimal 1-org LevelDB `FabricTestLedgerV1` and deploys `ares-kv` once. */
export async function startFabricBlockLedger(
  options: StartFabricBlockLedgerOptions = {},
): Promise<FabricBlockLedger> {
  const memberIds = options.memberIds ?? ["M1", "M2", "M3", "M4"];
  const userCount = Math.max(options.userCount ?? 8, memberIds.length + 1);
  const batchTimeout = options.batchTimeout ?? DEFAULT_ORDERER_BATCH_TIMEOUT;
  const suffix = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const containerName = `${ARES_FABRIC_CONTAINER_PREFIX}${suffix}`;
  const networkName = `${ARES_FABRIC_NETWORK_PREFIX}${suffix}`;
  const contractName =
    options.contractName ?? `${DEFAULT_ARES_KV_CONTRACT_NAME}-${suffix}`;

  const channelName = DEFAULT_FABRIC_CHANNEL;
  const logLevel: LogLevelDesc = options.logLevel ?? "ERROR";
  const docker = new Docker();
  let imageInspect = await docker
    .getImage(FABRIC_AIO_IMAGE)
    .inspect()
    .catch(() => null);
  if (imageInspect === null) {
    await runDockerCli(["pull", "--quiet", FABRIC_AIO_IMAGE], 15 * 60_000);
    imageInspect = await docker.getImage(FABRIC_AIO_IMAGE).inspect();
  }

  await docker.createNetwork({
    Name: networkName,
    Driver: "bridge",
    Labels: {
      "ares.managed": "true",
      "ares.role": "fabric-network",
    },
  });

  let ledger: FabricTestLedgerV1 | undefined;
  let connector: PluginLedgerConnectorFabric | undefined;
  let createdContainer: Docker.Container | undefined;

  const cleanup = async (): Promise<void> => {
    if (connector !== undefined) {
      await connector.shutdown().catch(() => undefined);
    }
    await cleanupSiblingContainersOnNetwork(docker, networkName, false).catch(
      () => undefined,
    );
    if (ledger !== undefined) {
      await ledger.stop().catch(() => undefined);
      await ledger.destroy().catch(() => undefined);
    } else if (createdContainer !== undefined) {
      await createdContainer
        .remove({ force: true, v: true })
        .catch(() => undefined);
    }
    await runDockerCli(["rm", "-f", "-v", containerName], 20_000).catch(
      () => undefined,
    );
    await docker
      .getNetwork(networkName)
      .remove()
      .catch(() => undefined);
  };

  try {
    const startT0 = performance.now();
    const createOpts: Docker.ContainerCreateOptions & {
      Healthcheck: {
        Test: string[];
        Interval: number;
        Timeout: number;
        StartPeriod: number;
        Retries: number;
      };
    } = {
      name: containerName,
      Image: FABRIC_AIO_IMAGE,
      Entrypoint: [
        "sh",
        "-c",
        minimalFabricBootScript(userCount, batchTimeout),
      ],
      Env: [
        `FABRIC_VERSION=${FABRIC_25_LTS_AIO_FABRIC_VERSION}`,
        "CA_VERSION=1.5.6",
      ],
      Labels: {
        "ares.managed": "true",
        "ares.role": "fabric",
        ...(options.blockLabel !== undefined
          ? { "ares.block": options.blockLabel }
          : {}),
      },
      ExposedPorts: {
        "22/tcp": {},
        "7050/tcp": {},
        "7051/tcp": {},
        "7054/tcp": {},
      },
      Healthcheck: {
        Test: ["CMD-SHELL", "/healthcheck.sh"],
        Interval: 500_000_000, // 0.5s in ns
        Timeout: 3_000_000_000,
        StartPeriod: 2_000_000_000,
        Retries: 240,
      },
      HostConfig: {
        NetworkMode: networkName,
        ...(options.cpus !== undefined
          ? { NanoCpus: Math.round(options.cpus * 1e9) }
          : {}),
        ...(options.memoryBytes !== undefined
          ? {
              Memory: options.memoryBytes,
              MemorySwap: options.memoryBytes,
            }
          : {}),
        PortBindings: {
          "22/tcp": [{ HostPort: "" }],
          "7050/tcp": [{ HostPort: "" }],
          "7051/tcp": [{ HostPort: "" }],
          "7054/tcp": [{ HostPort: "" }],
        },
      },
      NetworkingConfig: {
        EndpointsConfig: {
          [networkName]: {
            Aliases: ["peer0.org1.example.com", "orderer.example.com"],
          },
        },
      },
    };
    const container = await docker.createContainer(createOpts);
    createdContainer = container;
    await container.start();
    await waitForHealthyContainer(containerName);

    ledger = new FabricTestLedgerV1({
      imageName: DEFAULT_FABRIC_2_AIO_IMAGE_NAME,
      imageVersion: FABRIC_25_LTS_AIO_IMAGE_VERSION,
      envVars: new Map([["FABRIC_VERSION", FABRIC_25_LTS_AIO_FABRIC_VERSION]]),
      publishAllPorts: true,
      emitContainerLogs: false,
      stateDatabase: STATE_DATABASE.LEVEL_DB,
      orgList: ["org1"],
      networkName,
      logLevel,
      hostPortBindings: {
        "22/tcp": "",
        "7050/tcp": "",
        "7051/tcp": "",
        "7054/tcp": "",
      },
    });
    await ledger.start({
      omitPull: true,
      setContainer: true,
      containerID: container.id,
    });
    const startMs = performance.now() - startT0;

    // Build Org1 connection profile mapped to the container's randomized loopback ports.
    const connectionProfile = (await ledger.getConnectionProfileOrg1(
      true,
    )) as ConnectionProfile;

    // Load cryptogen-issued X.509 identities for Admin and each committee member (no CA needed).
    const usersBase =
      "/fabric-samples/test-network/organizations/peerOrganizations/org1.example.com/users";
    const keychainId = `ares-fabric-kc-${suffix}`;
    const backend = new Map<string, string>();

    const adminIdentity = await pullX509IdentityFromContainer(
      container,
      `${usersBase}/Admin@org1.example.com`,
    );
    backend.set("admin", JSON.stringify(adminIdentity));

    for (let i = 0; i < memberIds.length; i += 1) {
      const memberId = memberIds[i] as string;
      const userIndex = i + 1;
      const userIdentity = await pullX509IdentityFromContainer(
        container,
        `${usersBase}/User${userIndex}@org1.example.com`,
      );
      backend.set(memberId, JSON.stringify(userIdentity));
    }

    const keychain = new PluginKeychainMemory({
      instanceId: randomUUID(),
      keychainId,
      logLevel,
      backend,
    });
    const pluginRegistry = new PluginRegistry({ plugins: [keychain] });

    connector = new PluginLedgerConnectorFabric({
      instanceId: randomUUID(),
      pluginRegistry,
      logLevel,
      connectionProfile,
      discoveryOptions: {
        enabled: false,
        asLocalhost: true,
      },
      eventHandlerOptions: {
        strategy: DefaultEventHandlerStrategy.NetworkScopeAllfortx,
        commitTimeout: 120,
        endorseTimeout: 120,
      },
      dockerNetworkName: networkName,
    });

    const activeLedger = ledger;
    const activeConnector = connector;

    const deployT0 = performance.now();
    await withFabricHostTempLock(async () => {
      const peer0Org1Certs = await activeLedger.getPeerOrgCertsAndConfig(
        "org1",
        "peer0",
      );
      const coreYamlRaw = await Containers.pullFile(
        container,
        "/fabric-samples/config/core.yaml",
      );
      const coreYamlFile: FileBase64 = {
        filename: "core.yaml",
        body: Buffer.from(coreYamlRaw, "utf8").toString("base64"),
      };

      const deployRes = await activeConnector.deployContract({
        channelId: channelName,
        ccVersion: "1.0.0",
        ccName: contractName,
        ccLabel: `${contractName}_1.0.0`,
        ccLang: ChainCodeProgrammingLanguage.Typescript,
        ccSequence: 1,
        sourceFiles: collectChaincodeSourceFiles(),
        signaturePolicy: DEFAULT_ORG1_ENDORSEMENT_POLICY,
        targetOrganizations: [
          {
            CORE_PEER_LOCALMSPID:
              FABRIC_25_LTS_FABRIC_SAMPLES_ENV_INFO_ORG_1.CORE_PEER_LOCALMSPID,
            CORE_PEER_ADDRESS:
              FABRIC_25_LTS_FABRIC_SAMPLES_ENV_INFO_ORG_1.CORE_PEER_ADDRESS,
            CORE_PEER_MSPCONFIG: peer0Org1Certs.mspConfig,
            CORE_PEER_TLS_ROOTCERT: peer0Org1Certs.peerTlsCert,
            ORDERER_TLS_ROOTCERT: peer0Org1Certs.ordererTlsRootCert,
          },
        ],
        caFile: peer0Org1Certs.ordererTlsRootCert,
        orderer: "orderer.example.com:7050",
        ordererTLSHostnameOverride: "orderer.example.com",
        connTimeout: 60,
        coreYamlFile,
      });
      if (!deployRes.success) {
        throw new Error(
          `deployContract(${contractName}) reported success=false: ${JSON.stringify(deployRes.lifecycle)}`,
        );
      }
    });
    await cleanupSiblingContainersOnNetwork(docker, networkName, true);
    const deployMs = performance.now() - deployT0;

    const adminCredential: FabricSigningCredential = {
      keychainId,
      keychainRef: "admin",
    };

    const credentialFor = (signerMemberId?: string): FabricSigningCredential =>
      signerMemberId !== undefined
        ? { keychainId, keychainRef: signerMemberId }
        : adminCredential;

    const evaluate = async (
      methodName: string,
      params: readonly string[],
      signerMemberId?: string,
    ): Promise<{ readonly output: string; readonly durationMs: number }> => {
      const callT0 = performance.now();
      const res = await activeConnector.transact({
        channelName,
        contractName,
        invocationType:
          FabricContractInvocationType.FabricContractInvocationTypeCall,
        methodName,
        params: [...params],
        signingCredential: credentialFor(signerMemberId),
      });
      return {
        output: res.functionOutput,
        durationMs: performance.now() - callT0,
      };
    };

    const submit = async (
      methodName: string,
      params: readonly string[],
      signerMemberId?: string,
    ): Promise<{
      readonly output: string;
      readonly transactionId: string;
      readonly durationMs: number;
    }> => {
      const txT0 = performance.now();
      const res = await activeConnector.transact({
        channelName,
        contractName,
        invocationType:
          FabricContractInvocationType.FabricContractInvocationTypeSend,
        methodName,
        params: [...params],
        signingCredential: credentialFor(signerMemberId),
      });
      return {
        output: res.functionOutput,
        transactionId: res.transactionId,
        durationMs: performance.now() - txT0,
      };
    };

    // Resolve each identity's exact Fabric `ctx.clientIdentity.getID()` string via `WhoAmI`
    // (the first `WhoAmI` evaluation also warms the chaincode container on `peer0.org1`).
    const adminWhoAmI = await evaluate("WhoAmI", []);
    const members = new Map<string, EnrolledFabricMember>();
    for (const memberId of memberIds) {
      const who = await evaluate("WhoAmI", [], memberId);
      members.set(memberId, {
        memberId,
        keychainRef: memberId,
        credential: { keychainId, keychainRef: memberId },
        clientIdentityId: who.output,
      });
    }

    let stopping: Promise<void> | undefined;
    return {
      ledger,
      connector: activeConnector,
      keychain,
      channelName,
      contractName,
      adminCredential,
      adminClientIdentityId: adminWhoAmI.output,
      members,
      info: {
        containerName,
        containerId: container.id,
        networkName,
        image: FABRIC_AIO_IMAGE,
        imageId: imageInspect.Id,
        repoDigest: imageInspect.RepoDigests?.[0] ?? FABRIC_AIO_IMAGE,
        fabricVersion: FABRIC_25_LTS_AIO_FABRIC_VERSION,
        stateDatabase: STATE_DATABASE.LEVEL_DB,
        orgList: ["org1"],
        endorsementPolicy: DEFAULT_ORG1_ENDORSEMENT_POLICY,
        ordererBatch: {
          batchTimeout,
          maxMessageCount: DEFAULT_ORDERER_MAX_MESSAGE_COUNT,
          preferredMaxBytes: DEFAULT_ORDERER_PREFERRED_MAX_BYTES,
          absoluteMaxBytes: DEFAULT_ORDERER_ABSOLUTE_MAX_BYTES,
        },
        startMs,
        deployMs,
      },
      evaluate,
      submit,
      getChannelHeight: async () => {
        const chainInfo = await activeConnector.getChainInfo({
          channelName,
          gatewayOptions: {
            identity: "admin",
            wallet: { keychain: adminCredential },
          },
        });
        return chainInfo.height;
      },
      readResources: () => sampleContainerResources(containerName),
      stop: () => {
        stopping ??= cleanup();
        return stopping;
      },
    };
  } catch (error) {
    const diag = await runDockerCli(
      [
        "exec",
        containerName,
        "sh",
        "-c",
        "echo '=== ares-cc.log ==='; tail -n 60 /var/log/ares-cc.log 2>/dev/null || true; echo '=== peer0.log ==='; tail -n 40 /var/log/peer0.log 2>/dev/null || true",
      ],
      10_000,
    ).catch(() => "");
    await cleanup().catch(() => undefined);
    if (diag !== "" && error instanceof Error) {
      throw new Error(`${error.message}\n${diag}`);
    }
    throw error;
  }
}

/** Lists all Ares-managed Fabric containers and networks (`ares.managed=true`). */
export async function listManagedFabricContainers(): Promise<
  readonly string[]
> {
  const out = await runDockerCli(
    [
      "ps",
      "-a",
      "--filter",
      `label=${ARES_MANAGED_LABEL}`,
      "--filter",
      `label=${ARES_FABRIC_ROLE_LABEL}`,
      "--format",
      "{{.Names}}",
    ],
    15_000,
  );
  return out === "" ? [] : out.split(/\r?\n/).filter(Boolean);
}
