// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title AresKvTree
 *
 * The Merkle tree over a string-key/string-value namespace, in the
 * construction of the protocol core's merkle.ts and of the ares-kv
 * chaincode's merkle.ts: a root computed here is the root the core
 * computes over the same entries.
 *
 * The core hashes text, not words:
 *
 *   valueHash = keccak256(abi.encodePacked("value|", value))
 *   leaf      = keccak256(abi.encodePacked("leaf|", key, "|", valueHash))
 *   parent    = keccak256(abi.encodePacked(hex(left), "|", hex(right)))
 *   emptyRoot = keccak256("leaf|empty")
 *
 * where hex() is the 64-character lowercase text of a digest. The entries
 * enter the tree in byte-wise lexicographic order of their keys, the order
 * of the core's sort over the keys of the plain-KV model; an odd node at a
 * level pairs with itself.
 *
 * AresKVStore and AresMigrationToken build their roots with this library.
 * The tree is not stored: a root is computed in full each time it is asked
 * for.
 */
library AresKvTree {
    /** The root of a namespace without entries. */
    function emptyRoot() internal pure returns (bytes32) {
        // The root of the protocol core over the same text (emptyMerkleRoot of merkle.ts).
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256("leaf|empty");
    }

    /** The leaf of an entry. */
    function leafHash(string memory key, string memory value) internal pure returns (bytes32) {
        // The two hashes of the protocol core over the same texts (merkleValueHash
        // and merkleLeafHash of merkle.ts): the text hashed is of a length that
        // only the concatenation knows, so it is written out before it is hashed.
        // forge-lint: disable-next-line(asm-keccak256)
        bytes32 valueHash = keccak256(abi.encodePacked("value|", value));
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encodePacked("leaf|", key, "|", toHexString(valueHash)));
    }

    /** The parent of two nodes. */
    function hashPair(bytes32 left, bytes32 right) internal pure returns (bytes32) {
        // The hash of the protocol core over the same texts (hashPair of merkle.ts).
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encodePacked(toHexString(left), "|", toHexString(right)));
    }

    /**
     * The root of the tree over the entries, taken in the order of their
     * sorted keys. `keys` and `values` are index-aligned.
     */
    function rootOf(string[] memory keys, string[] memory values) internal pure returns (bytes32) {
        (string[] memory sortedKeys, string[] memory sortedValues) = sort(keys, values);
        return rootOfSorted(sortedKeys, sortedValues);
    }

    /**
     * The root of the tree over the entries already in the order of their
     * sorted keys. The caller that holds the order spares the sort.
     */
    function rootOfSorted(string[] memory keys, string[] memory values)
        internal
        pure
        returns (bytes32)
    {
        uint256 count = keys.length;
        if (count == 0) {
            return emptyRoot();
        }
        bytes32[] memory level = new bytes32[](count);
        for (uint256 i = 0; i < count; i += 1) {
            level[i] = leafHash(keys[i], values[i]);
        }
        while (level.length > 1) {
            // Parents of the current level; an odd last node pairs with itself.
            bytes32[] memory next = new bytes32[]((level.length + 1) / 2);
            for (uint256 i = 0; i < level.length; i += 2) {
                bytes32 left = level[i];
                bytes32 right = i + 1 < level.length ? level[i + 1] : level[i];
                next[i / 2] = hashPair(left, right);
            }
            level = next;
        }
        return level[0];
    }

    /** The entries in the order of their sorted keys. */
    function sort(string[] memory keys, string[] memory values)
        internal
        pure
        returns (string[] memory sortedKeys, string[] memory sortedValues)
    {
        uint256[] memory order = sortedOrder(keys);
        sortedKeys = new string[](keys.length);
        sortedValues = new string[](keys.length);
        for (uint256 i = 0; i < order.length; i += 1) {
            sortedKeys[i] = keys[order[i]];
            sortedValues[i] = values[order[i]];
        }
    }

    /**
     * The positions of `keys` in byte-wise lexicographic order, the order
     * of the core's string sort over the keys of the plain-KV model.
     *
     * An insertion sort: its cost is quadratic in the number of keys. It
     * suits a namespace that a write refreshes, which stays small; a
     * contract with many entries orders them by a value it compares
     * (AresMigrationToken, by the value of the address) and hands the
     * sorted entries to rootOfSorted.
     */
    function sortedOrder(string[] memory keys) internal pure returns (uint256[] memory order) {
        order = new uint256[](keys.length);
        for (uint256 i = 0; i < order.length; i += 1) {
            order[i] = i;
        }
        for (uint256 i = 1; i < order.length; i += 1) {
            uint256 current = order[i];
            uint256 j = i;
            while (j > 0 && lessThan(keys[current], keys[order[j - 1]])) {
                order[j] = order[j - 1];
                j -= 1;
            }
            order[j] = current;
        }
    }

    /**
     * Whether `a` precedes `b`, byte by byte, the shorter one first when
     * one is a prefix of the other: the order of the core's string sort
     * over the ASCII keys of the plain-KV model.
     */
    function lessThan(string memory a, string memory b) internal pure returns (bool) {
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

    /**
     * The 64-character lowercase hexadecimal text of a digest, without a
     * 0x prefix.
     *
     * Every digest a root is built from is written out in this text, which
     * makes it the dear part of a root. The 64 digits of the digest are
     * therefore placed and turned into characters by operations on whole
     * words, 32 characters at a time, instead of one character at a time.
     */
    function toHexString(bytes32 digest) internal pure returns (string memory) {
        bytes memory out = new bytes(64);
        assembly ("memory-safe") {
            function spread(digits) -> places {
                // Sixteen digits, one per byte of the low half, to every other byte of a word.
                places := and(
                    or(digits, shl(64, digits)),
                    0x0000000000000000ffffffffffffffff0000000000000000ffffffffffffffff
                )
                places := and(
                    or(places, shl(32, places)),
                    0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff
                )
                places := and(
                    or(places, shl(16, places)),
                    0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff
                )
                places := and(
                    or(places, shl(8, places)),
                    0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff
                )
            }

            function characters(digits) -> text {
                // A digit is its character in every byte: 48 more below ten, 87 more from ten on.
                text := add(
                    digits,
                    0x3030303030303030303030303030303030303030303030303030303030303030
                )
                let fromTen := shr(
                    7,
                    and(
                        add(
                            text,
                            0x4646464646464646464646464646464646464646464646464646464646464646
                        ),
                        0x8080808080808080808080808080808080808080808080808080808080808080
                    )
                )
                text := add(text, mul(fromTen, 39))
            }

            // The low digit of every byte of the digest, and its high digit, one per byte.
            let digit := 0x0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f
            let low := and(digest, digit)
            let high := and(shr(4, digest), digit)
            let half := 0xffffffffffffffffffffffffffffffff
            // The first 16 bytes give the first 32 characters, high digit then low digit.
            mstore(
                add(out, 32),
                characters(or(shl(8, spread(shr(128, high))), spread(shr(128, low))))
            )
            // The last 16 bytes give the last 32.
            mstore(
                add(out, 64),
                characters(or(shl(8, spread(and(high, half))), spread(and(low, half))))
            )
        }
        return string(out);
    }
}
