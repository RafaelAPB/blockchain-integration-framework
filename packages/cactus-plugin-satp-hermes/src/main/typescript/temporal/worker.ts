import { readFileSync } from "node:fs";
import { Worker, NativeConnection } from "@temporalio/worker";
import type { SATPLogger as Logger } from "../core/satp-logger";
import {
  makeCrashRecoveryActivities,
  type ICrashRecoveryActivityDeps,
} from "./activities/crash-recovery-activities";
import { OtelActivityInboundInterceptor } from "./interceptors/otel-activity-interceptor";
import { DEFAULT_TEMPORAL_NAMESPACE } from "./workflow-ids";

export interface ISatpWorkerDeps extends ICrashRecoveryActivityDeps {
  log: Logger;
  /**
   * Plain-text connection to Temporal even when the TLS environment
   * variables are set. Local testing only.
   */
  insecure?: boolean;
}

/** Worker connection settings; each field falls back to its env variable. */
export interface ISatpTemporalWorkerConfig {
  /** Frontend gRPC address. Default: TEMPORAL_ADDRESS ?? "localhost:7233". */
  address?: string;
  /** Temporal namespace. Default: TEMPORAL_NAMESPACE ?? "satp". */
  namespace?: string;
  /** Task queue. Default: TEMPORAL_TASK_QUEUE ?? "satp-crash-recovery". */
  taskQueue?: string;
  /**
   * Bring-your-own native connection (an embedded test server's). It is not
   * closed on shutdown; the caller keeps ownership.
   */
  connection?: NativeConnection;
}

export interface ISatpTemporalWorkerHandle {
  worker: Worker;
  nativeConnection: NativeConnection;
  /** Starts the run loop once; later calls return the same promise. */
  run: () => Promise<void>;
  /** Stops the worker, waits for the run loop, closes an owned connection. */
  shutdown: () => Promise<void>;
}

/**
 * Creates the Temporal worker that executes this gateway's recovery and
 * rollback workflows and their activities.
 *
 * Connection settings: explicit `config`, then environment, then default.
 * TLS is used when TEMPORAL_TLS_CERT_PATH and TEMPORAL_TLS_KEY_PATH are set
 * (optionally TEMPORAL_TLS_CA_CERT_PATH) and `deps.insecure` is not.
 */
export async function createSatpTemporalWorker(
  deps: ISatpWorkerDeps,
  config: ISatpTemporalWorkerConfig = {},
): Promise<ISatpTemporalWorkerHandle> {
  const address =
    config.address ?? process.env["TEMPORAL_ADDRESS"] ?? "localhost:7233";
  const namespace =
    config.namespace ??
    process.env["TEMPORAL_NAMESPACE"] ??
    DEFAULT_TEMPORAL_NAMESPACE;
  const taskQueue =
    config.taskQueue ??
    process.env["TEMPORAL_TASK_QUEUE"] ??
    "satp-crash-recovery";

  const tlsCertPath = process.env["TEMPORAL_TLS_CERT_PATH"];
  const tlsKeyPath = process.env["TEMPORAL_TLS_KEY_PATH"];
  const tlsCaCertPath = process.env["TEMPORAL_TLS_CA_CERT_PATH"];
  const tls =
    !deps.insecure && tlsCertPath && tlsKeyPath
      ? {
          clientCertPair: {
            crt: new Uint8Array(readFileSync(tlsCertPath)),
            key: new Uint8Array(readFileSync(tlsKeyPath)),
          },
          ...(tlsCaCertPath
            ? {
                serverRootCACertificate: new Uint8Array(
                  readFileSync(tlsCaCertPath),
                ),
              }
            : {}),
        }
      : undefined;

  const nativeConnection =
    config.connection ?? (await NativeConnection.connect({ address, tls }));

  const worker = await Worker.create({
    connection: nativeConnection,
    namespace,
    taskQueue,
    // The bundle root re-exports every workflow the worker may run.
    workflowsPath: require.resolve("./workflows/satp-transfer-workflow"),
    activities: makeCrashRecoveryActivities(deps),
    interceptors: {
      activityInbound: [() => new OtelActivityInboundInterceptor()],
    },
  });

  let runPromise: Promise<void> | undefined;

  return {
    worker,
    nativeConnection,
    run: () => {
      runPromise ??= worker.run();
      return runPromise;
    },
    shutdown: async () => {
      try {
        worker.shutdown();
      } finally {
        if (runPromise) {
          await runPromise.catch((err: unknown) => {
            deps.log.error(`Temporal worker run loop ended with error: ${err}`);
          });
        }
        if (!config.connection) {
          await nativeConnection.close().catch((err: unknown) => {
            deps.log.error(`failed to close the Temporal connection: ${err}`);
          });
        }
      }
    },
  };
}
