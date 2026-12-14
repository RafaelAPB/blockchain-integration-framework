/*
 * A chain defined by data: the built-in definition of Ethereum mainnet,
 * what the validation refuses and how it reports it, and what an optional
 * JSON file adds - in the shape of this package, and in the shape of a
 * gateway configuration, so that one written for a gateway loads here.
 */

import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  CHAIN_KINDS,
  ChainDefinition,
  ChainDefinitionError,
  chainDefinitionIssues,
  ChainDefinitionIssue,
  CREDENTIAL_PLACEHOLDER,
  credentialPlacementOf,
  credentialVariableOf,
  describedUrl,
  isEndpointUrl,
  isLoopbackHost,
  RpcEndpoint,
  validateChainDefinition,
} from "../../../main/typescript/chains/chain-definition";
import { ETHEREUM_MAINNET } from "../../../main/typescript/chains/ethereum-mainnet";
import {
  BUILT_IN_CHAINS,
  chainByName,
  chainNamed,
  chains,
  definitionsFromChainsFile,
  loadChains,
} from "../../../main/typescript/chains/chain-registry";
import {
  LEDGER_TYPES,
  LedgerType,
  NetworkId,
} from "../../../main/typescript/chains/network-id";

/** A definition that is valid, to change one field of at a time. */
function validChain(): ChainDefinition {
  return {
    name: "local",
    network: { id: "LOCAL", ledgerType: "ETHEREUM" },
    chainId: 31_337,
    kind: "local",
    endpoints: [
      {
        provider: "First",
        tier: "public",
        url: "http://127.0.0.1:8545",
        limit: "None.",
      },
    ],
  };
}

/** A public endpoint that is valid, to build definitions of several endpoints. */
const PUBLIC: RpcEndpoint = validChain().endpoints[0];

/** An endpoint with an account, valid, to change one field of at a time. */
function accountEndpoint(): RpcEndpoint {
  return {
    provider: "Keyed",
    tier: "account",
    url: `https://rpc.example.com/eth/${CREDENTIAL_PLACEHOLDER}`,
    credentialEnv: "EXAMPLE_API_KEY",
    limit: "A free plan.",
  };
}

function issuesOf(candidate: unknown): ChainDefinitionIssue[] {
  return chainDefinitionIssues(candidate, 1);
}

function fieldsOf(candidate: unknown): string[] {
  return issuesOf(candidate).map((issue) => issue.field);
}

/** Runs what must be refused, and returns the refusal; fails the test when it is not. */
function refusalOf(run: () => unknown): ChainDefinitionError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ChainDefinitionError);
    return error as ChainDefinitionError;
  }
  throw new Error("should have been refused");
}

/** A value that stands for what a gateway configuration holds and is no business of this package; built here so that the source holds no literal that looks like one. */
function heldValue(): string {
  return (
    ["fe", "dc", "ba", "98", "76", "54", "32", "10"].join("") + "f".repeat(48)
  );
}

describe("the ledger types and the identity of a network", () => {
  it("names the ledgers this package has an adapter for, as the core API names them", () => {
    expect([...LEDGER_TYPES]).toEqual(["ETHEREUM", "BESU_2X", "FABRIC_2"]);
  });

  it("is the shape a gateway uses for a network it connects", () => {
    const network: NetworkId = { id: "ETHEREUM", ledgerType: "ETHEREUM" };
    const besu: LedgerType = "BESU_2X";
    expect(network.id).toBe("ETHEREUM");
    expect(besu).toBe("BESU_2X");
  });

  it("refuses a ledger the package has no adapter for, rather than mapping it onto another", () => {
    const issues = issuesOf({
      ...validChain(),
      network: { id: "LOCAL", ledgerType: "CORDA_4X" },
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].field).toBe("network.ledgerType");
    expect(issues[0].chain).toBe("local");
    expect(issues[0].message).toContain("ETHEREUM, BESU_2X, FABRIC_2");
  });
});

describe("the built-in definition of Ethereum mainnet", () => {
  const PUBLIC_URLS = [
    "https://ethereum-rpc.publicnode.com",
    "https://eth.drpc.org",
    "https://public.1rpc.io/eth",
    "https://ethereum.public.blockpi.network/v1/rpc/public",
    "https://rpc-eth.blockmachine.io",
    "https://eth-mainnet.g.alchemy.com/public",
  ];

  it("is the chain the registry holds by default, with its chain id and its kind", () => {
    expect(ETHEREUM_MAINNET.name).toBe("ethereum");
    expect(ETHEREUM_MAINNET.network).toEqual({
      id: "ETHEREUM",
      ledgerType: "ETHEREUM",
    });
    expect(ETHEREUM_MAINNET.chainId).toBe(1);
    expect(ETHEREUM_MAINNET.kind).toBe("mainnet");
    expect(chains()).toEqual(BUILT_IN_CHAINS);
    expect(chainByName("ethereum")).toBe(BUILT_IN_CHAINS[0]);
  });

  it("lists the public endpoints first, with their URLs verbatim and in order", () => {
    const publicEndpoints = ETHEREUM_MAINNET.endpoints.filter(
      (endpoint) => endpoint.tier === "public",
    );
    expect(publicEndpoints.map((endpoint) => endpoint.url)).toEqual(
      PUBLIC_URLS,
    );
    expect(publicEndpoints.map((endpoint) => endpoint.provider)).toEqual([
      "PublicNode",
      "dRPC",
      "1RPC",
      "BlockPI",
      "BlockMachine",
      "Alchemy",
    ]);
    for (const endpoint of publicEndpoints) {
      expect(endpoint.credentialEnv).toBeUndefined();
      expect(endpoint.credentialHeader).toBeUndefined();
      expect(endpoint.url).not.toContain(CREDENTIAL_PLACEHOLDER);
      expect(endpoint.limit.length).toBeGreaterThan(0);
    }
  });

  it("lists the endpoints with an account after the public ones, with the credential where each provider puts it", () => {
    const accounts = ETHEREUM_MAINNET.endpoints.filter(
      (endpoint) => endpoint.tier === "account",
    );
    expect(accounts.map((endpoint) => endpoint.provider)).toEqual([
      "Ankr",
      "Chainstack",
      "Alchemy",
    ]);
    expect(accounts.map((endpoint) => endpoint.url)).toEqual([
      "https://rpc.ankr.com/eth/{credential}",
      "https://ethereum-mainnet.core.chainstack.com/{credential}",
      "https://eth-mainnet.g.alchemy.com/v2/{credential}",
    ]);
    expect(accounts.map((endpoint) => endpoint.credentialEnv)).toEqual([
      "ANKR_API_KEY",
      "CHAINSTACK_ENDPOINT_ID",
      "ALCHEMY_API_KEY",
    ]);
    for (const endpoint of accounts) {
      expect(endpoint.limit.length).toBeGreaterThan(0);
      expect(credentialPlacementOf(endpoint)).toBe("url");
      expect(credentialVariableOf(ETHEREUM_MAINNET, endpoint)).toBe(
        endpoint.credentialEnv,
      );
    }
  });

  it("has nine endpoints in the order of the definition, each valid and one per provider in a tier", () => {
    expect(ETHEREUM_MAINNET.endpoints).toHaveLength(9);
    // Alchemy is the one provider in both tiers: seven others, once each.
    expect(
      new Set(ETHEREUM_MAINNET.endpoints.map((e) => e.provider)).size,
    ).toBe(8);
    expect(
      new Set(ETHEREUM_MAINNET.endpoints.map((e) => `${e.tier} ${e.provider}`))
        .size,
    ).toBe(9);
    expect(() =>
      validateChainDefinition(ETHEREUM_MAINNET, "the built-in definition"),
    ).not.toThrow();
  });

  it("states the limit of each endpoint as the documentation of its provider states it", () => {
    const limitOf = (
      provider: string,
      tier: "public" | "account" = "public",
    ): string =>
      ETHEREUM_MAINNET.endpoints.find(
        (e) => e.provider === provider && e.tier === tier,
      )?.limit ?? "";
    // A figure of the page of each provider, as that page writes it.
    expect(limitOf("PublicNode")).toBe("No limit published.");
    expect(limitOf("dRPC")).toContain("50 million compute units per 30 days");
    expect(limitOf("dRPC")).toContain("2 seconds at most per call");
    expect(limitOf("1RPC")).toContain("200 requests a day");
    expect(limitOf("BlockPI")).toContain(
      "no figure published for the public endpoint",
    );
    expect(limitOf("BlockMachine")).toContain("60 request units a minute");
    expect(limitOf("Alchemy")).toContain("Public tier without a key");
    expect(limitOf("Ankr", "account")).toContain(
      "200 million API credits a month",
    );
    expect(limitOf("Chainstack", "account")).toContain(
      "3 million request units a month",
    );
    expect(limitOf("Alchemy", "account")).toContain(
      "30 million compute units a month",
    );
    expect(limitOf("Alchemy", "account")).toContain("15 requests a second");
  });

  it("is frozen in the registry: the definitions a file adds to are never edited", () => {
    expect(Object.isFrozen(BUILT_IN_CHAINS[0])).toBe(true);
    expect(Object.isFrozen(BUILT_IN_CHAINS[0].endpoints)).toBe(true);
    expect(Object.isFrozen(BUILT_IN_CHAINS[0].endpoints[0])).toBe(true);
  });

  it("is found by its name, and by its name in another case, and no other is", () => {
    expect(chainByName("Ethereum")).toBe(BUILT_IN_CHAINS[0]);
    expect(chainByName("ETHEREUM")).toBe(BUILT_IN_CHAINS[0]);
    expect(chainByName("no-such-chain")).toBeUndefined();
  });

  it("names the chains it holds when one asked for is none of them", () => {
    const refusal = refusalOf(() => chainNamed("sepolia"));
    expect(refusal.issues[0].chain).toBe("sepolia");
    expect(refusal.issues[0].message).toContain("ethereum");
  });
});

describe("the URLs an endpoint may have", () => {
  it("takes HTTPS, and HTTP to a loopback host only", () => {
    expect(isEndpointUrl("https://rpc.example.com/eth")).toBe(true);
    expect(isEndpointUrl("http://127.0.0.1:8545")).toBe(true);
    expect(isEndpointUrl("http://localhost:8545")).toBe(true);
    expect(isEndpointUrl("http://anvil.localhost:8545")).toBe(true);
    expect(isEndpointUrl("http://[::1]:8545")).toBe(true);
    expect(isEndpointUrl("http://127.0.0.99:8545")).toBe(true);
    expect(isEndpointUrl("http://rpc.example.com/eth")).toBe(false);
    expect(isEndpointUrl("http://192.168.1.2:8545")).toBe(false);
    expect(isEndpointUrl("ws://127.0.0.1:8546")).toBe(false);
    expect(isEndpointUrl("wss://rpc.example.com")).toBe(false);
    expect(isEndpointUrl("ftp://rpc.example.com")).toBe(false);
    expect(isEndpointUrl("")).toBe(false);
    expect(isEndpointUrl("not a url")).toBe(false);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("example.com")).toBe(false);
  });
});

describe("the validation of a definition", () => {
  it("accepts a definition the pool can serve", () => {
    expect(issuesOf(validChain())).toEqual([]);
    expect(
      issuesOf({ ...validChain(), endpoints: [PUBLIC, accountEndpoint()] }),
    ).toEqual([]);
    const definition: unknown = validChain();
    expect(() => validateChainDefinition(definition)).not.toThrow();
  });

  it("refuses an empty list of endpoints, with the field and the name of the chain", () => {
    const issues = issuesOf({ ...validChain(), endpoints: [] });
    expect(issues).toEqual([
      {
        chain: "local",
        field: "endpoints",
        message: "is empty: a chain has at least one endpoint",
      },
    ]);
    expect(
      fieldsOf({ ...validChain(), endpoints: "http://127.0.0.1" }),
    ).toContain("endpoints");
  });

  it("refuses two endpoints of one provider in one tier, wherever the case or the blanks differ", () => {
    const second = { ...PUBLIC, url: "http://127.0.0.1:8546" };
    const issues = issuesOf({ ...validChain(), endpoints: [PUBLIC, second] });
    expect(issues).toHaveLength(1);
    expect(issues[0].chain).toBe("local");
    expect(issues[0].field).toBe("endpoints[1].provider");
    expect(issues[0].message).toContain("First");
    expect(issues[0].message).toContain("endpoints[0]");

    expect(
      fieldsOf({
        ...validChain(),
        endpoints: [PUBLIC, { ...second, provider: " fIrSt " }],
      }),
    ).toEqual(["endpoints[1].provider"]);
    expect(
      issuesOf({
        ...validChain(),
        endpoints: [PUBLIC, { ...second, provider: "Second" }],
      }),
    ).toEqual([]);
  });

  it("takes the public endpoint and the endpoint with an account of one provider as two endpoints, and no more", () => {
    const account = { ...accountEndpoint(), provider: PUBLIC.provider };
    expect(issuesOf({ ...validChain(), endpoints: [PUBLIC, account] })).toEqual(
      [],
    );
    const secondAccount = {
      ...account,
      url: `https://rpc.example.com/other/${CREDENTIAL_PLACEHOLDER}`,
    };
    const issues = issuesOf({
      ...validChain(),
      endpoints: [PUBLIC, account, secondAccount],
    });
    expect(issues.map((issue) => issue.field)).toEqual([
      "endpoints[2].provider",
    ]);
    expect(issues[0].message).toContain("endpoints[1]");
  });

  it("refuses a URL that is not HTTPS, naming its host and never its path", () => {
    const issues = issuesOf({
      ...validChain(),
      endpoints: [
        {
          ...PUBLIC,
          url: "http://rpc.example.com/eth/a-path-with-a-credential",
        },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].chain).toBe("local");
    expect(issues[0].field).toBe("endpoints[0].url");
    expect(issues[0].message).toContain("not HTTPS");
    expect(issues[0].message).toContain("http://rpc.example.com");
    expect(issues[0].message).not.toContain("a-path-with-a-credential");

    expect(
      fieldsOf({
        ...validChain(),
        endpoints: [{ ...PUBLIC, url: "ftp://127.0.0.1/eth" }],
      }),
    ).toEqual(["endpoints[0].url"]);
  });

  it("refuses a URL that states its password, naming its host and never the password", () => {
    const held = heldValue();
    const issues = issuesOf({
      ...validChain(),
      endpoints: [
        {
          ...accountEndpoint(),
          url: `https://user-name:${held}@rpc.example.com/eth`,
        },
      ],
    });
    // Twice over: the password is held, and no placeholder says where the
    // credential of the account goes.
    expect(issues.map((issue) => issue.field)).toEqual([
      "endpoints[0].url",
      "endpoints[0].url",
    ]);
    expect(issues[0].chain).toBe("local");
    expect(issues[0].message).toContain("states a password");
    expect(issues[0].message).toContain("https://rpc.example.com");
    expect(issues[0].message).toContain(CREDENTIAL_PLACEHOLDER);
    expect(issues[1].message).toContain("neither in its URL nor in a header");
    expect(JSON.stringify(issues)).not.toContain(held);

    // A public endpoint that states a password holds a credential all the same.
    expect(
      issuesOf({
        ...validChain(),
        endpoints: [{ ...PUBLIC, url: `https://:${held}@rpc.example.com` }],
      }),
    ).toEqual([issues[0]]);
  });

  it("refuses a URL that carries a user or a password, since no request is sent to such an address", () => {
    // The user of an address is not a secret, and the placeholder holds no
    // value: both are refused all the same, because the runtime refuses the
    // address itself. So a credential goes in the path or in a header.
    const carried =
      "carries a user or a password (https://rpc.example.com): no request is sent to such an address; a credential goes in the path of the URL, or in a header";
    expect(
      issuesOf({
        ...validChain(),
        endpoints: [
          { ...PUBLIC, url: "https://user-name@rpc.example.com/eth" },
        ],
      }),
    ).toEqual([
      { chain: "local", field: "endpoints[0].url", message: carried },
    ]);
    for (const url of [
      `https://user-name:${CREDENTIAL_PLACEHOLDER}@rpc.example.com`,
      `https://${CREDENTIAL_PLACEHOLDER}@rpc.example.com`,
    ]) {
      expect(
        issuesOf({
          ...validChain(),
          endpoints: [{ ...accountEndpoint(), url }],
        }),
      ).toEqual([
        { chain: "local", field: "endpoints[0].url", message: carried },
      ]);
    }
  });

  it("refuses a credential in the URL without the name of a variable", () => {
    const issues = issuesOf({
      ...validChain(),
      endpoints: [{ ...accountEndpoint(), credentialEnv: undefined }],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].chain).toBe("local");
    expect(issues[0].field).toBe("endpoints[0].credentialEnv");
    expect(issues[0].message).toContain(CREDENTIAL_PLACEHOLDER);
    expect(issues[0].message).toContain("variable");
  });

  it("refuses an account endpoint that says nowhere its credential goes", () => {
    const fields = fieldsOf({
      ...validChain(),
      endpoints: [
        {
          ...accountEndpoint(),
          url: "https://rpc.example.com/eth",
          credentialEnv: undefined,
        },
      ],
    });
    expect(fields).toEqual(["endpoints[0].url", "endpoints[0].credentialEnv"]);
  });

  it("refuses an account endpoint that sends its credential in two places", () => {
    expect(
      fieldsOf({
        ...validChain(),
        endpoints: [
          {
            ...accountEndpoint(),
            credentialHeader: {
              name: "Authorization",
              value: "Bearer {credential}",
            },
          },
        ],
      }),
    ).toEqual(["endpoints[0].credentialHeader"]);
  });

  it("refuses a public endpoint that carries a credential, in its URL, in a header, or by a variable", () => {
    const base = { ...validChain() };
    expect(
      fieldsOf({
        ...base,
        endpoints: [
          {
            ...PUBLIC,
            url: `https://rpc.example.com/${CREDENTIAL_PLACEHOLDER}`,
          },
        ],
      }),
    ).toEqual(["endpoints[0].credentialEnv"]);
    expect(
      fieldsOf({
        ...base,
        endpoints: [
          {
            ...PUBLIC,
            credentialHeader: {
              name: "Authorization",
              value: "Bearer {credential}",
            },
          },
        ],
      }),
    ).toEqual(["endpoints[0].credentialEnv"]);
    expect(
      fieldsOf({
        ...base,
        endpoints: [{ ...PUBLIC, credentialEnv: "EXAMPLE_API_KEY" }],
      }),
    ).toEqual(["endpoints[0].credentialEnv"]);
  });

  it("takes a header for the place of a credential, when it is well formed", () => {
    const byHeader: RpcEndpoint = {
      provider: "ByHeader",
      tier: "account",
      url: "https://rpc.example.com/v2",
      credentialEnv: "EXAMPLE_API_KEY",
      credentialHeader: { name: "Authorization", value: "Bearer {credential}" },
      limit: "A free plan.",
    };
    expect(issuesOf({ ...validChain(), endpoints: [byHeader] })).toEqual([]);
    expect(credentialPlacementOf(byHeader)).toBe("header");

    expect(
      fieldsOf({
        ...validChain(),
        endpoints: [
          {
            ...byHeader,
            credentialHeader: { name: "", value: "{credential}" },
          },
        ],
      }),
    ).toEqual(["endpoints[0].credentialHeader"]);
    expect(
      fieldsOf({
        ...validChain(),
        endpoints: [
          {
            ...byHeader,
            credentialHeader: { name: "Authorization", value: "Bearer" },
          },
        ],
      }),
    ).toEqual(["endpoints[0].credentialHeader"]);
  });

  it("refuses the name of a variable that cannot be one", () => {
    expect(
      fieldsOf({
        ...validChain(),
        endpoints: [{ ...accountEndpoint(), credentialEnv: "not a variable" }],
      }),
    ).toEqual(["endpoints[0].credentialEnv"]);
    expect(
      fieldsOf({
        ...validChain(),
        endpoints: [{ ...accountEndpoint(), credentialEnv: "2LATE" }],
      }),
    ).toEqual(["endpoints[0].credentialEnv"]);
  });

  it.each([
    ["zero", 0],
    ["a negative number", -1],
    ["a fraction", 1.5],
    ["a string", "1"],
    ["not a number", NaN],
    ["too large to be exact", 2 ** 53],
    ["null", null],
  ])("refuses a chain id that is %s", (_name: string, chainId: unknown) => {
    const issues = issuesOf({ ...validChain(), chainId });
    expect(issues).toEqual([
      {
        chain: "local",
        field: "chainId",
        message: expect.stringContaining("not a positive integer"),
      },
    ]);
  });

  it("refuses a kind of chain that is none of the four", () => {
    expect(CHAIN_KINDS).toEqual(["mainnet", "testnet", "local", "fork"]);
    const issues = issuesOf({ ...validChain(), kind: "private" });
    expect(issues.map((issue) => [issue.chain, issue.field])).toEqual([
      ["local", "kind"],
    ]);
  });

  it("refuses an endpoint that is not one, and names the field it is at", () => {
    expect(
      fieldsOf({
        ...validChain(),
        endpoints: [
          PUBLIC,
          { provider: "Second", tier: "metered", url: "http://127.0.0.1:8546" },
        ],
      }),
    ).toEqual(["endpoints[1].tier", "endpoints[1].limit"]);
    const issues = issuesOf({
      ...validChain(),
      endpoints: [PUBLIC, "https://127.0.0.1:8546"],
    });
    expect(issues).toEqual([
      {
        chain: "local",
        field: "endpoints[1]",
        message: expect.stringContaining("not an endpoint"),
      },
    ]);
  });

  it("refuses a definition that is not an object, by its position when it has no name", () => {
    expect(chainDefinitionIssues("a string", 4)).toEqual([
      {
        chain: "#4",
        field: "(the definition)",
        message: expect.stringContaining("a string"),
      },
    ]);
    const unnamed = issuesOf({ ...validChain(), name: "  " });
    expect(unnamed.map((issue) => [issue.chain, issue.field])).toEqual([
      ["#1", "name"],
    ]);
    expect(fieldsOf({ ...validChain(), network: "LOCAL" })).toEqual([
      "network",
    ]);
    expect(
      fieldsOf({
        ...validChain(),
        network: { id: "", ledgerType: "ETHEREUM" },
      }),
    ).toEqual(["network.id"]);
  });

  it("refuses a map of credentials that names no variable", () => {
    expect(
      fieldsOf({ ...validChain(), credentials: "EXAMPLE_API_KEY" }),
    ).toEqual(["credentials"]);
    expect(
      fieldsOf({
        ...validChain(),
        credentials: { EXAMPLE_API_KEY: "no variable" },
      }),
    ).toEqual(["credentials.EXAMPLE_API_KEY"]);
    expect(
      fieldsOf({ ...validChain(), credentials: { "no key": "OTHER_KEY" } }),
    ).toEqual(["credentials"]);
  });

  it("reports every refusal at once, each with the field and the name of the chain", () => {
    const refused = {
      ...validChain(),
      chainId: 0,
      kind: "private",
      endpoints: [],
    };
    const issues = issuesOf(refused);
    expect(issues.map((issue) => issue.field)).toEqual([
      "chainId",
      "kind",
      "endpoints",
    ]);
    for (const issue of issues) {
      expect(issue.chain).toBe("local");
    }
    const refusal = refusalOf(() =>
      validateChainDefinition(refused, "chains.json"),
    );
    expect(refusal.message).toContain("chains.json is refused (3 issues)");
    expect(refusal.message).toContain('chain "local", chainId:');
    expect(refusal.message).toContain('chain "local", kind:');
    expect(refusal.message).toContain('chain "local", endpoints:');
  });

  it("is not broken by a hostile object, and never quotes what it holds at length", () => {
    const longName = "x".repeat(500);
    const hostile = {
      name: longName,
      network: { id: 7, ledgerType: { toString: null } },
      chainId: {},
      kind: [],
      endpoints: [
        { provider: 5, tier: null, url: "ftp://" + "y".repeat(400), limit: 9 },
      ],
      credentials: [1, 2, 3],
    };
    const issues = chainDefinitionIssues(hostile, 2);
    expect(issues.length).toBeGreaterThan(8);
    for (const issue of issues) {
      expect(issue.message.length).toBeLessThan(260);
      expect(issue.chain).toBe(longName);
    }
  });
});

describe("the variable that holds the credential of an endpoint", () => {
  it("is the one the endpoint names, or the one the chain names for it", () => {
    const endpoint = accountEndpoint();
    expect(credentialVariableOf({ credentials: undefined }, endpoint)).toBe(
      "EXAMPLE_API_KEY",
    );
    expect(
      credentialVariableOf(
        { credentials: { EXAMPLE_API_KEY: "RPB_EXAMPLE_KEY" } },
        endpoint,
      ),
    ).toBe("RPB_EXAMPLE_KEY");
    expect(
      credentialVariableOf({}, { credentialEnv: undefined }),
    ).toBeUndefined();
  });
});

describe("a file of chains", () => {
  const ADDED = {
    name: "anvil",
    network: { id: "ANVIL", ledgerType: "ETHEREUM" },
    chainId: 31_337,
    kind: "local",
    endpoints: [
      {
        provider: "anvil",
        tier: "public",
        url: "http://127.0.0.1:8545",
        limit: "None.",
      },
    ],
  };

  it("leaves the base definitions untouched, and names neither shape when it holds none", () => {
    expect(definitionsFromChainsFile('{"chains": []}')).toEqual([
      ...BUILT_IN_CHAINS,
    ]);
    expect(refusalOf(() => definitionsFromChainsFile("{}")).message).toMatch(
      /neither chains nor networksConfig/,
    );
    expect(
      refusalOf(() => definitionsFromChainsFile("not json")).message,
    ).toMatch(/is not JSON/);
    refusalOf(() => definitionsFromChainsFile('"a string"'));
    expect(
      refusalOf(() =>
        definitionsFromChainsFile('{"chains": "http://127.0.0.1:8545"}'),
      ).message,
    ).toMatch(/chains: is not a list/);
  });

  it("adds a chain, validated, after the built-in ones", () => {
    const definitions = definitionsFromChainsFile(
      JSON.stringify({ chains: [ADDED] }),
    );
    expect(definitions).toHaveLength(2);
    expect(definitions[1]).toEqual(ADDED);
  });

  it("refuses a chain new to it that states no kind, or no chain id for an EVM ledger", () => {
    const noKind = refusalOf(() =>
      definitionsFromChainsFile(
        JSON.stringify({ chains: [{ ...validChain(), kind: undefined }] }),
      ),
    );
    expect(noKind.issues.map((issue) => [issue.chain, issue.field])).toEqual([
      ["local", "kind"],
    ]);

    const noChainId = refusalOf(() =>
      definitionsFromChainsFile(
        JSON.stringify({
          chains: [{ ...validChain(), chainId: undefined, kind: "fork" }],
        }),
      ),
    );
    expect(noChainId.issues.map((issue) => [issue.chain, issue.field])).toEqual(
      [["local", "chainId"]],
    );
  });

  it("overrides the endpoints of a built-in chain by name, and keeps the rest of it", () => {
    const file = {
      chains: [
        {
          name: "Ethereum",
          endpoints: [
            {
              provider: "Mine",
              tier: "public",
              url: "http://127.0.0.1:8545",
              limit: "None.",
            },
            accountEndpoint(),
          ],
        },
      ],
    };
    const definitions = definitionsFromChainsFile(JSON.stringify(file));
    expect(definitions).toHaveLength(1);
    const overridden = definitions[0];
    expect(overridden.endpoints.map((endpoint) => endpoint.provider)).toEqual([
      "Mine",
      "Keyed",
    ]);
    expect(overridden.chainId).toBe(1);
    expect(overridden.kind).toBe("mainnet");
    expect(overridden.network).toEqual(ETHEREUM_MAINNET.network);
  });

  it("overrides only the variables a chain reads its credentials from", () => {
    const file = {
      chains: [
        {
          name: "ethereum",
          credentials: { ALCHEMY_API_KEY: "MY_ALCHEMY_KEY" },
        },
      ],
    };
    const definitions = definitionsFromChainsFile(JSON.stringify(file));
    expect(definitions[0].endpoints).toHaveLength(9);
    expect(definitions[0].credentials).toEqual({
      ALCHEMY_API_KEY: "MY_ALCHEMY_KEY",
    });
    expect(
      credentialVariableOf(definitions[0], definitions[0].endpoints[8]),
    ).toBe("MY_ALCHEMY_KEY");
  });

  it("refuses an override that is not valid, and changes nothing of the base", () => {
    const base = [...BUILT_IN_CHAINS];
    const file = {
      chains: [
        {
          name: "ethereum",
          endpoints: [
            {
              provider: "Bad",
              tier: "public",
              url: "http://rpc.example.com/eth",
              limit: "None.",
            },
          ],
        },
      ],
    };
    const refusal = refusalOf(() =>
      definitionsFromChainsFile(JSON.stringify(file), base),
    );
    expect(refusal.issues.map((issue) => [issue.chain, issue.field])).toEqual([
      ["ethereum", "endpoints[0].url"],
    ]);
    expect(() => validateChainDefinition(BUILT_IN_CHAINS[0])).not.toThrow();
    expect(BUILT_IN_CHAINS[0].endpoints).toHaveLength(9);
  });

  it("reports every refusal of the file at once", () => {
    const file = {
      chains: [
        { ...validChain(), chainId: 0 },
        { ...validChain(), name: "second", endpoints: [] },
        "not a definition",
      ],
    };
    const refusal = refusalOf(() =>
      definitionsFromChainsFile(JSON.stringify(file)),
    );
    expect(refusal.issues.map((issue) => [issue.chain, issue.field])).toEqual([
      ["local", "chainId"],
      ["second", "endpoints"],
      ["#3", "(the definition)"],
    ]);
  });

  it("is installed by loadChains, and the built-in definitions are put back without a file", () => {
    const directory = mkdtempSync(join(tmpdir(), "ares-chains-"));
    try {
      const file = join(directory, "chains.json");
      writeFileSync(file, JSON.stringify({ chains: [ADDED] }));
      const loaded = loadChains(file);
      expect(loaded.map((chain) => chain.name)).toEqual(["ethereum", "anvil"]);
      expect(chains()).toBe(loaded);
      expect(chainByName("anvil")?.chainId).toBe(31_337);
      expect(Object.isFrozen(chainByName("anvil"))).toBe(true);
      expect(Object.isFrozen(chainByName("anvil")?.endpoints)).toBe(true);

      loadChains();
      expect(chains()).toBe(BUILT_IN_CHAINS);
      expect(chainByName("anvil")).toBeUndefined();
    } finally {
      loadChains();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses a file that cannot be read, without touching the registry", () => {
    const refusal = refusalOf(() =>
      loadChains(join(tmpdir(), "ares-chains-no-such-file", "chains.json")),
    );
    expect(refusal.issues[0].message).toMatch(/could not be read/);
    expect(chains()).toBe(BUILT_IN_CHAINS);
  });

  it("keeps the endpoints a file gives a chain, as the file writes them", () => {
    const file = {
      chains: [{ ...ADDED, endpoints: [PUBLIC, accountEndpoint()] }],
    };
    const definitions = definitionsFromChainsFile(JSON.stringify(file));
    expect(definitions[1].endpoints).toEqual([PUBLIC, accountEndpoint()]);
  });
});

describe("a configuration written for a gateway", () => {
  it("is read as one chain with one public endpoint per network of its networksConfig", () => {
    const file = {
      logLevel: "debug",
      extensions: [
        {
          name: "example",
          networksConfig: [
            { network_name: "my-node", rpc_url: "http://127.0.0.1:8545" },
            { network_name: "remote", rpc_url: "https://rpc.example.com/eth" },
          ],
        },
      ],
    };
    const definitions = definitionsFromChainsFile(JSON.stringify(file));
    expect(definitions.map((chain) => chain.name)).toEqual([
      "ethereum",
      "my-node",
      "remote",
    ]);
    expect(definitions[1]).toEqual({
      name: "my-node",
      network: { id: "my-node", ledgerType: "ETHEREUM" },
      kind: "local",
      endpoints: [
        {
          provider: "127.0.0.1:8545",
          tier: "public",
          url: "http://127.0.0.1:8545",
          limit: "Not stated by the gateway configuration.",
        },
      ],
    });
    expect(definitions[2].kind).toBeUndefined();
    expect(definitions[2].chainId).toBeUndefined();
    expect(() => validateChainDefinition(definitions[2])).not.toThrow();
  });

  it("takes the ledger of a network from the networks the gateway says it connects", () => {
    const file = {
      gid: {
        id: "gateway-1",
        connectedDLTs: [{ id: "BESU", ledgerType: "BESU_2X" }],
      },
      extensions: [
        {
          networksConfig: [
            { network_name: "besu", rpc_url: "http://127.0.0.1:8545" },
          ],
        },
      ],
    };
    const definitions = definitionsFromChainsFile(JSON.stringify(file));
    expect(definitions[1].network).toEqual({
      id: "besu",
      ledgerType: "BESU_2X",
    });
  });

  it("refuses a network whose ledger the package has no adapter for, by field and by name", () => {
    const file = {
      gid: { connectedDLTs: [{ id: "CORDA", ledgerType: "CORDA_4X" }] },
      extensions: [
        {
          networksConfig: [
            { network_name: "corda", rpc_url: "https://rpc.example.com" },
          ],
        },
      ],
    };
    const refusal = refusalOf(() =>
      definitionsFromChainsFile(JSON.stringify(file)),
    );
    expect(refusal.issues.map((issue) => [issue.chain, issue.field])).toEqual([
      ["corda", "extensions[0].networksConfig[0] (network.ledgerType)"],
    ]);
  });

  it("takes a network that names a known chain as an override of the endpoints of that chain", () => {
    const file = {
      extensions: [
        {
          networksConfig: [
            {
              network_name: "ETHEREUM",
              rpc_url: "https://rpc.example.com/eth",
            },
          ],
        },
      ],
    };
    const definitions = definitionsFromChainsFile(JSON.stringify(file));
    expect(definitions).toHaveLength(1);
    expect(definitions[0].name).toBe("ethereum");
    expect(definitions[0].chainId).toBe(1);
    expect(definitions[0].kind).toBe("mainnet");
    expect(definitions[0].endpoints.map((endpoint) => endpoint.url)).toEqual([
      "https://rpc.example.com/eth",
    ]);
  });

  it("reads networksConfig where a gateway keeps it: under extensions, alone, or as the whole file", () => {
    const alone = {
      networksConfig: [{ network_name: "n1", rpc_url: "http://127.0.0.1:1" }],
    };
    expect(
      definitionsFromChainsFile(JSON.stringify(alone)).map((c) => c.name),
    ).toContain("n1");
    const list = [
      {
        networksConfig: [{ network_name: "n2", rpc_url: "http://127.0.0.1:1" }],
      },
    ];
    expect(
      definitionsFromChainsFile(JSON.stringify(list)).map((c) => c.name),
    ).toContain("n2");
    expect(
      definitionsFromChainsFile(JSON.stringify({ extensions: [] })),
    ).toEqual([...BUILT_IN_CHAINS]);
  });

  it("refuses a networksConfig that is not a list, or an entry that names no network or no URL", () => {
    const notAList = refusalOf(() =>
      definitionsFromChainsFile(
        JSON.stringify({ extensions: [{ networksConfig: "x" }] }),
      ),
    );
    expect(notAList.issues[0].message).toBe("is not a list");

    const file = {
      extensions: [
        {
          networksConfig: [
            { network_name: "", rpc_url: "http://127.0.0.1:8545" },
            { network_name: "remote" },
            { network_name: "other", rpc_url: 7 },
          ],
        },
      ],
    };
    const refusal = refusalOf(() =>
      definitionsFromChainsFile(JSON.stringify(file)),
    );
    expect(refusal.issues.map((i) => [i.chain, i.field])).toEqual([
      ["(unnamed)", "extensions[0].networksConfig[0].network_name"],
      ["remote", "extensions[0].networksConfig[1].rpc_url"],
      ["other", "extensions[0].networksConfig[2].rpc_url"],
    ]);
  });

  it("reads nothing of a gateway configuration but its networks, and quotes none of what it holds", () => {
    const held = heldValue();
    const file = {
      gid: {
        id: "gateway-1",
        keyPairPem: [
          ["-----BEGIN", "PRIVATE", "KEY-----"].join(" "),
          held,
          ["-----END", "PRIVATE", "KEY-----"].join(" "),
        ].join("\n"),
      },
      extensions: [
        {
          name: "example",
          signingCredential: {
            type: "PRIVATE_KEY_HEX",
            ethAccount: "",
            secret: held,
          },
          networksConfig: [
            { network_name: "", rpc_url: "http://127.0.0.1:8545" },
          ],
        },
      ],
    };
    const refusal = refusalOf(() =>
      definitionsFromChainsFile(JSON.stringify(file)),
    );
    expect(refusal.message).not.toContain(held);
    expect(refusal.message).not.toContain("PRIVATE KEY");

    const loaded = definitionsFromChainsFile(
      JSON.stringify({
        ...file,
        extensions: [
          {
            ...file.extensions[0],
            networksConfig: [
              { network_name: "n", rpc_url: "http://127.0.0.1:8545" },
            ],
          },
        ],
      }),
    );
    expect(JSON.stringify(loaded)).not.toContain(held);
    expect(Object.keys(loaded[1])).toEqual([
      "name",
      "network",
      "kind",
      "endpoints",
    ]);
  });

  it("refuses an rpc_url that states a password, by field and by name, and never quotes it", () => {
    const held = heldValue();
    const file = (rpc_url: string): string =>
      JSON.stringify({
        extensions: [{ networksConfig: [{ network_name: "remote", rpc_url }] }],
      });
    const refusal = refusalOf(() =>
      definitionsFromChainsFile(
        file(`https://user-name:${held}@rpc.example.com`),
      ),
    );
    expect(refusal.issues).toHaveLength(1);
    expect(refusal.issues[0].chain).toBe("remote");
    expect(refusal.issues[0].field).toBe(
      "extensions[0].networksConfig[0] (endpoints[0].url)",
    );
    expect(refusal.message).toContain("states a password");
    expect(refusal.message).toContain("https://rpc.example.com");
    expect(refusal.message).not.toContain(held);

    // A gateway yields public endpoints only, and no request goes to an
    // address with a user: the password is not taken as the credential of an
    // account either, even where its place is named.
    expect(
      refusalOf(() =>
        definitionsFromChainsFile(
          file(`https://user-name:${CREDENTIAL_PLACEHOLDER}@rpc.example.com`),
        ),
      ).issues.map((issue) => issue.field),
    ).toEqual([
      "extensions[0].networksConfig[0] (endpoints[0].url)",
      "extensions[0].networksConfig[0] (endpoints[0].credentialEnv)",
    ]);
  });

  it("never quotes the path of a URL it refuses, where a credential can be", () => {
    const embedded = ["ab", "cd", "ef", "01", "23", "45", "67", "89"].join("");
    const file = {
      extensions: [
        {
          networksConfig: [
            {
              network_name: "remote",
              rpc_url: `http://rpc.example.com/v2/${embedded}`,
            },
          ],
        },
      ],
    };
    const refusal = refusalOf(() =>
      definitionsFromChainsFile(JSON.stringify(file)),
    );
    expect(refusal.message).toContain("endpoints[0].url");
    expect(refusal.message).toContain("http://rpc.example.com");
    expect(refusal.message).not.toContain(embedded);
  });
});

describe("the address as a description prints it", () => {
  it("keeps an address as its definition writes it while no part of its path has the length of a credential", () => {
    expect(describedUrl("https://ethereum-rpc.publicnode.com")).toBe(
      "https://ethereum-rpc.publicnode.com",
    );
    expect(
      describedUrl("https://ethereum.public.blockpi.network/v1/rpc/public"),
    ).toBe("https://ethereum.public.blockpi.network/v1/rpc/public");
    expect(describedUrl("https://rpc.ankr.com/eth/{credential}")).toBe(
      "https://rpc.ankr.com/eth/{credential}",
    );
    expect(describedUrl("http://127.0.0.1:8545/rpc?api=eth")).toBe(
      "http://127.0.0.1:8545/rpc?api=eth",
    );
  });

  it("replaces by an ellipsis a segment of the path, and the value of a parameter, that has the length of a credential or more", () => {
    // An endpoint that declares no credential, written with one in its path.
    const carried = "0123456789abcdef0123456789abcdef";
    const described = describedUrl(`https://node.example.com/v3/${carried}`);
    expect(described).toBe("https://node.example.com/v3/…");
    expect(described).not.toContain(carried);
    expect(
      describedUrl(`https://node.example.com/rpc?key=${carried}&id=mainnet`),
    ).toBe("https://node.example.com/rpc?key=…&id=mainnet");
  });
});
