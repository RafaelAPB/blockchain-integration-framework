import {
  IPluginFactoryOptions,
  PluginFactory,
} from "@hyperledger-cacti/cactus-core-api";

import {
  IPluginAresMigrationOptions,
  PluginAresMigration,
} from "./plugin-ares-migration";

/**
 * Factory creating {@link PluginAresMigration} instances for the Cacti plugin
 * registry and API server.
 */
export class PluginFactoryAresMigration extends PluginFactory<
  PluginAresMigration,
  IPluginAresMigrationOptions,
  IPluginFactoryOptions
> {
  /** Creates a new {@link PluginAresMigration} configured with `pluginOptions`. */
  async create(
    pluginOptions: IPluginAresMigrationOptions,
  ): Promise<PluginAresMigration> {
    return new PluginAresMigration(pluginOptions);
  }
}
