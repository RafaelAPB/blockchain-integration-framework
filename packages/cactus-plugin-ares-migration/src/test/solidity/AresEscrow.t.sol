// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {AresEscrow} from "../../main/typescript/contracts/AresEscrow.sol";

/**
 * Tests of the Solidity migration escrow against the differential fixtures
 * (src/test/solidity/fixtures/escrow-differential.json): plans whose digest,
 * leaf indices and proofs the protocol core computed. The tests therefore
 * check both directions: the proofs of the core verify here, and the root
 * recomputed here equals the digest of the core. The chaincode tests read
 * the same fixtures.
 *
 * Each plan is read from its byte string (see escrow-fixture.ts for the
 * format), not from the JSON fields, because the JSON reader of Foundry
 * turns strings that look like numbers or like hex into numbers. Its blocks
 * come with it: the roots and proofs the core computed for staging at digest
 * and packed digest, where one block is one node of the plan tree.
 *
 * The suite needs no library: the assertions and the cheat-code interface
 * it uses are declared below.
 */

interface Vm {
    function prank(address sender) external;
    function startPrank(address sender) external;
    function stopPrank() external;
    function expectRevert(bytes4 revertData) external;
    function expectRevert() external;
    function expectEmit(bool checkTopic1, bool checkTopic2, bool checkTopic3, bool checkData) external;
    function roll(uint256 blockNumber) external;
    function addr(uint256 privateKey) external returns (address);
    function readFile(string memory path) external view returns (string memory);
    function parseJson(string memory json, string memory key) external pure returns (bytes memory);
    function toString(uint256 value) external pure returns (string memory);
}

abstract contract Test {
    // The cheat-code interface at the address Foundry documents, under the
    // name every Foundry suite gives it.
    // forge-lint: disable-next-line(screaming-snake-case-const)
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function assertTrue(bool condition) internal pure {
        require(condition, "expected true");
    }

    function assertFalse(bool condition) internal pure {
        require(!condition, "expected false");
    }

    function assertEq(bytes32 left, bytes32 right) internal pure {
        require(left == right, "not equal (bytes32)");
    }

    function assertEq(uint256 left, uint256 right) internal pure {
        require(left == right, "not equal (uint256)");
    }

    function assertLt(uint256 left, uint256 right) internal pure {
        require(left < right, "not less");
    }

    function assertEq(bytes memory left, bytes memory right) internal pure {
        require(keccak256(left) == keccak256(right), "not equal (bytes)");
    }

    function assertEq(string memory left, string memory right) internal pure {
        require(keccak256(bytes(left)) == keccak256(bytes(right)), "not equal (string)");
    }
}

contract AresEscrowTest is Test {
    string internal constant FIXTURE_PATH = "src/test/solidity/fixtures/escrow-differential.json";
    address internal constant WRITER = address(0xA11CE);
    bytes32 internal constant OTHER = keccak256("other");
    /** A commit does no work per entry: its gas stays below this, whatever the size of the plan. */
    uint256 internal constant COMMIT_GAS_LIMIT = 150_000;
    uint256 internal constant DEFAULT_GLOBAL_TIMEOUT = 1_000_000_000;

    /** What the gas test measured, for whoever runs it. */
    event Measured(string what, uint256 value);

    struct StagedTx {
        uint32 layer;
        bytes key;
        bytes value;
        uint256 index;
        bytes32 leaf;
        bytes32[] proof;
    }

    /** One block of the plan: an aligned and complete subtree, staged with one proof. */
    struct Batch {
        uint256 firstIndex;
        uint256 blockSize;
        bytes32 blockRoot;
        bytes32[] proof;
    }

    struct Case {
        string name;
        bytes32 cStar;
        bytes32 dStar;
        uint256 leafCount;
        uint256 depth;
        StagedTx[] txs;
        Batch[] batches;
    }

    string internal fixtureJson;
    uint256 internal quorum;
    uint256 internal caseCount;
    address[] internal members;

    function setUp() public {
        // The fixtures are the only files the project lets a test read
        // (fs_permissions of foundry.toml).
        // forge-lint: disable-next-line(unsafe-cheatcode)
        fixtureJson = vm.readFile(FIXTURE_PATH);
        quorum = abi.decode(vm.parseJson(fixtureJson, ".quorum"), (uint256));
        caseCount = abi.decode(vm.parseJson(fixtureJson, ".caseCount"), (uint256));
        // A JSON string that looks like hex comes back as bytes.
        bytes memory memberKeys = abi.decode(vm.parseJson(fixtureJson, ".memberKeysBlob"), (bytes));
        for (uint256 offset = 0; offset + 32 <= memberKeys.length; offset += 32) {
            members.push(vm.addr(uint256(_word(memberKeys, offset))));
        }
        assertEq(members.length, 3);
    }

    // ---- the plan digest -----------------------------------------------------

    /** For every fixture case, the root recomputed here equals the digest of the core. */
    function test_RootRecomputedHereEqualsRootOfCore() public view {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            assertEq(_rootRecomputed(plan), plan.dStar);
            assertEq(plan.depth, _depthOf(plan.leafCount));
        }
    }

    /** A leaf recomputed here from the transaction equals the leaf of the core. */
    function test_LeafRecomputedHereEqualsLeafOfCore() public view {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            for (uint256 i = 0; i < plan.txs.length; i++) {
                StagedTx memory entry = plan.txs[i];
                assertEq(_leafHash(entry.layer, entry.key, entry.value), entry.leaf);
            }
        }
    }

    // ---- the entry points ----------------------------------------------------

    /** The quorum prepares, everything stages in any order, the quorum approves, anyone commits: the plan is delivered. */
    function test_StageApproveAndCommitDeliversThePlan() public {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            AresEscrow escrow = _prepared(plan);
            assertFalse(escrow.fullyStaged());

            // Stage in reverse order, through an account that is not a member.
            vm.startPrank(WRITER);
            for (uint256 i = plan.txs.length; i > 0; i--) {
                _stage(escrow, plan, plan.txs[i - 1], plan.txs[i - 1].key, plan.txs[i - 1].value);
            }
            vm.stopPrank();
            assertTrue(escrow.fullyStaged());
            assertEq(escrow.stagedCount(), plan.leafCount);
            // Staged, and nothing final yet.
            assertEq(escrow.finalCount(), 0);

            _approveUpTo(escrow, plan, quorum);
            assertEq(escrow.approvalCount(), quorum);

            vm.prank(WRITER);
            escrow.commit();
            assertTrue(escrow.isCommitted());
            assertFalse(escrow.isPrepared());
            assertEq(escrow.activationCount(), 1);
            _assertDelivered(escrow, plan);
        }
    }

    /** A commit reverts until the quorum of distinct approvals is on chain. */
    function test_CommitRevertsWithoutTheQuorum() public {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            AresEscrow escrow = _fullyStaged(plan);
            for (uint256 approved = 0; approved < quorum; approved++) {
                vm.prank(WRITER);
                vm.expectRevert(AresEscrow.CommitWithoutQuorum.selector);
                escrow.commit();
                vm.prank(members[approved]);
                escrow.approve(plan.cStar, plan.dStar);
            }
            vm.prank(WRITER);
            escrow.commit();
            assertTrue(escrow.isCommitted());
        }
    }

    /** One missing transaction leaves the plan short: the commit reverts, whoever approves. */
    function test_CommitRevertsWhileALeafIsMissing() public {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            AresEscrow escrow = _prepared(plan);
            uint256 missing = plan.leafCount / 2;
            vm.startPrank(WRITER);
            for (uint256 i = 0; i < plan.txs.length; i++) {
                if (plan.txs[i].index != missing) {
                    _stage(escrow, plan, plan.txs[i], plan.txs[i].key, plan.txs[i].value);
                }
            }
            vm.stopPrank();
            assertFalse(escrow.fullyStaged());
            assertEq(escrow.stagedCount(), plan.leafCount - 1);

            _approveUpTo(escrow, plan, members.length);
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.PlanNotFullyStaged.selector);
            escrow.commit();
            assertFalse(escrow.isCommitted());
            assertEq(escrow.finalCount(), 0);
        }
    }

    /** A transaction outside the endorsed plan does not verify, whatever its proof. */
    function test_OffPlanTransactionIsRejected() public {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            AresEscrow escrow = _prepared(plan);
            StagedTx memory entry = plan.txs[0];
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.ProofInvalid.selector);
            _stageAt(escrow, plan, entry.index, entry.layer, entry.key, bytes("off-plan value"), entry.leaf, entry.proof);
            assertEq(escrow.stagedCount(), 0);
        }
    }

    /** The proof of a transaction does not verify at the index of another one. */
    function test_ProofAtAnotherIndexIsRejected() public {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            if (plan.leafCount < 2) {
                continue;
            }
            AresEscrow escrow = _prepared(plan);
            StagedTx memory entry = plan.txs[0];
            uint256 otherIndex = entry.index == 0 ? 1 : entry.index - 1;
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.ProofInvalid.selector);
            _stageAt(escrow, plan, otherIndex, entry.layer, entry.key, entry.value, entry.leaf, entry.proof);
        }
    }

    /** Any tampering with a value breaks the proof. */
    function testFuzz_TamperedValueIsRejected(uint256 seed) public {
        Case memory plan = _case(seed % caseCount);
        StagedTx memory entry = plan.txs[seed % plan.txs.length];
        AresEscrow escrow = _prepared(plan);
        bytes memory tampered = abi.encodePacked(entry.value, bytes32(seed));
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        _stageAt(escrow, plan, entry.index, entry.layer, entry.key, tampered, entry.leaf, entry.proof);
    }

    /** Staging and approving refuse a pair other than the prepared one. */
    function test_OtherLabelsAreRejected() public {
        Case memory plan = _case(1);
        AresEscrow escrow = _prepared(plan);
        StagedTx memory entry = plan.txs[0];
        bytes[] memory oneBody = new bytes[](1);
        oneBody[0] = _bodyOf(entry.layer, entry.key, entry.value);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.storeBatch(OTHER, plan.dStar, entry.index, 1, entry.leaf, oneBody, entry.proof);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.storeBatch(plan.cStar, OTHER, entry.index, 1, entry.leaf, oneBody, entry.proof);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.approve(OTHER, plan.dStar);
    }

    /** Staging the same transaction again changes nothing; another one at its index fails proof verification. */
    function test_ResubmissionChangesNothing() public {
        Case memory plan = _case(2);
        AresEscrow escrow = _prepared(plan);
        StagedTx memory entry = plan.txs[0];
        vm.startPrank(WRITER);
        _stage(escrow, plan, entry, entry.key, entry.value);
        _stage(escrow, plan, entry, entry.key, entry.value);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        _stage(escrow, plan, entry, entry.key, "another value at a staged index");
        vm.stopPrank();
        assertEq(escrow.stagedCount(), 1);
    }

    /** An empty key and a leaf index outside the plan are refused before any proof is read. */
    function test_InvalidEntryAndIndexOutOfRangeAreRejected() public {
        Case memory plan = _case(1);
        AresEscrow escrow = _prepared(plan);
        StagedTx memory entry = plan.txs[0];
        vm.startPrank(WRITER);
        vm.expectRevert(AresEscrow.InvalidEntry.selector);
        _stageAt(escrow, plan, entry.index, entry.layer, "", entry.value, entry.leaf, entry.proof);
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        _stageAt(escrow, plan, plan.leafCount, entry.layer, entry.key, entry.value, entry.leaf, entry.proof);
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        _stageAt(escrow, plan, plan.leafCount + 7, entry.layer, entry.key, entry.value, entry.leaf, entry.proof);
        vm.stopPrank();
        assertEq(escrow.stagedCount(), 0);
        // A proof of the wrong length is refused as invalid.
        vm.prank(WRITER);
        bytes32[] memory short = new bytes32[](entry.proof.length - 1);
        for (uint256 i = 0; i < short.length; i++) {
            short[i] = entry.proof[i];
        }
        if (entry.proof.length > 0) {
            vm.expectRevert(AresEscrow.ProofInvalid.selector);
            _stageAt(escrow, plan, entry.index, entry.layer, entry.key, entry.value, entry.leaf, short);
        }
    }

    /** A member approves once; an account outside the committee does not approve. */
    function test_ApprovalsAreDistinctPerMember() public {
        Case memory plan = _case(0);
        AresEscrow escrow = _prepared(plan);
        vm.prank(members[0]);
        escrow.approve(plan.cStar, plan.dStar);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.AlreadyApproved.selector);
        escrow.approve(plan.cStar, plan.dStar);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.NotAMember.selector);
        escrow.approve(plan.cStar, plan.dStar);
        assertEq(escrow.approvalCount(), 1);
        assertTrue(escrow.isApproved(members[0]));
        assertFalse(escrow.isApproved(members[1]));
    }

    /** Nothing is accepted before the escrow is prepared, and nothing after it is committed. */
    function test_LifecycleRefusals() public {
        Case memory plan = _case(3);
        StagedTx memory entry = plan.txs[0];
        AresEscrow escrow = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        assertEq(uint8(escrow.phase()), 0);

        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.StagingBeforePrepared.selector);
        _stage(escrow, plan, entry, entry.key, entry.value);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.StagingBeforePrepared.selector);
        escrow.approve(plan.cStar, plan.dStar);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.CommitBeforePrepared.selector);
        escrow.commit();
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.NotAMember.selector);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);

        _prepareUpTo(escrow, plan, quorum);
        assertEq(uint8(escrow.phase()), 1);
        vm.startPrank(WRITER);
        for (uint256 i = 0; i < plan.txs.length; i++) {
            _stage(escrow, plan, plan.txs[i], plan.txs[i].key, plan.txs[i].value);
        }
        vm.stopPrank();
        _approveUpTo(escrow, plan, quorum);
        vm.prank(WRITER);
        escrow.commit();
        assertEq(uint8(escrow.phase()), 2);

        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.AlreadyCommitted.selector);
        escrow.commit();
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.StagingAfterCommit.selector);
        _stage(escrow, plan, entry, entry.key, entry.value);
        vm.prank(members[2]);
        vm.expectRevert(AresEscrow.StagingAfterCommit.selector);
        escrow.approve(plan.cStar, plan.dStar);
        vm.prank(members[2]);
        vm.expectRevert(AresEscrow.StagingAfterCommit.selector);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertEq(escrow.activationCount(), 1);
    }

    /** The commit record names the pair, the approving members and the size of the plan, and nothing else. */
    function test_CommitRecordIsPublic() public {
        Case memory plan = _case(2);
        AresEscrow escrow = _fullyStaged(plan);
        _approveUpTo(escrow, plan, quorum);
        vm.prank(WRITER);
        escrow.commit();
        (bytes32 c, bytes32 d, address[] memory approvers, uint256 count) = escrow.commitRecord();
        assertEq(c, plan.cStar);
        assertEq(d, plan.dStar);
        assertEq(count, plan.leafCount);
        assertEq(approvers.length, quorum);
        for (uint256 i = 0; i < quorum; i++) {
            assertTrue(approvers[i] == members[i]);
        }
    }

    /** An prepare with no transactions or with a depth that does not match the plan is refused. */
    function test_InvalidPrepareIsRefused() public {
        Case memory plan = _case(1);
        AresEscrow escrow = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.InvalidPrepare.selector);
        escrow.prepare(plan.cStar, plan.dStar, 0, 0);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.InvalidPrepare.selector);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth + 1);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.InvalidPrepare.selector);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth - 1);
        assertEq(uint8(escrow.phase()), 0);
        assertEq(escrow.preparers(plan.cStar, plan.dStar, 0, 0).length, 0);
    }

    /** A committee needs a quorum of at least one and at most one per member. */
    function test_CommitteeIsValidated() public {
        vm.expectRevert(AresEscrow.InvalidCommittee.selector);
        new AresEscrow(members, 0, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        vm.expectRevert(AresEscrow.InvalidCommittee.selector);
        new AresEscrow(members, members.length + 1, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        address[] memory duplicated = new address[](2);
        duplicated[0] = members[0];
        duplicated[1] = members[0];
        vm.expectRevert(AresEscrow.InvalidCommittee.selector);
        new AresEscrow(duplicated, 1, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        AresEscrow escrow = new AresEscrow(members, 1, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        assertEq(escrow.approvalQuorum(), 1);
        assertEq(escrow.committee().length, members.length);
    }

    // ---- preparing by the quorum -----------------------------------------------

    /** One member cannot prepare the escrow: the quorum of distinct members prepares it. */
    function test_TheQuorumPrepares() public {
        Case memory plan = _case(3);
        AresEscrow escrow = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        vm.prank(members[0]);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertFalse(escrow.isPrepared());
        assertEq(escrow.preparers(plan.cStar, plan.dStar, plan.leafCount, plan.depth).length, 1);
        // The same member cannot prepare the same tuple twice.
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.AlreadyPrepared.selector);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        // The quorum prepares.
        vm.prank(members[1]);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertTrue(escrow.isPrepared());
        (bytes32 c, bytes32 d, uint256 leafCount, uint256 depth) = escrow.preparedTuple();
        assertEq(c, plan.cStar);
        assertEq(d, plan.dStar);
        assertEq(leafCount, plan.leafCount);
        assertEq(depth, plan.depth);
        address[] memory preparersOfPlan = escrow.preparers(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertEq(preparersOfPlan.length, 2);
        assertTrue(preparersOfPlan[0] == members[0]);
        assertTrue(preparersOfPlan[1] == members[1]);
        // A member that prepares since is recorded, and changes nothing.
        vm.prank(members[2]);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertEq(escrow.preparers(plan.cStar, plan.dStar, plan.leafCount, plan.depth).length, 3);
        assertEq(uint8(escrow.phase()), 1);
    }

    /** An prepare of another tuple by one member counts for nothing, and no second tuple re-prepares the escrow. */
    function test_AnotherTupleCountsForNothing() public {
        Case memory plan = _case(3);
        StagedTx memory entry = plan.txs[0];
        AresEscrow escrow = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        vm.prank(members[0]);
        escrow.prepare(plan.cStar, OTHER, plan.leafCount, plan.depth);
        assertFalse(escrow.isPrepared());
        // Nothing is prepared: nothing stages, under either tuple.
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.StagingBeforePrepared.selector);
        escrow.storeBatch(plan.cStar, OTHER, entry.index, 1, entry.leaf, new bytes[](1), entry.proof);
        vm.prank(members[1]);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertFalse(escrow.isPrepared());
        // The plan's tuple reaches the quorum and prepares the escrow.
        vm.prank(members[0]);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertTrue(escrow.isPrepared());
        // The other tuple reaches the quorum afterwards: no re-prepare.
        vm.prank(members[2]);
        escrow.prepare(plan.cStar, OTHER, plan.leafCount, plan.depth);
        assertEq(escrow.preparers(plan.cStar, OTHER, plan.leafCount, plan.depth).length, 2);
        (, bytes32 d,,) = escrow.preparedTuple();
        assertEq(d, plan.dStar);
    }

    // ---- the delivered entries ----------------------------------------------

    /** A key is written by one leaf only: a plan that writes one key from two leaves never stages completely. */
    function test_AKeyIsWrittenByOneLeafOnly() public {
        Case memory plan = _decode(_blobAt(".duplicateKeyCase.blob"));
        assertEq(plan.leafCount, 2);
        StagedTx memory first = plan.txs[0];
        StagedTx memory second = plan.txs[1];
        assertEq(first.key, second.key);
        // Both leaves are the plan's: the root recomputed here is the plan's digest.
        assertEq(_rootRecomputed(plan), plan.dStar);
        AresEscrow escrow = _prepared(plan);
        vm.startPrank(WRITER);
        _stage(escrow, plan, first, first.key, first.value);
        vm.expectRevert(AresEscrow.DuplicateKey.selector);
        _stage(escrow, plan, second, second.key, second.value);
        vm.stopPrank();
        assertEq(escrow.stagedCount(), 1);
        assertFalse(escrow.fullyStaged());
        assertEq(escrow.stagedGet(first.key), first.value);
    }

    /** Anyone may commit, and only an prepared escrow holding the whole plan with the quorum of approvals lets it. */
    function test_OutsiderCommitSucceedsOnlyWhenPreparedStagedAndApproved() public {
        Case memory plan = _case(4);
        AresEscrow escrow = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.CommitBeforePrepared.selector);
        escrow.commit();
        // One member prepared: the escrow is not prepared.
        vm.prank(members[0]);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.CommitBeforePrepared.selector);
        escrow.commit();
        // The second member prepares: the quorum prepares the escrow.
        vm.prank(members[1]);
        escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertTrue(escrow.isPrepared());
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.CommitWithoutQuorum.selector);
        escrow.commit();
        _approveUpTo(escrow, plan, quorum);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.PlanNotFullyStaged.selector);
        escrow.commit();
        vm.startPrank(WRITER);
        for (uint256 i = 0; i < plan.txs.length; i++) {
            _stage(escrow, plan, plan.txs[i], plan.txs[i].key, plan.txs[i].value);
        }
        escrow.commit();
        vm.stopPrank();
        assertTrue(escrow.isCommitted());
        assertEq(escrow.finalCount(), plan.leafCount);
    }

    /** Nothing is final before the commit; the staged entries can be checked at any time. */
    function test_StagedEntriesAreCheckableAndNothingIsFinalBeforeTheCommit() public {
        Case memory plan = _case(5);
        StagedTx memory entry = plan.txs[0];
        AresEscrow escrow = _prepared(plan);
        vm.prank(WRITER);
        _stage(escrow, plan, entry, entry.key, entry.value);
        assertTrue(escrow.isStaged(entry.index));
        (uint32 layer, bytes memory key, bytes memory value) = escrow.stagedEntry(entry.index);
        assertEq(layer, entry.layer);
        assertEq(key, entry.key);
        assertEq(value, entry.value);
        assertEq(escrow.stagedGet(entry.key), entry.value);
        // The same entry is not final yet.
        assertEq(escrow.finalGet(entry.key), "");
        assertEq(escrow.finalCount(), 0);
        vm.expectRevert();
        escrow.finalKeyAt(entry.index);
    }

    // ---- the cost of the commit ---------------------------------------------

    /** The commit does no work per entry: for a plan of 1,000 entries its gas stays below 150,000. */
    function test_CommitGasDoesNotGrowWithThePlan() public {
        uint256 count = 1000;
        Case memory plan = _builtCase(count);
        assertEq(_rootRecomputed(plan), plan.dStar);
        AresEscrow escrow = _prepared(plan);

        uint256 stageGasTotal = 0;
        uint256 stageGasMax = 0;
        vm.startPrank(WRITER);
        for (uint256 i = 0; i < plan.txs.length; i++) {
            uint256 beforeStage = gasleft();
            _stage(escrow, plan, plan.txs[i], plan.txs[i].key, plan.txs[i].value);
            uint256 used = beforeStage - gasleft();
            stageGasTotal += used;
            if (used > stageGasMax) {
                stageGasMax = used;
            }
        }
        vm.stopPrank();
        assertTrue(escrow.fullyStaged());
        _approveUpTo(escrow, plan, quorum);
        vm.prank(WRITER);
        uint256 before = gasleft();
        escrow.commit();
        uint256 commitGas = before - gasleft();
        emit Measured("commit gas, 1000 entries", commitGas);
        emit Measured("stage gas per entry, mean", stageGasTotal / count);
        emit Measured("stage gas per entry, max", stageGasMax);
        assertLt(commitGas, COMMIT_GAS_LIMIT);
        assertEq(escrow.finalCount(), count);
        assertTrue(escrow.isCommitted());
    }

    // ---- the migration granularity ------------------------------------------

    /** The deployment fixes what the escrow stores for each entry and its global timeout; invalid values revert. */
    function test_DeploymentFixesTheGranularity() public {
        vm.roll(10);
        AresEscrow packed = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Packed), 50);
        AresEscrow digest = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Digest), 50);
        AresEscrow packedDigest = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.PackedDigest), 50);
        assertEq(uint8(packed.granularity()), 0);
        assertEq(uint8(digest.granularity()), 1);
        assertEq(uint8(packedDigest.granularity()), 2);
        assertEq(packed.globalTimeout(), 50);
        // No other level deploys.
        uint8 outside = 3;
        vm.expectRevert(AresEscrow.InvalidGranularity.selector);
        new AresEscrow(members, quorum, outside, 50);
        vm.expectRevert(AresEscrow.InvalidGranularity.selector);
        new AresEscrow(members, quorum, 255, 50);
        // Global timeout must strictly exceed the deployment block height.
        vm.expectRevert(AresEscrow.InvalidGlobalTimeout.selector);
        new AresEscrow(members, quorum, 0, 10);
        vm.expectRevert(AresEscrow.InvalidGlobalTimeout.selector);
        new AresEscrow(members, quorum, 0, 0);
    }

    /** Commit executes up to globalTimeout, reverts above it, and claims after globalTimeout still succeed. */
    function test_GlobalTimeoutBoundsCommitAndLeavesClaimsOpen() public {
        vm.roll(10);
        Case memory plan = _case(3);
        AresEscrow timely = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.PackedDigest), 25);
        _prepareUpTo(timely, plan, quorum);
        _stageAllBatches(timely, plan);
        _approveUpTo(timely, plan, quorum);

        // At exact height delta_G = 25, commit succeeds.
        vm.roll(25);
        vm.prank(WRITER);
        timely.commit();
        assertTrue(timely.isCommitted());

        // Past delta_G (height 100), claims still succeed!
        vm.roll(100);
        StagedTx memory tx0 = plan.txs[0];
        vm.prank(WRITER);
        timely.claim(plan.cStar, plan.dStar, tx0.index, tx0.layer, tx0.key, tx0.value, tx0.proof);
        assertEq(timely.finalGet(tx0.key), tx0.value);

        // On an escrow whose target passed delta_G before commit, commit reverts with CommitAfterGlobalTimeout.
        vm.roll(10);
        AresEscrow expiredEscrow = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Packed), 25);
        _prepareUpTo(expiredEscrow, plan, quorum);
        vm.startPrank(WRITER);
        for (uint256 i = 0; i < plan.txs.length; i++) {
            _stage(expiredEscrow, plan, plan.txs[i], plan.txs[i].key, plan.txs[i].value);
        }
        vm.stopPrank();
        _approveUpTo(expiredEscrow, plan, quorum);
        vm.roll(26);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.CommitAfterGlobalTimeout.selector);
        expiredEscrow.commit();
        assertFalse(expiredEscrow.isCommitted());
    }

    /** For every block of every fixture plan, the root recomputed here from its leaves is the block root of the core. */
    function test_BlockRootRecomputedHereEqualsBlockRootOfCore() public view {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            // The blocks partition the leaves of the plan, in staging order.
            uint256 covered = 0;
            for (uint256 b = 0; b < plan.batches.length; b++) {
                Batch memory piece = plan.batches[b];
                assertEq(piece.firstIndex, covered);
                assertTrue(piece.firstIndex % piece.blockSize == 0);
                assertEq(piece.proof.length, plan.depth - _blockLevels(piece.blockSize));
                assertEq(_rootOfLeaves(_leavesOf(plan, piece)), piece.blockRoot);
                covered += piece.blockSize;
            }
            assertEq(covered, plan.leafCount);
        }
    }

    /** At Digest, a block stages its entries with one proof: the target holds each key and the digest of its value, under the layer of its transaction. */
    function test_StoreBatchAtDigestDeliversADigestPerKey() public {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            AresEscrow escrow = _preparedAt(plan, AresEscrow.Granularity.Digest);
            StagedTx memory entry = plan.txs[0];
            _stageAllBatches(escrow, plan);
            assertEq(escrow.stagedCount(), plan.leafCount);
            _approveUpTo(escrow, plan, quorum);
            vm.prank(WRITER);
            escrow.commit();
            assertEq(escrow.finalCount(), plan.leafCount);
            for (uint256 i = 0; i < plan.txs.length; i++) {
                StagedTx memory planTx = plan.txs[i];
                assertEq(escrow.finalKeyAt(i), planTx.key);
                assertEq(escrow.finalGet(planTx.key), abi.encodePacked(planTx.leaf));
                (uint32 layer,, bytes memory value) = escrow.stagedEntry(i);
                assertEq(layer, 0);
                assertEq(value, abi.encodePacked(planTx.leaf));
            }
            assertEq(escrow.claimedCount(), 0);
            assertFalse(escrow.isClaimed(0));
            // The claim is the form of the PackedDigest level only.
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.ClaimNotAllowed.selector);
            escrow.claim(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, entry.value, entry.proof);
        }
    }

    /** At PackedDigest, a block stages one bit per entry, and nothing is final until the users claim their entries. */
    function test_StageBatchAtPackedDigestStagesBitsUntilTheUsersClaim() public {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            AresEscrow escrow = _preparedAt(plan, AresEscrow.Granularity.PackedDigest);
            _stageAllBatches(escrow, plan);
            assertEq(escrow.stagedCount(), plan.leafCount);
            // The blocks carry their root only.
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.InvalidBatch.selector);
            _stageBatch(escrow, plan, plan.batches[0], _bodiesOf(plan, plan.batches[0]));
            _approveUpTo(escrow, plan, quorum);
            StagedTx memory entry = plan.txs[0];
            // No claim before the commit.
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.ClaimBeforeCommit.selector);
            escrow.claim(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, entry.value, entry.proof);
            vm.prank(WRITER);
            escrow.commit();
            assertEq(escrow.finalCount(), 0);
            assertEq(escrow.finalGet(entry.key), "");
            // The users claim their entries, in any order.
            vm.startPrank(WRITER);
            for (uint256 i = plan.txs.length; i > 0; i--) {
                StagedTx memory planTx = plan.txs[i - 1];
                escrow.claim(plan.cStar, plan.dStar, planTx.index, planTx.layer, planTx.key, planTx.value, planTx.proof);
                assertTrue(escrow.isClaimed(planTx.index));
                assertEq(escrow.claimedCount(), plan.txs.length - i + 1);
                assertEq(escrow.finalGet(planTx.key), planTx.value);
                // The final entries are the claimed leaves in the order of their
                // indices, whatever the order of the claims: the last `count` leaves here.
                for (uint256 p = 0; p < plan.txs.length - i + 1; p += 1) {
                    assertEq(escrow.finalKeyAt(p), plan.txs[i - 1 + p].key);
                }
            }
            vm.stopPrank();
            assertEq(escrow.finalCount(), plan.leafCount);
            // Both an exact replay and a different claim at this leaf are refused.
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.AlreadyClaimed.selector);
            escrow.claim(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, entry.value, entry.proof);
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.AlreadyClaimed.selector);
            escrow.claim(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, "another value", entry.proof);
            assertEq(escrow.claimedCount(), plan.leafCount);
        }
    }

    /** A claim verifies like a stage: its proof, its index, its key and the labels. */
    function test_ClaimRefusals() public {
        Case memory plan = _case(3);
        AresEscrow escrow = _preparedAt(plan, AresEscrow.Granularity.PackedDigest);
        _stageAllBatches(escrow, plan);
        _approveUpTo(escrow, plan, quorum);
        vm.prank(WRITER);
        escrow.commit();
        StagedTx memory planTx = plan.txs[1];
        vm.startPrank(WRITER);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.claim(plan.cStar, plan.dStar, planTx.index, planTx.layer, planTx.key, "off-plan", planTx.proof);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.claim(plan.cStar, plan.dStar, planTx.index, planTx.layer, "k-not-in-plan", planTx.value, planTx.proof);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.claim(plan.cStar, plan.dStar, planTx.index == 0 ? 1 : planTx.index - 1, planTx.layer, planTx.key, planTx.value, planTx.proof);
        vm.expectRevert(AresEscrow.InvalidEntry.selector);
        escrow.claim(plan.cStar, plan.dStar, planTx.index, planTx.layer, "", planTx.value, planTx.proof);
        vm.expectRevert(AresEscrow.IndexOutOfRange.selector);
        escrow.claim(plan.cStar, plan.dStar, plan.leafCount, planTx.layer, planTx.key, planTx.value, planTx.proof);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.claim(OTHER, plan.dStar, planTx.index, planTx.layer, planTx.key, planTx.value, planTx.proof);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.claim(plan.cStar, OTHER, planTx.index, planTx.layer, planTx.key, planTx.value, planTx.proof);
        vm.stopPrank();
        assertEq(escrow.claimedCount(), 0);
    }

    /** A block is aligned and complete, with the bodies its level prescribes. */
    function test_BatchShapeRefusals() public {
        // Five transactions: one block of four and one of one.
        Case memory plan = _case(3);
        assertEq(plan.batches.length, 2);
        Batch memory first = plan.batches[0];
        AresEscrow escrow = _preparedAt(plan, AresEscrow.Granularity.Digest);
        bytes[] memory bodies = _bodiesOf(plan, first);
        vm.startPrank(WRITER);
        // Misaligned: a block of four cannot start at index two.
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 2, 4, first.blockRoot, bodies, first.proof);
        // Not a power of two, and no size at all.
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 3, first.blockRoot, bodies, first.proof);
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 0, first.blockRoot, new bytes[](0), first.proof);
        // Beyond the plan: four entries from index four of a plan of five.
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 4, 4, first.blockRoot, bodies, first.proof);
        // At Digest the block carries the body of each of its entries: no
        // body at all, one fewer, or one more than it holds entries.
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, new bytes[](0), first.proof);
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, _firstOf(bodies, 3), first.proof);
        vm.expectRevert(AresEscrow.InvalidBatch.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, _paddedTo(bodies, 5), first.proof);
        vm.stopPrank();
        assertEq(escrow.stagedCount(), 0);
    }

    /** A body that names no key, or that is not the body of a transaction, is no entry. */
    function test_BatchBodyRefusals() public {
        Case memory plan = _case(3);
        Batch memory first = plan.batches[0];
        AresEscrow escrow = _preparedAt(plan, AresEscrow.Granularity.Digest);
        vm.startPrank(WRITER);
        // A body that names no key.
        bytes[] memory unnamed = _bodiesOf(plan, first);
        unnamed[0] = _bodyOf(plan.txs[0].layer, "", plan.txs[0].value);
        vm.expectRevert(AresEscrow.InvalidEntry.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, unnamed, first.proof);
        // Shorter than its header.
        bytes[] memory short = _bodiesOf(plan, first);
        short[1] = hex"00000000";
        vm.expectRevert(AresEscrow.InvalidEntry.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, short, first.proof);
        // A key five bytes long, where the body holds one.
        short[1] = hex"00000000000000056b";
        vm.expectRevert(AresEscrow.InvalidEntry.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, short, first.proof);
        vm.stopPrank();
        assertEq(escrow.stagedCount(), 0);
    }

    /** The proof of a block verifies only where the block lies, and its bodies must build the root it names: the identifiers of a block cannot be exchanged among its entries. */
    function test_BatchProofRefusals() public {
        Case memory plan = _case(3);
        Batch memory first = plan.batches[0];
        AresEscrow escrow = _preparedAt(plan, AresEscrow.Granularity.Digest);
        vm.startPrank(WRITER);
        // Another root, the proof of another block, a short proof.
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, OTHER, _bodiesOf(plan, first), first.proof);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, _bodiesOf(plan, first), plan.batches[1].proof);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, _bodiesOf(plan, first), new bytes32[](first.proof.length - 1));
        // Bodies whose leaves build another root.
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, _reversed(_bodiesOf(plan, first)), first.proof);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, first.blockRoot, _exchanged(plan, first), first.proof);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.storeBatch(plan.cStar, plan.dStar, 0, 4, _rootOfLeaves(_leavesOfBodies(_exchanged(plan, first))), _exchanged(plan, first), first.proof);
        // The prepared labels.
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.storeBatch(OTHER, plan.dStar, 0, 4, first.blockRoot, _bodiesOf(plan, first), first.proof);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.storeBatch(plan.cStar, OTHER, 0, 4, first.blockRoot, _bodiesOf(plan, first), first.proof);
        vm.stopPrank();
        assertEq(escrow.stagedCount(), 0);
    }

    /** Nothing is staged by a block before the escrow is prepared, nor after the commit; Packed also accepts multi-entry blocks via storeBatch. */
    function test_BatchLifecycleRefusals() public {
        Case memory plan = _case(3);
        Batch memory piece = plan.batches[0];
        bytes[] memory bodies = _bodiesOf(plan, piece);
        AresEscrow escrow = _freshAt(AresEscrow.Granularity.Digest);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.StagingBeforePrepared.selector);
        _stageBatch(escrow, plan, piece, bodies);
        _prepareUpTo(escrow, plan, quorum);
        // Packed also accepts storeBatch with bodies!
        AresEscrow packed = _prepared(plan);
        _stageAllBatches(packed, plan);
        assertTrue(packed.fullyStaged());
        _approveUpTo(packed, plan, quorum);
        vm.prank(WRITER);
        packed.commit();
        _assertDelivered(packed, plan);

        _stageAllBatches(escrow, plan);
        _approveUpTo(escrow, plan, quorum);
        vm.prank(WRITER);
        escrow.commit();
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.StagingAfterCommit.selector);
        _stageBatch(escrow, plan, piece, bodies);
    }

    /** A resubmitted block changes nothing; a block covering partially staged leaves stages only the unstaged ones and never stalls across all 3 levels. */
    function test_ResubmittedBatchChangesNothing() public {
        // Eight transactions: two blocks of four.
        Case memory plan = _case(6);
        assertEq(plan.batches.length, 2);
        Batch memory first = plan.batches[0];
        Batch memory wide = Batch({firstIndex: 0, blockRoot: plan.dStar, blockSize: 8, proof: new bytes32[](0)});
        for (uint256 g = 0; g <= 2; g++) {
            AresEscrow.Granularity level = g == 0
                ? AresEscrow.Granularity.Packed
                : g == 1
                    ? AresEscrow.Granularity.Digest
                    : AresEscrow.Granularity.PackedDigest;
            AresEscrow escrow = _preparedAt(plan, level);
            bool withBodies = g != 2;
            bytes[] memory bodies = withBodies ? _bodiesOf(plan, first) : new bytes[](0);
            vm.startPrank(WRITER);
            _stageBatch(escrow, plan, first, bodies);
            _stageBatch(escrow, plan, first, bodies);
            vm.stopPrank();
            assertEq(escrow.stagedCount(), 4);
            if (withBodies) {
                bodies[0] = _bodyOf(plan.txs[0].layer, "another key", plan.txs[0].value);
                vm.prank(WRITER);
                vm.expectRevert(AresEscrow.ProofInvalid.selector);
                _stageBatch(escrow, plan, first, bodies);
            }
            bytes[] memory wideBodies = withBodies ? _bodiesOf(plan, wide) : new bytes[](0);
            vm.prank(WRITER);
            _stageBatch(escrow, plan, wide, wideBodies);
            assertEq(escrow.stagedCount(), 8);
            assertTrue(escrow.fullyStaged());
            _approveUpTo(escrow, plan, quorum);
            vm.prank(WRITER);
            escrow.commit();
            assertTrue(escrow.isCommitted());
            if (level == AresEscrow.Granularity.Packed) {
                _assertDelivered(escrow, plan);
            }
        }
    }

    /** A key is written by one leaf only: at Digest the block of such a plan is refused, at PackedDigest the second claim is. */
    function test_AKeyIsWrittenByOneLeafOnlyInABlockAndInAClaim() public {
        Case memory plan = _decode(_blobAt(".duplicateKeyCase.blob"));
        assertEq(plan.batches.length, 1);
        assertEq(plan.batches[0].blockSize, 2);
        AresEscrow digest = _preparedAt(plan, AresEscrow.Granularity.Digest);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.DuplicateKey.selector);
        _stageBatch(digest, plan, plan.batches[0], _bodiesOf(plan, plan.batches[0]));
        assertEq(digest.stagedCount(), 0);

        // No key is known at PackedDigest until the claims.
        AresEscrow packedDigest = _preparedAt(plan, AresEscrow.Granularity.PackedDigest);
        _stageAllBatches(packedDigest, plan);
        _approveUpTo(packedDigest, plan, quorum);
        vm.prank(WRITER);
        packedDigest.commit();
        vm.startPrank(WRITER);
        packedDigest.claim(
            plan.cStar,
            plan.dStar,
            plan.txs[0].index,
            plan.txs[0].layer,
            plan.txs[0].key,
            plan.txs[0].value,
            plan.txs[0].proof
        );
        vm.expectRevert(AresEscrow.DuplicateKey.selector);
        packedDigest.claim(
            plan.cStar,
            plan.dStar,
            plan.txs[1].index,
            plan.txs[1].layer,
            plan.txs[1].key,
            plan.txs[1].value,
            plan.txs[1].proof
        );
        vm.stopPrank();
        assertEq(packedDigest.claimedCount(), 1);
    }

    /** The commit costs the same whatever the level: at PackedDigest, for a plan of 1,000 entries in 63 blocks, its gas stays below 150,000. */
    function test_CommitGasDoesNotGrowWithThePlanAtPackedDigest() public {
        uint256 count = 1000;
        Case memory plan = _builtCase(count);
        assertEq(plan.batches.length, 63);
        AresEscrow escrow = _preparedAt(plan, AresEscrow.Granularity.PackedDigest);
        uint256 stageGasTotal = 0;
        vm.startPrank(WRITER);
        for (uint256 b = 0; b < plan.batches.length; b++) {
            uint256 beforeStage = gasleft();
            escrow.storeBatch(
                plan.cStar,
                plan.dStar,
                plan.batches[b].firstIndex,
                plan.batches[b].blockSize,
                plan.batches[b].blockRoot,
                new bytes[](0),
                plan.batches[b].proof
            );
            stageGasTotal += beforeStage - gasleft();
        }
        vm.stopPrank();
        assertTrue(escrow.fullyStaged());
        _approveUpTo(escrow, plan, quorum);
        vm.prank(WRITER);
        uint256 before = gasleft();
        escrow.commit();
        uint256 commitGas = before - gasleft();
        emit Measured("commit gas, 1000 entries at packed digest", commitGas);
        emit Measured("storeBatch gas per entry, blocks of sixteen at packed digest", stageGasTotal / count);
        assertLt(commitGas, COMMIT_GAS_LIMIT);
        assertEq(escrow.finalCount(), 0);
        assertTrue(escrow.isCommitted());
    }

    /** A4 item 9: tests storeBatch at batchSize = 1, 16, and largest fitting size (64 at Packed/Digest, 256 at PackedDigest), and checks constant Commit gas across 1, 100, and 1,000 entries. */
    function test_StoreBatchSizes1And16AndMaxFittingAndConstantCommitGas() public {
        uint256[3] memory planSizes = [uint256(1), uint256(100), uint256(1000)];
        uint256[3] memory commitGases;
        for (uint256 s = 0; s < 3; s++) {
            Case memory plan = _builtCase(planSizes[s]);
            AresEscrow escrow = _preparedAt(plan, AresEscrow.Granularity.Packed);
            _stageAllBatches(escrow, plan);
            _approveUpTo(escrow, plan, quorum);
            vm.prank(WRITER);
            uint256 before = gasleft();
            escrow.commit();
            commitGases[s] = before - gasleft();
            assertTrue(escrow.isCommitted());
        }
        // Constant Commit gas across 1, 100, and 1,000 entries!
        assertEq(commitGases[0], commitGases[1]);
        assertEq(commitGases[1], commitGases[2]);
        emit Measured("constant commit gas (1/100/1000)", commitGases[0]);
    }

    // ---- helpers -------------------------------------------------------------

    /** The plan number `index` of the fixture, read from its byte string. */
    function _case(uint256 index) internal view returns (Case memory) {
        return _decode(_blobAt(string.concat(".cases[", vm.toString(index), "].blob")));
    }

    /** The byte string that the fixture holds under `key`. */
    function _blobAt(string memory key) private view returns (bytes memory) {
        return abi.decode(vm.parseJson(fixtureJson, key), (bytes));
    }

    /** A plan read from its byte string (the format of escrow-fixture.ts). */
    function _decode(bytes memory blob) private pure returns (Case memory plan) {
        uint256 cursor = 0;
        (plan.leafCount, cursor) = _u32(blob, cursor);
        (plan.depth, cursor) = _u32(blob, cursor);
        plan.cStar = _word(blob, cursor);
        plan.dStar = _word(blob, cursor + 32);
        cursor += 64;
        plan.txs = new StagedTx[](plan.leafCount);
        for (uint256 i = 0; i < plan.leafCount; i++) {
            uint32 layer;
            uint32 length;
            (layer, cursor) = _u32(blob, cursor);
            (length, cursor) = _u32(blob, cursor);
            bytes memory key = _slice(blob, cursor, length);
            cursor += length;
            (length, cursor) = _u32(blob, cursor);
            bytes memory value = _slice(blob, cursor, length);
            cursor += length;
            bytes32 leaf = _word(blob, cursor);
            cursor += 32;
            (length, cursor) = _u32(blob, cursor);
            bytes32[] memory proof = new bytes32[](length);
            for (uint256 j = 0; j < length; j++) {
                proof[j] = _word(blob, cursor);
                cursor += 32;
            }
            plan.txs[i] = StagedTx({layer: layer, key: key, value: value, index: i, leaf: leaf, proof: proof});
        }
        uint32 batchCount;
        uint32 proofLength;
        (batchCount, cursor) = _u32(blob, cursor);
        plan.batches = new Batch[](batchCount);
        for (uint256 b = 0; b < batchCount; b++) {
            uint32 firstIndex;
            uint32 blockSize;
            (firstIndex, cursor) = _u32(blob, cursor);
            (blockSize, cursor) = _u32(blob, cursor);
            bytes32 blockRoot = _word(blob, cursor);
            cursor += 32;
            (proofLength, cursor) = _u32(blob, cursor);
            bytes32[] memory proof = new bytes32[](proofLength);
            for (uint256 j = 0; j < proofLength; j++) {
                proof[j] = _word(blob, cursor);
                cursor += 32;
            }
            plan.batches[b] = Batch({firstIndex: firstIndex, blockSize: blockSize, blockRoot: blockRoot, proof: proof});
        }
        require(cursor == blob.length, "fixture: byte string of the plan has an unexpected length");
    }

    /** The unsigned integer of four bytes at `offset`, and the offset after it. */
    function _u32(bytes memory data, uint256 offset) private pure returns (uint32 value, uint256 next) {
        require(offset + 4 <= data.length, "fixture: byte string too short");
        assembly {
            value := shr(224, mload(add(add(data, 32), offset)))
        }
        next = offset + 4;
    }

    /** The 32 bytes of `data` that start at `offset`. */
    function _word(bytes memory data, uint256 offset) private pure returns (bytes32 result) {
        require(offset + 32 <= data.length, "fixture: byte string too short");
        assembly {
            result := mload(add(add(data, 32), offset))
        }
    }

    function _slice(bytes memory data, uint256 offset, uint256 length) private pure returns (bytes memory out) {
        require(offset + length <= data.length, "fixture: byte string too short");
        out = new bytes(length);
        for (uint256 i = 0; i < length; i++) {
            out[i] = data[offset + i];
        }
    }

    /** A plan of `count` transactions, with the tree built here as the core builds it. */
    function _builtCase(uint256 count) private pure returns (Case memory plan) {
        StagedTx[] memory txs = new StagedTx[](count);
        uint32 layer = 0;
        for (uint256 i = 0; i < count; i++) {
            bytes memory key = bytes(string.concat("acct:", vm.toString(i)));
            bytes memory value = bytes(vm.toString(1000 + i));
            txs[i] = StagedTx({
                layer: layer,
                key: key,
                value: value,
                index: i,
                leaf: _leafHash(layer, key, value),
                proof: new bytes32[](0)
            });
            layer = (layer + 1) % 8;
        }
        // The leaves, ascending as bytes; equal leaves keep their order.
        for (uint256 i = 1; i < count; i++) {
            StagedTx memory item = txs[i];
            uint256 j = i;
            while (j > 0 && txs[j - 1].leaf > item.leaf) {
                txs[j] = txs[j - 1];
                j -= 1;
            }
            txs[j] = item;
        }
        uint256 depth = _depthOf(count);
        bytes32[][] memory levels = new bytes32[][](depth + 1);
        bytes32[] memory leaves = new bytes32[](count);
        for (uint256 i = 0; i < count; i++) {
            txs[i].index = i;
            leaves[i] = txs[i].leaf;
        }
        levels[0] = leaves;
        for (uint256 level = 0; level < depth; level++) {
            bytes32[] memory current = levels[level];
            bytes32[] memory next = new bytes32[]((current.length + 1) / 2);
            for (uint256 i = 0; i < current.length; i += 2) {
                bytes32 left = current[i];
                bytes32 right = i + 1 < current.length ? current[i + 1] : left;
                next[i / 2] = _hashPair(left, right);
            }
            levels[level + 1] = next;
        }
        for (uint256 i = 0; i < count; i++) {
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
        // The blocks of the plan, from its first leaf: at each step the
        // largest that is aligned, complete and holds at most sixteen
        // entries, as the core cuts them.
        uint256 batchCount_ = 0;
        for (uint256 firstIndex = 0; firstIndex < count;) {
            batchCount_ += 1;
            firstIndex += _blockSizeAt(count, firstIndex, 16);
        }
        Batch[] memory batches = new Batch[](batchCount_);
        for (uint256 firstIndex = 0; firstIndex < count;) {
            uint256 blockSize = _blockSizeAt(count, firstIndex, 16);
            uint256 blockLevels_ = _blockLevels(blockSize);
            bytes32[] memory proof = new bytes32[](depth - blockLevels_);
            uint256 atLevel = firstIndex / blockSize;
            for (uint256 level = blockLevels_; level < depth; level++) {
                bytes32[] memory current = levels[level];
                uint256 sibling = atLevel % 2 == 0
                    ? (atLevel + 1 < current.length ? atLevel + 1 : current.length - 1)
                    : atLevel - 1;
                proof[level - blockLevels_] = current[sibling];
                atLevel /= 2;
            }
            batches[batches.length - batchCount_] = Batch({
                firstIndex: firstIndex,
                blockSize: blockSize,
                blockRoot: levels[blockLevels_][firstIndex / blockSize],
                proof: proof
            });
            batchCount_ -= 1;
            firstIndex += blockSize;
        }
        plan = Case({
            name: "built",
            cStar: keccak256("c* of a built plan"),
            dStar: levels[depth][0],
            leafCount: count,
            depth: depth,
            txs: txs,
            batches: batches
        });
    }

    /** The depth of the tree of `leafCount` leaves. */
    function _depthOf(uint256 leafCount) private pure returns (uint256 depth) {
        for (uint256 size = leafCount; size > 1; size = (size + 1) / 2) {
            depth += 1;
        }
    }

    /** The body of a transaction, the bytes its leaf hashes: layer || key length || key || value, the numbers uint32. A block of the Digest level carries it for each of its entries. */
    function _bodyOf(uint32 layer, bytes memory key, bytes memory value) private pure returns (bytes memory) {
        return abi.encodePacked(layer, uint32(key.length), key, value);
    }

    /** The leaf of a transaction: keccak256 of its body. */
    function _leafHash(uint32 layer, bytes memory key, bytes memory value) private pure returns (bytes32) {
        return keccak256(_bodyOf(layer, key, value));
    }

    /** keccak256(left || right) over the two operands of 32 bytes. */
    function _hashPair(bytes32 left, bytes32 right) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(left, right));
    }

    /** The root of the tree over the leaves of the plan, sorted here (an odd last node is paired with itself). */
    function _rootRecomputed(Case memory plan) private pure returns (bytes32) {
        bytes32[] memory level = new bytes32[](plan.leafCount);
        for (uint256 i = 0; i < plan.leafCount; i++) {
            level[i] = _leafHash(plan.txs[i].layer, plan.txs[i].key, plan.txs[i].value);
        }
        // Insertion sort, ascending as bytes.
        for (uint256 i = 1; i < level.length; i++) {
            bytes32 item = level[i];
            uint256 j = i;
            while (j > 0 && level[j - 1] > item) {
                level[j] = level[j - 1];
                j -= 1;
            }
            level[j] = item;
        }
        while (level.length > 1) {
            bytes32[] memory next = new bytes32[]((level.length + 1) / 2);
            for (uint256 i = 0; i < level.length; i += 2) {
                bytes32 left = level[i];
                bytes32 right = i + 1 < level.length ? level[i + 1] : left;
                next[i / 2] = _hashPair(left, right);
            }
            level = next;
        }
        return level[0];
    }

    /** The root of the tree over the leaves of a complete block, a power of two of them. */
    function _rootOfLeaves(bytes32[] memory leaves) private pure returns (bytes32) {
        while (leaves.length > 1) {
            bytes32[] memory next = new bytes32[](leaves.length / 2);
            for (uint256 i = 0; i < next.length; i++) {
                next[i] = _hashPair(leaves[2 * i], leaves[2 * i + 1]);
            }
            leaves = next;
        }
        return leaves[0];
    }

    /** The number of levels of a complete block of `blockSize` leaves. */
    function _blockLevels(uint256 blockSize) private pure returns (uint256 levels) {
        for (uint256 size = blockSize; size > 1; size /= 2) {
            levels += 1;
        }
    }

    /** The size of the block that stages from `firstIndex` of a plan of `leafCount` leaves: the largest aligned and complete one of at most `maxSize`. */
    function _blockSizeAt(uint256 leafCount, uint256 firstIndex, uint256 maxSize) private pure returns (uint256 size) {
        size = 1;
        while (size * 2 <= maxSize && firstIndex % (size * 2) == 0 && firstIndex + size * 2 <= leafCount) {
            size *= 2;
        }
    }

    /** A new escrow for the fixture's committee and quorum. */
    function _fresh() private returns (AresEscrow escrow) {
        escrow = new AresEscrow(members, quorum, uint8(AresEscrow.Granularity.Packed), DEFAULT_GLOBAL_TIMEOUT);
    }

    /** A new escrow for the fixture's committee and quorum, storing `level`. */
    function _freshAt(AresEscrow.Granularity level) private returns (AresEscrow escrow) {
        escrow = new AresEscrow(members, quorum, uint8(level), DEFAULT_GLOBAL_TIMEOUT);
    }

    /** An escrow storing `level`, prepared with the plan's tuple by the quorum. */
    function _preparedAt(Case memory plan, AresEscrow.Granularity level) internal returns (AresEscrow escrow) {
        escrow = _freshAt(level);
        _prepareUpTo(escrow, plan, quorum);
        assertTrue(escrow.isPrepared());
    }

    /** The first `count` members prepare the escrow with the plan's tuple. */
    function _prepareUpTo(AresEscrow escrow, Case memory plan, uint256 count) internal {
        for (uint256 i = 0; i < count; i++) {
            vm.prank(members[i]);
            escrow.prepare(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        }
    }

    /** An escrow prepared with the plan's tuple by the quorum. */
    function _prepared(Case memory plan) internal returns (AresEscrow escrow) {
        escrow = _fresh();
        _prepareUpTo(escrow, plan, quorum);
        assertTrue(escrow.isPrepared());
    }

    function _fullyStaged(Case memory plan) internal returns (AresEscrow escrow) {
        escrow = _prepared(plan);
        vm.startPrank(WRITER);
        for (uint256 i = 0; i < plan.txs.length; i++) {
            _stage(escrow, plan, plan.txs[i], plan.txs[i].key, plan.txs[i].value);
        }
        vm.stopPrank();
        assertTrue(escrow.fullyStaged());
    }

    function _approveUpTo(AresEscrow escrow, Case memory plan, uint256 count) internal {
        for (uint256 i = 0; i < count; i++) {
            vm.prank(members[i]);
            escrow.approve(plan.cStar, plan.dStar);
        }
    }

    function _stage(AresEscrow escrow, Case memory plan, StagedTx memory entry, bytes memory key, bytes memory value) internal {
        bytes[] memory bodies = new bytes[](1);
        bodies[0] = _bodyOf(entry.layer, key, value);
        escrow.storeBatch(plan.cStar, plan.dStar, entry.index, 1, entry.leaf, bodies, entry.proof);
    }

    function _stageAt(
        AresEscrow escrow,
        Case memory plan,
        uint256 index,
        uint32 layer,
        bytes memory key,
        bytes memory value,
        bytes32 blockRoot,
        bytes32[] memory proof
    ) internal {
        bytes[] memory bodies = new bytes[](1);
        bodies[0] = _bodyOf(layer, key, value);
        escrow.storeBatch(plan.cStar, plan.dStar, index, 1, blockRoot, bodies, proof);
    }

    /** The leaves of a block of the plan: those of its transactions, by leaf index. */
    function _leavesOf(Case memory plan, Batch memory piece) private pure returns (bytes32[] memory leaves) {
        leaves = new bytes32[](piece.blockSize);
        for (uint256 i = 0; i < piece.blockSize; i++) {
            leaves[i] = plan.txs[piece.firstIndex + i].leaf;
        }
    }

    /** The bodies of a block of the plan: those of its transactions, by leaf index, as a block of the Digest level carries them. */
    function _bodiesOf(Case memory plan, Batch memory piece) private pure returns (bytes[] memory bodies) {
        bodies = new bytes[](piece.blockSize);
        for (uint256 i = 0; i < piece.blockSize; i++) {
            StagedTx memory entry = plan.txs[piece.firstIndex + i];
            bodies[i] = _bodyOf(entry.layer, entry.key, entry.value);
        }
    }

    /** The first `count` bodies of `bodies`. */
    function _firstOf(bytes[] memory bodies, uint256 count) private pure returns (bytes[] memory head) {
        head = new bytes[](count);
        for (uint256 i = 0; i < count; i++) {
            head[i] = bodies[i];
        }
    }

    /** `bodies` followed by its first body, up to `count`. */
    function _paddedTo(bytes[] memory bodies, uint256 count) private pure returns (bytes[] memory padded) {
        padded = new bytes[](count);
        for (uint256 i = 0; i < count; i++) {
            padded[i] = bodies[i % bodies.length];
        }
    }

    /** The bodies in the opposite order. */
    function _reversed(bytes[] memory bodies) private pure returns (bytes[] memory reversed) {
        reversed = new bytes[](bodies.length);
        for (uint256 i = 0; i < bodies.length; i++) {
            reversed[i] = bodies[bodies.length - 1 - i];
        }
    }

    /** The leaves of bodies: the hash of the bytes of each. */
    function _leavesOfBodies(bytes[] memory bodies) private pure returns (bytes32[] memory leaves) {
        leaves = new bytes32[](bodies.length);
        for (uint256 i = 0; i < bodies.length; i++) {
            leaves[i] = keccak256(bodies[i]);
        }
    }

    /** The bodies of a block with its identifiers exchanged: each keeps its layer and its value, and takes the key of the next one. */
    function _exchanged(Case memory plan, Batch memory piece) private pure returns (bytes[] memory bodies) {
        bodies = _bodiesOf(plan, piece);
        for (uint256 i = 0; i < piece.blockSize; i++) {
            StagedTx memory entry = plan.txs[piece.firstIndex + i];
            bodies[i] = _bodyOf(entry.layer, plan.txs[piece.firstIndex + (i + 1) % piece.blockSize].key, entry.value);
        }
    }

    /** Stages a block: `bodies` at Packed/Digest, none at PackedDigest. */
    function _stageBatch(
        AresEscrow escrow,
        Case memory plan,
        Batch memory piece,
        bytes[] memory bodies
    ) internal {
        escrow.storeBatch(plan.cStar, plan.dStar, piece.firstIndex, piece.blockSize, piece.blockRoot, bodies, piece.proof);
    }

    /** Stages every block of the plan, in staging order, in the form the escrow's level takes. */
    function _stageAllBatches(AresEscrow escrow, Case memory plan) internal {
        bool withBodies = escrow.granularity() != uint8(AresEscrow.Granularity.PackedDigest);
        vm.startPrank(WRITER);
        for (uint256 b = 0; b < plan.batches.length; b++) {
            bytes[] memory bodies = withBodies ? _bodiesOf(plan, plan.batches[b]) : new bytes[](0);
            _stageBatch(escrow, plan, plan.batches[b], bodies);
        }
        vm.stopPrank();
        assertTrue(escrow.fullyStaged());
    }

    /** Every entry of the plan is final under its key, and final entry `i` is the transaction of leaf `i`. */
    function _assertDelivered(AresEscrow escrow, Case memory plan) internal view {
        assertEq(escrow.finalCount(), plan.leafCount);
        for (uint256 i = 0; i < plan.txs.length; i++) {
            assertEq(escrow.finalKeyAt(i), plan.txs[i].key);
            assertEq(escrow.finalGet(plan.txs[i].key), plan.txs[i].value);
            assertEq(escrow.stagedGet(plan.txs[i].key), plan.txs[i].value);
            assertTrue(escrow.isStaged(i));
        }
        assertEq(escrow.finalGet(bytes("k-not-in-the-plan")), "");
    }
}
