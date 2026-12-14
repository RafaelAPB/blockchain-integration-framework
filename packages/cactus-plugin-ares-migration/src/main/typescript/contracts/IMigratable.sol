// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title IMigratable
 *
 * What a contract implements to take part in a migration as the source of
 * a scope: it pauses and resumes its write path around a migration, takes a
 * snapshot of its state, and closes its write path for good once the target
 * has committed.
 *
 * `freeze()` pauses application writes (`WriteWhileFrozen`) while keeping
 * `snapshot()` and `decommission()` callable; `unfreeze()` resumes writes if
 * the migration aborts before target commit.
 *
 * A snapshot commits the root of the entries of the contract and their
 * number, at the height of the transaction that takes it; the members of
 * the migration read the entries at that height and take the root for the
 * root of the source state. After the target commit the PoC driver asks
 * the source anchor to decommission once, not once per member; once
 * decommissioned, neither writes nor `unfreeze()` can reopen the contract.
 *
 * This interface does not prescribe access control. In the example token
 * and store the lifecycle calls are permissionless: even an account with no
 * write authority can freeze or close the source. Deployments must define
 * their own policy.
 */

/// A write was attempted while the contract is frozen.
error WriteWhileFrozen();

/// A write or lifecycle transition was attempted after the decommission.
error WriteAfterDecommission();

interface IMigratable {
    /// The contract was frozen, at the height of the transaction: application writes are paused.
    event Frozen(uint64 height);

    /// The contract was unfrozen, at the height of the transaction: application writes resume.
    event Unfrozen(uint64 height);

    /// A snapshot was taken: the root of the entries, their number, and the height of the transaction.
    event SnapshotTaken(bytes32 indexed root, uint256 entryCount, uint64 height);

    /// The contract was decommissioned, at the height of the transaction: no write or unfreeze follows.
    event Decommissioned(uint64 height);

    /**
     * Freezes the contract: application writes are refused until unfreeze(),
     * while snapshot() and decommission() remain callable. A call on a
     * frozen contract changes nothing. Refused after the decommission.
     */
    function freeze() external;

    /**
     * Unfreezes a frozen contract so application writes resume. A call on
     * an open contract changes nothing. Refused after the decommission.
     */
    function unfreeze() external;

    /** Whether the contract is currently frozen (paused for migration, not decommissioned). */
    function isFrozen() external view returns (bool);

    /**
     * Takes the snapshot of the state as it stands and records it, with the
     * height of the transaction. Allowed while open or frozen; refused after
     * the decommission.
     */
    function snapshot() external returns (bytes32 root, uint256 entryCount);

    /** The last snapshot: its root, the number of its entries, and its height; zeros when none was taken. */
    function snapshotState() external view returns (bytes32 root, uint256 entryCount, uint64 height);

    /**
     * Decommissions the contract: every later write, freeze, unfreeze, or
     * snapshot is refused. A call on a decommissioned contract changes
     * nothing.
     */
    function decommission() external;

    /** Whether the contract was decommissioned. */
    function isDecommissioned() external view returns (bool);
}
