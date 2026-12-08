/*
 * The target ledger of a migration on a real ledger: the port of the protocol
 * core (ITargetLedger) realized by the Solidity escrow, driven through the
 * JSON-RPC interface of a Hyperledger Besu node instead of the anvil of
 * ares-evm-target-ledger.test.ts. The node is the Besu all-in-one test
 * ledger of Hyperledger Cacti, in its dev network, started by the suite and
 * stopped by it. Nothing of the ledger is simulated: every transaction is
 * signed, mined by Besu into a block, and read back from its receipt.
 *
 * Three things are shown on that node. The discipline of the escrow: prepare by
 * the quorum, stage every entry, approve by the quorum, commit, and what the
 * node then holds. A whole run of the protocol (AresMigrationRun) from an
 * in-memory source to the escrow, the invariants checked at every transition
 * and the verifier's verdict clean. And one refusal: a stage before preparing,
 * with the name of the violation read back from the node.
 *
 * The suite prints what Besu measured - the gas of each entry point as its
 * receipts report it, and the time between two consecutive transactions -
 * on lines that start with [ares-besu]; the evaluation reads them.
 *
 * The signers hold the development accounts of the node: keys that are
 * public, the ones the genesis of the image allocates. Nothing is assumed
 * about them: the address of each is derived from its key here, and its
 * balance is the node's to answer. The members are the first funded ones;
 * the writer is an account the genesis does not fund, which the first
 * member pays before anything else, by a transaction.
 *
 * The suite needs Docker on the machine, the compiled escrow (`forge
 * build`) and the image of the ledger on the daemon. Without any of them it
 * is skipped, and prints why. The image is public, but the network a
 * machine goes through can deny its pull to the Docker command line (a
 * VPN); rather than a red tier wherever that happens, the suite waits for
 * the image to be on the daemon. The continuous integration of the
 * repository sets ARES_REQUIRE_BESU: the suite then runs whatever the daemon
 * holds, pulls the image, and fails when it cannot.
 */

import { execFileSync } from "child_process";
import { existsSync } from "fs";

import secp256k1 from "secp256k1";

import {
  AresMigrationRun,
  EntryPointCost,
  EvmReceipt,
  EvmSigner,
  InMemoryLedger,
  JsonRpcClient,
  JsonRpcEscrow,
  JsonRpcTargetLedger,
  MemberKeyPair,
  MemberRuntime,
  PublicKeyring,
  RevertReason,
  bytesToHex,
  checkInvariants,
  describeRevert,
  encodeStage,
  hexToBytes,
  judgeVerifies,
  normalizeAddress,
  quantityOf,
  revertDataOf,
  signerFromKey,
} from "../../../main/typescript/index";
import { StagedPlanTransaction } from "../../../main/typescript/plan-digest";
import {
  EscrowDisciplineError,
  ITargetLedger,
  readEscrowSnapshot,
} from "../../../main/typescript/target-ledger";
import {
  ESCROW_ARTIFACT_PATH,
  escrowCreationCode,
} from "../utils/local-evm-node";
import {
  BESU_ALL_IN_ONE_IMAGE,
  BesuAllInOneNode,
  balanceOf,
  chainIdOf,
  findDocker,
  pay,
  startBesuAllInOne,
} from "../utils/besu-all-in-one-node";
import { buildEscrowFixture, FixtureCase } from "../utils/escrow-fixture";
import { makeConfig, seedPublicState } from "../utils/ares-test-harness";

/** Every line the suite prints for the evaluation starts with this. */
const PREFIX = "[ares-besu]";

/** Set when a missing image of the ledger must fail the suite, never skip it. */
const REQUIRE_IMAGE = process.env.ARES_REQUIRE_BESU === "1";

/** Whether the Docker daemon holds the image of the ledger. */
function daemonHoldsImage(): boolean {
  try {
    execFileSync(
      "docker",
      ["image", "inspect", "--format", "{{.Id}}", BESU_ALL_IN_ONE_IMAGE],
      { timeout: 60_000, stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

/** What keeps the suite from running; empty when nothing does. */
function missingPrerequisites(): string[] {
  if (findDocker() === null) {
    return ["the Docker command line is not on the PATH"];
  }
  if (!existsSync(ESCROW_ARTIFACT_PATH)) {
    return [`the compiled escrow is not at ${ESCROW_ARTIFACT_PATH}`];
  }
  if (!REQUIRE_IMAGE && !daemonHoldsImage()) {
    return [
      `the daemon does not hold ${BESU_ALL_IN_ONE_IMAGE} and its pull was not attempted: the network can make ghcr.io deny a pull to the Docker command line`,
    ];
  }
  return [];
}

const missing = missingPrerequisites();
const describeWithNode = missing.length === 0 ? describe : describe.skip;
if (missing.length > 0) {
  console.log(`${PREFIX} skipped | ${missing.join("; ")}`);
}

/**
 * The development keys the genesis of the Besu all-in-one image allocates
 * (tools/docker/besu-all-in-one/genesis.json of Cacti). They are public
 * test keys, shipped with the image; the address of each follows from the
 * key, and the balance is whatever the node answers.
 */
const DEVELOPMENT_KEYS: readonly string[] = [
  "0x8f2a55949038a9610f50fb23b5883af3b4ecb3c3bb792cbcefbd1542c692be63",
  "0xc87509a1c067bbde78beb793e6fa76530b6382a4c0241e5e4a9ec0a0f44dc0d3",
  "0xae6ae8e5ccbfb04590405997ee2d52d2b330726137b875053c36d94e974d162f",
];

/** The key of the writer: an account no genesis allocates, so it is paid by a member. */
const WRITER_KEY = `0x${"04".padStart(64, "0")}`;

/** What the writer is paid, in wei: ten ether, more than the gas of a suite at the price of a dev node. */
const WRITER_FUNDS = 10n * 10n ** 18n;

/**
 * How a receipt is awaited: at least sixty seconds, in fine steps. Besu
 * mines a transaction into a block at its own pace, and on a first boot the
 * first transaction is late; the fine step keeps the timing of the suite
 * honest.
 */
const RECEIPT_ATTEMPTS = 1200;
const RECEIPT_PAUSE_MS = 50;

const ENTRY_POINTS: readonly EntryPointCost["entryPoint"][] = [
  "prepare",
  "stage",
  "approve",
  "commit",
];

/** One awaited transaction: when it was sent and when its receipt was final. */
interface SentTransaction {
  readonly entryPoint: EntryPointCost["entryPoint"];
  readonly startedAt: number;
  readonly settledAt: number;
}

function utf8(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}

/** min, mean and max, for a line of the suite. */
function stats(values: readonly number[]): string {
  if (values.length === 0) {
    return "n/a";
  }
  const total = values.reduce((sum, value) => sum + value, 0);
  return `min=${Math.min(...values)} mean=${Math.round(
    total / values.length,
  )} max=${Math.max(...values)}`;
}

/**
 * One line per entry point: the gas the receipts of Besu report, call by
 * call in the order of the calls; and the line of the deployment.
 */
function printGas(
  scenario: string,
  costs: readonly EntryPointCost[],
  deployment: EvmReceipt,
): void {
  const price = costs[0]?.receipt.gasPrice ?? deployment.gasPrice;
  for (const entryPoint of ENTRY_POINTS) {
    const gas = costs
      .filter((cost) => cost.entryPoint === entryPoint)
      .map((cost) => cost.receipt.gasUsed);
    if (gas.length === 0) {
      continue;
    }
    const total = gas.reduce((sum, used) => sum + used, 0n);
    console.log(
      `${PREFIX} gas | ${scenario} | ${entryPoint} | calls=${gas.length} | gasUsed=[${gas.join(",")}] | total=${total} | mean=${Math.round(Number(total) / gas.length)} | gasPrice=${price} wei`,
    );
  }
  console.log(
    `${PREFIX} gas | ${scenario} | deploy | calls=1 | gasUsed=${deployment.gasUsed} | gasPrice=${deployment.gasPrice} wei`,
  );
}

/**
 * One line on the pace of the node: the transactions of a scenario sent one
 * at a time, how long each took from its send to its final receipt, how
 * long lies between two consecutive ones, and the blocks the node put them
 * in, as the node timestamps them.
 */
async function printBlockTime(
  rpc: JsonRpcClient,
  scenario: string,
  sent: readonly SentTransaction[],
  costs: readonly EntryPointCost[],
): Promise<void> {
  const toReceipt = sent.map((tx) => tx.settledAt - tx.startedAt);
  const between = sent
    .slice(1)
    .map(
      (tx, index) => tx.settledAt - (sent[index] as SentTransaction).settledAt,
    );
  const stamps = new Map<number, number>();
  const blocks: number[] = [];
  for (const cost of costs) {
    const block = await rpc.call<{ number?: unknown; timestamp?: unknown }>(
      "eth_getBlockByHash",
      [cost.receipt.blockHash, false],
    );
    const number = Number(quantityOf(block.number, "the block number"));
    blocks.push(number);
    stamps.set(
      number,
      Number(quantityOf(block.timestamp, "the block's timestamp")),
    );
  }
  const distinct = [...new Set(blocks)].sort((a, b) => a - b);
  const seconds = distinct
    .slice(1)
    .map(
      (number, index) =>
        (stamps.get(number) as number) -
        (stamps.get(distinct[index] as number) as number),
    );
  console.log(
    `${PREFIX} block-time | ${scenario} | ${sent.length} transactions sent one at a time, each awaited for its receipt before the next | send-to-receipt ms: ${stats(toReceipt)} | between two consecutive transactions ms: ${stats(between)} | blocks=${blocks.join(",")} (${sent.length} transactions in ${distinct.length} blocks) | between two consecutive of those blocks, as the node timestamps them, s: ${stats(seconds)} [${seconds.join(",")}]`,
  );
}

/**
 * Replays a stage at the node with eth_call, as the ledger adapter replays a
 * reverted one, and reads the data it reverts with.
 */
async function replayedStage(
  rpc: JsonRpcClient,
  from: string,
  escrow: string,
  cStar: string,
  dStar: string,
  entry: StagedPlanTransaction,
): Promise<RevertReason> {
  const calldata = encodeStage(
    hexToBytes(cStar),
    hexToBytes(dStar),
    entry.index,
    entry.layer,
    utf8(entry.key),
    utf8(entry.value),
    entry.proof.map(hexToBytes),
  );
  try {
    await rpc.call("eth_call", [
      { from, to: escrow, data: bytesToHex(calldata) },
      "latest",
    ]);
  } catch (error) {
    const data = revertDataOf(error);
    if (data !== null) {
      return describeRevert(data);
    }
    throw error;
  }
  throw new Error("the node did not revert the replayed stage");
}

/** The final state a plan delivers: every key's value, the higher layer over the lower. */
function deliveredState(plan: FixtureCase): Map<string, string> {
  const layers = [...new Set(plan.transactions.map((tx) => tx.layer))].sort(
    (a, b) => a - b,
  );
  const state = new Map<string, string>();
  for (const layer of layers) {
    for (const tx of plan.transactions) {
      if (tx.layer === layer) {
        state.set(tx.key, tx.value);
      }
    }
  }
  return state;
}

describeWithNode(
  "Target ledger on a Besu node (the all-in-one test ledger, dev network)",
  () => {
    const fixture = buildEscrowFixture();
    /** The committee, as the core and the escrow know its members. */
    const members: readonly string[] = fixture.members;
    const quorum: number = fixture.quorum;
    /** The members whose prepares reach the quorum, and whose approvals let a commit through. */
    const quorumMembers: readonly string[] = members.slice(0, quorum);

    let node: BesuAllInOneNode | undefined;
    /** What beforeAll established. */
    let rpc: JsonRpcClient;
    let chainId: number;
    let signers: Readonly<Record<string, EvmSigner>>;
    let writer: EvmSigner;
    /** The receipt of each deployment of the suite, by scenario. */
    const deployments = new Map<string, EvmReceipt>();

    function nodeUrl(): string {
      if (node === undefined) {
        throw new Error("the node was not started");
      }
      return node.url;
    }

    beforeAll(async () => {
      const started = await startBesuAllInOne();
      node = started;
      rpc = new JsonRpcClient({ url: started.url });
      const client = await rpc.call<string>("web3_clientVersion");
      chainId = await chainIdOf(rpc);
      const gasPrice = quantityOf(
        await rpc.call("eth_gasPrice"),
        "the gas price",
      );

      // The accounts of the development keys: an account is its key, and the
      // node alone says whether it holds a balance.
      const accounts: {
        readonly signer: EvmSigner;
        readonly balance: bigint;
      }[] = [];
      for (const key of DEVELOPMENT_KEYS) {
        const signer = signerFromKey(hexToBytes(key));
        accounts.push({
          signer,
          balance: await balanceOf(rpc, signer.address),
        });
      }
      const funded = accounts.filter((account) => account.balance > 0n);
      if (funded.length < members.length) {
        throw new Error(
          `the node funds ${funded.length} of the ${accounts.length} development accounts, and the committee of ${members.length} needs one per member (key derived, address, balance in wei):\n` +
            accounts
              .map(
                (account) => `  ${account.signer.address}: ${account.balance}`,
              )
              .join("\n"),
        );
      }
      signers = Object.fromEntries(
        members.map((member, index) => [
          member,
          (funded[index] as { signer: EvmSigner }).signer,
        ]),
      );
      // The writer is paid by the first member, by the first transaction of
      // the suite: the node mines its first block before anything is measured.
      writer = signerFromKey(hexToBytes(WRITER_KEY));
      const payer = (funded[0] as { signer: EvmSigner }).signer;
      const payment = await pay({
        url: started.url,
        chainId,
        payer,
        payee: writer.address,
        value: WRITER_FUNDS,
      });
      console.log(
        `${PREFIX} node | ${client} | ${BESU_ALL_IN_ONE_IMAGE} | chainId=${chainId} | gasPrice=${gasPrice} wei | funded development accounts: ${funded.length} of ${accounts.length} (${funded
          .map((account) => account.signer.address)
          .join(
            ",",
          )}) | writer ${writer.address} paid ${WRITER_FUNDS} wei by ${payer.address}: transaction ${payment.transactionHash}, block ${payment.blockNumber}, ${payment.gasUsed} gas`,
      );
    }, 25 * 60_000);

    afterAll(async () => {
      await node?.stop();
    }, 180_000);

    /** Deploys a fresh escrow with the committee and the quorum of the fixture. */
    async function deployEscrow(
      scenario: string,
    ): Promise<JsonRpcTargetLedger> {
      const deployed = await JsonRpcTargetLedger.deploy(
        {
          ledgerId: "besu-dev",
          url: nodeUrl(),
          chainId,
          committee: members,
          quorum,
          signers,
          writer,
          receiptAttempts: RECEIPT_ATTEMPTS,
          receiptPauseMs: RECEIPT_PAUSE_MS,
        },
        escrowCreationCode(),
      );
      expect(deployed.receipt.status).toBe("success");
      deployments.set(scenario, deployed.receipt);
      return deployed.ledger;
    }

    /** Prepares the escrow with the plan, by the quorum of members, one prepare each. */
    async function prepareByQuorum(
      ledger: ITargetLedger,
      plan: FixtureCase,
    ): Promise<void> {
      for (const member of quorumMembers) {
        await ledger.prepare(
          member as string,
          plan.cStar,
          plan.dStar,
          plan.leafCount,
          plan.depth,
        );
      }
    }

    /** Awaits a call the port must refuse, and returns the refusal once it names the violation. */
    async function refused(
      call: Promise<unknown>,
      violation: EscrowDisciplineError["violation"],
    ): Promise<EscrowDisciplineError> {
      try {
        await call;
      } catch (error) {
        expect(error).toBeInstanceOf(EscrowDisciplineError);
        const refusal = error as EscrowDisciplineError;
        expect(refusal.violation).toBe(violation);
        return refusal;
      }
      throw new Error(`expected the port to refuse with ${violation}`);
    }

    test(
      "the discipline of the escrow on Besu: prepare by the quorum, stage every entry, approve by the quorum, commit",
      async () => {
        const plan = fixture.cases[2];
        if (plan === undefined) {
          throw new Error("fixture case missing");
        }
        const ledger = await deployEscrow("discipline");
        expect(ledger.ledgerId).toBe("besu-dev");
        expect(await readEscrowSnapshot(ledger)).toMatchObject({
          isPrepared: false,
          isCommitted: false,
          cStar: "",
          dStar: "",
          leafCount: 0,
          stagedCount: 0,
          fullyStaged: false,
          preparers: [],
          approvals: [],
          commitRecord: null,
          finalState: null,
          stagedEntries: [],
        });

        // One transaction at a time: each is awaited for its receipt before the
        // next is sent, so that the time from one transaction to the next is
        // the node's.
        const sent: SentTransaction[] = [];
        const transact = async <T>(
          entryPoint: EntryPointCost["entryPoint"],
          call: () => Promise<T>,
        ): Promise<T> => {
          const startedAt = Date.now();
          const result = await call();
          sent.push({ entryPoint, startedAt, settledAt: Date.now() });
          return result;
        };

        for (const [index, member] of quorumMembers.entries()) {
          await transact("prepare", () =>
            ledger.prepare(
              member as string,
              plan.cStar,
              plan.dStar,
              plan.leafCount,
              plan.depth,
            ),
          );
          // One prepare is one short of the quorum; the quorum prepares.
          expect(await ledger.isPrepared()).toBe(
            index === quorumMembers.length - 1,
          );
        }
        expect(await readEscrowSnapshot(ledger)).toMatchObject({
          isPrepared: true,
          isCommitted: false,
          cStar: plan.cStar,
          dStar: plan.dStar,
          leafCount: plan.leafCount,
          depth: plan.depth,
        });

        // Every entry, in the reverse order of the leaves: the escrow keeps them
        // by leaf index, whatever the order they come in.
        const entries = [...plan.transactions].reverse();
        for (const [index, entry] of entries.entries()) {
          const staged = await transact("stage", async () => {
            await ledger.stage(
              plan.cStar,
              plan.dStar,
              entry as StagedPlanTransaction,
            );
            // A stage is sent and not awaited by the port; a view awaits its receipt.
            return ledger.stagedCount();
          });
          expect(staged).toBe(index + 1);
        }
        const staged = await readEscrowSnapshot(ledger);
        expect(staged.stagedCount).toBe(plan.leafCount);
        expect(staged.fullyStaged).toBe(true);
        expect(staged.stagedEntries).toEqual(
          plan.transactions.map((tx) => ({
            layer: tx.layer,
            key: tx.key,
            value: tx.value,
          })),
        );

        for (const member of quorumMembers) {
          await transact("approve", () =>
            ledger.approve(member as string, plan.cStar, plan.dStar),
          );
        }
        expect(await ledger.approvals()).toEqual([...quorumMembers]);
        await transact("commit", () => ledger.commit());

        // What the node holds: the final state and the commit record.
        const committed = await readEscrowSnapshot(ledger);
        expect(committed.isPrepared).toBe(false);
        expect(committed.isCommitted).toBe(true);
        expect(committed.activationCount).toBe(1);
        expect(committed.commitRecord).toEqual({
          cStar: plan.cStar,
          dStar: plan.dStar,
          approvers: [...quorumMembers],
          transactionCount: plan.leafCount,
        });
        expect(committed.finalState).toEqual(deliveredState(plan));
        // Read once more with a reader of its own, which holds nothing of the
        // run: what the node answers at its latest block.
        const reader = new JsonRpcEscrow({ url: nodeUrl(), chainId });
        const escrow = ledger.escrowAddress();
        const record = await reader.commitRecord(escrow);
        expect(record.cStar).toEqual(hexToBytes(plan.cStar));
        expect(record.dStar).toEqual(hexToBytes(plan.dStar));
        expect(record.approvers.map(normalizeAddress)).toEqual(
          quorumMembers.map((member) => signers[member].address),
        );
        expect(record.transactionCount).toBe(BigInt(plan.leafCount));
        expect(await reader.finalCount(escrow)).toBe(BigInt(plan.leafCount));
        for (const tx of plan.transactions) {
          expect(
            Buffer.from(await reader.finalGet(escrow, utf8(tx.key))).toString(
              "utf8",
            ),
          ).toBe(tx.value);
        }

        // Every call left a receipt with its cost: two prepares, one stage per
        // entry, two approvals, one commit; each as successful as the node
        // reports it.
        const costs = ledger.entryPointCosts();
        expect(costs.map((cost) => cost.entryPoint)).toEqual([
          "prepare",
          "prepare",
          ...Array(plan.leafCount).fill("stage"),
          "approve",
          "approve",
          "commit",
        ]);
        expect(sent.map((tx) => tx.entryPoint)).toEqual(
          costs.map((cost) => cost.entryPoint),
        );
        for (const cost of costs) {
          expect(cost.receipt.status).toBe("success");
          expect(cost.receipt.gasUsed).toBeGreaterThan(0n);
          expect(cost.receipt.fee).toBe(
            cost.receipt.gasUsed * cost.receipt.gasPrice,
          );
        }
        printGas(
          "discipline",
          costs,
          deployments.get("discipline") as EvmReceipt,
        );
        await printBlockTime(rpc, "discipline", sent, costs);
      },
      10 * 60_000,
    );

    test(
      "a whole run of the protocol over the port on Besu: agreement, views, endorsements, the escrow on the node, the verifier",
      async () => {
        // The source: two keys, read by every member.
        const source = new InMemoryLedger({ ledgerId: "mock-source" });
        const sourceState = { k1: "value-1", k2: "value-2" };
        const height = seedPublicState(source, sourceState);
        const keyPairs: Record<string, MemberKeyPair> = {};
        for (const memberId of members) {
          const privateKey = Buffer.from(signers[memberId].privateKey);
          keyPairs[memberId] = {
            memberId,
            privateKey,
            publicKey: new Uint8Array(
              secp256k1.publicKeyCreate(privateKey, false),
            ),
          };
        }
        const runMembers: MemberRuntime[] = members.map((memberId) => {
          const keyPair = keyPairs[memberId] as MemberKeyPair;
          return {
            memberId,
            keyPair,
            reader: source.createReader({
              readerId: memberId,
              keyPair,
              visibility: { kind: "public" },
            }),
          };
        });
        const pubKeyring: PublicKeyring = Object.fromEntries(
          Object.entries(keyPairs).map(([memberId, keyPair]) => [
            memberId,
            keyPair.publicKey,
          ]),
        );

        const deployed = await deployEscrow("migration");
        let checkedTransitions = 0;
        const startedAt = Date.now();
        const outcome = await new AresMigrationRun({
          config: makeConfig({
            memberIds: [...members],
            quorumSize: quorum,
            adversaryModel: "crash",
            maxFaults: 1,
          }),
          members: runMembers,
          pubKeyring,
          sourceAnchor: source,
          targetLedger: deployed,
          invariantObserver: (state) => {
            checkInvariants(state);
            checkedTransitions += 1;
          },
        }).execute();
        if (outcome.status !== "committed") {
          throw new Error(`expected a committed run, got ${outcome.reason}`);
        }
        // The invariants were checked, at every transition of the run.
        expect(checkedTransitions).toBeGreaterThan(0);
        // The verifier's verdict over the evidence of the run is clean.
        expect(judgeVerifies(outcome.evidence, pubKeyring)).toBe(true);

        // Besu holds the source state, delivered by the escrow: read through the
        // port, and key by key with a reader of its own. The source state is
        // the block the suite seeded, as the source answers it at its height.
        const finalState = await deployed.finalState();
        expect(Object.fromEntries(finalState?.entries() ?? [])).toEqual(
          source.publicStateAt(height),
        );
        expect(finalState?.size).toBe(Object.keys(sourceState).length);
        const reader = new JsonRpcEscrow({ url: nodeUrl(), chainId });
        for (const [key, value] of Object.entries(sourceState)) {
          expect(
            Buffer.from(
              await reader.finalGet(deployed.escrowAddress(), utf8(key)),
            ).toString("utf8"),
          ).toBe(value);
        }
        expect(await deployed.activationCount()).toBe(1);
        // Changed on 2026-12-05: before, every member prepared and approved,
        // after the quorum was in, and the escrow held the three approvals;
        // now a round of the escrow ends once its quorum is in, and it holds
        // the approvals of the quorum alone, the first members of the
        // committee in its order.
        expect(await deployed.approvals()).toEqual([...quorumMembers]);
        expect(await readEscrowSnapshot(deployed)).toMatchObject({
          isCommitted: true,
          activationCount: 1,
          commitRecord: {
            approvers: [...quorumMembers],
            transactionCount: Object.keys(sourceState).length,
          },
        });

        // Every step of the migration is a transaction with a receipt: the
        // quorum prepares, the writer stages each entry, the quorum approves,
        // the writer commits; the commit is the last.
        const entryPoints = deployed
          .entryPointCosts()
          .map((cost) => cost.entryPoint);
        const countOf = (name: EntryPointCost["entryPoint"]): number =>
          entryPoints.filter((entryPoint) => entryPoint === name).length;
        expect(countOf("prepare")).toBe(quorum);
        expect(countOf("stage")).toBe(Object.keys(sourceState).length);
        expect(countOf("approve")).toBe(quorum);
        expect(countOf("commit")).toBe(1);
        expect(entryPoints).toHaveLength(
          quorum * 2 + Object.keys(sourceState).length + 1,
        );
        expect(entryPoints.indexOf("commit")).toBe(entryPoints.length - 1);
        for (const cost of deployed.entryPointCosts()) {
          expect(cost.receipt.status).toBe("success");
          expect(cost.receipt.fee).toBe(
            cost.receipt.gasUsed * cost.receipt.gasPrice,
          );
        }
        printGas(
          "migration",
          deployed.entryPointCosts(),
          deployments.get("migration") as EvmReceipt,
        );
        console.log(
          `${PREFIX} run | migration | ${entryPoints.length} transactions in ${Date.now() - startedAt} ms, ${checkedTransitions} transitions invariant-checked | verifier verdict clean`,
        );
      },
      10 * 60_000,
    );

    test(
      "a stage before preparing is refused on Besu, with the name of the violation read back from the node",
      async () => {
        const plan = fixture.cases[0];
        if (plan === undefined) {
          throw new Error("fixture case missing");
        }
        const ledger = await deployEscrow("refusal");
        const entry = plan.transactions[0] as StagedPlanTransaction;
        // The stage is sent and not awaited by the port; the port refuses at
        // the next awaited operation.
        await ledger.stage(plan.cStar, plan.dStar, entry);
        const refusal = await refused(
          ledger.stagedCount(),
          "staging-before-prepared",
        );

        // The refusal is the node's: the receipt of the transaction says that
        // it reverted, and the call, replayed at the node, reverts with the
        // violation.
        const hash = /0x[0-9a-f]{64}/.exec(refusal.message)?.[0];
        expect(hash).toBeDefined();
        const receipt = await rpc.call<{ status?: unknown; gasUsed?: unknown }>(
          "eth_getTransactionReceipt",
          [hash],
        );
        expect(receipt?.status).toBe("0x0");
        const wasted = quantityOf(
          receipt?.gasUsed,
          "the gas the refused stage used",
        );
        const replay = await replayedStage(
          rpc,
          writer.address,
          ledger.escrowAddress(),
          plan.cStar,
          plan.dStar,
          entry,
        );
        expect(replay).toEqual({
          kind: "violation",
          violation: "staging-before-prepared",
          reason: "staging-before-prepared",
        });

        // The refused stage staged nothing, and is a cost all the same, the
        // only one so far: its gas is spent, and the ledger keeps the receipt
        // of every transaction it sent, a reverted one included.
        expect(await ledger.stagedCount()).toBe(0);
        const costs = ledger.entryPointCosts();
        expect(costs).toHaveLength(1);
        expect(costs[0]).toMatchObject({
          entryPoint: "stage",
          receipt: { status: "reverted", transactionHash: hash },
        });
        expect(Number(costs[0]?.receipt.gasUsed)).toBe(Number(wasted));
        // Prepared by the quorum, the same entry stages.
        await prepareByQuorum(ledger, plan);
        await ledger.stage(plan.cStar, plan.dStar, entry);
        expect(await ledger.stagedCount()).toBe(1);
        console.log(
          `${PREFIX} refusal | a stage before preparing | violation=${refusal.violation} | transaction=${String(hash)} status=0x0 gasUsed=${wasted} | replayed at the node with eth_call: ${replay.reason}`,
        );
      },
      10 * 60_000,
    );
  },
);
