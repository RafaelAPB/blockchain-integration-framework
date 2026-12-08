/*
 * The identity of a network of a distributed ledger: an identifier and the
 * kind of its ledger. It is the shape a gateway of the SATP hermes plugin
 * uses for the networks it connects (`connectedDLTs`), repeated here so
 * that a network written for a gateway is read as it is.
 *
 * The kinds of ledger are those this package has an adapter for, under the
 * names the core API gives them. The core API is not a dependency of this
 * package, not even for its types, so the names are stated here; a ledger
 * the core API knows and this package does not is refused when a
 * definition is loaded, never mapped onto another one.
 */

/** The kinds of ledger this package has an adapter for, as the core API names them. */
export const LEDGER_TYPES = ["ETHEREUM", "BESU_2X", "FABRIC_2"] as const;

/** A kind of ledger; see {@link LEDGER_TYPES}. */
export type LedgerType = (typeof LEDGER_TYPES)[number];

/** Whether a value names a kind of ledger this package has. */
export function isLedgerType(value: unknown): value is LedgerType {
  return (LEDGER_TYPES as readonly unknown[]).includes(value);
}

/**
 * A network of a distributed ledger.
 *
 * @property id - The identifier of the network, e.g. "ETHEREUM" or "fabric-channel1".
 * @property ledgerType - The kind of its ledger.
 */
export interface NetworkId {
  readonly id: string;
  readonly ledgerType: LedgerType;
}

/**
 * The kinds of ledger that answer the JSON-RPC of an EVM node: the only
 * ones a pool of endpoints can serve. Fabric has no JSON-RPC.
 */
export const EVM_LEDGER_TYPES: readonly LedgerType[] = ["ETHEREUM", "BESU_2X"];

/** Whether a kind of ledger is one an EVM node answers over JSON-RPC. */
export function isEvmLedgerType(ledgerType: unknown): boolean {
  return (EVM_LEDGER_TYPES as readonly unknown[]).includes(ledgerType);
}
