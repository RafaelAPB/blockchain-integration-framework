/*
 * The registry of the chains the package knows: the built-in definitions,
 * and what an optional JSON file adds to them. A definition reaches the
 * pool only through the registry, so that every definition is validated
 * once, where it is loaded.
 *
 * The file adds chains, and overrides the endpoints of a built-in one
 * when an entry carries its name. A configuration written for a gateway
 * of the SATP hermes plugin loads here too: its `networksConfig` is read
 * as one chain with one public endpoint per network. Nothing else of such
 * a configuration is read, and in particular no signing credential: the
 * refusals name fields, never the values a configuration holds.
 */

import { readFileSync } from "fs";

import {
  CHAIN_KINDS,
  ChainDefinition,
  ChainDefinitionError,
  ChainDefinitionIssue,
  chainDefinitionIssues,
  isLoopbackHost,
  RpcEndpoint,
} from "./chain-definition";
import { ETHEREUM_MAINNET } from "./ethereum-mainnet";
import { isEvmLedgerType } from "./network-id";

/** The definitions the package ships, frozen: a file adds to them and never edits them. */
export const BUILT_IN_CHAINS: readonly ChainDefinition[] = freezeChains([
  ETHEREUM_MAINNET,
]);

/** The definitions the registry holds: the built-in ones until a file is loaded. */
let installed: readonly ChainDefinition[] = BUILT_IN_CHAINS;

/** The chains the registry holds. */
export function chains(): readonly ChainDefinition[] {
  return installed;
}

/** The chain of a name, or undefined when the registry holds none of that name. A name is matched without regard to case. */
export function chainByName(name: string): ChainDefinition | undefined {
  return findChain(installed, name);
}

/**
 * The chain of a name; throws {@link ChainDefinitionError} when the
 * registry holds none, naming the chains it holds.
 */
export function chainNamed(name: string): ChainDefinition {
  const chain = chainByName(name);
  if (chain === undefined) {
    throw new ChainDefinitionError(`the chain "${name}"`, [
      {
        chain: name,
        field: "name",
        message: `is no chain the registry holds; it holds ${installed.map((known) => known.name).join(", ")}`,
      },
    ]);
  }
  return chain;
}

function findChain(
  definitions: readonly ChainDefinition[],
  name: string,
): ChainDefinition | undefined {
  const exact = definitions.find((chain) => chain.name === name);
  if (exact !== undefined) {
    return exact;
  }
  const lowered = name.toLowerCase();
  return definitions.find((chain) => chain.name.toLowerCase() === lowered);
}

/**
 * Loads the chains: the built-in ones, and what the file adds to them.
 * Every refusal of the file is reported at once, with the field and the
 * name of the chain, and nothing is installed when the file is refused.
 * Called without a file, it puts the built-in definitions back.
 *
 * @param file - The path of a JSON file: `{ "chains": [...] }` in the shape of this package, or the `extensions` of a gateway configuration.
 * @returns The chains the registry holds afterwards.
 */
export function loadChains(file?: string): readonly ChainDefinition[] {
  if (file === undefined) {
    installed = BUILT_IN_CHAINS;
    return installed;
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new ChainDefinitionError(file, [
      {
        chain: "(the file)",
        field: "(the file)",
        message: `could not be read: ${error instanceof Error ? error.message : String(error)}`,
      },
    ]);
  }
  const definitions = definitionsFromChainsFile(text, BUILT_IN_CHAINS, file);
  installed = freezeChains(definitions);
  return installed;
}

/**
 * The definitions a file yields: the base ones, with the chains the file
 * adds and the endpoints it overrides, in the order of the file. Pure: the
 * registry is not touched. Throws {@link ChainDefinitionError} with every
 * refusal when the file is not one to load.
 *
 * @param text - The content of the file.
 * @param base - The definitions the file adds to; the built-in ones when omitted.
 * @param source - What the error names as the origin of the definitions.
 */
export function definitionsFromChainsFile(
  text: string,
  base: readonly ChainDefinition[] = BUILT_IN_CHAINS,
  source = "the chains file",
): ChainDefinition[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ChainDefinitionError(source, [
      {
        chain: "(the file)",
        field: "(the file)",
        message: `is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      },
    ]);
  }

  const issues: ChainDefinitionIssue[] = [];
  const result: ChainDefinition[] = [...base];
  let shapes = 0;

  const entries: unknown = isRecord(parsed) ? parsed.chains : undefined;
  if (entries !== undefined) {
    shapes += 1;
    if (!Array.isArray(entries)) {
      issues.push({
        chain: "(the file)",
        field: "chains",
        message: "is not a list",
      });
    } else {
      entries.forEach((entry: unknown, index: number) => {
        const definition = mergeEntry(entry, result, index + 1, issues);
        if (definition !== undefined) {
          replaceOrAppend(result, definition);
        }
      });
    }
  }

  const extensions = gatewayExtensions(parsed);
  if (extensions !== undefined) {
    shapes += 1;
    const ledgerTypes = ledgerTypesOfGateway(parsed);
    extensions.forEach((extension: unknown, index: number) => {
      const networks: unknown = isRecord(extension)
        ? extension.networksConfig
        : undefined;
      if (networks === undefined) {
        return;
      }
      const field = `extensions[${index}].networksConfig`;
      if (!Array.isArray(networks)) {
        issues.push({ chain: "(the file)", field, message: "is not a list" });
        return;
      }
      networks.forEach((network: unknown, position: number) => {
        const definition = chainOfGatewayNetwork(
          network,
          `${field}[${position}]`,
          result,
          ledgerTypes,
          issues,
        );
        if (definition !== undefined) {
          replaceOrAppend(result, definition);
        }
      });
    });
  }

  if (shapes === 0) {
    issues.push({
      chain: "(the file)",
      field: "(the file)",
      message: "names neither chains nor networksConfig",
    });
  }
  if (issues.length > 0) {
    throw new ChainDefinitionError(source, issues);
  }
  return result;
}

/** Whether a value is an object that was read off JSON. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The definition an entry of `chains` yields: the entry itself when its
 * name is new, or the chain of that name with the fields the entry states
 * when the name is known. Refused either way when what results is not a
 * valid definition. A chain new to the registry must also state the kind
 * of the chain, and its chain id when its ledger is an EVM one: the shape
 * of this package says what a chain is, where the shape of a gateway
 * configuration says less.
 */
function mergeEntry(
  entry: unknown,
  definitions: readonly ChainDefinition[],
  position: number,
  issues: ChainDefinitionIssue[],
): ChainDefinition | undefined {
  if (!isRecord(entry) || typeof entry.name !== "string") {
    issues.push(...chainDefinitionIssues(entry, position));
    return undefined;
  }
  const known = findChain(definitions, entry.name);
  const stated = Object.fromEntries(
    Object.entries(entry).filter(([, value]) => value !== undefined),
  );
  const definition = known === undefined ? entry : { ...known, ...stated };
  const entryIssues = chainDefinitionIssues(definition, position);
  if (known === undefined && entryIssues.length === 0) {
    const complete = definition as unknown as ChainDefinition;
    if (complete.kind === undefined) {
      entryIssues.push({
        chain: complete.name,
        field: "kind",
        message: `is not stated: a chain declared here says which of ${CHAIN_KINDS.join(", ")} it is`,
      });
    }
    if (
      complete.chainId === undefined &&
      isEvmLedgerType(complete.network.ledgerType)
    ) {
      entryIssues.push({
        chain: complete.name,
        field: "chainId",
        message: "is not stated: an EVM chain declared here says its chain id",
      });
    }
  }
  issues.push(...entryIssues);
  return entryIssues.length === 0
    ? (definition as unknown as ChainDefinition)
    : undefined;
}

/**
 * The definition one `{ network_name, rpc_url }` of a gateway
 * configuration yields: a chain with one public endpoint. When the
 * network names a chain the registry knows, the chain keeps what it is
 * and takes the endpoint as its only one. The ledger comes from the
 * networks the gateway says it connects, when it names this one; a local
 * node is known by its address.
 */
function chainOfGatewayNetwork(
  network: unknown,
  field: string,
  definitions: readonly ChainDefinition[],
  ledgerTypes: ReadonlyMap<string, unknown>,
  issues: ChainDefinitionIssue[],
): ChainDefinition | undefined {
  const record = isRecord(network) ? network : {};
  const name = record.network_name;
  const url = record.rpc_url;
  if (typeof name !== "string" || name.trim().length === 0) {
    issues.push({
      chain:
        typeof name === "string" && name.trim().length > 0 ? name : "(unnamed)",
      field: `${field}.network_name`,
      message: "is not a non-empty string",
    });
    return undefined;
  }
  if (typeof url !== "string" || url.length === 0) {
    issues.push({
      chain: name,
      field: `${field}.rpc_url`,
      message: "is not a non-empty string",
    });
    return undefined;
  }

  const endpoint: RpcEndpoint = {
    provider: hostOrGateway(url),
    tier: "public",
    url,
    limit: "Not stated by the gateway configuration.",
  };
  const known =
    findChain(definitions, name) ?? findByNetworkId(definitions, name);
  let definition: unknown;
  if (known !== undefined) {
    definition = { ...known, endpoints: [endpoint] };
  } else {
    definition = {
      name,
      network: {
        id: name,
        ledgerType: ledgerTypes.get(name.toLowerCase()) ?? "ETHEREUM",
      },
      ...(isLoopbackUrl(url) ? { kind: "local" } : {}),
      endpoints: [endpoint],
    };
  }
  const definitionIssues = chainDefinitionIssues(definition, 1);
  issues.push(
    ...definitionIssues.map((issue) => ({
      ...issue,
      chain: name,
      field: `${field} (${issue.field})`,
    })),
  );
  return definitionIssues.length === 0
    ? (definition as unknown as ChainDefinition)
    : undefined;
}

/** The host of a URL, for the provider of an endpoint a gateway configuration names; the gateway itself when the URL has no host. */
function hostOrGateway(url: string): string {
  try {
    return new URL(url).host || "gateway";
  } catch {
    return "gateway";
  }
}

/** Whether the URL of an endpoint is that of a local node: plain HTTP to a loopback host is how a local node is reached. */
function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function findByNetworkId(
  definitions: readonly ChainDefinition[],
  networkId: string,
): ChainDefinition | undefined {
  const lowered = networkId.toLowerCase();
  return definitions.find(
    (chain) => chain.network.id.toLowerCase() === lowered,
  );
}

/** The `networksConfig` of a gateway configuration: under `extensions`, under `networksConfig`, or the whole file when it is the list of the extensions. */
function gatewayExtensions(parsed: unknown): unknown[] | undefined {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  const extensions = parsed.extensions;
  if (extensions !== undefined) {
    return Array.isArray(extensions) ? extensions : [extensions];
  }
  if (parsed.networksConfig !== undefined) {
    return [parsed];
  }
  return undefined;
}

/**
 * The ledger of each network a gateway says it connects, by the
 * lower-cased identifier of the network: a network of a `networksConfig`
 * that names one of them is of that ledger.
 */
function ledgerTypesOfGateway(parsed: unknown): ReadonlyMap<string, unknown> {
  const ledgerTypes = new Map<string, unknown>();
  if (!isRecord(parsed)) {
    return ledgerTypes;
  }
  const gateway = isRecord(parsed.gid) ? parsed.gid : parsed;
  const connected = gateway.connectedDLTs;
  if (!Array.isArray(connected)) {
    return ledgerTypes;
  }
  for (const network of connected) {
    if (isRecord(network) && typeof network.id === "string") {
      ledgerTypes.set(network.id.toLowerCase(), network.ledgerType);
    }
  }
  return ledgerTypes;
}

/** Puts a definition where the chain of its name is, or at the end when the name is new. */
function replaceOrAppend(
  definitions: ChainDefinition[],
  definition: ChainDefinition,
): void {
  const index = definitions.findIndex(
    (chain) => chain.name.toLowerCase() === definition.name.toLowerCase(),
  );
  if (index < 0) {
    definitions.push(definition);
  } else {
    definitions[index] = definition;
  }
}

/** A definition and everything it holds, frozen. */
function freezeChains(
  definitions: readonly ChainDefinition[],
): readonly ChainDefinition[] {
  return Object.freeze(
    definitions.map((chain) =>
      Object.freeze({
        ...chain,
        network: Object.freeze({ ...chain.network }),
        endpoints: Object.freeze(
          chain.endpoints.map((endpoint) =>
            Object.freeze({
              ...endpoint,
              ...(endpoint.credentialHeader === undefined
                ? {}
                : {
                    credentialHeader: Object.freeze({
                      ...endpoint.credentialHeader,
                    }),
                  }),
            }),
          ),
        ),
        ...(chain.credentials === undefined
          ? {}
          : { credentials: Object.freeze({ ...chain.credentials }) }),
      }),
    ),
  );
}
