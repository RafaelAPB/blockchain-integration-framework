// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {AresKvTree} from "./AresKvTree.sol";
import {IMigratable, WriteAfterDecommission, WriteWhileFrozen} from "./IMigratable.sol";

/**
 * @title AresMigrationToken
 *
 * The example asset of the migration: an ERC-20 token that implements
 * IMigratable (and its IMigrationCapable alias). The artifact ships it for
 * the local experiments; a deployment implements the interface for its own
 * contracts.
 *
 * A write costs a constant number of storage writes. The root of the
 * namespace is not refreshed by the writes: it is computed when it is
 * asked for (getAll, snapshot, root), over the holders of the token, with
 * the tree construction of the KV store (AresKvTree). AresKVStore, which
 * refreshes its root on every write, suits a namespace that stays small.
 *
 * The namespace of the token follows the wire format of the KV store: the
 * key of a holder is its address as text, lowercase and 0x-prefixed, and
 * its value is its balance as decimal text. The entries are in the order
 * of the sorted keys; texts of equal length sort as the values of the
 * addresses, which is how the token orders them.
 *
 * The token is minimal: no mint beyond the issuer's, no allowance beyond
 * approve and transferFrom, no hooks.
 */
contract AresMigrationToken is IMigratable {
    using AresKvTree for bytes32;

    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    error NotTheIssuer();
    error ZeroAddress();
    error InsufficientBalance();
    error InsufficientAllowance();

    /** The account that mints. */
    address private immutable _ISSUER;

    uint256 private _totalSupply;
    mapping(address => uint256) private _balances;
    mapping(address => mapping(address => uint256)) private _allowances;

    /** The holders, each at the position its index names: one that leaves is replaced by the last one. */
    address[] private _holders;
    mapping(address => uint256) private _holderIndex; // 1-based; 0 = absent

    /** The active freeze, while the token is paused for migration. */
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

    constructor(address issuer) {
        if (issuer == address(0)) {
            revert ZeroAddress();
        }
        _ISSUER = issuer;
    }

    // ---- ERC-20 ---------------------------------------------------------------

    function name() external pure returns (string memory) {
        return "Ares Migration Token";
    }

    function symbol() external pure returns (string memory) {
        return "AMT";
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function totalSupply() external view returns (uint256) {
        return _totalSupply;
    }

    function balanceOf(address holder) external view returns (uint256) {
        return _balances[holder];
    }

    function allowance(address owner, address spender) external view returns (uint256) {
        return _allowances[owner][spender];
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        _requireWritable();
        _allowances[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        _requireWritable();
        uint256 allowed = _allowances[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) {
                revert InsufficientAllowance();
            }
            unchecked {
                _allowances[from][msg.sender] = allowed - amount;
            }
        }
        _transfer(from, to, amount);
        return true;
    }

    /** Mints `amount` to `to`, in the issuer's name. */
    function mint(address to, uint256 amount) external {
        if (msg.sender != _ISSUER) {
            revert NotTheIssuer();
        }
        _requireWritable();
        if (to == address(0)) {
            revert ZeroAddress();
        }
        _totalSupply += amount;
        _balances[to] += amount;
        _addHolder(to);
        emit Transfer(address(0), to, amount);
    }

    function _transfer(address from, address to, uint256 amount) private {
        _requireWritable();
        if (from == address(0) || to == address(0)) {
            revert ZeroAddress();
        }
        uint256 balance = _balances[from];
        if (balance < amount) {
            revert InsufficientBalance();
        }
        _balances[from] = balance - amount;
        // A holder whose balance reaches zero leaves the namespace.
        if (_balances[from] == 0) {
            _removeHolder(from);
        }
        _balances[to] += amount;
        _addHolder(to);
        emit Transfer(from, to, amount);
    }

    // ---- the holders ----------------------------------------------------------

    /** The number of holders: the entries of the namespace. */
    function holderCount() external view returns (uint256) {
        return _holders.length;
    }

    /** The holders, in the order they came to hold. */
    function holders() external view returns (address[] memory) {
        return _holders;
    }

    function _addHolder(address holder) private {
        if (_holderIndex[holder] == 0) {
            _holderIndex[holder] = _holders.length + 1;
            _holders.push(holder);
        }
    }

    /** The last holder takes the place of the one that leaves. */
    function _removeHolder(address holder) private {
        uint256 index = _holderIndex[holder] - 1;
        address last = _holders[_holders.length - 1];
        if (last != holder) {
            _holders[index] = last;
            _holderIndex[last] = index + 1;
        }
        _holders.pop();
        delete _holderIndex[holder];
    }

    // ---- the namespace --------------------------------------------------------

    /**
     * The namespace of the token in the wire format of the KV store: the
     * key of every holder and its value, index-aligned in the order of the
     * sorted keys, and the root of the tree over them as hexadecimal text,
     * without a 0x prefix.
     */
    function getAll()
        external
        view
        returns (string[] memory keys, string[] memory values, string memory rootHex)
    {
        (keys, values) = _entries();
        rootHex = AresKvTree.rootOfSorted(keys, values).toHexString();
    }

    /** The root of the namespace as it stands, as a word. */
    function root() external view returns (bytes32) {
        (string[] memory keys, string[] memory values) = _entries();
        return AresKvTree.rootOfSorted(keys, values);
    }

    function _entries() private view returns (string[] memory keys, string[] memory values) {
        address[] memory sorted = _sortedHolders(_holders);
        keys = new string[](sorted.length);
        values = new string[](sorted.length);
        for (uint256 i = 0; i < sorted.length; i += 1) {
            keys[i] = _keyOf(sorted[i]);
            values[i] = _toDecimal(_balances[sorted[i]]);
        }
    }

    /**
     * The holders by the value of their addresses, ascending: the order of
     * the byte-wise sort of their keys. A merge sort, over memory: runs of
     * a doubling width merge two by two from one array into the other.
     */
    function _sortedHolders(address[] memory unsorted) private pure returns (address[] memory sorted) {
        sorted = unsorted;
        if (sorted.length < 2) {
            return sorted;
        }
        address[] memory other = new address[](sorted.length);
        // In memory an array holds its length in its first word, then one word per element.
        assembly ("memory-safe") {
            let from := sorted
            let to := other
            let count := mload(from)
            for { let width := 1 } lt(width, count) { width := mul(width, 2) } {
                for { let start := 0 } lt(start, count) { start := add(start, mul(width, 2)) } {
                    // The two runs of the width, [start, middle) and [middle, end).
                    let middle := add(start, width)
                    if gt(middle, count) { middle := count }
                    let end := add(start, mul(width, 2))
                    if gt(end, count) { end := count }
                    let left := start
                    let right := middle
                    let at := start
                    for { } and(lt(left, middle), lt(right, end)) { } {
                        let a := mload(add(from, mul(add(left, 1), 32)))
                        let b := mload(add(from, mul(add(right, 1), 32)))
                        // 1 when the right address is the smaller one, 0 otherwise.
                        let fromRight := lt(b, a)
                        mstore(
                            add(to, mul(add(at, 1), 32)),
                            add(mul(fromRight, b), mul(iszero(fromRight), a))
                        )
                        right := add(right, fromRight)
                        left := add(left, iszero(fromRight))
                        at := add(at, 1)
                    }
                    // What remains of one run follows as it is.
                    for { } lt(left, middle) { left := add(left, 1) } {
                        mstore(add(to, mul(add(at, 1), 32)), mload(add(from, mul(add(left, 1), 32))))
                        at := add(at, 1)
                    }
                    for { } lt(right, end) { right := add(right, 1) } {
                        mstore(add(to, mul(add(at, 1), 32)), mload(add(from, mul(add(right, 1), 32))))
                        at := add(at, 1)
                    }
                }
                let swap := from
                from := to
                to := swap
            }
            sorted := from
        }
    }

    /** The key of a holder: its address as lowercase text, 0x-prefixed. */
    function _keyOf(address holder) private pure returns (string memory) {
        bytes memory hexText = bytes(bytes32(uint256(uint160(holder))).toHexString());
        bytes memory prefix = "0x";
        bytes memory out = new bytes(42);
        // "0x", then the last 40 characters of the text: the address is the low 20 bytes of the word.
        // The text is copied in two words, the later one first: where they overlap, the earlier stands.
        assembly ("memory-safe") {
            mstore(add(out, 32), mload(add(prefix, 32)))
            mstore(add(out, 34), mload(add(hexText, 56)))
            mstore(add(out, 42), mload(add(hexText, 64)))
        }
        return string(out);
    }

    /** The number of decimal digits of an amount. */
    function _digitsOf(uint256 amount) private pure returns (uint256 digits) {
        assembly ("memory-safe") {
            for { let rest := amount } rest { rest := div(rest, 10) } {
                digits := add(digits, 1)
            }
        }
    }

    /** The decimal text of an amount. */
    function _toDecimal(uint256 amount) private pure returns (string memory) {
        if (amount == 0) {
            return "0";
        }
        bytes memory out = new bytes(_digitsOf(amount));
        // The digits are written from the last: each is what remains by ten of what is left.
        assembly ("memory-safe") {
            let at := add(out, add(32, mload(out)))
            for { let left := amount } left { left := div(left, 10) } {
                at := sub(at, 1)
                mstore8(at, add(48, mod(left, 10)))
            }
        }
        return string(out);
    }

    // ---- IMigratable ----------------------------------------------------------

    function freeze() external override {
        _requireNotDecommissioned();
        if (_freeze.active) {
            return;
        }
        _freeze = Freeze({height: uint64(block.number), active: true});
        emit Frozen(_freeze.height);
    }

    function unfreeze() external override {
        _requireNotDecommissioned();
        if (!_freeze.active) {
            return;
        }
        delete _freeze;
        emit Unfrozen(uint64(block.number));
    }

    function isFrozen() external view override returns (bool) {
        return _freeze.active;
    }

    /** The height at which the token was frozen; 0 while open or once decommissioned. */
    function freezeHeight() external view returns (uint64) {
        return _freeze.height;
    }

    function snapshot() external override returns (bytes32 root_, uint256 entryCount) {
        _requireNotDecommissioned();
        (string[] memory keys, string[] memory values) = _entries();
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
        delete _freeze;
        _decommission = Decommission({height: uint64(block.number), done: true});
        emit Decommissioned(_decommission.height);
    }

    function isDecommissioned() external view override returns (bool) {
        return _decommission.done;
    }

    /** The height at which the token was decommissioned; 0 while it is not. */
    function decommissionHeight() external view returns (uint64) {
        return _decommission.height;
    }

    function _requireWritable() private view {
        _requireNotDecommissioned();
        if (_freeze.active) {
            revert WriteWhileFrozen();
        }
    }

    function _requireNotDecommissioned() private view {
        if (_decommission.done) {
            revert WriteAfterDecommission();
        }
    }
}
