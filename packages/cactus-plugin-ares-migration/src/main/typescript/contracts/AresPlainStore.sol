// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title AresPlainStore
 *
 * The store of the Ares migration evaluation's single-operator baseline: a
 * string-key/string-value namespace and nothing else. There is no owner, no
 * list of keys, no Merkle root and no lifecycle: a put writes the value of
 * the key and, the first time only, one marker for the key, which is how
 * the count of the keys is kept. It is the least a store can do, so that
 * the baseline measures what it costs a trusted operator to write the state
 * once, and not the bookkeeping of a store that does more (AresKVStore
 * rebuilds a Merkle root over every key on every write).
 *
 * The marker tells a key that was written from one that was not, whatever
 * the value: an empty value is a value. The count of the keys and the count
 * of the puts share one slot, so that a put writes them in one write.
 */
contract AresPlainStore {
    mapping(string => string) private _values;
    mapping(string => bool) private _present; // the marker of a key
    // Both tallies are uint128 and share one slot.
    uint128 private _count;
    uint128 private _puts;

    event Put(string indexed key);

    error EmptyKey();

    /**
     * Writes one key. The first put of a key counts the key; every put
     * counts as a put. A second put of a key replaces its value.
     */
    function put(string calldata key, string calldata value) external {
        if (bytes(key).length == 0) {
            revert EmptyKey();
        }
        if (!_present[key]) {
            _present[key] = true;
            _count += 1;
        }
        _values[key] = value;
        _puts += 1;
        emit Put(key);
    }

    /** The value of a key: the empty string when the key was never written. */
    function get(string calldata key) external view returns (string memory) {
        return _values[key];
    }

    /** The number of distinct keys written. */
    function count() external view returns (uint256) {
        return _count;
    }

    /** The number of puts, a second put of a key included. */
    function puts() external view returns (uint256) {
        return _puts;
    }
}
