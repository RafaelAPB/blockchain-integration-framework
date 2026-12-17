// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title IMigratedState
 *
 * Consumer-facing read interface exposed by an Ares target migrator
 * (`AresEscrow`) once `commit()` has made the staged plan final.
 *
 * Target application contracts (such as `AresMigratedToken`) depend only on
 * `IMigratedState` rather than on staging/approval internals:
 *   - at `Packed` (`0`), and at `PackedDigest` (`2`) once an entry is claimed,
 *     `finalGet(key)` serves the committed plaintext value bytes;
 *   - at `Digest` (`1`), `finalGet(key)` holds the 32-byte plan leaf digest
 *     and `finalVerify(key, layer, value)` verifies a caller-supplied
 *     plaintext `(layer, value)` opening against that committed leaf in O(1).
 *
 * Enumeration helpers (`finalCount`, `finalKeyAt`) remain views of `AresEscrow`
 * outside this interface: applications look up keys, while evidence enumerates.
 */
interface IMigratedState {
    /** True once the migrator has executed its single `commit()`. */
    function isCommitted() external view returns (bool);

    /** Storage granularity code: 0 Packed, 1 Digest, 2 PackedDigest. */
    function granularity() external view returns (uint8);

    /** Immutable commit record `(c*, d*, approvers, transactionCount)`; reverts before commit. */
    function commitRecord()
        external
        view
        returns (bytes32 cStar, bytes32 dStar, address[] memory approvers, uint256 transactionCount);

    /** Final bytes stored for `key` (empty before commit or when absent/unclaimed). */
    function finalGet(bytes calldata key) external view returns (bytes memory);

    /** True once `commit()` has executed and `key` has a final (or claimed) entry. */
    function finalHas(bytes calldata key) external view returns (bool);

    /**
     * Verifies in O(1) that `(key, layer, value)` matches the committed final
     * entry across all three granularities (value equality at Packed and
     * claimed PackedDigest; leaf-digest opening at Digest).
     */
    function finalVerify(bytes calldata key, uint32 layer, bytes calldata value) external view returns (bool);
}
