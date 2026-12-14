/*
 * The example token in the simulated Besu ledger, against the rules of its
 * contract (AresMigrationToken.sol): the namespace is the set of the
 * holders, a write costs a constant number of writes, every refusal is the
 * contract's, the snapshot commits the state at the height of its
 * transaction, and the decommission closes the token for good.
 *
 * The suite runs against the simulation only; the node suite
 * (ares-evm-capable.test.ts) runs the same rules against the compiled
 * contract, and both read the same root off the tree of the protocol core.
 */

import {
  AresExtractionError,
  CapabilityAnchor,
  CapabilityReader,
  generateMemberKeyPair,
} from "../../../main/typescript/index";
import { SimulatedBesuLedger } from "../../../main/typescript/ledgers/besu/simulated-besu-ledger";
import type { BesuInvokeResponse } from "../../../main/typescript/ledgers/besu/besu-client";
import { SimulatedRevert } from "../../../main/typescript/ledgers/simulated/simulated-kv-core";
import { buildMerkleTree } from "../../../main/typescript/cryptography/merkle";
import { makeConfig } from "../utils/ares-test-harness";

/** Accounts of the simulation: no key exists for any of them. */
const ISSUER = `0x${"11".repeat(20)}`;
const ALICE = `0x${"aa".repeat(20)}`;
const BOB = `0x${"bb".repeat(20)}`;
const CAROL = `0x${"cc".repeat(20)}`;
const DAVE = `0x${"dd".repeat(20)}`;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;

/** The greatest uint256: an allowance of that size is never spent down. */
const ENDLESS_ALLOWANCE = (1n << 256n) - 1n;

const TOKEN = `0x${"12".repeat(20)}`;
const OTHER_TOKEN = `0x${"13".repeat(20)}`;
const KV = `0x${"14".repeat(20)}`;
const ESCROW = `0x${"15".repeat(20)}`;

/** The capability of the token, with the transfer that proves its closure. */
function capabilityOf(ledger: SimulatedBesuLedger) {
  return ledger.capability({
    contractAddress: TOKEN,
    operator: ISSUER,
    probe: {
      methodName: "transfer",
      params: [CAROL, "1"],
      refusal: "write-after-decommission",
    },
  });
}

function send(
  ledger: SimulatedBesuLedger,
  contractAddress: string,
  methodName: string,
  params: readonly string[] = [],
  signer?: string,
): Promise<BesuInvokeResponse> {
  return ledger.invokeContract({
    contractName: "contract",
    contractAddress,
    invocationType: "SEND",
    methodName,
    params,
    signer,
  });
}

/** The output of a CALL, as text. */
async function call(
  ledger: SimulatedBesuLedger,
  contractAddress: string,
  methodName: string,
  params: readonly string[] = [],
): Promise<string> {
  const response = await ledger.invokeContract({
    contractName: "contract",
    contractAddress,
    invocationType: "CALL",
    methodName,
    params,
  });
  const output = response.callOutput;
  if (output === undefined) {
    throw new Error(`CALL ${methodName} returned nothing`);
  }
  return output;
}

/** The output of a CALL, as JSON. */
async function callJson(
  ledger: SimulatedBesuLedger,
  contractAddress: string,
  methodName: string,
  params: readonly string[] = [],
): Promise<unknown> {
  return JSON.parse(await call(ledger, contractAddress, methodName, params));
}

/** Mints an amount to a holder, in the issuer's name, and checks the transaction went through. */
async function mint(
  ledger: SimulatedBesuLedger,
  to: string,
  amount: bigint,
  contractAddress = TOKEN,
): Promise<void> {
  const minted = await send(
    ledger,
    contractAddress,
    "mint",
    [to, amount.toString()],
    ISSUER,
  );
  expect(minted.success).toBe(true);
}

/** What a call that must be refused returns: the error itself. */
const refusalOf = (call: Promise<unknown>): Promise<unknown> =>
  call.catch((error: unknown) => error);

/** The reason of a refusal, once the call is known to be refused. */
async function reasonOf(call: Promise<unknown>): Promise<string> {
  const error = await refusalOf(call);
  expect(error).toBeInstanceOf(SimulatedRevert);
  return (error as SimulatedRevert).reason;
}

describe("the example token in the simulated Besu ledger", () => {
  test("its namespace is its holders: the address as text and the balance as decimal text, in the order of the sorted keys, under the root of the core", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    // Written out of order: the namespace reads in the order of the keys.
    await mint(ledger, BOB, 7n);
    await mint(ledger, ALICE, 1_000_000_000_000_000_000n);
    await mint(ledger, CAROL, 999n);
    const entries = [
      { key: ALICE, value: "1000000000000000000" },
      { key: BOB, value: "7" },
      { key: CAROL, value: "999" },
    ];
    const root = buildMerkleTree(entries).root;

    expect(await callJson(ledger, TOKEN, "getAll")).toEqual({
      entries: {
        [ALICE]: "1000000000000000000",
        [BOB]: "7",
        [CAROL]: "999",
      },
      root,
    });
    expect(await call(ledger, TOKEN, "root")).toBe(root);
    expect(await call(ledger, TOKEN, "holderCount")).toBe("3");
    // The holders, in the order they came to hold.
    expect(await callJson(ledger, TOKEN, "holders")).toEqual([
      BOB,
      ALICE,
      CAROL,
    ]);
    expect(await call(ledger, TOKEN, "balanceOf", [ALICE])).toBe(
      "1000000000000000000",
    );
    // An address is read whatever its case.
    expect(
      await call(ledger, TOKEN, "balanceOf", [`0x${"AA".repeat(20)}`]),
    ).toBe("1000000000000000000");
    expect(await call(ledger, TOKEN, "balanceOf", [ISSUER])).toBe("0");
    expect(await call(ledger, TOKEN, "totalSupply")).toBe(
      // 10^18 + 7 + 999.
      "1000000000000001006",
    );
    expect(await call(ledger, TOKEN, "name")).toBe("Ares Migration Token");
    expect(await call(ledger, TOKEN, "symbol")).toBe("AMT");
    expect(await call(ledger, TOKEN, "decimals")).toBe("18");
    // The token is one namespace of the ledger: its holders are entries.
    expect(ledger.simulatedCore.instanceRootAt("ares-token", 3)).toBe(root);
  });

  test("a transfer moves the balance in one transaction; a sender that is spent leaves the namespace, and the recipient joins at the end", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    await mint(ledger, BOB, 7n);
    await mint(ledger, ALICE, 5n);
    expect(await callJson(ledger, TOKEN, "holders")).toEqual([BOB, ALICE]);

    // Bob is spent: he leaves, and the last holder takes his place; Carol
    // joins after.
    const spent = await send(ledger, TOKEN, "transfer", [CAROL, "7"], BOB);
    expect(spent.success).toBe(true);
    expect(await callJson(ledger, TOKEN, "holders")).toEqual([ALICE, CAROL]);
    expect(await callJson(ledger, TOKEN, "getAll")).toEqual({
      entries: { [ALICE]: "5", [CAROL]: "7" },
      root: buildMerkleTree([
        { key: ALICE, value: "5" },
        { key: CAROL, value: "7" },
      ]).root,
    });
    expect(await call(ledger, TOKEN, "balanceOf", [BOB])).toBe("0");

    // A transfer in part leaves both holders where they are.
    await send(ledger, TOKEN, "transfer", [CAROL, "2"], ALICE);
    expect(await call(ledger, TOKEN, "balanceOf", [ALICE])).toBe("3");
    expect(await call(ledger, TOKEN, "balanceOf", [CAROL])).toBe("9");

    // A transfer to oneself changes nothing, and is a transaction.
    const before = ledger.simulatedCore.txCount;
    await send(ledger, TOKEN, "transfer", [CAROL, "9"], CAROL);
    expect(await call(ledger, TOKEN, "balanceOf", [CAROL])).toBe("9");
    expect(ledger.simulatedCore.txCount).toBe(before + 1);
    // The supply did not move.
    expect(await call(ledger, TOKEN, "totalSupply")).toBe("12");
  });

  test("a transfer of nothing adds its recipient with nothing, as the contract does, and a holder of nothing that transfers nothing leaves", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    await mint(ledger, ALICE, 5n);
    // A mint of nothing adds a holder of nothing.
    await mint(ledger, DAVE, 0n);
    expect(await call(ledger, TOKEN, "balanceOf", [DAVE])).toBe("0");
    expect(await callJson(ledger, TOKEN, "getAll")).toEqual({
      entries: { [ALICE]: "5", [DAVE]: "0" },
      root: buildMerkleTree([
        { key: ALICE, value: "5" },
        { key: DAVE, value: "0" },
      ]).root,
    });

    // A transfer of nothing to a new holder adds it, with nothing.
    await send(ledger, TOKEN, "transfer", [CAROL, "0"], ALICE);
    expect(await call(ledger, TOKEN, "balanceOf", [CAROL])).toBe("0");
    expect(await call(ledger, TOKEN, "holderCount")).toBe("3");

    // A holder of nothing that transfers nothing to another leaves: its
    // balance is zero after the transfer, and the recipient is written.
    await send(ledger, TOKEN, "transfer", [CAROL, "0"], DAVE);
    expect(await call(ledger, TOKEN, "holderCount")).toBe("2");
    expect(await call(ledger, TOKEN, "balanceOf", [DAVE])).toBe("0");
    expect(await call(ledger, TOKEN, "balanceOf", [CAROL])).toBe("0");
    expect(await callJson(ledger, TOKEN, "holders")).toEqual([ALICE, CAROL]);
  });

  test("the token refuses what the contract refuses, and a refusal writes nothing", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    await mint(ledger, ALICE, 5n);

    // Only the issuer mints.
    expect(await reasonOf(send(ledger, TOKEN, "mint", [BOB, "1"], ALICE))).toBe(
      "not-the-issuer",
    );
    expect(
      await reasonOf(send(ledger, TOKEN, "mint", [ZERO_ADDRESS, "1"], ISSUER)),
    ).toBe("zero-address");
    expect(
      await reasonOf(send(ledger, TOKEN, "transfer", [BOB, "6"], ALICE)),
    ).toBe("insufficient-balance");
    expect(
      await reasonOf(
        send(ledger, TOKEN, "transfer", [ZERO_ADDRESS, "1"], ALICE),
      ),
    ).toBe("zero-address");
    await send(ledger, TOKEN, "approve", [BOB, "10"], ALICE);
    const approved = ledger.simulatedCore.transactions();
    expect(
      await reasonOf(
        send(ledger, TOKEN, "transferFrom", [ALICE, CAROL, "11"], BOB),
      ),
    ).toBe("insufficient-allowance");
    // The allowance is as it was: the transfer was never computed to its end.
    expect(await call(ledger, TOKEN, "allowance", [ALICE, BOB])).toBe("10");

    // What does not decode does not reach the contract.
    await expect(
      send(ledger, TOKEN, "transfer", [BOB, "7.5"], ALICE),
    ).rejects.toThrow(/invalid-entry/);
    await expect(
      send(ledger, TOKEN, "transfer", ["bob", "1"], ALICE),
    ).rejects.toThrow(/invalid-entry/);
    await expect(
      send(ledger, TOKEN, "transfer", [BOB, "-1"], ALICE),
    ).rejects.toThrow(/invalid-entry/);

    // Nothing of the refused transactions was written.
    expect(ledger.simulatedCore.transactions()).toEqual(approved);
    expect(await callJson(ledger, TOKEN, "getAll")).toEqual({
      entries: { [ALICE]: "5" },
      root: buildMerkleTree([{ key: ALICE, value: "5" }]).root,
    });
  });

  test("an allowance is spent by transferFrom; one that never ends is not", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    await mint(ledger, ALICE, 100n);
    expect(await call(ledger, TOKEN, "allowance", [ALICE, BOB])).toBe("0");

    await send(ledger, TOKEN, "approve", [BOB, "10"], ALICE);
    expect(await call(ledger, TOKEN, "allowance", [ALICE, BOB])).toBe("10");
    const spent = await send(
      ledger,
      TOKEN,
      "transferFrom",
      [ALICE, CAROL, "4"],
      BOB,
    );
    expect(spent.success).toBe(true);
    expect(await call(ledger, TOKEN, "allowance", [ALICE, BOB])).toBe("6");
    expect(await call(ledger, TOKEN, "balanceOf", [ALICE])).toBe("96");
    expect(await call(ledger, TOKEN, "balanceOf", [CAROL])).toBe("4");

    // An allowance may exceed the balance: the transfer is what is checked then.
    await send(
      ledger,
      TOKEN,
      "approve",
      [CAROL, ENDLESS_ALLOWANCE.toString()],
      ALICE,
    );
    expect(await call(ledger, TOKEN, "allowance", [ALICE, CAROL])).toBe(
      ENDLESS_ALLOWANCE.toString(),
    );
    await send(ledger, TOKEN, "transferFrom", [ALICE, BOB, "96"], CAROL);
    expect(await call(ledger, TOKEN, "allowance", [ALICE, CAROL])).toBe(
      ENDLESS_ALLOWANCE.toString(),
    );
    // Alice is spent: she leaves the namespace.
    expect(await call(ledger, TOKEN, "holderCount")).toBe("2");
  });

  test("the snapshot commits the root and the number of the entries at the height of its transaction, and reads back at every later height", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    expect(await callJson(ledger, TOKEN, "snapshotState")).toEqual({
      root: `0x${"0".repeat(64)}`,
      entryCount: 0,
      height: 0,
    });

    await mint(ledger, ALICE, 5n);
    await mint(ledger, BOB, 7n);
    const root = buildMerkleTree([
      { key: ALICE, value: "5" },
      { key: BOB, value: "7" },
    ]).root;
    expect((await send(ledger, TOKEN, "snapshot", [], ISSUER)).success).toBe(
      true,
    );
    // Two mints, then the snapshot: the third transaction, at height 3.
    expect(await callJson(ledger, TOKEN, "snapshotState")).toEqual({
      root: `0x${root}`,
      entryCount: 2,
      height: 3,
    });
    // The block before the snapshot holds none.
    expect(ledger.simulatedCore.instanceSnapshotAt("ares-token", 2)).toBeNull();

    // The state moves on; the snapshot still reads as it was taken.
    await send(ledger, TOKEN, "transfer", [CAROL, "7"], BOB);
    expect(await callJson(ledger, TOKEN, "snapshotState")).toEqual({
      root: `0x${root}`,
      entryCount: 2,
      height: 3,
    });
    // Until a new one commits the state as it stands then: the fifth
    // transaction, at height 5.
    await send(ledger, TOKEN, "snapshot", [], CAROL);
    const afterTheTransfer = buildMerkleTree([
      { key: ALICE, value: "5" },
      { key: CAROL, value: "7" },
    ]).root;
    expect(await callJson(ledger, TOKEN, "snapshotState")).toEqual({
      root: `0x${afterTheTransfer}`,
      entryCount: 2,
      height: 5,
    });
  });

  test("the decommission closes the token for good: every write is refused with the reason of the closure, a second call changes nothing, and the reads answer", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    await mint(ledger, ALICE, 5n);
    await mint(ledger, ISSUER, 3n);
    expect(await call(ledger, TOKEN, "isDecommissioned")).toBe("false");
    expect(await call(ledger, TOKEN, "decommissionHeight")).toBe("0");

    expect((await send(ledger, TOKEN, "decommission", [], CAROL)).success).toBe(
      true,
    );
    expect(await call(ledger, TOKEN, "isDecommissioned")).toBe("true");
    expect(await call(ledger, TOKEN, "decommissionHeight")).toBe("3");
    const closedAt = ledger.simulatedCore.transactions();

    // Every write is refused with the reason of the closure.
    for (const refused of [
      send(ledger, TOKEN, "mint", [BOB, "1"], ISSUER),
      send(ledger, TOKEN, "transfer", [BOB, "1"], ISSUER),
      send(ledger, TOKEN, "approve", [BOB, "1"], ISSUER),
      send(ledger, TOKEN, "transferFrom", [ISSUER, BOB, "1"], ALICE),
      send(ledger, TOKEN, "snapshot", [], ISSUER),
    ]) {
      expect(await reasonOf(refused)).toBe("write-after-decommission");
    }
    // The issuer is asked before the state: another account is refused as such.
    expect(await reasonOf(send(ledger, TOKEN, "mint", [BOB, "1"], ALICE))).toBe(
      "not-the-issuer",
    );
    // The reads answer, with the state as it stood.
    expect(await call(ledger, TOKEN, "balanceOf", [ISSUER])).toBe("3");
    expect(await call(ledger, TOKEN, "holderCount")).toBe("2");

    // A second decommission is a transaction that changes nothing.
    expect((await send(ledger, TOKEN, "decommission", [], ALICE)).success).toBe(
      true,
    );
    expect(await call(ledger, TOKEN, "decommissionHeight")).toBe("3");
    expect(ledger.simulatedCore.transactions()).toHaveLength(
      closedAt.length + 1,
    );
  });

  test("freeze pauses writes on the token and the KV store while allowing snapshots, unfreeze resumes writes, and decommission permanently closes from frozen", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [{ address: KV, namespaceName: "ns" }],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    await mint(ledger, ISSUER, 5n);
    await send(ledger, KV, "put", ["k1", "value-1"]);
    const tokenCap = capabilityOf(ledger);
    const kvCap = ledger.capability({
      contractAddress: KV,
      operator: ISSUER,
      probe: {
        methodName: "put",
        params: ["post-decommission-probe", "must-be-refused"],
        refusal: "namespace-migrated",
      },
    });
    const anchor = new CapabilityAnchor({
      contracts: [
        { domain: "token", contract: tokenCap },
        { domain: "kv", contract: kvCap },
      ],
    });

    expect(await tokenCap.isFrozen()).toBe(false);
    expect(await kvCap.isFrozen()).toBe(false);

    // Anchor freezes both contracts and proves each freeze with a refused probe write.
    const frozenRecord = await anchor.freeze();
    expect(frozenRecord).toEqual({
      ledgerId: "sim-besu",
      complete: true,
      failure: null,
      namespaces: [
        {
          namespace: "token",
          frozen: true,
          freezeTxId: expect.stringMatching(/-freeze$/),
          furtherWriteRefused: true,
        },
        {
          namespace: "kv",
          frozen: true,
          freezeTxId: expect.stringMatching(/-freeze$/),
          furtherWriteRefused: true,
        },
      ],
    });
    expect(await call(ledger, KV, "status")).toBe("FROZEN");
    expect(await call(ledger, TOKEN, "isFrozen")).toBe("true");
    expect(Number(await call(ledger, TOKEN, "freezeHeight"))).toBeGreaterThan(
      0,
    );

    // Writes are refused while frozen; snapshots remain allowed.
    expect(
      await reasonOf(send(ledger, TOKEN, "mint", [BOB, "1"], ISSUER)),
    ).toBe("write-while-frozen");
    expect(
      await reasonOf(send(ledger, TOKEN, "transfer", [CAROL, "1"], ISSUER)),
    ).toBe("write-while-frozen");
    expect(await reasonOf(send(ledger, KV, "put", ["k2", "value-2"]))).toBe(
      "write-while-frozen",
    );
    expect((await tokenCap.snapshot()).transactionHash).toMatch(/-snapshot$/);
    expect((await kvCap.snapshot()).transactionHash).toMatch(/-snapshot$/);

    // Repeat freeze skips sending new freeze transactions.
    const repeatedFreeze = await anchor.freeze();
    expect(repeatedFreeze.complete).toBe(true);
    expect(repeatedFreeze.namespaces.map((n) => n.freezeTxId)).toEqual([
      null,
      null,
    ]);

    // Unfreezing resumes writes on both contracts.
    const unfrozen = await anchor.unfreeze();
    expect(unfrozen).toEqual([
      {
        namespace: "token",
        unfrozen: true,
        unfreezeTxId: expect.stringMatching(/-unfreeze$/),
      },
      {
        namespace: "kv",
        unfrozen: true,
        unfreezeTxId: expect.stringMatching(/-unfreeze$/),
      },
    ]);
    expect(await call(ledger, KV, "status")).toBe("OPEN");
    await send(ledger, TOKEN, "transfer", [CAROL, "1"], ISSUER);
    await send(ledger, KV, "put", ["k2", "value-2"]);
    expect(await call(ledger, TOKEN, "balanceOf", [CAROL])).toBe("1");
    expect(await call(ledger, KV, "get", ["k2"])).toBe("value-2");

    // Re-freeze and decommission: freeze is cleared and unfreeze is permanently refused.
    await anchor.freeze();
    const closed = await anchor.decommission();
    expect(closed.complete).toBe(true);
    expect(await tokenCap.isFrozen()).toBe(false);
    expect(await tokenCap.isDecommissioned()).toBe(true);
    expect(await reasonOf(tokenCap.unfreeze())).toBe(
      "write-after-decommission",
    );
  });

  test("the capability of the token proves the closure with a transfer that is refused, and with nothing else", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    await mint(ledger, ISSUER, 3n);
    const capability = capabilityOf(ledger);
    expect(capability.ledgerId).toBe("sim-besu");
    expect(capability.contractId).toBe(TOKEN);

    // While the token is open, the probe write goes through: it is a transfer.
    expect((await capability.probeWrite()).transactionHash).toMatch(/^tx-/);
    expect(await call(ledger, TOKEN, "balanceOf", [CAROL])).toBe("1");

    const anchor = new CapabilityAnchor({
      contract: capability,
      name: "ares-token",
    });
    expect(await anchor.committedStateRootsAt(1)).toEqual([]);
    const record = await anchor.decommission();
    expect(record).toEqual({
      ledgerId: "sim-besu",
      complete: true,
      failure: null,
      namespaces: [
        {
          namespace: "ares-token",
          frozen: true,
          freezeTxId: expect.stringMatching(/-decommission$/),
          furtherWriteRefused: true,
        },
      ],
    });
    expect(await call(ledger, TOKEN, "balanceOf", [CAROL])).toBe("1");

    // Only the reason of the closure proves it.
    expect(
      capability.isRefusal(new SimulatedRevert("insufficient-balance", "x")),
    ).toBe(false);
    expect(capability.isRefusal(new Error("write-after-decommission"))).toBe(
      false,
    );
    expect(
      capability.isRefusal(
        new SimulatedRevert("write-after-decommission", "x"),
      ),
    ).toBe(true);

    // Called again: the token is left alone, and the closure is proven again.
    const again = await anchor.decommission();
    expect(again.complete).toBe(true);
    expect(again.namespaces[0]?.freezeTxId).toBeNull();
  });

  test("the KV store answers the calls of the interface too; once it is closed, a put and a freeze are refused with its own error, and a snapshot with the error of the closure", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [{ address: KV, namespaceName: "ns" }],
      escrowAddress: ESCROW,
    });
    await send(ledger, KV, "put", ["k1", "value-1"]);
    expect((await send(ledger, KV, "snapshot")).success).toBe(true);
    const root = buildMerkleTree([{ key: "k1", value: "value-1" }]).root;
    // The put, then the snapshot: the second transaction, at height 2.
    expect(await callJson(ledger, KV, "snapshotState")).toEqual({
      root: `0x${root}`,
      entryCount: 1,
      height: 2,
    });

    expect((await send(ledger, KV, "decommission")).success).toBe(true);
    expect(await call(ledger, KV, "status")).toBe("MIGRATED");
    expect(await call(ledger, KV, "isDecommissioned")).toBe("true");
    expect(await call(ledger, KV, "isFrozen")).toBe("false");
    expect(await reasonOf(send(ledger, KV, "put", ["k2", "value-2"]))).toBe(
      "namespace-migrated",
    );
    expect(await reasonOf(send(ledger, KV, "freeze"))).toBe(
      "write-after-decommission",
    );
    expect(await reasonOf(send(ledger, KV, "unfreeze"))).toBe(
      "write-after-decommission",
    );
    expect(await reasonOf(send(ledger, KV, "snapshot"))).toBe(
      "write-after-decommission",
    );
    expect(await call(ledger, KV, "get", ["k1"])).toBe("value-1");

    // Through the capability, with the put that proves the closure.
    const capability = ledger.capability({
      contractAddress: KV,
      operator: ISSUER,
      probe: {
        methodName: "put",
        params: ["post-decommission-probe", "must-be-refused"],
        refusal: "namespace-migrated",
      },
    });
    const record = await new CapabilityAnchor({
      contract: capability,
    }).decommission();
    expect(record.complete).toBe(true);
    expect(record.namespaces[0]?.namespace).toBe(KV);
    expect(record.namespaces[0]?.furtherWriteRefused).toBe(true);
  });

  test("the capability reads the state and the snapshot of the contract at a height", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    const capability = capabilityOf(ledger);
    await mint(ledger, BOB, 7n);
    await mint(ledger, ALICE, 5n);
    await capability.snapshot();
    const height = Number(await capability.blockNumber());

    const state = await capability.state(height);
    expect(state.keys).toEqual([ALICE, BOB]);
    expect(state.values).toEqual(["5", "7"]);
    expect(state.root).toBe(
      buildMerkleTree([
        { key: ALICE, value: "5" },
        { key: BOB, value: "7" },
      ]).root,
    );
    expect(state.entries.get(BOB)).toBe("7");
    expect(await capability.snapshotState(height)).toEqual({
      taken: true,
      root: `0x${state.root}`,
      entryCount: 2,
      height,
    });
    // Before the snapshot, and at the genesis block.
    expect(await capability.snapshotState(height - 1)).toEqual({
      taken: false,
      root: null,
      entryCount: 0,
      height: 0,
    });
    expect((await capability.state(0)).entries.size).toBe(0);
    expect(await capability.isDecommissioned()).toBe(false);
  });

  test("a reader signs the view against the root of the snapshot, and refuses state that moved on after it", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    const capability = capabilityOf(ledger);
    await mint(ledger, ALICE, 5n);
    await mint(ledger, BOB, 7n);
    const { transactionHash } = await capability.snapshot();
    expect(transactionHash).toMatch(/-snapshot$/);
    const cutoff = Number(await capability.blockNumber());
    const reader = new CapabilityReader({
      readerId: "M1",
      keyPair: generateMemberKeyPair("M1"),
      contract: capability,
    });
    const cfg = {
      ...makeConfig({
        memberIds: ["M1"],
        quorumSize: 1,
        scope: [ALICE, BOB],
        cutoffHeight: cutoff,
        confirmationBufferDepth: 0,
      }),
      sourceLedgerId: reader.sourceLedgerId,
    };

    const view = await reader.extractView(cfg);
    expect(view.header).toMatchObject({
      readerId: "M1",
      height: cutoff,
      stateRoot: (await capability.state(cutoff)).root,
    });
    expect(view.entries.map((entry) => [entry.key, entry.value])).toEqual([
      [ALICE, "5"],
      [BOB, "7"],
    ]);

    // The state moves on: a view at the later height is refused.
    await send(ledger, TOKEN, "transfer", [CAROL, "7"], BOB);
    const moved = Number(await capability.blockNumber());
    await expect(
      reader.extractView({ ...cfg, cutoffHeight: moved }),
    ).rejects.toBeInstanceOf(AresExtractionError);
    await expect(
      reader.extractView({ ...cfg, cutoffHeight: moved }),
    ).rejects.toThrow("is not the state it holds");
    // The cut-off height still holds the snapshot.
    expect((await reader.extractView(cfg)).entries).toHaveLength(2);
  });

  test("a transaction of the token is signed by an account: a request without a signer is refused, and so is a signer that is not an address", async () => {
    const ledger = new SimulatedBesuLedger({
      ledgerId: "sim-besu",
      kvDeployments: [],
      tokenDeployments: [
        { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      ],
      escrowAddress: ESCROW,
    });
    await mint(ledger, ALICE, 5n);
    await expect(send(ledger, TOKEN, "transfer", [BOB, "1"])).rejects.toThrow(
      "names no signer",
    );
    await expect(
      send(ledger, TOKEN, "transfer", [BOB, "1"], "alice"),
    ).rejects.toThrow(/invalid-entry/);
    expect(ledger.simulatedCore.txCount).toBe(1);
  });

  test("two deployments share neither an address nor a namespace, and the escrow shares none either", () => {
    const tokens = [
      { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
      { address: OTHER_TOKEN, namespaceName: "ares-token", issuer: ISSUER },
    ];
    expect(
      () =>
        new SimulatedBesuLedger({
          ledgerId: "sim-besu",
          kvDeployments: [],
          tokenDeployments: tokens,
          escrowAddress: ESCROW,
        }),
    ).toThrow(/share a namespace/);
    expect(
      () =>
        new SimulatedBesuLedger({
          ledgerId: "sim-besu",
          kvDeployments: [{ address: KV, namespaceName: "ns" }],
          tokenDeployments: [
            { address: KV, namespaceName: "ares-token", issuer: ISSUER },
          ],
          escrowAddress: ESCROW,
        }),
    ).toThrow(/duplicate contract address/);
    expect(
      () =>
        new SimulatedBesuLedger({
          ledgerId: "sim-besu",
          kvDeployments: [{ address: KV, namespaceName: "ns" }],
          tokenDeployments: [
            { address: ESCROW, namespaceName: "ares-token", issuer: ISSUER },
          ],
          escrowAddress: ESCROW,
        }),
    ).toThrow(/share the address/);
    // A ledger whose deployments differ is well formed.
    expect(
      new SimulatedBesuLedger({
        ledgerId: "sim-besu",
        kvDeployments: [{ address: KV, namespaceName: "ns" }],
        tokenDeployments: [
          { address: TOKEN, namespaceName: "ares-token", issuer: ISSUER },
        ],
        escrowAddress: ESCROW,
      }).ledgerId,
    ).toBe("sim-besu");
  });
});
