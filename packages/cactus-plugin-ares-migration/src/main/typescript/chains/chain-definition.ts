/*
 * A chain defined by data: which network it is, what kind of chain it is,
 * and through which endpoints a JSON-RPC call reaches it. The built-in
 * definitions are data too (ethereum-mainnet.ts), so that an optional file
 * adds chains and overrides the endpoints of a built-in one with the same
 * validation, and nothing about a chain is decided in code.
 *
 * A definition is validated when it is loaded, and every refusal is
 * reported at once, with the field and the name of the chain. The
 * refusals that keep a credential safe are the ones about HTTPS (a
 * credential travels in the path of the URL, so it never travels in
 * clear) and about the variable of the environment (a definition never
 * holds a credential: it names the variable that holds it).
 */

import { isLedgerType, LEDGER_TYPES, NetworkId } from "./network-id";

/** The kinds a chain can be: a main net, a test net, a local node, or a fork of another chain. */
export const CHAIN_KINDS = ["mainnet", "testnet", "local", "fork"] as const;

/** The kind of a chain; see {@link CHAIN_KINDS}. */
export type ChainKind = (typeof CHAIN_KINDS)[number];

/** The tiers of an endpoint: a public one serves everyone, and one with an account serves only once its credential is set. */
export const RPC_TIERS = ["public", "account"] as const;

/** The tier of an endpoint; see {@link RPC_TIERS}. */
export type RpcTier = (typeof RPC_TIERS)[number];

/**
 * The placeholder in the URL of an endpoint, or in the value of its
 * header, where the credential goes. A definition never holds the value:
 * the value is read from the environment at the time of a call, and every
 * description of an endpoint prints the placeholder.
 */
export const CREDENTIAL_PLACEHOLDER = "{credential}";

/** A header that carries the credential of an endpoint, when it does not travel in the URL. */
export interface CredentialHeader {
  /** The name of the header, e.g. "Authorization". */
  readonly name: string;
  /** The value of the header, with {@link CREDENTIAL_PLACEHOLDER} where the credential goes, e.g. "Bearer {credential}". */
  readonly value: string;
}

/** One place through which the JSON-RPC calls of a chain reach a node of it. */
export interface RpcEndpoint {
  /** The provider, as its documentation names it. A definition names a provider once in a tier: its public endpoint and the one of an account are two endpoints. */
  readonly provider: string;
  /**
   * "public" for an endpoint that needs no credential; "account" for one
   * that is used only when the variable that holds its credential is set.
   */
  readonly tier: RpcTier;
  /** The URL of the endpoint, with {@link CREDENTIAL_PLACEHOLDER} where the credential goes when it travels in the URL. */
  readonly url: string;
  /** The limit as the provider documents it: a sentence, for the documentation and the report, never a number the pool reads. */
  readonly limit: string;
  /** The name of the variable of the environment that holds the credential of the endpoint. */
  readonly credentialEnv?: string;
  /** The header that carries the credential, when it does not travel in the URL. */
  readonly credentialHeader?: CredentialHeader;
}

/** A chain: what it is, and how a JSON-RPC call reaches it. */
export interface ChainDefinition {
  /** The name of the chain, by which the registry finds it, e.g. "ethereum". */
  readonly name: string;
  /** The network of the distributed ledger the chain is. */
  readonly network: NetworkId;
  /** The chain id, when the chain is an EVM one and its id is stated. */
  readonly chainId?: number;
  /** The kind of the chain; absent only when the source of the definition does not say. */
  readonly kind?: ChainKind;
  /** The endpoints of the chain, in the order a call tries them. Never empty. */
  readonly endpoints: readonly RpcEndpoint[];
  /**
   * For a name of a variable as an endpoint names it, the name of the
   * variable that holds the credential here. A definition that names none
   * reads every credential from the variable its endpoint names.
   */
  readonly credentials?: Readonly<Record<string, string>>;
}

/** One refusal of a definition: the chain, the field and what is wrong with it. */
export interface ChainDefinitionIssue {
  /** The name of the chain that was refused, or its position when its name could not be read. */
  readonly chain: string;
  /** The field refused, e.g. "endpoints[2].url". */
  readonly field: string;
  /** What is wrong with it. */
  readonly message: string;
}

/** The error raised when the file was not found, could not be read, or a definition was refused: each issue is listed. */
export class ChainDefinitionError extends Error {
  constructor(
    /** What was being loaded, e.g. the path of a file or "the definition". */
    readonly source: string,
    /** Every refusal, so that one load reports all of them at once. */
    readonly issues: readonly ChainDefinitionIssue[],
  ) {
    super(
      `${source} is refused (${issues.length} issue${issues.length === 1 ? "" : "s"}):\n` +
        issues
          .map(
            (issue) =>
              `  chain "${issue.chain}", ${issue.field}: ${issue.message}`,
          )
          .join("\n"),
    );
    this.name = "ChainDefinitionError";
  }
}

/** The name of a variable of the environment: a letter or an underscore, then letters, digits and underscores. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Whether a string can be the name of a variable of the environment. */
export function isVariableName(value: unknown): value is string {
  return typeof value === "string" && VARIABLE_NAME.test(value);
}

/** Whether a value is a plain object, as a definition read off JSON is. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A value for the message of a refusal: short and by type, so that a hostile object neither breaks the message nor fills it. */
function describeValue(value: unknown): string {
  if (typeof value === "string") {
    return value.length <= 48
      ? JSON.stringify(value)
      : `${JSON.stringify(value.slice(0, 45))}...`;
  }
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "a list";
  }
  return `a value of type ${typeof value}`;
}

/**
 * The scheme and the host of a URL for the message of a refusal: never
 * its path, its query or its user information, where a credential can be.
 * Cut short, so that a long host never fills the message.
 */
function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    const origin = `${parsed.protocol}//${parsed.host}`;
    return origin.length > 80 ? `${origin.slice(0, 77)}...` : origin;
  } catch {
    return "a string that is not a URL";
  }
}

/**
 * Whether a host is a loopback one. A local node is reached over plain
 * HTTP, and only a local node: on any other host a credential would
 * travel in clear.
 */
export function isLoopbackHost(host: string): boolean {
  const lowered = host.toLowerCase();
  return (
    lowered === "localhost" ||
    lowered.endsWith(".localhost") ||
    lowered === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(lowered)
  );
}

/** Whether a URL is one an endpoint may have: HTTPS, or HTTP to a loopback host. */
export function isEndpointUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length === 0) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") {
    return true;
  }
  return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
}

/**
 * Why the user and the password a URL carries refuse it, when they do.
 * A password written out is a credential, and a definition names the
 * variable that holds one instead of holding it. Beyond that, no request can
 * be sent to an address that carries a user or a password at all: the
 * constructor of a request refuses one, whoever wrote it. The credential of
 * an endpoint therefore goes in the path of its URL or in a header, never
 * before its host. The parser of URLs writes the placeholder percent-encoded,
 * so that is the form it is read as.
 */
function userAndPasswordRefusalOf(url: string): string | undefined {
  const parsed = new URL(url);
  if (
    parsed.password !== "" &&
    parsed.password !== encodeURIComponent(CREDENTIAL_PLACEHOLDER)
  ) {
    return `states a password (${originOf(url)}): a definition never holds a credential; write ${CREDENTIAL_PLACEHOLDER} in the path of the URL, or in a header, and name the variable that holds it`;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return `carries a user or a password (${originOf(url)}): no request is sent to such an address; a credential goes in the path of the URL, or in a header`;
  }
  return undefined;
}

/** The host of the URL of an endpoint as its definition writes it, so with the placeholder of the credential when the definition puts it in the host. */
export function hostOfEndpoint(endpoint: Pick<RpcEndpoint, "url">): string {
  return new URL(endpoint.url).host;
}

/**
 * The length from which a part of the path of an address is masked in a
 * description: a credential in a path is at least that long, and the routes
 * of the providers are shorter.
 */
const MASKED_LENGTH = 20;

/**
 * An address as a description prints it: as its definition writes it, except
 * that a segment of its path, and the value of a parameter of its query, that
 * has the length of a credential or more are replaced by an ellipsis. The
 * placeholder of a credential stays as it is.
 *
 * An endpoint that declares no credential can still carry one in its path, in
 * a file written elsewhere, and nothing here can tell it for every provider:
 * a description must not print it.
 */
export function describedUrl(url: string): string {
  const authority = url.indexOf("//");
  const pathStart = url.indexOf("/", authority + 2);
  if (pathStart < 0) {
    return url;
  }
  const kept = (part: string): string =>
    part === CREDENTIAL_PLACEHOLDER || part.length < MASKED_LENGTH ? part : "…";
  const before = url.slice(0, pathStart);
  const rest = url.slice(pathStart);
  const queryAt = rest.indexOf("?");
  const path = queryAt < 0 ? rest : rest.slice(0, queryAt);
  const query = queryAt < 0 ? "" : rest.slice(queryAt);
  const maskedPath = path.split("/").map(kept).join("/");
  const maskedQuery = query.replace(
    /=[^&=]+/g,
    (pair) => `=${kept(pair.slice(1))}`,
  );
  return `${before}${maskedPath}${maskedQuery}`;
}

/** Where the credential of an endpoint goes: in its URL, in a header, or nowhere. */
export type CredentialPlacement = "url" | "header" | undefined;

/** Where the credential of an endpoint goes, by its definition. */
export function credentialPlacementOf(
  endpoint: Pick<RpcEndpoint, "url" | "credentialHeader">,
): CredentialPlacement {
  if (endpoint.credentialHeader !== undefined) {
    return "header";
  }
  return endpoint.url.includes(CREDENTIAL_PLACEHOLDER) ? "url" : undefined;
}

/** The name of the variable of the environment that holds the credential of an endpoint: the one the chain names for it, else the one the endpoint names. */
export function credentialVariableOf(
  chain: Pick<ChainDefinition, "credentials">,
  endpoint: Pick<RpcEndpoint, "credentialEnv">,
): string | undefined {
  const named = endpoint.credentialEnv;
  if (named === undefined) {
    return undefined;
  }
  return chain.credentials?.[named] ?? named;
}

/**
 * Every refusal of a definition, with the field and the name of the
 * chain. A definition that is not an object, or whose fields are of the
 * wrong type, is refused field by field: what a hostile object holds
 * never breaks the report.
 *
 * @param candidate - The definition as it was read.
 * @param position - Its position in what was read, which stands in for its name when the name cannot be read.
 */
export function chainDefinitionIssues(
  candidate: unknown,
  position: number,
): ChainDefinitionIssue[] {
  if (!isObject(candidate)) {
    return [
      {
        chain: `#${position}`,
        field: "(the definition)",
        message: `is ${describeValue(candidate)}, not an object`,
      },
    ];
  }
  const name =
    typeof candidate.name === "string" && candidate.name.trim().length > 0
      ? candidate.name
      : `#${position}`;
  const named = name !== `#${position}`;
  const issues: ChainDefinitionIssue[] = [];
  const refuse = (field: string, message: string): void => {
    issues.push({ chain: name, field, message });
  };

  if (!named) {
    refuse("name", "is not a non-empty string");
  }

  const network: unknown = candidate.network;
  if (!isObject(network)) {
    refuse("network", `is ${describeValue(network)}, not a network`);
  } else {
    if (typeof network.id !== "string" || network.id.trim().length === 0) {
      refuse("network.id", "is not a non-empty string");
    }
    if (!isLedgerType(network.ledgerType)) {
      refuse(
        "network.ledgerType",
        `must be one of ${LEDGER_TYPES.join(", ")} (got ${describeValue(network.ledgerType)})`,
      );
    }
  }

  const chainId: unknown = candidate.chainId;
  if (chainId !== undefined) {
    if (
      typeof chainId !== "number" ||
      !Number.isSafeInteger(chainId) ||
      chainId < 1
    ) {
      refuse(
        "chainId",
        `is not a positive integer (${describeValue(chainId)})`,
      );
    }
  }

  const kind: unknown = candidate.kind;
  if (
    kind !== undefined &&
    !(CHAIN_KINDS as readonly unknown[]).includes(kind)
  ) {
    refuse(
      "kind",
      `must be one of ${CHAIN_KINDS.join(", ")} (got ${describeValue(kind)})`,
    );
  }

  const endpoints: unknown = candidate.endpoints;
  if (!Array.isArray(endpoints)) {
    refuse("endpoints", `is ${describeValue(endpoints)}, not a list`);
  } else if (endpoints.length === 0) {
    refuse("endpoints", "is empty: a chain has at least one endpoint");
  } else {
    // A provider is named once in a tier: its public endpoint and the one
    // of an account are two endpoints, and two of one tier are one too many.
    const firstOfEndpoint = new Map<string, number>();
    endpoints.forEach((endpoint: unknown, index: number) => {
      issues.push(...endpointIssues(name, `endpoints[${index}]`, endpoint));
      if (!isObject(endpoint) || typeof endpoint.provider !== "string") {
        return;
      }
      const provider = endpoint.provider.trim().toLowerCase();
      const tier =
        typeof endpoint.tier === "string"
          ? endpoint.tier.trim().toLowerCase()
          : "";
      const key = `${provider} ${tier}`;
      const first = firstOfEndpoint.get(key);
      if (first === undefined) {
        firstOfEndpoint.set(key, index);
      } else {
        refuse(
          `endpoints[${index}].provider`,
          `names ${JSON.stringify(endpoint.provider)}, already the provider of endpoints[${first}] in that tier: one endpoint per provider in a tier`,
        );
      }
    });
  }

  const credentials: unknown = candidate.credentials;
  if (credentials !== undefined) {
    if (!isObject(credentials)) {
      refuse(
        "credentials",
        `is ${describeValue(credentials)}, not a map of variables`,
      );
    } else {
      for (const [conventional, variable] of Object.entries(credentials)) {
        const field = isVariableName(conventional)
          ? `credentials.${conventional}`
          : "credentials";
        if (!isVariableName(conventional)) {
          refuse(
            field,
            `is keyed by ${describeValue(conventional)}, not by the name of a variable`,
          );
        } else if (!isVariableName(variable)) {
          refuse(
            field,
            `is not the name of a variable of the environment (${describeValue(variable)})`,
          );
        }
      }
    }
  }
  return issues;
}

/** The refusals of one endpoint, under the field it is at in its chain. */
function endpointIssues(
  chain: string,
  field: string,
  candidate: unknown,
): ChainDefinitionIssue[] {
  if (!isObject(candidate)) {
    return [
      {
        chain,
        field,
        message: `is ${describeValue(candidate)}, not an endpoint`,
      },
    ];
  }
  const issues: ChainDefinitionIssue[] = [];
  const refuse = (part: string, message: string): void => {
    issues.push({ chain, field: `${field}.${part}`, message });
  };

  if (
    typeof candidate.provider !== "string" ||
    candidate.provider.trim().length === 0
  ) {
    refuse("provider", "is not a non-empty string");
  }
  if (!(RPC_TIERS as readonly unknown[]).includes(candidate.tier)) {
    refuse(
      "tier",
      `must be one of ${RPC_TIERS.join(", ")} (got ${describeValue(candidate.tier)})`,
    );
  }
  const url: unknown = candidate.url;
  if (!isEndpointUrl(url)) {
    if (typeof url === "string" && url.length > 0) {
      refuse(
        "url",
        `is not HTTPS, and its host is not a loopback one (${originOf(url)})`,
      );
    } else {
      refuse("url", "is not a non-empty string");
    }
  } else {
    const refusal = userAndPasswordRefusalOf(url);
    if (refusal !== undefined) {
      refuse("url", refusal);
    }
  }
  if (
    typeof candidate.limit !== "string" ||
    candidate.limit.trim().length === 0
  ) {
    refuse("limit", "is not a non-empty string");
  }

  const named: unknown = candidate.credentialEnv;
  const hasVariable = typeof named === "string" && named.length > 0;
  if (named !== undefined && !isVariableName(named)) {
    refuse(
      "credentialEnv",
      `is not the name of a variable of the environment (${describeValue(named)})`,
    );
  }
  const header: unknown = candidate.credentialHeader;
  const wellFormedHeader =
    isObject(header) &&
    typeof header.name === "string" &&
    header.name.trim().length > 0 &&
    typeof header.value === "string" &&
    header.value.includes(CREDENTIAL_PLACEHOLDER);
  if (header !== undefined && !wellFormedHeader) {
    refuse(
      "credentialHeader",
      `is not a header: it needs a name, and a value that says ${CREDENTIAL_PLACEHOLDER} where the credential goes`,
    );
  }

  const inUrl =
    typeof candidate.url === "string" &&
    candidate.url.includes(CREDENTIAL_PLACEHOLDER);
  const inHeader = header !== undefined;
  if (candidate.tier === "public") {
    if (inUrl || inHeader || named !== undefined) {
      refuse(
        "credentialEnv",
        "a public endpoint carries no credential: neither a placeholder in its URL, nor a header, nor a variable",
      );
    }
  } else if (candidate.tier === "account") {
    if (!inUrl && !inHeader) {
      refuse(
        "url",
        `an account endpoint says where its credential goes neither in its URL nor in a header (${CREDENTIAL_PLACEHOLDER})`,
      );
    } else if (inUrl && inHeader) {
      refuse(
        "credentialHeader",
        "the credential goes in the URL and in a header: one place only",
      );
    }
    if (!hasVariable) {
      refuse(
        "credentialEnv",
        `says ${CREDENTIAL_PLACEHOLDER} without the name of the variable of the environment that holds it`,
      );
    }
  }
  return issues;
}

/**
 * Validates a definition: throws {@link ChainDefinitionError} with every
 * refusal when the definition is not one the pool can serve, and narrows
 * the value to {@link ChainDefinition} otherwise.
 *
 * @param candidate - The definition as it was read.
 * @param source - What is named in the error as the origin of the definition.
 */
export function validateChainDefinition(
  candidate: unknown,
  source = "the definition",
): asserts candidate is ChainDefinition {
  const issues = chainDefinitionIssues(candidate, 1);
  if (issues.length > 0) {
    throw new ChainDefinitionError(source, issues);
  }
}
