// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {AresEscrow} from "../../main/typescript/contracts/AresEscrow.sol";
import {AresPlainStore} from "../../main/typescript/contracts/AresPlainStore.sol";

import {Test} from "./AresEscrow.t.sol";

/**
 * The `log(string)` of the console, and nothing else: the one call the gas
 * test prints with. The line is ABI-encoded as the argument of `log(string)`
 * and sent to the address of the console, where Foundry intercepts the call
 * and prints the line. The suite has no library (foundry.toml lists none),
 * so the call is written here.
 *
 * The address is the one of console2 (0x...646973636f6e73). The older
 * address (0x...06) is not intercepted by this Foundry: it is the ecAdd
 * precompile, where the call fails and burns the gas it was given.
 */
library console {
    address private constant CONSOLE = address(0x00000000000000000000000000000000646973636f6e73);

    function log(string memory line) internal view {
        bytes memory encoded = abi.encodeWithSignature("log(string)", line);
        address target = CONSOLE;
        assembly ("memory-safe") {
            pop(staticcall(gas(), target, add(encoded, 32), mload(encoded), 0, 0))
        }
    }
}

/**
 * @title SlotProbe
 *
 * A counter of one slot, for the gas test to check that it measures as a
 * transaction does: in the test, the slot the setUp wrote is cold and holds
 * the value the transaction started with.
 */
contract SlotProbe {
    uint256 public tally;

    function bump() external {
        tally += 1;
    }
}

/**
 * @title CallProbe
 *
 * A contract that accepts any call and does nothing: what the gas test
 * measures to know what a call costs on its own.
 */
contract CallProbe {
    fallback() external {}
}

/**
 * The anatomy of the gas of a stage call: what the call costs, by cause.
 *
 * Each measured call is the first call into its contract in a transaction.
 * The contracts are deployed and prepared, and given the staged entry or the
 * put that precedes the measured one, by the setUp, which Foundry runs as a
 * transaction of its own. In the test, every slot is then cold and holds
 * the value a transaction starts with, as on a node where every stage is a
 * transaction of its own. Measured after another call in the same test, a
 * stage would find the slots of the checks warm and cost about 15,000 less.
 *
 * The total is what the transaction pays: the gas from `gasleft()` before
 * the call to `gasleft()` after it, the intrinsic 21,000, and the gas of
 * the calldata. A call does not pay for its calldata (a transaction does),
 * and the window of the call is the called frame and little more (174:
 * a transaction does not pay that for its own frame). The causes are:
 *
 *   intrinsic  21,000.
 *   calldata   16 per byte that is not zero and 4 per zero byte of the
 *              encoded call, which is the calldata of the transaction.
 *   storage    every SLOAD and SSTORE of the call, following the contract
 *              line by line (_stageStorageGas).
 *   execution  the remainder: the hashing, the verification of the proof,
 *              the memory, the event, and the call.
 *
 * One line is printed per plan, for its first entry and for the mean of
 * the entries after it (the first pays 20,000 for the count of the staged
 * entries, where the others pay 2,900), and one for a resubmission.
 *
 * The plans have one shape each: every transaction has a key and a value of
 * the same number of bytes, letters so that no byte is zero, and the same
 * layer. For comparison, one put of AresPlainStore is measured for the key
 * and the value of each shape, as a transaction of its own as well.
 */
contract AresEscrowGasTest is Test {
    address internal constant WRITER = address(0xA11CE);
    uint256 internal constant QUORUM = 2;

    /** The gas a transaction pays before its first instruction. */
    uint256 internal constant INTRINSIC = 21_000;
    // The cost of a storage slot: the first touch of the call, a read after
    // it, a write from zero, a write of another value over one that is set.
    uint256 internal constant COLD = 2_100;
    uint256 internal constant WARM = 100;
    uint256 internal constant ZERO_TO_VALUE = 20_000;
    uint256 internal constant VALUE_TO_OTHER = 2_900;
    /** The least of the total, in percent, that storage is of a stage of a 32-byte value under a key of at most 32 bytes. */
    uint256 internal constant STORAGE_SHARE_MIN = 70;

    struct Entry {
        uint32 layer;
        bytes key;
        bytes value;
        uint256 index;
        bytes32 leaf;
        bytes32[] proof;
    }

    struct Plan {
        bytes32 cStar;
        bytes32 dStar;
        uint256 leafCount;
        uint256 depth;
        Entry[] txs;
    }

    /** The shape of a plan: its transactions, and the bytes and the layer of each. */
    struct Shape {
        uint256 count;
        uint256 keyLength;
        uint256 valueLength;
        uint32 layer;
    }

    /** What one call costs, by cause; the causes add up to the total. */
    struct Anatomy {
        uint256 total;
        uint256 intrinsic;
        uint256 callDataGas;
        uint256 storageGas;
        uint256 executionGas;
    }

    address[] internal members;
    Shape[] internal shapes;
    SlotProbe internal probe;
    // The escrows and the stores the test measures, each prepared by the
    // setUp for the calls the test makes to it.
    AresEscrow[] internal firstOf;
    AresEscrow[] internal againOf;
    mapping(uint256 => AresEscrow[]) internal nextOf;
    // For each distinct key and value of the shapes: the shape, a store
    // nothing was put in, and a store one key was put in.
    uint256[] internal baselineShapes;
    AresPlainStore[] internal storeFirst;
    AresPlainStore[] internal storeNext;

    function setUp() public {
        for (uint256 i = 1; i <= 3; i++) {
            members.push(vm.addr(i));
        }
        probe = new SlotProbe();
        probe.bump();
        // The two plans named for the evaluation (8 entries of depth 3, and
        // 256 of depth 8), and three that differ from the first by one thing
        // each: a layer of 0, a key of 32 bytes (long: a slot of data), and
        // the short key and value of the differential fixtures.
        shapes.push(Shape({count: 8, keyLength: 16, valueLength: 32, layer: 1}));
        shapes.push(Shape({count: 256, keyLength: 16, valueLength: 32, layer: 1}));
        shapes.push(Shape({count: 8, keyLength: 16, valueLength: 32, layer: 0}));
        shapes.push(Shape({count: 8, keyLength: 32, valueLength: 32, layer: 1}));
        shapes.push(Shape({count: 8, keyLength: 7, valueLength: 4, layer: 1}));
        for (uint256 s = 0; s < shapes.length; s++) {
            Plan memory plan = _plan(shapes[s]);
            // Nothing staged: the escrow of the first entry.
            firstOf.push(_prepared(plan));
            // The first entry is staged where the test stages one after it:
            // the count of the staged entries is then 1, as at the second
            // transaction. Element i - 1 is the escrow of entry i.
            for (uint256 i = 1; i < plan.leafCount; i++) {
                AresEscrow next = _prepared(plan);
                _stageAsWriter(next, plan, plan.txs[0]);
                nextOf[s].push(next);
            }
            // The second entry is staged where the test stages it again.
            AresEscrow again = _prepared(plan);
            _stageAsWriter(again, plan, plan.txs[1]);
            againOf.push(again);
        }
        for (uint256 s = 0; s < shapes.length; s++) {
            (bool known,) = _baselineOf(shapes[s].keyLength, shapes[s].valueLength);
            if (!known) {
                baselineShapes.push(s);
                storeFirst.push(new AresPlainStore());
                AresPlainStore next = new AresPlainStore();
                next.put("seed", "seed");
                storeNext.push(next);
            }
        }
    }

    /** What a stage costs by cause, plan by plan, against a put of the plain store. */
    function test_StageGasByCause() public {
        _assertMeasuredAsATransaction();
        _assertTheWindowIsTheCallAlone();
        for (uint256 b = 0; b < baselineShapes.length; b++) {
            _reportBaselinePut(_plan(shapes[baselineShapes[b]]), b);
        }
        for (uint256 s = 0; s < shapes.length; s++) {
            _reportPlan(s);
        }
    }

    // ---- the measurement -----------------------------------------------------

    /**
     * The measurement is that of a transaction, which the setUp is not part
     * of: the slot the setUp wrote in the probe is cold in the test and
     * holds the value the transaction started with, so a bump costs 2,100
     * to read the slot and 2,900 to change it (5,000, and the call). Had
     * the setUp been the same transaction, the slot would be warm and
     * already written, and the bump would cost 200 and the call.
     */
    function _assertMeasuredAsATransaction() private {
        uint256 bump = _callGas(address(probe), abi.encodeWithSelector(SlotProbe.bump.selector));
        assertGe(bump, 5_000, "the slot the setUp wrote is cold in the test");
        assertLt(bump, 10_000, "the slot the setUp wrote holds a value in the test");
    }

    /**
     * The window of a call is the called frame and little more: it does
     * not grow with the calldata (a `call` on an address copies it first,
     * at some 2 gas a byte), and what it adds to the frame is small.
     */
    function _assertTheWindowIsTheCallAlone() private {
        CallProbe callProbe = new CallProbe();
        uint256 short = _callGas(address(callProbe), abi.encodeWithSignature("p()"));
        uint256 long = _callGas(address(callProbe), new bytes(644));
        assertLt(short, 2_000, "the window of a call to a contract that does nothing");
        assertLt(long, short + 100, "the window grows with the calldata");
    }

    /**
     * The gas of one call: from `gasleft()` before it to `gasleft()`
     * after it. The three are written in one block of assembly: outside
     * one, the optimizer may move a `gasleft()` across the call.
     */
    function _callGas(address target, bytes memory data) internal returns (uint256 used) {
        bool accepted;
        assembly ("memory-safe") {
            let before := gas()
            accepted := call(gas(), target, 0, add(data, 32), mload(data), 0, 0)
            used := sub(before, gas())
        }
        assertTrue(accepted);
    }

    /**
     * Makes the account of `target` warm without touching a slot: a call
     * with no calldata, which the contract refuses. A transaction finds its
     * recipient warm (EIP-2929); a call in a test would find it cold and
     * pay 2,500 more.
     */
    function _warmAccount(address target) internal {
        (bool accepted,) = target.call("");
        assertFalse(accepted);
    }

    /** The gas of the calldata of a transaction: 16 per byte that is not zero, 4 per zero byte. */
    function _calldataGas(bytes memory data) private pure returns (uint256 gas_) {
        for (uint256 i = 0; i < data.length; i += 1) {
            gas_ += data[i] == 0 ? 4 : 16;
        }
    }

    /** What the transaction of one call pays: the window, the intrinsic gas, and the calldata. */
    function _transactionGas(address target, bytes memory data) internal returns (uint256) {
        _warmAccount(target);
        return _callGas(target, data) + INTRINSIC + _calldataGas(data);
    }

    /** What one stage of an entry costs, by cause; `first` when no entry is staged yet. */
    function _anatomyOf(address escrow, Plan memory plan, uint256 index, bool first)
        private
        returns (Anatomy memory a)
    {
        Entry memory entry = plan.txs[index];
        bytes memory data = _stageCall(plan, entry);
        a.intrinsic = INTRINSIC;
        a.callDataGas = _calldataGas(data);
        a.storageGas = _stageStorageGas(entry.key.length, entry.value.length, plan.depth, entry.layer, first);
        a.total = _transactionGas(escrow, data);
        uint256 derived = a.intrinsic + a.callDataGas + a.storageGas;
        require(
            derived <= a.total,
            string.concat(
                "stage: the causes derived from the rules (",
                vm.toString(derived),
                ") exceed what the transaction pays (",
                vm.toString(a.total),
                ")"
            )
        );
        a.executionGas = a.total - derived;
    }

    /** The mean of the anatomies, cause by cause. */
    function _mean(Anatomy[] memory list) private pure returns (Anatomy memory mean) {
        for (uint256 i = 0; i < list.length; i += 1) {
            mean.total += list[i].total;
            mean.intrinsic += list[i].intrinsic;
            mean.callDataGas += list[i].callDataGas;
            mean.storageGas += list[i].storageGas;
            mean.executionGas += list[i].executionGas;
        }
        mean.total /= list.length;
        mean.intrinsic /= list.length;
        mean.callDataGas /= list.length;
        mean.storageGas /= list.length;
        mean.executionGas /= list.length;
    }

    /** The three causes derived from the rules leave a remainder of at most a tenth: a slot miscounted would leave 22,100 more. */
    function _assertCausesAccountForTheTotal(Anatomy memory a, string memory what) private pure {
        require(
            a.executionGas * 10 <= a.total,
            string.concat(
                "stage, ", what, ": execution is ", vm.toString(a.executionGas), " of ", vm.toString(a.total)
            )
        );
    }

    // ---- what is printed, and what must hold ---------------------------------

    /** The fields of one line of a stage, in the order of the form. */
    function _stageFields(Shape memory shape, Anatomy memory a) private pure returns (string memory) {
        return string.concat(
            " keyLen=", vm.toString(shape.keyLength),
            " valueLen=", vm.toString(shape.valueLength),
            " depth=", vm.toString(_depthOf(shape.count)),
            " total=", vm.toString(a.total),
            " intrinsic=", vm.toString(a.intrinsic),
            " calldata=", vm.toString(a.callDataGas),
            " storage=", vm.toString(a.storageGas),
            " execution=", vm.toString(a.executionGas),
            " storageShare=", vm.toString(a.storageGas * 100 / a.total)
        );
    }

    /** Measures every entry of the plan, prints its lines, and asserts what must hold. */
    function _reportPlan(uint256 s) private {
        Shape memory shape = shapes[s];
        Plan memory plan = _plan(shape);
        Anatomy memory first = _anatomyOf(address(firstOf[s]), plan, 0, true);
        Anatomy[] memory nexts = new Anatomy[](plan.leafCount - 1);
        for (uint256 i = 1; i < plan.leafCount; i++) {
            nexts[i - 1] = _anatomyOf(address(nextOf[s][i - 1]), plan, i, false);
        }
        Anatomy memory next = _mean(nexts);
        // The second entry, staged by the setUp, is staged again.
        uint256 resubmitted = _transactionGas(address(againOf[s]), _stageCall(plan, plan.txs[1]));

        string memory layer = string.concat(" layer=", vm.toString(shape.layer));
        console.log(string.concat("stage", _stageFields(shape, first), layer, " entry=first"));
        console.log(string.concat("stage", _stageFields(shape, next), layer, " entry=next"));
        console.log(string.concat(
            "stage keyLen=", vm.toString(shape.keyLength),
            " valueLen=", vm.toString(shape.valueLength),
            " depth=", vm.toString(plan.depth),
            " total=", vm.toString(resubmitted),
            layer,
            " entry=resubmit"
        ));

        _assertCausesAccountForTheTotal(first, "the first entry");
        _assertCausesAccountForTheTotal(next, "the entries after the first");
        if (shape.valueLength == 32 && shape.keyLength <= 32) {
            assertGe(
                first.storageGas * 100, first.total * STORAGE_SHARE_MIN, "the storage share of the first entry"
            );
            assertGe(
                next.storageGas * 100, next.total * STORAGE_SHARE_MIN, "the storage share of the entries after the first"
            );
        }
        assertLt(resubmitted, first.total, "a resubmission costs less than the first stage");
        assertLt(resubmitted, next.total, "a resubmission costs less than a stage");
        assertTrue(AresEscrow(address(againOf[s])).isStaged(1));
        _assertPrepared(s, plan);
    }

    /** After the measurements the escrows may be read: they were prepared with the plan built here, and hold what the setUp and the test staged. */
    function _assertPrepared(uint256 s, Plan memory plan) private view {
        AresEscrow escrow = AresEscrow(address(firstOf[s]));
        (bytes32 c, bytes32 d, uint256 leafCount, uint256 depth) = escrow.preparedTuple();
        assertEq(c, plan.cStar);
        assertEq(d, plan.dStar);
        assertEq(leafCount, plan.leafCount);
        assertEq(depth, plan.depth);
        // The test staged the first entry there, and one after a first one in each of the others.
        assertEq(escrow.stagedCount(), 1);
        assertTrue(escrow.isStaged(0));
        assertEq(AresEscrow(address(nextOf[s][0])).stagedCount(), 2);
    }

    /** Whether a shape of the baseline already has a key and a value of these lengths, and which. */
    function _baselineOf(uint256 keyLength, uint256 valueLength)
        private
        view
        returns (bool known, uint256 index)
    {
        for (uint256 b = 0; b < baselineShapes.length; b++) {
            Shape memory shape = shapes[baselineShapes[b]];
            if (shape.keyLength == keyLength && shape.valueLength == valueLength) {
                return (true, b);
            }
        }
    }

    /** Two puts of the plain store for the key and the value of the plan: the first put of a store, and a put after one. */
    function _reportBaselinePut(Plan memory plan, uint256 b) private {
        Shape memory shape = shapes[baselineShapes[b]];
        uint256 first = _transactionGas(
            address(storeFirst[b]), _putCall(plan.txs[0].key, plan.txs[0].value)
        );
        uint256 next = _transactionGas(
            address(storeNext[b]), _putCall(plan.txs[1].key, plan.txs[1].value)
        );
        string memory lengths = string.concat(
            " keyLen=", vm.toString(shape.keyLength), " valueLen=", vm.toString(shape.valueLength)
        );
        console.log(string.concat("baseline put", lengths, " total=", vm.toString(first), " entry=first"));
        console.log(string.concat("baseline put", lengths, " total=", vm.toString(next), " entry=next"));
        AresPlainStore fresh = storeFirst[b];
        assertEq(fresh.count(), 1);
        assertEq(fresh.puts(), 1);
        assertEq(fresh.get(string(plan.txs[0].key)), string(plan.txs[0].value));
        AresPlainStore seeded = storeNext[b];
        assertEq(seeded.count(), 2);
        assertEq(seeded.puts(), 2);
        assertEq(seeded.get(string(plan.txs[1].key)), string(plan.txs[1].value));
        // The first put of a store writes its tallies from zero (20,000),
        // where a put after it changes them (2,900).
        assertLt(next, first, "a put after the first costs less than the first put of a store");
    }

    // ---- the calls -----------------------------------------------------------

    function _stageCall(Plan memory plan, Entry memory entry) private pure returns (bytes memory) {
        bytes[] memory entries = new bytes[](1);
        entries[0] = abi.encodePacked(entry.layer, uint32(entry.key.length), entry.key, entry.value);
        return abi.encodeWithSelector(
            AresEscrow.storeBatch.selector,
            plan.cStar,
            plan.dStar,
            entry.index,
            uint256(1),
            entry.leaf,
            entries,
            entry.proof
        );
    }

    function _putCall(bytes memory key, bytes memory value) private pure returns (bytes memory) {
        return abi.encodeWithSelector(AresPlainStore.put.selector, key, value);
    }

    // ---- the storage of a stage, line by line --------------------------------

    /** The slots the data of a key or a value of `length` bytes takes after its head: none under 32 bytes, one per 32 bytes from there. */
    function _dataSlots(uint256 length) private pure returns (uint256) {
        return length < 32 ? 0 : (length + 31) / 32;
    }

    /**
     * The gas of every storage access of a stage that stores its entry,
     * following the contract line by line, every slot cold as in a
     * transaction of its own:
     *
     *   the checks   the phase, read twice; the two labels; the count of
     *                the leaves, for the range of the index;
     *   the flags    the staged flag and the owner of the key: each read,
     *                then written from zero;
     *   the count    of the staged entries: read, then written. It is zero
     *                before the first entry, which pays 20,000 for it; an
     *                entry after it changes it for 2,900;
     *   the entry    its layer (a layer of 0 is zero written over zero:
     *                100); the head of its key, read then written from
     *                zero; the data of the key, in slots written unread;
     *                the head of its value likewise, and its data;
     *   the proof    the depth, read for the length of the proof and at
     *                each turn of its loop; the count of the leaves again,
     *                for the size of the level.
     *
     * A slot costs 2,100 the first time the call touches it and 100 after.
     */
    function _stageStorageGas(
        uint256 keyLength,
        uint256 valueLength,
        uint256 depth,
        uint32 layer,
        bool first
    ) private pure returns (uint256 gas_) {
        gas_ += 2 * COLD + WARM; // the phase, twice
        gas_ += 2 * COLD; // the two labels
        gas_ += COLD; // the count of the leaves: the range of the index
        gas_ += 2 * (COLD + ZERO_TO_VALUE); // the staged flag and the owner of the key: each read, then written
        gas_ += COLD + (first ? ZERO_TO_VALUE : VALUE_TO_OTHER); // the count of the staged entries
        gas_ += COLD + (layer == 0 ? WARM : ZERO_TO_VALUE); // the layer
        gas_ += COLD + ZERO_TO_VALUE; // the head of the key: read, then written
        gas_ += _dataSlots(keyLength) * (COLD + ZERO_TO_VALUE); // the data of the key: slots written unread
        gas_ += COLD + ZERO_TO_VALUE; // the head of the value: read, then written
        gas_ += _dataSlots(valueLength) * (COLD + ZERO_TO_VALUE); // the data of the value: slots written unread
        gas_ += COLD + (depth + 1) * WARM; // the depth: the length of the proof, each turn of the loop
        gas_ += WARM; // the count of the leaves: the size of the level
    }

    // ---- the plans -----------------------------------------------------------

    /** `length` letters for the entry `i`: bytes that are never zero, so that every entry of a plan has the same calldata. */
    function _letters(uint256 i, uint256 length) private pure returns (bytes memory out) {
        out = new bytes(length);
        bytes32 seed = keccak256(abi.encodePacked(i, length));
        for (uint256 j = 0; j < length; j += 1) {
            out[j] = bytes1(uint8(97 + uint8(seed[j % 32]) % 26));
        }
    }

    /**
     * A plan of one shape: every transaction with the key and the value
     * that `_letters` makes for it, and the layer of the shape. The leaves
     * are sorted ascending (equal leaves keep their order), and the tree
     * and the proofs are built here as the core builds them, an odd last
     * node of a level paired with itself.
     */
    function _plan(Shape memory shape) private pure returns (Plan memory plan) {
        Entry[] memory txs = new Entry[](shape.count);
        uint32 layer = shape.layer;
        for (uint256 i = 0; i < shape.count; i++) {
            bytes memory key = _letters(i, shape.keyLength);
            bytes memory value = _letters(shape.count + i, shape.valueLength);
            txs[i] = Entry({
                layer: layer,
                key: key,
                value: value,
                index: i,
                leaf: _leafHash(layer, key, value),
                proof: new bytes32[](0)
            });
        }
        for (uint256 i = 1; i < shape.count; i++) {
            Entry memory item = txs[i];
            uint256 j = i;
            while (j > 0 && txs[j - 1].leaf > item.leaf) {
                txs[j] = txs[j - 1];
                j -= 1;
            }
            txs[j] = item;
        }
        uint256 depth = _depthOf(shape.count);
        bytes32[][] memory levels = new bytes32[][](depth + 1);
        bytes32[] memory leaves = new bytes32[](shape.count);
        for (uint256 i = 0; i < shape.count; i++) {
            txs[i].index = i;
            leaves[i] = txs[i].leaf;
        }
        levels[0] = leaves;
        for (uint256 level = 0; level < depth; level++) {
            bytes32[] memory current = levels[level];
            bytes32[] memory parents = new bytes32[]((current.length + 1) / 2);
            for (uint256 i = 0; i < current.length; i += 2) {
                bytes32 left = current[i];
                bytes32 right = i + 1 < current.length ? current[i + 1] : left;
                parents[i / 2] = _hashPair(left, right);
            }
            levels[level + 1] = parents;
        }
        for (uint256 i = 0; i < shape.count; i++) {
            bytes32[] memory proof = new bytes32[](depth);
            uint256 cursor = i;
            for (uint256 level = 0; level < depth; level++) {
                bytes32[] memory current = levels[level];
                uint256 sibling = cursor % 2 == 0
                    ? (cursor + 1 < current.length ? cursor + 1 : current.length - 1)
                    : cursor - 1;
                proof[level] = current[sibling];
                cursor /= 2;
            }
            txs[i].proof = proof;
        }
        plan = Plan({
            cStar: keccak256("c* of a plan of one shape"),
            dStar: levels[depth][0],
            leafCount: shape.count,
            depth: depth,
            txs: txs
        });
    }

    /** The depth of the tree of `leafCount` leaves. */
    function _depthOf(uint256 leafCount) private pure returns (uint256 depth) {
        for (uint256 size = leafCount; size > 1; size = (size + 1) / 2) {
            depth += 1;
        }
    }

    /** The leaf of a transaction: keccak256(layer || key length || key || value), the numbers uint32. */
    function _leafHash(uint32 layer, bytes memory key, bytes memory value) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(layer, uint32(key.length), key, value));
    }

    /** keccak256(left || right) over the two operands of 32 bytes. */
    function _hashPair(bytes32 left, bytes32 right) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(left, right));
    }

    /** A new escrow for the committee, prepared with the plan's tuple by the quorum. */
    function _prepared(Plan memory plan) private returns (AresEscrow escrow) {
        escrow = new AresEscrow(members, QUORUM, uint8(AresEscrow.Granularity.Packed), 1_000_000_000);
        for (uint256 i = 0; i < QUORUM; i++) {
            vm.prank(members[i]);
            escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        }
        assertTrue(escrow.isPrepared());
    }

    function _stageAsWriter(AresEscrow escrow, Plan memory plan, Entry memory entry) private {
        bytes[] memory entries = new bytes[](1);
        entries[0] = abi.encodePacked(entry.layer, uint32(entry.key.length), entry.key, entry.value);
        vm.prank(WRITER);
        escrow.storeBatch(plan.cStar, plan.dStar, entry.index, 1, entry.leaf, entries, entry.proof);
    }

    // ---- assertions ----------------------------------------------------------

    /** The assertions of the gas test say what failed, and with which values. */
    function assertGe(uint256 left, uint256 right, string memory what) private pure {
        require(
            left >= right,
            string.concat(what, ": ", vm.toString(left), " is below ", vm.toString(right))
        );
    }

    function assertLt(uint256 left, uint256 right, string memory what) private pure {
        require(
            left < right,
            string.concat(what, ": ", vm.toString(left), " is not below ", vm.toString(right))
        );
    }
}
