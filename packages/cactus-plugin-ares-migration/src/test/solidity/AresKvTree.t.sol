// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {AresKVStore} from "../../main/typescript/contracts/AresKVStore.sol";
import {AresKvTree} from "../../main/typescript/contracts/AresKvTree.sol";
import {AresMigrationToken} from "../../main/typescript/contracts/AresMigrationToken.sol";
import {IMigratable, WriteAfterDecommission, WriteWhileFrozen} from "../../main/typescript/contracts/IMigratable.sol";
import {IMigrationCapable} from "../../main/typescript/contracts/IMigrationCapable.sol";

import {Test} from "./AresEscrow.t.sol";

/**
 * Tests of the tree over a namespace, of the KV store that refreshes its
 * root on every write, and of the example token that computes its root
 * when it is asked for.
 *
 * The roots are checked against roots the protocol core computed over the
 * same entries (buildMerkleTree of merkle.ts): the constants below are its
 * output, so that a root computed here is the core's. The node suites
 * check the same against the core itself.
 */

/** The events the tests expect, as IMigratable declare them. */
abstract contract CapabilityEvents {
    event Frozen(uint64 height);
    event Unfrozen(uint64 height);
    event SnapshotTaken(bytes32 indexed root, uint256 entryCount, uint64 height);
    event Decommissioned(uint64 height);
    event Measured(string what, uint256 value);
}

contract AresKvTreeTest is Test {
    using AresKvTree for bytes32;

    // Roots the protocol core computed (buildMerkleTree of merkle.ts).
    bytes32 internal constant EMPTY_ROOT = 0x2dd3331b6e2d74ac0fced7df7af0c7b70e4546e7c8855ac4bc1646db011ae4f4;
    bytes32 internal constant ONE_ROOT = 0x30bc224b894e587de5ded42447a66cd82d37b0e52dce580c33dd2e5011e7ffc4;
    bytes32 internal constant FIVE_ROOT = 0x9bb7d9b1fb27baf5abc7f1a2be27f7f4f2280e6420e9fb2d7334794404fad1bb;
    bytes32 internal constant EIGHT_ROOT = 0xfbe9822f68b786fa0a7b54197b98fb327bc36b3b13d278a52bc09ae9fcca9ea1;

    function _one() internal pure returns (string[] memory keys, string[] memory values) {
        keys = new string[](1);
        keys[0] = "a";
        values = new string[](1);
        values[0] = "1";
    }

    /** Five entries, {a: 1, b: 2, c: 3, d: 4, e: 5}, given in an order that is not the sorted one. */
    function _five(bool reversed) internal pure returns (string[] memory keys, string[] memory values) {
        string[5] memory givenKeys = ["e", "a", "c", "b", "d"];
        string[5] memory givenValues = ["5", "1", "3", "2", "4"];
        keys = new string[](5);
        values = new string[](5);
        for (uint256 i = 0; i < 5; i += 1) {
            keys[i] = givenKeys[reversed ? 4 - i : i];
            values[i] = givenValues[reversed ? 4 - i : i];
        }
    }

    /** The letter of the alphabet at `position`, from 0. */
    function _letter(uint256 position) internal pure returns (string memory) {
        bytes memory alphabet = "abcdefghijklmnopqrstuvwxyz";
        return string(abi.encodePacked(alphabet[position]));
    }

    /** Whether two texts are the same: strings are compared by their hashes. */
    function _sameText(string memory left, string memory right) internal pure returns (bool) {
        return keccak256(bytes(left)) == keccak256(bytes(right));
    }

    function test_TheRootsAreTheOnesOfTheCore() public pure {
        assertEq(AresKvTree.emptyRoot(), EMPTY_ROOT);
        assertEq(AresKvTree.rootOf(new string[](0), new string[](0)), EMPTY_ROOT);
        assertEq(AresKvTree.rootOfSorted(new string[](0), new string[](0)), EMPTY_ROOT);
        {
            (string[] memory keys, string[] memory values) = _one();
            assertEq(AresKvTree.rootOf(keys, values), ONE_ROOT);
            // One entry is its own root: nothing to pair.
            assertEq(AresKvTree.rootOf(keys, values), AresKvTree.leafHash("a", "1"));
        }
        {
            (string[] memory keys, string[] memory values) = _five(false);
            assertEq(AresKvTree.rootOf(keys, values), FIVE_ROOT);
        }
        {
            (string[] memory keys, string[] memory values) = _five(true);
            assertEq(AresKvTree.rootOf(keys, values), FIVE_ROOT);
        }
    }

    function test_TheRootOfEightEntriesIsTheOneOfTheCore() public pure {
        // {a: 1, ..., h: 8}, given in another order than the sorted one.
        string[8] memory givenKeys = ["h", "a", "d", "b", "g", "c", "f", "e"];
        string[8] memory givenValues = ["8", "1", "4", "2", "7", "3", "6", "5"];
        string[] memory keys = new string[](8);
        string[] memory values = new string[](8);
        for (uint256 i = 0; i < 8; i += 1) {
            keys[i] = givenKeys[i];
            values[i] = givenValues[i];
        }
        assertEq(AresKvTree.rootOf(keys, values), EIGHT_ROOT);
        // Sorted by hand, the same root comes to rootOfSorted without a sort.
        string[] memory sortedKeys = new string[](8);
        string[] memory sortedValues = new string[](8);
        for (uint256 i = 0; i < 8; i += 1) {
            sortedKeys[i] = _letter(i);
            sortedValues[i] = vm.toString(i + 1);
        }
        assertEq(AresKvTree.rootOfSorted(sortedKeys, sortedValues), EIGHT_ROOT);
    }

    function test_TheOrderTheEntriesAreGivenInDoesNotMatter() public pure {
        (string[] memory keys, string[] memory values) = _five(false);
        bytes32 root = AresKvTree.rootOf(keys, values);
        (string[] memory otherKeys, string[] memory otherValues) = _five(true);
        assertEq(AresKvTree.rootOf(otherKeys, otherValues), root);
        // The sort hands the entries to rootOfSorted, which returns the same root.
        (string[] memory sortedKeys, string[] memory sortedValues) = AresKvTree.sort(keys, values);
        assertEq(AresKvTree.rootOfSorted(sortedKeys, sortedValues), root);
        (sortedKeys, sortedValues) = AresKvTree.sort(otherKeys, otherValues);
        assertEq(AresKvTree.rootOfSorted(sortedKeys, sortedValues), root);
    }

    function test_SortOrdersKeysByteByByteAndKeepsTheValuesWithThem() public pure {
        string[] memory keys = new string[](6);
        keys[0] = "b";
        keys[1] = "a";
        keys[2] = "ab";
        keys[3] = "B";
        keys[4] = "aa";
        keys[5] = "0x1";
        string[] memory values = new string[](6);
        for (uint256 i = 0; i < 6; i += 1) {
            values[i] = keys[i];
        }
        string[] memory expected = new string[](6);
        expected[0] = "0x1";
        expected[1] = "B";
        expected[2] = "a";
        expected[3] = "aa";
        expected[4] = "ab";
        expected[5] = "b";
        (string[] memory sortedKeys, string[] memory sortedValues) = AresKvTree.sort(keys, values);
        for (uint256 i = 0; i < 6; i += 1) {
            assertEq(sortedKeys[i], expected[i]);
            assertEq(sortedValues[i], expected[i]);
        }
        // A prefix precedes its extensions, and a capital letter precedes the small ones.
        assertTrue(AresKvTree.lessThan("a", "ab"));
        assertTrue(AresKvTree.lessThan("B", "a"));
        assertFalse(AresKvTree.lessThan("a", "a"));
    }

    /** The text of a digest as it was first written: one character at a time, through the alphabet. */
    function _referenceHex(bytes32 digest) private pure returns (string memory) {
        bytes memory alphabet = "0123456789abcdef";
        bytes memory out = new bytes(64);
        for (uint256 i = 0; i < 32; i += 1) {
            out[i * 2] = alphabet[uint8(digest[i]) >> 4];
            out[i * 2 + 1] = alphabet[uint8(digest[i]) & 0x0f];
        }
        return string(out);
    }

    function testFuzz_TheTextIsTheOneWrittenOneCharacterAtATime(bytes32 digest) public pure {
        assertEq(AresKvTree.toHexString(digest), _referenceHex(digest));
    }

    function test_TheTextIsTheOneWrittenOneCharacterAtATimeForTheLimitsOfADigit() public pure {
        // Every byte a digit at a limit, and digests derived one after another.
        bytes32[8] memory chosen = [
            bytes32(0),
            bytes32(uint256(1)),
            ~bytes32(0),
            bytes32(uint256(0x09)),
            bytes32(uint256(0x0a0f)),
            bytes32(uint256(0x1019)),
            bytes32(uint256(0x9999999999999999999999999999999999999999999999999999999999999999)),
            bytes32(uint256(0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa))
        ];
        for (uint256 i = 0; i < chosen.length; i += 1) {
            assertEq(AresKvTree.toHexString(chosen[i]), _referenceHex(chosen[i]));
        }
        for (uint256 i = 1; i <= 512; i += 1) {
            bytes32 digest = keccak256(abi.encode(i, "digest"));
            assertEq(AresKvTree.toHexString(digest), _referenceHex(digest));
        }
        // A digit below ten is its figure, from ten its letter.
        string memory text = AresKvTree.toHexString(bytes32(uint256(0x091a)));
        assertEq(bytes(text)[60], "0");
        assertEq(bytes(text)[61], "9");
        assertEq(bytes(text)[62], "1");
        assertEq(bytes(text)[63], "a");
    }

    function test_TheHexadecimalTextIsSixtyLowercaseCharacters() public pure {
        // Sixty zeros, then the two characters of each of the last two bytes.
        bytes memory expected = new bytes(64);
        for (uint256 i = 0; i < 64; i += 1) {
            expected[i] = "0";
        }
        expected[60] = "1";
        expected[61] = "8";
        expected[62] = "a";
        expected[63] = "5";
        assertEq(bytes(AresKvTree.toHexString(bytes32(uint256(0x18a5)))), expected);
        // A small byte keeps its place.
        expected[60] = "0";
        expected[61] = "0";
        expected[62] = "a";
        expected[63] = "b";
        assertEq(bytes(AresKvTree.toHexString(bytes32(uint256(0xab)))), expected);
        // Every digest gives 64 characters.
        assertEq(bytes(AresKvTree.toHexString(EMPTY_ROOT)).length, 64);
    }
}

contract AresKVStoreTest is Test, CapabilityEvents {
    using AresKvTree for bytes32;

    AresKVStore internal store;

    // Roots the protocol core computed (buildMerkleTree of merkle.ts).
    bytes32 internal constant EMPTY_ROOT = 0x2dd3331b6e2d74ac0fced7df7af0c7b70e4546e7c8855ac4bc1646db011ae4f4;
    bytes32 internal constant ONE_ROOT = 0x30bc224b894e587de5ded42447a66cd82d37b0e52dce580c33dd2e5011e7ffc4;
    bytes32 internal constant TWO_ROOT = 0x72cc0a052c8aaeb59af0e6ad7fd4d38c63b7a37d33043eae85883f35121bff1e;
    bytes32 internal constant THREE_ROOT = 0xa66ca3e72c70816901a8f181b430b71c5ae71f36d2b3c9a6d852dea3909cb0a9;
    bytes32 internal constant FIVE_ROOT = 0x9bb7d9b1fb27baf5abc7f1a2be27f7f4f2280e6420e9fb2d7334794404fad1bb;

    function setUp() public {
        store = new AresKVStore();
    }

    /** The letter of the alphabet at `position`, from 0. */
    function _letter(uint256 position) internal pure returns (string memory) {
        bytes memory alphabet = "abcdefghijklmnopqrstuvwxyz";
        return string(abi.encodePacked(alphabet[position]));
    }

    /** Whether two texts are the same: strings are compared by their hashes. */
    function _sameText(string memory left, string memory right) internal pure returns (bool) {
        return keccak256(bytes(left)) == keccak256(bytes(right));
    }

    function test_TheRootFollowsTheWritesAndIsTheOneOfTheCore() public {
        // Empty until the first write.
        assertEq(store.root(), "");
        assertEq(store.status(), "OPEN");
        store.put("a", "1");
        assertEq(store.root(), ONE_ROOT.toHexString());
        store.put("b", "2");
        assertEq(store.root(), TWO_ROOT.toHexString());
        // A write of a key that exists changes its value and adds no entry.
        store.put("a", "1");
        assertEq(store.root(), TWO_ROOT.toHexString());
        (string[] memory keys, string[] memory values, string memory rootHex) = store.getAll();
        assertEq(keys.length, 2);
        assertEq(keys[0], "a");
        assertEq(values[0], "1");
        assertEq(keys[1], "b");
        assertEq(values[1], "2");
        assertEq(rootHex, TWO_ROOT.toHexString());
    }

    function test_TheNamespaceIsReadSortedWhateverTheOrderOfTheWrites() public {
        store.put("e", "5");
        store.put("a", "1");
        store.put("c", "3");
        store.put("b", "2");
        store.put("d", "4");
        assertEq(store.root(), FIVE_ROOT.toHexString());
        (string[] memory keys, string[] memory values,) = store.getAll();
        assertEq(keys.length, 5);
        for (uint256 i = 0; i < 5; i += 1) {
            assertEq(keys[i], _letter(i));
            assertEq(values[i], vm.toString(i + 1));
        }
        assertEq(store.get("c"), "3");
        assertEq(store.get("absent"), "");
    }

    function test_AnEmptyKeyIsRefused() public {
        vm.expectRevert(AresKVStore.EmptyKey.selector);
        store.put("", "1");
        assertEq(store.root(), "");
    }

    function test_TheSnapshotOfAnEmptyNamespace() public {
        // Nothing was written: the root is the one of the core for no entries.
        (bytes32 root, uint256 count) = store.snapshot();
        assertEq(root, EMPTY_ROOT);
        assertEq(count, 0);
        assertEq(store.root(), "");
    }

    function test_ASnapshotCommitsTheRootAndTheCountAtItsHeight() public {
        store.put("k1", "value-1");
        store.put("k3", "value-3");
        store.put("k2", "value-2");
        assertEq(store.root(), THREE_ROOT.toHexString());
        // No snapshot yet.
        (bytes32 root, uint256 count, uint64 height) = store.snapshotState();
        assertEq(root, bytes32(0));
        assertEq(count, 0);
        assertEq(uint256(height), 0);

        vm.roll(42);
        // The root is indexed; the count and the height are data.
        vm.expectEmit(true, false, false, true);
        emit SnapshotTaken(THREE_ROOT, 3, 42);
        (root, count) = store.snapshot();
        assertEq(root, THREE_ROOT);
        assertEq(count, 3);
        (root, count, height) = store.snapshotState();
        assertEq(root, THREE_ROOT);
        assertEq(count, 3);
        assertEq(uint256(height), 42);

        // The snapshot stays while the namespace moves on.
        store.put("k2", "another");
        assertFalse(_sameText(store.root(), THREE_ROOT.toHexString()));
        (root, count, height) = store.snapshotState();
        assertEq(root, THREE_ROOT);
        assertEq(count, 3);
        assertEq(uint256(height), 42);

        // A new snapshot commits the state as it stands then.
        vm.roll(43);
        (root, count) = store.snapshot();
        assertTrue(root != THREE_ROOT);
        assertEq(count, 3);
        (root, count, height) = store.snapshotState();
        assertTrue(root != THREE_ROOT);
        assertEq(count, 3);
        assertEq(uint256(height), 43);
        assertEq(root.toHexString(), store.root());
    }

    function test_DecommissionClosesTheNamespaceForGood() public {
        store.put("a", "1");
        vm.roll(50);
        assertFalse(store.isDecommissioned());
        assertEq(store.decommissionHeight(), 0);
        vm.expectEmit(false, false, false, true);
        emit Decommissioned(50);
        store.decommission();
        assertTrue(store.isDecommissioned());
        assertEq(store.status(), "MIGRATED");
        assertEq(uint256(store.decommissionHeight()), 50);

        // Nothing is written any more.
        vm.expectRevert(AresKVStore.NamespaceMigrated.selector);
        store.put("b", "2");
        vm.expectRevert(WriteAfterDecommission.selector);
        store.freeze();
        vm.expectRevert(WriteAfterDecommission.selector);
        store.unfreeze();
        vm.expectRevert(WriteAfterDecommission.selector);
        store.snapshot();

        // Called again, at another height: the decommission stays the first one.
        vm.roll(51);
        store.decommission();
        assertEq(uint256(store.decommissionHeight()), 50);
        assertTrue(store.isDecommissioned());
        assertFalse(store.isFrozen());

        // Everything is read still.
        assertEq(store.get("a"), "1");
        assertEq(store.root(), ONE_ROOT.toHexString());
        (string[] memory keys,,) = store.getAll();
        assertEq(keys.length, 1);
        (bytes32 root, uint256 count,) = store.snapshotState();
        assertEq(root, bytes32(0));
        assertEq(count, 0);
    }

    function test_FreezePausesWritesAllowsSnapshotsAndUnfreezeOrDecommission() public {
        IMigratable migratable = IMigratable(address(store));
        IMigrationCapable capable = IMigrationCapable(address(store));

        store.put("a", "1");
        assertFalse(migratable.isFrozen());
        assertEq(store.freezeHeight(), 0);

        // An unfreeze while open changes nothing.
        vm.roll(6);
        migratable.unfreeze();
        assertFalse(migratable.isFrozen());
        assertEq(store.status(), "OPEN");

        // Freezing pauses puts and records the height.
        vm.roll(7);
        vm.expectEmit(false, false, false, true);
        emit Frozen(7);
        migratable.freeze();
        assertTrue(migratable.isFrozen());
        assertTrue(capable.isFrozen());
        assertEq(uint256(store.freezeHeight()), 7);
        assertEq(store.status(), "FROZEN");

        vm.expectRevert(WriteWhileFrozen.selector);
        store.put("b", "2");

        // A second freeze is idempotent: height stays the first one.
        vm.roll(8);
        capable.freeze();
        assertEq(uint256(store.freezeHeight()), 7);
        assertTrue(store.isFrozen());

        // Snapshot works while frozen.
        vm.roll(9);
        vm.expectEmit(true, false, false, true);
        emit SnapshotTaken(ONE_ROOT, 1, 9);
        (bytes32 root, uint256 count) = migratable.snapshot();
        assertEq(root, ONE_ROOT);
        assertEq(count, 1);

        // Unfreezing resumes writes and clears freezeHeight.
        vm.roll(10);
        vm.expectEmit(false, false, false, true);
        emit Unfrozen(10);
        migratable.unfreeze();
        assertFalse(store.isFrozen());
        assertEq(uint256(store.freezeHeight()), 0);
        assertEq(store.status(), "OPEN");
        store.put("b", "2");
        assertEq(store.root(), TWO_ROOT.toHexString());

        // Decommissioning from frozen clears freeze and blocks unfreeze permanently.
        vm.roll(11);
        store.freeze();
        assertTrue(store.isFrozen());
        vm.roll(12);
        vm.expectEmit(false, false, false, true);
        emit Decommissioned(12);
        migratable.decommission();
        assertFalse(store.isFrozen());
        assertEq(uint256(store.freezeHeight()), 0);
        assertTrue(store.isDecommissioned());
        assertEq(uint256(store.decommissionHeight()), 12);
        assertEq(store.status(), "MIGRATED");
        vm.expectRevert(WriteAfterDecommission.selector);
        store.unfreeze();
    }
}

contract AresMigrationTokenTest is Test, CapabilityEvents {
    using AresKvTree for bytes32;

    AresMigrationToken internal token;

    address internal constant ISSUER = address(0x15A0);
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA401);

    // The root the protocol core computed over the five holders and the five balances below
    // (buildMerkleTree of merkle.ts), their keys being the lowercase 0x-prefixed text of the addresses.
    bytes32 internal constant FIVE_HOLDERS_ROOT = 0x6ff781e2396b5a14f541dfcfd6593a7e9c177fe2ffc25e187bae8cd6ed023b22;

    function setUp() public {
        token = new AresMigrationToken(ISSUER);
    }

    /** The i-th holder, derived from its number. */
    function _holder(uint256 i) internal pure returns (address) {
        return address(uint160(uint256(keccak256(abi.encode(i)))));
    }

    /** The balance of the i-th holder, derived from its number and never zero. */
    function _amount(uint256 i) internal pure returns (uint256) {
        return (uint256(keccak256(abi.encode(i, "balance"))) % 10 ** 24) + 1;
    }

    function _mint(address to, uint256 amount) internal {
        vm.prank(ISSUER);
        token.mint(to, amount);
    }

    /** Whether two texts are the same: strings are compared by their hashes. */
    function _sameText(string memory left, string memory right) internal pure returns (bool) {
        return keccak256(bytes(left)) == keccak256(bytes(right));
    }

    /** The address a key names. */
    function _addressOf(string memory key) internal pure returns (address) {
        bytes memory text = bytes(key);
        uint160 result = 0;
        for (uint256 i = 2; i < 42; i += 1) {
            uint8 c = uint8(text[i]);
            uint8 digit = c >= 97 ? c - 87 : c - 48;
            result = (result << 4) | uint160(digit);
        }
        return address(result);
    }

    function test_TheNamespaceIsTheHoldersAsTextAndItsRootIsTheOneOfTheCore() public {
        // Five holders with the balances the core saw, minted in that order.
        uint256[5] memory amounts = [
            uint256(1000000000000000000),
            uint256(2500000000000000000),
            uint256(750000000000000000),
            uint256(1),
            uint256(999999999999999999999)
        ];
        string[5] memory balances = [
            "1000000000000000000",
            "2500000000000000000",
            "750000000000000000",
            "1",
            "999999999999999999999"
        ];
        for (uint256 i = 0; i < 5; i += 1) {
            _mint(_holder(i + 1), amounts[i]);
        }
        // The keys by the value of the addresses, and the number of the holder of each.
        string[5] memory sortedKeys = [
            "0x2d0c79bb0604c104a5fb6f4eb0703f3154bb3db0",
            "0x2f12db2869c3395a3b0502d05e2516446f71f85b",
            "0x4fd709f28e8600b4aa8c65c6b64bfe7fe36bd19b",
            "0x717e6a320cf44b4afac2b0732d9fcbe2b7fa0cf6",
            "0xc41b3ba8828b3321ca811111fa75cd3aa3bb5ace"
        ];
        uint256[5] memory holderOf = [uint256(5), uint256(3), uint256(4), uint256(1), uint256(2)];
        (string[] memory keys, string[] memory values, string memory rootHex) = token.getAll();
        assertEq(keys.length, 5);
        assertEq(token.holderCount(), 5);
        for (uint256 i = 0; i < 5; i += 1) {
            assertEq(keys[i], sortedKeys[i]);
            assertEq(values[i], balances[holderOf[i] - 1]);
            assertEq(values[i], vm.toString(token.balanceOf(_addressOf(keys[i]))));
        }
        assertEq(rootHex, FIVE_HOLDERS_ROOT.toHexString());
        assertEq(token.root(), FIVE_HOLDERS_ROOT);
        // A holder that spends everything leaves the namespace.
        vm.prank(_holder(4));
        assertTrue(token.transfer(_holder(1), 1));
        (keys, values, rootHex) = token.getAll();
        assertEq(keys.length, 4);
        assertEq(keys[2], sortedKeys[3]);
        assertEq(values[2], "1000000000000000001");
        assertFalse(_sameText(rootHex, FIVE_HOLDERS_ROOT.toHexString()));
    }

    function test_TheOrderOfTheHoldersIsTheOrderOfTheirKeysAsText() public {
        // Namespaces of many sizes. The token orders the holders by the value of their addresses,
        // the library by the text of the keys, byte by byte: the roots agree when the orders do.
        for (uint256 size = 1; size <= 40; size += 1) {
            AresMigrationToken fresh = new AresMigrationToken(ISSUER);
            for (uint256 i = 1; i <= size; i += 1) {
                vm.prank(ISSUER);
                fresh.mint(_holder(i), _amount(i));
            }
            assertEq(fresh.holderCount(), size);
            (string[] memory keys, string[] memory values,) = fresh.getAll();
            assertEq(keys.length, size);
            for (uint256 i = 0; i < size; i += 1) {
                if (i > 0) {
                    assertTrue(AresKvTree.lessThan(keys[i - 1], keys[i]));
                }
                assertEq(values[i], vm.toString(fresh.balanceOf(_addressOf(keys[i]))));
            }
            // The entries backwards, a namespace in no order: the library sorts their text itself.
            string[] memory otherKeys = new string[](size);
            string[] memory otherValues = new string[](size);
            for (uint256 i = 0; i < size; i += 1) {
                otherKeys[i] = keys[size - 1 - i];
                otherValues[i] = values[size - 1 - i];
            }
            assertEq(fresh.root(), AresKvTree.rootOf(otherKeys, otherValues));
        }
    }

    function test_TheBalanceIsItsDecimalText() public {
        // The amounts at the limits of a digit count.
        uint256[8] memory amounts = [
            uint256(1),
            9,
            10,
            11,
            99,
            1000000,
            999999999999999999,
            1000000000000000000
        ];
        for (uint256 i = 0; i < amounts.length; i += 1) {
            _mint(_holder(i + 1), amounts[i]);
        }
        (string[] memory keys, string[] memory values,) = token.getAll();
        assertEq(keys.length, amounts.length);
        for (uint256 i = 0; i < keys.length; i += 1) {
            assertEq(values[i], vm.toString(token.balanceOf(_addressOf(keys[i]))));
        }
        // Every amount is written once, wherever its holder sorts.
        for (uint256 i = 0; i < amounts.length; i += 1) {
            bool found = false;
            for (uint256 j = 0; j < values.length && !found; j += 1) {
                found = keccak256(bytes(values[j])) == keccak256(bytes(vm.toString(amounts[i])));
            }
            assertTrue(found);
        }
        // The largest amount a balance can hold, alone in another token.
        AresMigrationToken another = new AresMigrationToken(ISSUER);
        vm.prank(ISSUER);
        another.mint(ALICE, type(uint256).max);
        (string[] memory otherKeys, string[] memory otherValues,) = another.getAll();
        assertEq(otherKeys.length, 1);
        assertEq(otherValues[0], vm.toString(type(uint256).max));
        assertEq(bytes(otherValues[0]).length, 78);
    }

    function test_TheHoldersAreOrderedAtLargeSizes() public {
        // Sizes around a power of two and beyond it, where the runs of the sort end unevenly.
        uint256[6] memory sizes = [uint256(63), 64, 65, 255, 257, 1017];
        for (uint256 s = 0; s < sizes.length; s += 1) {
            uint256 size = sizes[s];
            AresMigrationToken shuffled = new AresMigrationToken(ISSUER);
            AresMigrationToken natural = new AresMigrationToken(ISSUER);
            for (uint256 i = size; i > 0; i -= 1) {
                // One token receives the holders in an order of their own, the other in theirs;
                // each holder is given the same balance in both.
                uint256 jumped = (i * 7919) % size + 1;
                vm.prank(ISSUER);
                shuffled.mint(_holder(jumped), _amount(jumped));
                vm.prank(ISSUER);
                natural.mint(_holder(i), _amount(i));
            }
            assertEq(shuffled.holderCount(), size);
            (string[] memory keys, string[] memory values,) = shuffled.getAll();
            assertEq(keys.length, size);
            // Every key is the address of its holder, the value its balance, and the keys rise.
            address previous = address(0);
            for (uint256 i = 0; i < size; i += 1) {
                address holder = _addressOf(keys[i]);
                assertTrue(uint160(holder) > uint160(previous));
                previous = holder;
                assertEq(values[i], vm.toString(shuffled.balanceOf(holder)));
            }
            // Whatever order the holders came in, the namespace is the same.
            assertEq(shuffled.root(), natural.root());
            // Up to 257 entries, the root is the one of the library over the entries backwards.
            if (size <= 257) {
                string[] memory otherKeys = new string[](size);
                string[] memory otherValues = new string[](size);
                for (uint256 i = 0; i < size; i += 1) {
                    otherKeys[i] = keys[size - 1 - i];
                    otherValues[i] = values[size - 1 - i];
                }
                assertEq(shuffled.root(), AresKvTree.rootOf(otherKeys, otherValues));
            }
        }
    }

    function test_TheStoreAndTheTokenBuildOneTreeFromTheSameEntries() public {
        _mint(_holder(1), 7);
        _mint(_holder(2), 9);
        _mint(_holder(3), 11);
        (string[] memory keys, string[] memory values, string memory rootHex) = token.getAll();
        // The store holds the keys in another order than the token lists them.
        AresKVStore kv = new AresKVStore();
        for (uint256 i = keys.length; i > 0; i -= 1) {
            kv.put(keys[i - 1], values[i - 1]);
        }
        assertEq(kv.root(), rootHex);
    }

    function test_ASnapshotCommitsTheRootAndTheCountAtItsHeight() public {
        _mint(ALICE, 10);
        _mint(BOB, 5);
        // No snapshot yet.
        (bytes32 root, uint256 count, uint64 height) = token.snapshotState();
        assertEq(root, bytes32(0));
        assertEq(count, 0);
        assertEq(uint256(height), 0);

        vm.roll(20);
        vm.expectEmit(true, false, false, true);
        emit SnapshotTaken(token.root(), 2, 20);
        (root, count) = token.snapshot();
        assertEq(root, token.root());
        assertEq(count, 2);
        (root, count, height) = token.snapshotState();
        assertEq(count, 2);
        assertEq(uint256(height), 20);

        // The snapshot stays while the balances move on.
        vm.prank(BOB);
        assertTrue(token.transfer(ALICE, 5));
        assertEq(token.holderCount(), 1);
        (root, count, height) = token.snapshotState();
        assertEq(count, 2);
        assertEq(uint256(height), 20);
        assertTrue(root != token.root());

        // A new snapshot commits the state as it stands then.
        vm.roll(21);
        (root, count) = token.snapshot();
        assertEq(count, 1);
        assertEq(root, token.root());
        (root, count, height) = token.snapshotState();
        assertEq(count, 1);
        assertEq(uint256(height), 21);
    }

    function test_DecommissionClosesTheTokenForGood() public {
        _mint(ALICE, 10);
        vm.prank(ALICE);
        token.approve(BOB, 4);
        vm.roll(30);
        assertFalse(token.isDecommissioned());
        assertEq(token.decommissionHeight(), 0);
        vm.expectEmit(false, false, false, true);
        emit Decommissioned(30);
        token.decommission();
        assertTrue(token.isDecommissioned());
        assertEq(uint256(token.decommissionHeight()), 30);

        // Every write is refused: a transfer, a transfer on an allowance, an approval, a mint, a snapshot.
        vm.prank(ALICE);
        vm.expectRevert(WriteAfterDecommission.selector);
        // The call must revert: it has no return value to check.
        // forge-lint: disable-next-line
        token.transfer(BOB, 1);
        vm.prank(BOB);
        vm.expectRevert(WriteAfterDecommission.selector);
        // forge-lint: disable-next-line
        token.transferFrom(ALICE, BOB, 1);
        vm.prank(ALICE);
        vm.expectRevert(WriteAfterDecommission.selector);
        token.approve(BOB, 5);
        vm.prank(ISSUER);
        vm.expectRevert(WriteAfterDecommission.selector);
        token.mint(BOB, 1);
        vm.expectRevert(WriteAfterDecommission.selector);
        token.freeze();
        vm.expectRevert(WriteAfterDecommission.selector);
        token.unfreeze();
        vm.expectRevert(WriteAfterDecommission.selector);
        token.snapshot();

        // Called again, at another height: the decommission stays the first one.
        vm.roll(31);
        token.decommission();
        assertEq(uint256(token.decommissionHeight()), 30);
        assertTrue(token.isDecommissioned());
        assertFalse(token.isFrozen());

        // The state is read still, as it stood.
        assertEq(token.balanceOf(ALICE), 10);
        assertEq(token.balanceOf(BOB), 0);
        assertEq(token.allowance(ALICE, BOB), 4);
        assertEq(token.totalSupply(), 10);
        assertEq(token.holderCount(), 1);
        (string[] memory keys,,) = token.getAll();
        assertEq(keys.length, 1);
    }

    function test_FreezePausesTokenWritesAllowsSnapshotsAndUnfreezeOrDecommission() public {
        IMigratable migratable = IMigratable(address(token));
        _mint(ALICE, 10);
        vm.prank(ALICE);
        token.approve(BOB, 4);
        assertFalse(migratable.isFrozen());
        assertEq(token.freezeHeight(), 0);

        // Unfreezing an open token is a no-op.
        migratable.unfreeze();
        assertFalse(token.isFrozen());

        vm.roll(25);
        vm.expectEmit(false, false, false, true);
        emit Frozen(25);
        migratable.freeze();
        assertTrue(migratable.isFrozen());
        assertEq(uint256(token.freezeHeight()), 25);

        // Every application write reverts with WriteWhileFrozen; non-issuer mint still reverts with NotTheIssuer.
        vm.prank(ALICE);
        vm.expectRevert(WriteWhileFrozen.selector);
        // forge-lint: disable-next-line
        token.transfer(BOB, 1);
        vm.prank(BOB);
        vm.expectRevert(WriteWhileFrozen.selector);
        // forge-lint: disable-next-line
        token.transferFrom(ALICE, BOB, 1);
        vm.prank(ALICE);
        vm.expectRevert(WriteWhileFrozen.selector);
        token.approve(BOB, 5);
        vm.prank(ISSUER);
        vm.expectRevert(WriteWhileFrozen.selector);
        token.mint(BOB, 1);
        vm.prank(ALICE);
        vm.expectRevert(AresMigrationToken.NotTheIssuer.selector);
        token.mint(BOB, 1);

        // Idempotent repeat freeze keeps first height; snapshot works while frozen.
        vm.roll(26);
        token.freeze();
        assertEq(uint256(token.freezeHeight()), 25);
        vm.roll(27);
        (bytes32 root, uint256 count) = migratable.snapshot();
        assertEq(root, token.root());
        assertEq(count, 1);

        // Unfreezing restores writes.
        vm.roll(28);
        vm.expectEmit(false, false, false, true);
        emit Unfrozen(28);
        migratable.unfreeze();
        assertFalse(token.isFrozen());
        assertEq(uint256(token.freezeHeight()), 0);
        vm.prank(ALICE);
        assertTrue(token.transfer(BOB, 3));
        assertEq(token.balanceOf(BOB), 3);

        // Decommissioning while frozen clears freeze and prevents unfreeze.
        vm.roll(29);
        token.freeze();
        assertTrue(token.isFrozen());
        vm.roll(30);
        token.decommission();
        assertFalse(token.isFrozen());
        assertEq(uint256(token.freezeHeight()), 0);
        assertTrue(token.isDecommissioned());
        vm.expectRevert(WriteAfterDecommission.selector);
        token.unfreeze();
    }

    /**
     * What a transfer of one unit between two holders costs, as the test's
     * call measures it. The transfer is checked after the reading, so that
     * the check is not measured with it.
     */
    function _gasOfTransfer(address from, address to) internal returns (uint256) {
        vm.prank(from);
        uint256 before = gasleft();
        bool sent = token.transfer(to, 1);
        uint256 later = gasleft();
        assertTrue(sent);
        return before - later;
    }

    function test_AWriteCostsTheSameWhateverTheNumberOfHolders() public {
        for (uint256 i = 1; i <= 10; i += 1) {
            _mint(_holder(i), _amount(i));
        }
        uint256 amongTen = _gasOfTransfer(_holder(1), _holder(2));
        for (uint256 i = 11; i <= 1000; i += 1) {
            _mint(_holder(i), _amount(i));
        }
        uint256 amongAThousand = _gasOfTransfer(_holder(1), _holder(2));
        emit Measured("a transfer among 10 holders", amongTen);
        emit Measured("a transfer among 1,000 holders", amongAThousand);
        assertEq(token.holderCount(), 1000);
        // A write reads no holder but its two own: the two costs differ by less than one
        // storage access, where a write that read the namespace would read a thousand slots.
        uint256 difference = amongTen > amongAThousand ? amongTen - amongAThousand : amongAThousand - amongTen;
        assertLt(difference, 10_000);
    }

    function test_ASnapshotOfAThousandHoldersFitsABlock() public {
        for (uint256 i = 1; i <= 1000; i += 1) {
            _mint(_holder(i), _amount(i));
        }
        assertEq(token.holderCount(), 1000);
        // The call gets what a transaction gives it at most on a node: the gas limit of a block.
        uint256 before = gasleft();
        (bool taken, bytes memory returned) =
            address(token).call{gas: 30_000_000}(abi.encodeCall(IMigrationCapable.snapshot, ()));
        emit Measured("a snapshot of 1,000 holders, call included", before - gasleft());
        assertTrue(taken);
        (bytes32 root, uint256 count) = abi.decode(returned, (bytes32, uint256));
        assertEq(count, 1000);
        assertTrue(root != bytes32(0));
        assertEq(root, token.root());
        (bytes32 held,,) = token.snapshotState();
        assertEq(held, root);
    }
}
