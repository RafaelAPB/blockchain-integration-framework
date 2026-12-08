/*
 * The definition of Ethereum mainnet: the network, the chain id, and the
 * endpoints through which a read reaches it, in the order a call tries
 * them. The public ones come first; the ones with an account follow and
 * are used only when the variable that holds their credential is set.
 *
 * Every URL is as the provider documents it. The limit of an endpoint is
 * the sentence its documentation states, for the reader of a report: the
 * pool never reads it, and never counts what an endpoint served.
 */

import { ChainDefinition } from "./chain-definition";

export const ETHEREUM_MAINNET: ChainDefinition = {
  name: "ethereum",
  network: { id: "ETHEREUM", ledgerType: "ETHEREUM" },
  chainId: 1,
  kind: "mainnet",
  endpoints: [
    // HTTPS and WebSocket. The provider's page publishes no limit for the
    // endpoint: https://ethereum.publicnode.com
    {
      provider: "PublicNode",
      tier: "public",
      url: "https://ethereum-rpc.publicnode.com",
      limit: "No limit published.",
    },
    // Aggregates other providers upstream, so an answer comes from whichever
    // of them is up; supports WebSocket. The provider cuts a call it has not
    // answered within two seconds. https://drpc.org/docs/howitworks/ratelimiting
    {
      provider: "dRPC",
      tier: "public",
      url: "https://eth.drpc.org",
      limit:
        "Free tier: 50 million compute units per 30 days, 25 requests a second, 2 seconds at most per call, batches of 3 at most.",
    },
    // A privacy relay: it strips the metadata of a request before the
    // request reaches a provider. The page of the provider lists this
    // address for Ethereum; the shorter address of the relay answered
    // nothing usable. https://www.1rpc.io/
    {
      provider: "1RPC",
      tier: "public",
      url: "https://public.1rpc.io/eth",
      limit: "Public plan: 200 requests a day.",
    },
    // Distributed nodes. The free allotment the provider states is for
    // registered users; the public endpoint needs no key, and no figure is
    // published for it. https://blockpi.io/chain/ethereum
    {
      provider: "BlockPI",
      tier: "public",
      url: "https://ethereum.public.blockpi.network/v1/rpc/public",
      limit:
        "Free allotment: 50 million request units a month for registered users; no figure published for the public endpoint.",
    },
    // HTTP and WebSocket without a key; the keyless tier keeps no archive
    // state. https://blockmachine.io/public-rpc-endpoints
    {
      provider: "BlockMachine",
      tier: "public",
      url: "https://rpc-eth.blockmachine.io",
      limit:
        "Keyless tier: 60 request units a minute per IP address; no monthly cap; no archive access.",
    },
    // The tier without a key needs no account. The page of the provider
    // lists this address for Ethereum and states no figure for it.
    // https://www.alchemy.com/rpc/ethereum
    {
      provider: "Alchemy",
      tier: "public",
      url: "https://eth-mainnet.g.alchemy.com/public",
      limit: "Public tier without a key; no figure published.",
    },
    // The token of the account is the last segment of the path. The
    // documentation: https://www.ankr.com/docs/rpc-service/getting-started/basics-premium/
    // and https://www.ankr.com/docs/rpc-service/service-plans
    {
      provider: "Ankr",
      tier: "account",
      url: "https://rpc.ankr.com/eth/{credential}",
      credentialEnv: "ANKR_API_KEY",
      limit:
        "Freemium plan: 200 million API credits a month; an account without a top-up.",
    },
    // The key of the endpoint is the last segment of the path. The
    // documentation: https://docs.chainstack.com/docs/manage-your-node
    // and https://chainstack.com/pricing
    {
      provider: "Chainstack",
      tier: "account",
      url: "https://ethereum-mainnet.core.chainstack.com/{credential}",
      credentialEnv: "CHAINSTACK_ENDPOINT_ID",
      limit:
        "Developer plan: 3 million request units a month, 25 requests a second; 1 unit per request of a full node, 2 per archive request.",
    },
    // The key of the application is the last segment of the path. The
    // documentation: https://www.alchemy.com/docs/reference/ethereum-api-quickstart
    // and https://www.alchemy.com/pricing
    {
      provider: "Alchemy",
      tier: "account",
      url: "https://eth-mainnet.g.alchemy.com/v2/{credential}",
      credentialEnv: "ALCHEMY_API_KEY",
      limit:
        "Free plan: 30 million compute units a month, 300 compute units a second (15 requests a second).",
    },
  ],
};
