import type { LogLevelDesc } from "@hyperledger-cacti/cactus-common";
import { TemporalTestServer } from "@hyperledger-cacti/cactus-test-tooling";
import type { Connection, WorkflowClient } from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import type { NativeConnection } from "@temporalio/worker";
import { DEFAULT_TEMPORAL_NAMESPACE } from "../../main/typescript/temporal/workflow-ids";

export interface ITemporalForTests {
  readonly nativeConnection: NativeConnection;
  readonly workflowClient: WorkflowClient;
  readonly namespace: string;
  /** `host:port` of the gRPC frontend, for a gateway's `temporalAddress`. */
  readonly address: string;
  /** What the suite ran on, for its log. */
  readonly description: string;
  stop(): Promise<void>;
}

/**
 * The Temporal service of an integration suite.
 *
 * By default it is the embedded time-skipping test server. When
 * `SATP_TEST_TEMPORAL_ADDRESS` is set the suite uses the server at that
 * address instead, in the namespace `SATP_TEST_TEMPORAL_NAMESPACE` (default
 * `satp`), and leaves it running. That runs the same scenarios on the server
 * version of a deployment, for example the one `docker-compose-satp.yml`
 * starts.
 */
export async function startTemporalForTests(
  logLevel?: LogLevelDesc,
): Promise<ITemporalForTests> {
  const address = process.env["SATP_TEST_TEMPORAL_ADDRESS"];
  if (address) {
    const namespace =
      process.env["SATP_TEST_TEMPORAL_NAMESPACE"] ?? DEFAULT_TEMPORAL_NAMESPACE;
    const env = await TestWorkflowEnvironment.createFromExistingServer({
      address,
      namespace,
    });
    return {
      nativeConnection: env.nativeConnection,
      workflowClient: env.client.workflow,
      namespace,
      address,
      description: `the Temporal server at ${address}, namespace ${namespace}`,
      stop: () => env.teardown(),
    };
  }
  const server = new TemporalTestServer({ logLevel });
  await server.start();
  const workflowClient = server.getWorkflowClient().workflow;
  return {
    nativeConnection: server.getNativeConnection(),
    workflowClient,
    namespace: workflowClient.options.namespace,
    // The embedded server's client is built on a `Connection`.
    address: (workflowClient.connection as Connection).options.address,
    description: "the embedded time-skipping Temporal test server",
    stop: () => server.stop(),
  };
}
