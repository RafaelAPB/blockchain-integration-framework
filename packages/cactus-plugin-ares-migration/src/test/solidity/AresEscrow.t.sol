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
 * turns strings that look like numbers or like hex into numbers.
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

    struct Case {
        string name;
        bytes32 cStar;
        bytes32 dStar;
        uint256 leafCount;
        uint256 depth;
        StagedTx[] txs;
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

    /** The quorum arms, everything stages in any order, the quorum approves, anyone commits: the plan is delivered. */
    function test_StageApproveAndCommitDeliversThePlan() public {
        for (uint256 c = 0; c < caseCount; c++) {
            Case memory plan = _case(c);
            AresEscrow escrow = _armed(plan);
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
            assertFalse(escrow.isArmed());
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
            AresEscrow escrow = _armed(plan);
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
            AresEscrow escrow = _armed(plan);
            StagedTx memory entry = plan.txs[0];
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.ProofInvalid.selector);
            escrow.stage(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, bytes("off-plan value"), entry.proof);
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
            AresEscrow escrow = _armed(plan);
            StagedTx memory entry = plan.txs[0];
            uint256 otherIndex = entry.index == 0 ? 1 : entry.index - 1;
            vm.prank(WRITER);
            vm.expectRevert(AresEscrow.ProofInvalid.selector);
            escrow.stage(plan.cStar, plan.dStar, otherIndex, entry.layer, entry.key, entry.value, entry.proof);
        }
    }

    /** Any tampering with a value breaks the proof. */
    function testFuzz_TamperedValueIsRejected(uint256 seed) public {
        Case memory plan = _case(seed % caseCount);
        StagedTx memory entry = plan.txs[seed % plan.txs.length];
        AresEscrow escrow = _armed(plan);
        bytes memory tampered = abi.encodePacked(entry.value, bytes32(seed));
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.ProofInvalid.selector);
        escrow.stage(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, tampered, entry.proof);
    }

    /** Staging and approving refuse a pair other than the armed one. */
    function test_OtherLabelsAreRejected() public {
        Case memory plan = _case(1);
        AresEscrow escrow = _armed(plan);
        StagedTx memory entry = plan.txs[0];
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.stage(OTHER, plan.dStar, entry.index, entry.layer, entry.key, entry.value, entry.proof);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.stage(plan.cStar, OTHER, entry.index, entry.layer, entry.key, entry.value, entry.proof);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.LabelsMismatch.selector);
        escrow.approve(OTHER, plan.dStar);
    }

    /** Staging the same transaction again changes nothing; another one at its index is refused. */
    function test_ResubmissionChangesNothing() public {
        Case memory plan = _case(2);
        AresEscrow escrow = _armed(plan);
        StagedTx memory entry = plan.txs[0];
        vm.startPrank(WRITER);
        _stage(escrow, plan, entry, entry.key, entry.value);
        _stage(escrow, plan, entry, entry.key, entry.value);
        vm.expectRevert(AresEscrow.AlreadyStaged.selector);
        _stage(escrow, plan, entry, entry.key, "another value at a staged index");
        vm.stopPrank();
        assertEq(escrow.stagedCount(), 1);
    }

    /** An empty key and a leaf index outside the plan are refused before any proof is read. */
    function test_InvalidEntryAndIndexOutOfRangeAreRejected() public {
        Case memory plan = _case(1);
        AresEscrow escrow = _armed(plan);
        StagedTx memory entry = plan.txs[0];
        vm.startPrank(WRITER);
        vm.expectRevert(AresEscrow.InvalidEntry.selector);
        escrow.stage(plan.cStar, plan.dStar, entry.index, entry.layer, "", entry.value, entry.proof);
        vm.expectRevert(AresEscrow.IndexOutOfRange.selector);
        escrow.stage(plan.cStar, plan.dStar, plan.leafCount, entry.layer, entry.key, entry.value, entry.proof);
        vm.expectRevert(AresEscrow.IndexOutOfRange.selector);
        escrow.stage(plan.cStar, plan.dStar, plan.leafCount + 7, entry.layer, entry.key, entry.value, entry.proof);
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
            escrow.stage(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, entry.value, short);
        }
    }

    /** A member approves once; an account outside the committee does not approve. */
    function test_ApprovalsAreDistinctPerMember() public {
        Case memory plan = _case(0);
        AresEscrow escrow = _armed(plan);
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

    /** Nothing is accepted before the escrow is armed, and nothing after it is committed. */
    function test_LifecycleRefusals() public {
        Case memory plan = _case(3);
        StagedTx memory entry = plan.txs[0];
        AresEscrow escrow = new AresEscrow(members, quorum);
        assertEq(uint8(escrow.phase()), 0);

        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.StagingBeforeArmed.selector);
        escrow.stage(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, entry.value, entry.proof);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.StagingBeforeArmed.selector);
        escrow.approve(plan.cStar, plan.dStar);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.CommitBeforeArmed.selector);
        escrow.commit();
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.NotAMember.selector);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);

        _armUpTo(escrow, plan, quorum);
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
        escrow.stage(plan.cStar, plan.dStar, entry.index, entry.layer, entry.key, entry.value, entry.proof);
        vm.prank(members[2]);
        vm.expectRevert(AresEscrow.StagingAfterCommit.selector);
        escrow.approve(plan.cStar, plan.dStar);
        vm.prank(members[2]);
        vm.expectRevert(AresEscrow.StagingAfterCommit.selector);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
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

    /** An arm with no transactions or with a depth that does not match the plan is refused. */
    function test_InvalidArmIsRefused() public {
        Case memory plan = _case(1);
        AresEscrow escrow = new AresEscrow(members, quorum);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.InvalidArm.selector);
        escrow.arm(plan.cStar, plan.dStar, 0, 0);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.InvalidArm.selector);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth + 1);
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.InvalidArm.selector);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth - 1);
        assertEq(uint8(escrow.phase()), 0);
        assertEq(escrow.arms(plan.cStar, plan.dStar, 0, 0).length, 0);
    }

    /** A committee needs a quorum of at least one and at most one per member. */
    function test_CommitteeIsValidated() public {
        vm.expectRevert(AresEscrow.InvalidCommittee.selector);
        new AresEscrow(members, 0);
        vm.expectRevert(AresEscrow.InvalidCommittee.selector);
        new AresEscrow(members, members.length + 1);
        address[] memory duplicated = new address[](2);
        duplicated[0] = members[0];
        duplicated[1] = members[0];
        vm.expectRevert(AresEscrow.InvalidCommittee.selector);
        new AresEscrow(duplicated, 1);
        AresEscrow escrow = new AresEscrow(members, 1);
        assertEq(escrow.approvalQuorum(), 1);
        assertEq(escrow.committee().length, members.length);
    }

    // ---- arming by the quorum -----------------------------------------------

    /** One member cannot arm the escrow: the quorum of distinct members arms it. */
    function test_TheQuorumArms() public {
        Case memory plan = _case(3);
        AresEscrow escrow = new AresEscrow(members, quorum);
        vm.prank(members[0]);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertFalse(escrow.isArmed());
        assertEq(escrow.arms(plan.cStar, plan.dStar, plan.leafCount, plan.depth).length, 1);
        // The same member cannot arm the same tuple twice.
        vm.prank(members[0]);
        vm.expectRevert(AresEscrow.AlreadyArmed.selector);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        // The quorum arms.
        vm.prank(members[1]);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertTrue(escrow.isArmed());
        (bytes32 c, bytes32 d, uint256 leafCount, uint256 depth) = escrow.armedTuple();
        assertEq(c, plan.cStar);
        assertEq(d, plan.dStar);
        assertEq(leafCount, plan.leafCount);
        assertEq(depth, plan.depth);
        address[] memory armsOfPlan = escrow.arms(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertEq(armsOfPlan.length, 2);
        assertTrue(armsOfPlan[0] == members[0]);
        assertTrue(armsOfPlan[1] == members[1]);
        // A member that arms since is recorded, and changes nothing.
        vm.prank(members[2]);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertEq(escrow.arms(plan.cStar, plan.dStar, plan.leafCount, plan.depth).length, 3);
        assertEq(uint8(escrow.phase()), 1);
    }

    /** An arm of another tuple by one member counts for nothing, and no second tuple re-arms the escrow. */
    function test_AnotherTupleCountsForNothing() public {
        Case memory plan = _case(3);
        StagedTx memory entry = plan.txs[0];
        AresEscrow escrow = new AresEscrow(members, quorum);
        vm.prank(members[0]);
        escrow.arm(plan.cStar, OTHER, plan.leafCount, plan.depth);
        assertFalse(escrow.isArmed());
        // Nothing is armed: nothing stages, under either tuple.
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.StagingBeforeArmed.selector);
        escrow.stage(plan.cStar, OTHER, entry.index, entry.layer, entry.key, entry.value, entry.proof);
        vm.prank(members[1]);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertFalse(escrow.isArmed());
        // The plan's tuple reaches the quorum and arms the escrow.
        vm.prank(members[0]);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertTrue(escrow.isArmed());
        // The other tuple reaches the quorum afterwards: no re-arm.
        vm.prank(members[2]);
        escrow.arm(plan.cStar, OTHER, plan.leafCount, plan.depth);
        assertEq(escrow.arms(plan.cStar, OTHER, plan.leafCount, plan.depth).length, 2);
        (, bytes32 d,,) = escrow.armedTuple();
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
        AresEscrow escrow = _armed(plan);
        vm.startPrank(WRITER);
        _stage(escrow, plan, first, first.key, first.value);
        vm.expectRevert(AresEscrow.DuplicateKey.selector);
        _stage(escrow, plan, second, second.key, second.value);
        vm.stopPrank();
        assertEq(escrow.stagedCount(), 1);
        assertFalse(escrow.fullyStaged());
        assertEq(escrow.stagedGet(first.key), first.value);
    }

    /** Anyone may commit, and only an armed escrow holding the whole plan with the quorum of approvals lets it. */
    function test_OutsiderCommitSucceedsOnlyWhenArmedStagedAndApproved() public {
        Case memory plan = _case(4);
        AresEscrow escrow = new AresEscrow(members, quorum);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.CommitBeforeArmed.selector);
        escrow.commit();
        // One member armed: the escrow is not armed.
        vm.prank(members[0]);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        vm.prank(WRITER);
        vm.expectRevert(AresEscrow.CommitBeforeArmed.selector);
        escrow.commit();
        // The second member arms: the quorum arms the escrow.
        vm.prank(members[1]);
        escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        assertTrue(escrow.isArmed());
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
        AresEscrow escrow = _armed(plan);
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
        AresEscrow escrow = _armed(plan);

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
    function _builtCase(uint256 count) private view returns (Case memory plan) {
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
        plan = Case({
            name: "built",
            cStar: keccak256("c* of a built plan"),
            dStar: levels[depth][0],
            leafCount: count,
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

    /** A new escrow for the fixture's committee and quorum. */
    function _fresh() private returns (AresEscrow escrow) {
        escrow = new AresEscrow(members, quorum);
    }

    /** The first `count` members arm the escrow with the plan's tuple. */
    function _armUpTo(AresEscrow escrow, Case memory plan, uint256 count) internal {
        for (uint256 i = 0; i < count; i++) {
            vm.prank(members[i]);
            escrow.arm(plan.cStar, plan.dStar, plan.leafCount, plan.depth);
        }
    }

    /** An escrow armed with the plan's tuple by the quorum. */
    function _armed(Case memory plan) internal returns (AresEscrow escrow) {
        escrow = _fresh();
        _armUpTo(escrow, plan, quorum);
        assertTrue(escrow.isArmed());
    }

    function _fullyStaged(Case memory plan) internal returns (AresEscrow escrow) {
        escrow = _armed(plan);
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
        escrow.stage(plan.cStar, plan.dStar, entry.index, entry.layer, key, value, entry.proof);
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
