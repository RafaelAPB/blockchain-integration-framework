import { PluginRegistry } from "@hyperledger-cacti/cactus-core";
import type {
  ICactusPluginWithShutdown,
  IPluginWebService,
} from "@hyperledger-cacti/cactus-core-api";

import { ApiServer, ConfigService } from "../../../main/typescript/public-api";

test("API server shutdown awaits in-process plugins as well as web plugins", async () => {
  let release = (): void => undefined;
  const drain = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker: ICactusPluginWithShutdown = {
    getInstanceId: () => "worker",
    getPackageName: () => "worker-plugin",
    onPluginInit: async () => undefined,
    shutdown: jest.fn(() => drain),
  };
  const webPlugin: IPluginWebService = {
    ...worker,
    getInstanceId: () => "web",
    getOrCreateWebServices: async () => [],
    registerWebServices: async () => [],
    getOpenApiSpec: () => undefined,
    shutdown: jest.fn(async () => undefined),
  };
  const configService = new ConfigService();
  const config = await configService.newExampleConfig();
  const server = new ApiServer({
    config: { ...config, enableShutdownHook: false },
    pluginRegistry: new PluginRegistry({ plugins: [worker, webPlugin] }),
  });

  let stopped = false;
  const shutdown = server.shutdown().then(() => {
    stopped = true;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(worker.shutdown).toHaveBeenCalledTimes(1);
    expect(webPlugin.shutdown).toHaveBeenCalledTimes(1);
    expect(stopped).toBe(false);
  } finally {
    release();
    await shutdown;
  }
});
