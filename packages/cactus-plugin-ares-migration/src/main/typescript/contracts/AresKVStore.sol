// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {AresKvTree} from "./AresKvTree.sol";
import {IMigratable, WriteAfterDecommission, WriteWhileFrozen} from "./IMigratable.sol";

/**
 * @title AresKVStore
 *
 * The KV-store role of the Ares migration evaluation's plain-KV asset model:
 * a string-key/string-value namespace whose contract-maintained Merkle
 * root is refreshed on every write, implementing IMigratable (and its
 * IMigrationCapable alias).
 *
 * The root is the root of the protocol core's merkle.ts and of the ares-kv
 * chaincode's merkle.ts over the same entries: AresKvTree builds it, over
 * the entries in the order of the sorted keys.
 *
 * The tree is rebuilt in full on every write, and the sort is quadratic:
 * O(n^2) per transaction at worst, an accepted cost for the small
 * namespaces a write refreshes. A namespace of many entries is held by a
 * contract that computes its root when asked (AresMigrationToken).
 *
 * The store implements IMigratable: freeze() pauses puts ("FROZEN") and
 * unfreeze() resumes them ("OPEN"), snapshot() commits the root and the
 * number of the entries at the height of the transaction (while open or
 * frozen), and decommission() closes the namespace for good ("MIGRATED").
 */
contract AresKVStore is IMigratable {
    using AresKvTree for bytes32;

    string private constant STATUS_OPEN = "OPEN";
    string private constant STATUS_FROZEN = "FROZEN";
    string private constant STATUS_MIGRATED = "MIGRATED";

    string[] private _keys;
    mapping(string => string) private _values;
    mapping(string => uint256) private _keyIndex; // 1-based; 0 = absent
    string private _root; // hex string (64 chars), no 0x prefix
    string private _status = STATUS_OPEN;

    /** The active freeze, while the store is paused for migration. */
    struct Freeze {
        uint64 height;
        bool active;
    }

    Freeze private _freeze;

    /** The last snapshot. */
    struct Snapshot {
        bytes32 root;
        uint256 entryCount;
        uint64 height;
        bool taken;
    }

    Snapshot private _snapshot;

    /** The decommission, once called. */
    struct Decommission {
        uint64 height;
        bool done;
    }

    Decommission private _decommission;

    event Put(string indexed key); // indexed via keccak of the raw string
    event RootRefreshed(string root);

    error NamespaceMigrated();
    error EmptyKey();

    /** Writes one key and refreshes the namespace Merkle root. */
    function put(string calldata key, string calldata value) external {
        if (_decommission.done) {
            revert NamespaceMigrated();
        }
        if (_freeze.active) {
            revert WriteWhileFrozen();
        }
        if (bytes(key).length == 0) {
            revert EmptyKey();
        }
        if (_keyIndex[key] == 0) {
            _keyIndex[key] = _keys.length + 1;
            _keys.push(key);
        }
        _values[key] = value;
        _refreshRoot();
        emit Put(key);
    }

    /** Reads one key (empty string when absent). */
    function get(string calldata key) external view returns (string memory) {
        return _values[key];
    }

    /**
     * Returns every key, every value (index-aligned), and the root: the
     * reader-side wire format of getAll. Keys and values are in the order
     * of the sorted keys, and are returned as arrays because Solidity
     * cannot return dynamic mappings.
     */
    function getAll()
        external
        view
        returns (string[] memory keys, string[] memory values, string memory rootHex)
    {
        (keys, values) = _entries();
        (keys, values) = AresKvTree.sort(keys, values);
        return (keys, values, _root);
    }

    /** The contract-maintained namespace Merkle root (hex, no 0x prefix); empty until the first write. */
    function root() external view returns (string memory) {
        return _root;
    }

    /** Namespace lifecycle: "OPEN", "FROZEN" (paused), or "MIGRATED" (decommissioned). */
    function status() external view returns (string memory) {
        return _status;
    }

    // ---- IMigratable ----------------------------------------------------------

    function freeze() external override {
        if (_decommission.done) {
            revert WriteAfterDecommission();
        }
        if (_freeze.active) {
            return;
        }
        _status = STATUS_FROZEN;
        _freeze = Freeze({height: uint64(block.number), active: true});
        emit Frozen(_freeze.height);
    }

    function unfreeze() external override {
        if (_decommission.done) {
            revert WriteAfterDecommission();
        }
        if (!_freeze.active) {
            return;
        }
        _status = STATUS_OPEN;
        delete _freeze;
        emit Unfrozen(uint64(block.number));
    }

    function isFrozen() external view override returns (bool) {
        return _freeze.active;
    }

    /** The height at which the store was frozen; 0 while open or once decommissioned. */
    function freezeHeight() external view returns (uint64) {
        return _freeze.height;
    }

    function snapshot() external override returns (bytes32 root_, uint256 entryCount) {
        if (_decommission.done) {
            revert WriteAfterDecommission();
        }
        (string[] memory keys, string[] memory values) = _entries();
        (keys, values) = AresKvTree.sort(keys, values);
        root_ = AresKvTree.rootOfSorted(keys, values);
        entryCount = keys.length;
        _snapshot = Snapshot({root: root_, entryCount: entryCount, height: uint64(block.number), taken: true});
        emit SnapshotTaken(root_, entryCount, _snapshot.height);
    }

    function snapshotState()
        external
        view
        override
        returns (bytes32 root_, uint256 entryCount, uint64 height)
    {
        return (_snapshot.root, _snapshot.entryCount, _snapshot.height);
    }

    function decommission() external override {
        // Called again, by another member: the write path is closed already.
        if (_decommission.done) {
            return;
        }
        _close();
    }

    function isDecommissioned() external view override returns (bool) {
        return _decommission.done;
    }

    /** The height at which the store was decommissioned; 0 while it is not. */
    function decommissionHeight() external view returns (uint64) {
        return _decommission.height;
    }

    /** Closes the namespace for good: no write or unfreeze follows. */
    function _close() private {
        delete _freeze;
        _status = STATUS_MIGRATED;
        _decommission = Decommission({height: uint64(block.number), done: true});
        emit Decommissioned(_decommission.height);
    }

    // ---- the namespace and its root -------------------------------------------

    /** The namespace in memory: every key and every value, in the order the keys were written. */
    function _entries() private view returns (string[] memory keys, string[] memory values) {
        keys = new string[](_keys.length);
        values = new string[](_keys.length);
        for (uint256 i = 0; i < keys.length; i += 1) {
            keys[i] = _keys[i];
            values[i] = _values[keys[i]];
        }
    }

    function _refreshRoot() private {
        (string[] memory keys, string[] memory values) = _entries();
        (keys, values) = AresKvTree.sort(keys, values);
        _root = AresKvTree.rootOfSorted(keys, values).toHexString();
        emit RootRefreshed(_root);
    }
}
