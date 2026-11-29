// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title AresKVStore
 *
 * The KV-store role of the Ares migration evaluation's plain-KV asset model
 * A string-key/string-value namespace whose contract-maintained
 * Merkle root is refreshed on every write, plus a burn-on-source freeze().
 *
 * The tree construction is byte-identical to the protocol core's merkle.ts
 * and the ares-kv chaincode's merkle.ts (keccak256 over ASCII-hex digests):
 *
 *   valueHash = keccak256(abi.encodePacked("value|", value))
 *   leaf      = keccak256(abi.encodePacked("leaf|", key, "|", valueHash))
 *   parent    = keccak256(abi.encodePacked(left, "|", right))
 *   emptyRoot = keccak256("leaf|empty")
 *
 * Keys are processed in sorted order (keccak of the concatenated hex-string
 * keys); an odd node at a level is paired with itself. The root is rebuilt
 * in full on every write: O(n) per transaction, an accepted MVP cost.
 */
contract AresKVStore {
    string private constant STATUS_OPEN = "OPEN";
    string private constant STATUS_MIGRATED = "MIGRATED";

    string[] private _keys;
    mapping(string => string) private _values;
    mapping(string => uint256) private _keyIndex; // 1-based; 0 = absent
    string private _root; // hex string (64 chars), no 0x prefix
    string private _status = STATUS_OPEN;

    event Put(string indexed key); // indexed via keccak of the raw string
    event RootRefreshed(string root);
    event Frozen();

    error NamespaceMigrated();
    error EmptyKey();

    /** Writes one key and refreshes the namespace Merkle root. */
    function put(string calldata key, string calldata value) external {
        if (keccak256(bytes(_status)) == keccak256(bytes(STATUS_MIGRATED))) {
            revert NamespaceMigrated();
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
     * reader-side wire format of getAll. Values and keys are returned as
     * arrays because Solidity cannot return dynamic mappings.
     */
    function getAll()
        external
        view
        returns (string[] memory keys, string[] memory values, string memory rootHex)
    {
        keys = new string[](_keys.length);
        values = new string[](_keys.length);
        uint256[] memory order = _sortedOrder();
        for (uint256 i = 0; i < order.length; i += 1) {
            keys[i] = _keys[order[i]];
            values[i] = _values[_keys[order[i]]];
        }
        return (keys, values, _root);
    }

    /** The contract-maintained namespace Merkle root (hex, no 0x prefix). */
    function root() external view returns (string memory) {
        return _root;
    }

    /** Namespace lifecycle: "OPEN" or "MIGRATED" (post-freeze). */
    function status() external view returns (string memory) {
        return _status;
    }

    /**
     * Burn-on-source: marks the namespace MIGRATED and refuses further
     * writes. Irreversible by construction (no un-freeze path exists).
     */
    function freeze() external {
        if (keccak256(bytes(_status)) == keccak256(bytes(STATUS_MIGRATED))) {
            revert NamespaceMigrated();
        }
        _status = STATUS_MIGRATED;
        emit Frozen();
    }

    // ---- Merkle tree over the namespace --------------------------------

    /**
     * Byte-wise lexicographic order, replicating the protocol core's JS
     * string sort (code-unit order; identical for the plain-KV model's
     * ASCII keys). The tree's leaf order must match the core exactly or the
     * roots diverge.
     */
    function _lessThan(
        string memory a,
        string memory b
    ) private pure returns (bool) {
        bytes memory ba = bytes(a);
        bytes memory bb = bytes(b);
        uint256 n = ba.length < bb.length ? ba.length : bb.length;
        for (uint256 i = 0; i < n; i += 1) {
            if (ba[i] != bb[i]) {
                return uint8(ba[i]) < uint8(bb[i]);
            }
        }
        return ba.length < bb.length;
    }

    function _sortedOrder() private view returns (uint256[] memory order) {
        order = new uint256[](_keys.length);
        for (uint256 i = 0; i < order.length; i += 1) {
            order[i] = i;
        }
        // Insertion sort by key (namespace sizes of the evaluation are small;
        // TODO-MVP: replace with an off-chain-sorted key list if needed).
        for (uint256 i = 1; i < order.length; i += 1) {
            uint256 current = order[i];
            uint256 j = i;
            while (
                j > 0 && _lessThan(_keys[current], _keys[order[j - 1]])
            ) {
                order[j] = order[j - 1];
                j -= 1;
            }
            order[j] = current;
        }
    }

    function _emptyRoot() private pure returns (bytes32) {
        return keccak256("leaf|empty");
    }

    function _leafHash(
        string memory key,
        string memory value
    ) private pure returns (bytes32) {
        // The core hashes the HEX-STRING digests ("leaf|k|<64 hex chars>"),
        // so the value hash must be hex-encoded before it enters the leaf.
        bytes32 valueHash = keccak256(abi.encodePacked("value|", value));
        return
            keccak256(
                abi.encodePacked("leaf|", key, "|", _toHexString(valueHash))
            );
    }

    function _hashPair(bytes32 left, bytes32 right) private pure returns (bytes32) {
        // The core hashes the "hex(left)|hex(right)" ASCII string.
        return
            keccak256(
                abi.encodePacked(
                    _toHexString(left),
                    "|",
                    _toHexString(right)
                )
            );
    }

    function _refreshRoot() private {
        if (_keys.length == 0) {
            _root = _toHexString(_emptyRoot());
            emit RootRefreshed(_root);
            return;
        }
        uint256[] memory order = _sortedOrder();
        bytes32[] memory level = new bytes32[](order.length);
        for (uint256 i = 0; i < order.length; i += 1) {
            level[i] = _leafHash(_keys[order[i]], _values[_keys[order[i]]]);
        }
        while (level.length > 1) {
            // Parents of the current level; odd last node pairs with itself.
            uint256 parentCount = (level.length + 1) / 2;
            bytes32[] memory next = new bytes32[](parentCount);
            for (uint256 i = 0; i < level.length; i += 2) {
                bytes32 left = level[i];
                bytes32 right = i + 1 < level.length ? level[i + 1] : level[i];
                next[i / 2] = _hashPair(left, right);
            }
            level = next;
        }
        _root = _toHexString(level[0]);
        emit RootRefreshed(_root);
    }

    function _toHexString(bytes32 digest) private pure returns (string memory) {
        bytes memory alphabet = "0123456789abcdef";
        bytes memory out = new bytes(64);
        for (uint256 i = 0; i < 32; i += 1) {
            out[i * 2] = alphabet[uint8(digest[i]) >> 4];
            out[i * 2 + 1] = alphabet[uint8(digest[i]) & 0x0f];
        }
        return string(out);
    }
}
