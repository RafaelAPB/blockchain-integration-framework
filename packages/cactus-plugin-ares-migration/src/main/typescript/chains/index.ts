/*
 * The chains the package knows, and how a JSON-RPC call reaches one of
 * them. A chain is defined by data ({@link ChainDefinition}); the
 * built-in definitions are data too, and a file adds chains and overrides
 * the endpoints of a built-in one through the registry. A pool
 * ({@link RpcPool}) sends the calls of one chain to its endpoints with
 * failover, and is the fetch of a `JsonRpcClient` through
 * {@link clientForChain}.
 *
 * Two tools stand on the pool: a check of the endpoints of a chain
 * ({@link checkChainEndpoints}), which sends nothing but its reads, and a
 * relay for a node that forks ({@link startRpcRelay}), which listens on
 * the loopback interface and forwards every request to the pool. The
 * commands of the package under `scripts/chains/` are their front.
 */

export * from "./network-id";
export * from "./chain-definition";
export * from "./ethereum-mainnet";
export * from "./chain-registry";
export * from "./rpc-pool";
export * from "./check-rpc";
export * from "./rpc-relay";
