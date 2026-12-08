// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title IMigrationCapable
 *
 * What a contract implements to take part in a migration as the source of
 * a scope: it takes a snapshot of its state, and it closes its write path
 * for good.
 *
 * A snapshot commits the root of the entries of the contract and their
 * number, at the height of the transaction that takes it; the members of
 * the migration read the entries at that height and take the root for the
 * root of the source state. The decommission follows the commit: each
 * member calls it on its own authority, and the contract refuses every
 * write from then on.
 *
 * Both calls are permissionless. They facilitate two steps of the
 * migration; they enforce nothing that the ledger did not: a caller that
 * is free to write the contract is free to decommission it.
 */

/// A write was attempted after the decommission.
error WriteAfterDecommission();

interface IMigrationCapable {
    /// A snapshot was taken: the root of the entries, their number, and the height of the transaction.
    event SnapshotTaken(bytes32 indexed root, uint256 entryCount, uint64 height);

    /// The contract was decommissioned, at the height of the transaction: no write follows.
    event Decommissioned(uint64 height);

    /**
     * Takes the snapshot of the state as it stands and records it, with the
     * height of the transaction. Refused after the decommission.
     */
    function snapshot() external returns (bytes32 root, uint256 entryCount);

    /** The last snapshot: its root, the number of its entries, and its height; zeros when none was taken. */
    function snapshotState() external view returns (bytes32 root, uint256 entryCount, uint64 height);

    /**
     * Decommissions the contract: every later write is refused. A call on
     * a decommissioned contract changes nothing.
     */
    function decommission() external;

    /** Whether the contract was decommissioned. */
    function isDecommissioned() external view returns (bool);
}
