import {
  Checks,
  Logger,
  LoggerProvider,
  LogLevelDesc,
} from "@hyperledger-cacti/cactus-common";
import type {
  ICactusPluginOptions,
  ICactusPluginWithShutdown,
} from "@hyperledger-cacti/cactus-core-api";

import {
  AresMigrationRun,
  AresRunOptions,
  AresRunOutcome,
} from "./protocol/run";

export interface IPluginAresMigrationOptions extends ICactusPluginOptions {
  readonly logLevel?: LogLevelDesc;
}

/**
 * The Cacti plugin of Ares: it runs migrations of the protocol core inside
 * the process that holds it. The ledgers of a migration are given with each
 * run, as adapters of the three ports of the core, so the plugin serves no
 * HTTP endpoint: an adapter is an object, not a request body.
 */
export class PluginAresMigration implements ICactusPluginWithShutdown {
  public static readonly CLASS_NAME = "PluginAresMigration";

  private readonly log: Logger;
  private readonly instanceId: string;
  private readonly runsInFlight = new Set<Promise<AresRunOutcome>>();
  private isShutDown = false;

  public get className(): string {
    return PluginAresMigration.CLASS_NAME;
  }

  constructor(public readonly options: IPluginAresMigrationOptions) {
    const fnTag = `${this.className}#constructor()`;
    Checks.truthy(options, `${fnTag} arg options`);
    Checks.truthy(options.instanceId, `${fnTag} options.instanceId`);
    this.instanceId = options.instanceId;
    this.log = LoggerProvider.getOrCreate({
      level: options.logLevel ?? "INFO",
      label: this.className,
    });
  }

  public getInstanceId(): string {
    return this.instanceId;
  }

  public getPackageName(): string {
    return "@hyperledger-cacti/cactus-plugin-ares-migration";
  }

  public async onPluginInit(): Promise<unknown> {
    return;
  }

  /**
   * Runs one migration to its outcome: a commit, or an abort that carries
   * its evidence. A configuration the core refuses rejects the call.
   */
  public async runMigration(options: AresRunOptions): Promise<AresRunOutcome> {
    const fnTag = `${this.className}#runMigration()`;
    if (this.isShutDown) {
      throw new Error(`${fnTag} the plugin is shut down`);
    }
    // Track the run before an adapter or observer can call shutdown.
    const inFlight = Promise.resolve().then(async () => {
      const run = new AresMigrationRun(options);
      const { migrationId } = options.config;
      this.log.info(`${fnTag} migration ${migrationId} started`);
      const outcome = await run.execute();
      if (outcome.status === "committed") {
        this.log.info(
          `${fnTag} migration ${migrationId} committed c*=${outcome.cStarDigest}`,
        );
      } else {
        this.log.warn(
          `${fnTag} migration ${migrationId} aborted in ${outcome.phase}: ${outcome.reason}`,
        );
      }
      return outcome;
    });
    this.runsInFlight.add(inFlight);
    try {
      return await inFlight;
    } finally {
      this.runsInFlight.delete(inFlight);
    }
  }

  /**
   * Starts no migration from here on and waits for those in flight: a run
   * cut between its staging and its commit would leave its escrow open.
   */
  public async shutdown(): Promise<void> {
    this.isShutDown = true;
    await Promise.allSettled(this.runsInFlight);
  }
}
