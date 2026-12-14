/*
 * The Cacti plugin of the package: made by the factory the API server
 * calls, it runs a migration of the core to its commit, and its shutdown
 * waits for the migration in flight and lets none start after it.
 */

import { PluginImportType } from "@hyperledger-cacti/cactus-core-api";

import {
  AresRunOptions,
  ILedgerReader,
  PluginAresMigration,
  createPluginFactory,
  judgeVerifiesBundle,
} from "../../../main/typescript/index";

import {
  makeCommittee,
  makeConfig,
  seedPublicState,
} from "../utils/ares-test-harness";

const MEMBER_IDS = ["M1", "M2"];

/** A migration of two keys by a committee of two, over the in-memory ledgers. */
function migrationOfTwoKeys(): AresRunOptions {
  const fixture = makeCommittee({ memberIds: MEMBER_IDS, quorumSize: 2 });
  seedPublicState(fixture.ledger, { k1: "value-1", k2: "value-2" });
  return {
    config: makeConfig({
      memberIds: MEMBER_IDS,
      quorumSize: 2,
    }),
    members: fixture.members,
    pubKeyring: fixture.pubKeyring,
    sourceAnchor: fixture.ledger,
    targetLedger: fixture.target,
  };
}

async function pluginOfTheFactory(): Promise<PluginAresMigration> {
  const factory = await createPluginFactory({
    pluginImportType:
      PluginImportType.OrgHyperledgerCactusPluginImportTypeLocal,
  });
  return factory.create({ instanceId: "ares-plugin-test", logLevel: "WARN" });
}

describe("The Cacti plugin of Ares", () => {
  test("a plugin made by the factory runs a migration to its commit, with evidence a verifier accepts", async () => {
    const plugin = await pluginOfTheFactory();
    const migration = migrationOfTwoKeys();

    const outcome = await plugin.runMigration(migration);

    expect(outcome.status).toBe("committed");
    expect(judgeVerifiesBundle(outcome.evidence, migration.pubKeyring)).toBe(
      true,
    );
  });

  test("shutdown from a migration observer waits for that migration and rejects new runs", async () => {
    const plugin = await pluginOfTheFactory();
    const migration = migrationOfTwoKeys();
    // The first member reads the source only once the test lets it.
    let letTheReaderAnswer = (): void => undefined;
    const readerMayAnswer = new Promise<void>((resolve) => {
      letTheReaderAnswer = resolve;
    });
    const [first, ...others] = migration.members;
    const heldReader: ILedgerReader = {
      readerId: first.reader.readerId,
      sourceLedgerId: first.reader.sourceLedgerId,
      extractView: async (cfg) => {
        await readerMayAnswer;
        return first.reader.extractView(cfg);
      },
    };
    let isShutDown = false;
    let shuttingDown: Promise<void> | undefined;
    const inFlight = plugin.runMigration({
      ...migration,
      members: [{ ...first, reader: heldReader }, ...others],
      observer: () => {
        shuttingDown ??= plugin.shutdown().then(() => {
          isShutDown = true;
        });
      },
    });

    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(shuttingDown).toBeDefined();
      expect(isShutDown).toBe(false);
      await expect(plugin.runMigration(migrationOfTwoKeys())).rejects.toThrow(
        "the plugin is shut down",
      );
    } finally {
      letTheReaderAnswer();
      await inFlight;
      await shuttingDown;
    }

    await expect(inFlight).resolves.toMatchObject({ status: "committed" });
    expect(isShutDown).toBe(true);
  });
});
