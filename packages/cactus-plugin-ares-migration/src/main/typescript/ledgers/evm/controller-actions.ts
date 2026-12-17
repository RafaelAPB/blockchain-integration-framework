import { keccak256Hashing } from "../../cryptography/hashing";
import type { PrepareTuple } from "../../migration/escrow-rules";
import {
  type IControllerActions,
  type IControllerCommit,
  MigratorInspectionRefusal,
} from "../../migration/target-ledger";
import {
  ESCROW_SIGNATURES,
  type EscrowPhaseOnChain,
  decodeAddressList,
  decodeCommitRecord,
  decodePhase,
  decodePreparedTuple,
  encodePreparers,
  encodeView,
} from "./escrow-calls";
import { bytesToHex, hexToBytes, normalizeAddress, toQuantity } from "./hex";
import {
  JsonRpcClient,
  JsonRpcError,
  bytesOf,
  quantityOf,
} from "./json-rpc-client";

const memberPreparedTopic = bytesToHex(
  keccak256Hashing.keccak256([
    Buffer.from(
      "MemberPrepared(address,bytes32,bytes32,bytes32,uint256,uint256)",
    ),
  ]),
);

const committedTopic = bytesToHex(
  keccak256Hashing.keccak256([
    Buffer.from("Committed(bytes32,bytes32,address[],uint256)"),
  ]),
);

function count(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER))
    throw new JsonRpcError("Escrow count exceeds the safe integer range");
  return Number(value);
}

function tupleOf(data: Uint8Array): PrepareTuple {
  const { cStar, dStar, leafCount, depth } = decodePreparedTuple(data);
  return {
    cStar: bytesToHex(cStar),
    dStar: bytesToHex(dStar),
    leafCount: count(leafCount),
    depth: count(depth),
  };
}

/** A MemberPrepared log identifies msg.sender even when a call was relayed
 * or was submitted outside this adapter. Reverts have no canonical logs. */
function preparesOf(logs: unknown, address: string, height: bigint) {
  if (!Array.isArray(logs)) throw new JsonRpcError("Missing prepare history");
  const tuples = new Map<string, PrepareTuple & { controllers: string[] }>();
  for (const value of logs as unknown[]) {
    const log = value as Record<string, unknown> | null;
    if (
      log?.removed !== false ||
      typeof log.address !== "string" ||
      normalizeAddress(log.address) !== address ||
      quantityOf(log.blockNumber, "prepare block") > height ||
      !Array.isArray(log.topics) ||
      log.topics.length !== 3 ||
      log.topics[0] !== memberPreparedTopic ||
      typeof log.topics[1] !== "string" ||
      !/^0x0{24}[0-9a-f]{40}$/i.test(log.topics[1])
    ) {
      throw new JsonRpcError("Malformed MemberPrepared log");
    }
    const data = bytesOf(log.data, "prepare tuple");
    if (data.length !== 4 * 32)
      throw new JsonRpcError("Malformed MemberPrepared data");
    const id = bytesToHex(keccak256Hashing.keccak256([data]));
    if (log.topics[2] !== id)
      throw new JsonRpcError("Invalid MemberPrepared tuple");
    const tuple = tuples.get(id) ?? { ...tupleOf(data), controllers: [] };
    const controller = normalizeAddress(`0x${log.topics[1].slice(-40)}`);
    if (tuple.controllers.includes(controller))
      throw new JsonRpcError("Duplicate MemberPrepared log");
    tuple.controllers.push(controller);
    tuples.set(id, tuple);
  }
  return tuples;
}

/** Both observations pin a fresh canonical head rather than the sender's last receipt. */
async function pinEscrow(rpc: JsonRpcClient, address: string) {
  const blockAt = (tag: string) =>
    rpc.call<{ hash?: string; number?: string } | null>(
      "eth_getBlockByNumber",
      [tag, false],
    );
  const head = await blockAt("latest");
  const height = quantityOf(head?.number, "controller observation block");
  if (typeof head?.hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(head.hash))
    throw new JsonRpcError("Missing controller observation block hash");
  const block = { blockHash: head.hash, requireCanonical: true };
  const tag = toQuantity(height);
  const code = bytesOf(
    await rpc.call("eth_getCode", [address, block]),
    "controller observation runtime",
  );
  if (!code.length) throw new MigratorInspectionRefusal("missing-migrator");
  const call = async (data: Uint8Array) =>
    bytesOf(
      await rpc.call("eth_call", [
        { to: address, data: bytesToHex(data) },
        block,
      ]),
      "controller observation view",
    );
  const view = (signature: string) => call(encodeView(signature));
  const phase = async () => decodePhase(await view(ESCROW_SIGNATURES.phase));
  const readCommit = async (
    phase: EscrowPhaseOnChain,
  ): Promise<IControllerCommit["commit"]> => {
    if (phase !== "COMMITTED") return null;
    const [recordBytes, commitLogs] = await Promise.all([
      view(ESCROW_SIGNATURES.commitRecord),
      rpc
        .call<unknown>("eth_getLogs", [
          {
            address,
            topics: [committedTopic],
            fromBlock: "0x0",
            toBlock: tag,
          },
        ])
        .catch(() => []),
    ]);
    const record = decodeCommitRecord(recordBytes);
    let commitHeight: number | undefined;
    if (Array.isArray(commitLogs) && commitLogs.length === 1) {
      const log = commitLogs[0] as Record<string, unknown> | null;
      if (log?.removed === false && log.blockNumber !== undefined) {
        commitHeight = count(quantityOf(log.blockNumber, "commit block"));
      }
    }
    return {
      cStar: bytesToHex(record.cStar),
      dStar: bytesToHex(record.dStar),
      approvers: record.approvers,
      transactionCount: count(record.transactionCount),
      ...(commitHeight === undefined ? {} : { commitHeight }),
    };
  };
  const confirmBlock = async () => {
    if ((await blockAt(tag))?.hash !== head.hash)
      throw new JsonRpcError("Controller observation block changed");
  };
  return { height, tag, call, view, phase, readCommit, confirmBlock };
}

export async function readEvmControllerCommit(
  rpc: JsonRpcClient,
  ledgerId: string,
  address: string,
): Promise<IControllerCommit> {
  const pin = await pinEscrow(rpc, address);
  const commit = await pin.readCommit(await pin.phase());
  await pin.confirmBlock();
  return { ledgerId, migratorAddress: address, commit };
}

/** The range query for losing tuples ends at the same head as the views. */
export async function readEvmControllerActions(
  rpc: JsonRpcClient,
  ledgerId: string,
  address: string,
): Promise<IControllerActions> {
  const pin = await pinEscrow(rpc, address);
  const [history, phase] = await Promise.all([
    rpc.call<unknown>("eth_getLogs", [
      {
        address,
        topics: [memberPreparedTopic],
        fromBlock: "0x0",
        toBlock: pin.tag,
      },
    ]),
    pin.phase(),
  ]);
  const tuples = preparesOf(history, address, pin.height);
  // Logs enumerate tuples (the contract's map cannot). Check each list
  // against the pinned instance's storage before attributing any prepare.
  for (const {
    cStar,
    dStar,
    leafCount,
    depth,
    controllers,
  } of tuples.values()) {
    const stored = decodeAddressList(
      await pin.call(
        encodePreparers(hexToBytes(cStar), hexToBytes(dStar), leafCount, depth),
      ),
    );
    if (
      stored.length !== controllers.length ||
      stored.some((key, i) => key !== controllers[i])
    )
      throw new JsonRpcError("Prepare history differs from stored controllers");
  }
  let approvals: IControllerActions["approvals"] = null;
  if (phase !== "OPEN") {
    const [prepared, approvers] = await Promise.all([
      pin.view(ESCROW_SIGNATURES.preparedTuple),
      pin.view(ESCROW_SIGNATURES.approvers),
    ]);
    const id = bytesToHex(keccak256Hashing.keccak256([prepared]));
    if (!tuples.has(id))
      throw new JsonRpcError("Missing prepare history for the prepared tuple");
    const { cStar, dStar } = tupleOf(prepared);
    approvals = { cStar, dStar, controllers: decodeAddressList(approvers) };
  }
  const commit = await pin.readCommit(phase);
  // eth_getLogs accepts a range by height, not by end hash. Discard the
  // observation if the range no longer ends in the block used for the views.
  await pin.confirmBlock();
  return {
    ledgerId,
    migratorAddress: address,
    prepares: [...tuples.values()],
    approvals,
    commit,
  };
}
