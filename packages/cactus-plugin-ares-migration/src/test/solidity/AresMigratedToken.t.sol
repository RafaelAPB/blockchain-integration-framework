// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {AresEscrow} from "../../main/typescript/contracts/AresEscrow.sol";
import {AresMigratedToken} from "../../main/typescript/contracts/AresMigratedToken.sol";
import {AresMigrationToken} from "../../main/typescript/contracts/AresMigrationToken.sol";
import {IMigratedState} from "../../main/typescript/contracts/IMigratedState.sol";

interface Vm {
    function prank(address sender) external;
    function expectRevert(bytes4 selector) external;
    function expectRevert() external;
}

contract AresMigratedTokenTest {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private constant M1 = address(0x1001);
    address private constant M2 = address(0x1002);
    address private constant HOLDER_A = address(0xaaaa);
    address private constant HOLDER_B = address(0xbbbb);
    address private constant HOLDER_C = address(0xcccc);

    bytes16 private constant _HEX = "0123456789abcdef";

    event GasUse(string what, uint256 gasUsed);

    function _addrKey(address account) private pure returns (bytes memory out) {
        out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint160 v = uint160(account);
        for (uint256 i = 41; i >= 2; i--) {
            out[i] = _HEX[v & 0xf];
            v >>= 4;
        }
    }

    function _body(uint32 layer, bytes memory key, bytes memory value) private pure returns (bytes memory) {
        return abi.encodePacked(layer, uint32(key.length), key, value);
    }

    function _leafHash(uint32 layer, bytes memory key, bytes memory value) private pure returns (bytes32) {
        return keccak256(_body(layer, key, value));
    }

    function _hexBytes32(bytes32 data) private pure returns (bytes memory out) {
        out = new bytes(66);
        out[0] = "0";
        out[1] = "x";
        for (uint256 i = 0; i < 32; i++) {
            uint8 b = uint8(data[i]);
            out[2 + 2 * i] = _HEX[b >> 4];
            out[3 + 2 * i] = _HEX[b & 0x0f];
        }
    }

    function _members() private pure returns (address[] memory members) {
        members = new address[](2);
        members[0] = M1;
        members[1] = M2;
    }

    /** Part G: tests IMigratedState before and after commit at all 3 levels, plus PackedDigest before/after claim. */
    function test_IMigratedStateBeforeAndAfterCommitAcrossThreeLevels() external {
        _checkLevelState(0);
        _checkLevelState(1);
        _checkLevelState(2);
    }

    function _checkLevelState(uint8 g) private {
        bytes memory keyA = _addrKey(HOLDER_A);
        bytes memory valA = bytes("1000");
        bytes32 cStar = keccak256("view");
        AresEscrow escrow = new AresEscrow(_members(), 2, g, type(uint256).max);
        IMigratedState state = IMigratedState(address(escrow));
        bytes memory bodyA = _body(0, keyA, g == 1 ? _hexBytes32(keccak256(valA)) : valA);
        bytes32 dStar = keccak256(bodyA);

        VM.prank(M1);
        escrow.prepare(cStar, dStar, 1, 0);
        VM.prank(M2);
        escrow.prepare(cStar, dStar, 1, 0);

        bytes[] memory entries = g == 2 ? new bytes[](0) : new bytes[](1);
        if (g != 2) {
            entries[0] = bodyA;
        }
        escrow.storeBatch(cStar, dStar, 0, 1, dStar, entries, new bytes32[](0));

        require(!state.isCommitted(), "not committed yet");
        require(state.granularity() == g, "granularity code");
        require(state.finalGet(keyA).length == 0, "finalGet empty before commit");
        require(!state.finalHas(keyA), "finalHas false before commit");
        require(!state.finalVerify(keyA, 0, valA), "finalVerify false before commit");
        VM.expectRevert();
        state.commitRecord();

        VM.prank(M1);
        escrow.approve(cStar, dStar);
        VM.prank(M2);
        escrow.approve(cStar, dStar);
        escrow.commit();

        require(state.isCommitted(), "committed");
        {
            (bytes32 recC, bytes32 recD, address[] memory approvers, uint256 txCount) = state.commitRecord();
            require(recC == cStar && recD == dStar && approvers.length == 2 && txCount == 1, "commitRecord");
        }

        if (g == 0) {
            require(state.finalHas(keyA), "packed finalHas");
            require(keccak256(state.finalGet(keyA)) == keccak256(valA), "packed finalGet");
            require(state.finalVerify(keyA, 0, valA), "packed finalVerify");
            require(!state.finalVerify(keyA, 0, bytes("999")), "packed finalVerify wrong");
        } else if (g == 1) {
            require(state.finalHas(keyA), "digest finalHas");
            require(state.finalGet(keyA).length == 32, "digest finalGet 32-byte leaf");
            require(state.finalVerify(keyA, 0, valA), "digest finalVerify");
            require(!state.finalVerify(keyA, 0, bytes("999")), "digest finalVerify wrong");
        } else {
            require(!state.finalHas(keyA), "packed-digest finalHas false before claim");
            require(state.finalGet(keyA).length == 0, "packed-digest finalGet empty before claim");
            require(!state.finalVerify(keyA, 0, valA), "packed-digest finalVerify false before claim");
            escrow.claim(cStar, dStar, 0, 0, keyA, valA, new bytes32[](0));
            require(state.finalHas(keyA), "packed-digest finalHas true after claim");
            require(keccak256(state.finalGet(keyA)) == keccak256(valA), "packed-digest finalGet after claim");
            require(state.finalVerify(keyA, 0, valA), "packed-digest finalVerify after claim");
        }
    }

    /** Part G: Packed token reads, totalSupply, transfers, and griefing resistance. */
    function test_PackedMigratedTokenGriefResistanceAndTotalSupply() external {
        bytes memory keyA = _addrKey(HOLDER_A);
        bytes memory keyB = _addrKey(HOLDER_B);
        bytes memory valA = bytes("1000");
        bytes memory valB = bytes("400");
        bytes memory bodyA = _body(0, keyA, valA);
        bytes memory bodyB = _body(0, keyB, valB);
        bytes32 leafA = keccak256(bodyA);
        bytes32 leafB = keccak256(bodyB);
        bytes32 dStar = keccak256(abi.encodePacked(leafA, leafB));
        bytes32 cStar = keccak256("view-packed");

        AresEscrow escrow = new AresEscrow(_members(), 2, uint8(AresEscrow.Granularity.Packed), type(uint256).max);
        VM.prank(M1);
        escrow.prepare(cStar, dStar, 2, 1);
        VM.prank(M2);
        escrow.prepare(cStar, dStar, 2, 1);

        bytes[] memory entries = new bytes[](2);
        entries[0] = bodyA;
        entries[1] = bodyB;
        escrow.storeBatch(cStar, dStar, 0, 2, dStar, entries, new bytes32[](0));

        VM.prank(M1);
        escrow.approve(cStar, dStar);
        VM.prank(M2);
        escrow.approve(cStar, dStar);
        escrow.commit();

        AresMigratedToken token = new AresMigratedToken(IMigratedState(address(escrow)), "", 1400);
        require(token.totalSupply() == 1400, "totalSupply");
        require(token.balanceOf(HOLDER_A) == 1000, "A initial");
        require(token.balanceOf(HOLDER_B) == 400, "B initial");

        // Zero transfer and positive transfer to HOLDER_B before HOLDER_B acts:
        VM.prank(HOLDER_A);
        require(token.transfer(HOLDER_B, 0), "zero transfer to B");
        VM.prank(HOLDER_A);
        uint256 g0 = gasleft();
        require(token.transfer(HOLDER_C, 250), "first transfer");
        emit GasUse("packed-first-transfer", g0 - gasleft());

        VM.prank(HOLDER_A);
        uint256 g1 = gasleft();
        require(token.transfer(HOLDER_B, 50), "warm transfer to B");
        emit GasUse("packed-warm-transfer", g1 - gasleft());

        require(token.balanceOf(HOLDER_A) == 700, "A after transfers");
        require(token.balanceOf(HOLDER_B) == 450, "B keeps migrated 400 + received 50");
        require(token.balanceOf(HOLDER_C) == 250, "C received 250");
    }

    /** Part G: Digest token griefing resistance — zero & positive transfers before activateDigestBalance never erase migrated balance! */
    function test_DigestMigratedTokenCannotBeGriefedBeforeImport() external {
        bytes memory keyA = _addrKey(HOLDER_A);
        bytes memory keyB = _addrKey(HOLDER_B);
        bytes memory rawValA = bytes("1000");
        bytes memory rawValB = bytes("500");
        bytes memory bodyA = _body(0, keyA, _hexBytes32(keccak256(rawValA)));
        bytes memory bodyB = _body(0, keyB, _hexBytes32(keccak256(rawValB)));
        bytes32 dStar = keccak256(abi.encodePacked(keccak256(bodyA), keccak256(bodyB)));
        bytes32 cStar = keccak256("view-digest");

        AresEscrow escrow = new AresEscrow(_members(), 2, uint8(AresEscrow.Granularity.Digest), type(uint256).max);
        VM.prank(M1);
        escrow.prepare(cStar, dStar, 2, 1);
        VM.prank(M2);
        escrow.prepare(cStar, dStar, 2, 1);

        bytes[] memory entries = new bytes[](2);
        entries[0] = bodyA;
        entries[1] = bodyB;
        escrow.storeBatch(cStar, dStar, 0, 2, dStar, entries, new bytes32[](0));

        VM.prank(M1);
        escrow.approve(cStar, dStar);
        VM.prank(M2);
        escrow.approve(cStar, dStar);
        escrow.commit();

        AresMigratedToken token = new AresMigratedToken(escrow, "", 1500);
        // Activate A first:
        uint256 gAct = gasleft();
        token.activateDigestBalance(HOLDER_A, 0, rawValA);
        emit GasUse("digest-activate", gAct - gasleft());

        // Attempt to grief un-imported HOLDER_B with 0 transfer and positive 75 transfer:
        VM.prank(HOLDER_A);
        require(token.transfer(HOLDER_B, 0), "0 transfer to unimported digest holder");
        VM.prank(HOLDER_A);
        uint256 gFirst = gasleft();
        require(token.transfer(HOLDER_B, 75), "75 transfer to unimported digest holder");
        emit GasUse("digest-first-transfer", gFirst - gasleft());

        require(!token.isImported(HOLDER_B), "B still not marked imported");
        require(token.balanceOf(HOLDER_B) == 75, "B sees received 75");
        // B can even spend 25 of what it received before importing!
        VM.prank(HOLDER_B);
        require(token.transfer(HOLDER_C, 25), "B spends 25 of received");
        require(token.balanceOf(HOLDER_B) == 50, "B has 50 remaining before import");

        // Now B imports its migrated 500 -> ends up with 50 + 500 = 550!
        token.activateDigestBalance(HOLDER_B, 0, rawValB);
        require(token.isImported(HOLDER_B), "B imported");
        require(token.balanceOf(HOLDER_B) == 550, "B has 500 migrated + 50 net received");
    }

    /** Part G: PackedDigest token shows 0 before claim, cannot be griefed before claim, and imports cleanly after claim! */
    function test_PackedDigestMigratedTokenBeforeAndAfterClaimAndCostComparison() external {
        bytes32 cStar = keccak256("view-packed-digest");
        bytes32 leafA = _leafHash(0, _addrKey(HOLDER_A), bytes("1000"));
        bytes32 leafB = _leafHash(0, _addrKey(HOLDER_B), bytes("600"));
        bytes32 dStar = keccak256(abi.encodePacked(leafA, leafB));

        AresEscrow escrow = new AresEscrow(_members(), 2, uint8(AresEscrow.Granularity.PackedDigest), type(uint256).max);
        VM.prank(M1);
        escrow.prepare(cStar, dStar, 2, 1);
        VM.prank(M2);
        escrow.prepare(cStar, dStar, 2, 1);
        escrow.storeBatch(cStar, dStar, 0, 2, dStar, new bytes[](0), new bytes32[](0));
        VM.prank(M1);
        escrow.approve(cStar, dStar);
        VM.prank(M2);
        escrow.approve(cStar, dStar);
        escrow.commit();

        AresMigratedToken token = new AresMigratedToken(escrow, "", 1600);
        require(token.balanceOf(HOLDER_A) == 0, "0 before claim");
        require(token.balanceOf(HOLDER_B) == 0, "0 before claim");

        // Claim A first:
        {
            bytes32[] memory proofA = new bytes32[](1);
            proofA[0] = leafB;
            uint256 gClaim = gasleft();
            escrow.claim(cStar, dStar, 0, 0, _addrKey(HOLDER_A), bytes("1000"), proofA);
            emit GasUse("packed-digest-claim", gClaim - gasleft());
        }
        require(token.balanceOf(HOLDER_A) == 1000, "A 1000 after claim");

        // Send 0 and 40 to B BEFORE B claims on the escrow!
        VM.prank(HOLDER_A);
        require(token.transfer(HOLDER_B, 0), "0 transfer before claim");
        {
            VM.prank(HOLDER_A);
            uint256 gPdFirst = gasleft();
            require(token.transfer(HOLDER_B, 40), "40 transfer before claim");
            emit GasUse("packed-digest-first-transfer", gPdFirst - gasleft());
        }
        require(!token.isImported(HOLDER_B), "B not imported before claim");
        require(token.balanceOf(HOLDER_B) == 40, "B shows 40 before claim");

        // Now B claims on the escrow: balanceOf immediately reflects 40 + 600 = 640!
        {
            bytes32[] memory proofB = new bytes32[](1);
            proofB[0] = leafA;
            escrow.claim(cStar, dStar, 1, 0, _addrKey(HOLDER_B), bytes("600"), proofB);
        }
        require(token.balanceOf(HOLDER_B) == 640, "B shows 640 after claim");
        token.importBalance(HOLDER_B);
        require(token.isImported(HOLDER_B), "B imported after claim");
        require(token.balanceOf(HOLDER_B) == 640, "B keeps 600 + 40");
    }

    function test_NativeErc20TransferGasBaseline() external {
        AresMigrationToken nativeToken = new AresMigrationToken(address(this));
        nativeToken.mint(HOLDER_A, 1000);
        VM.prank(HOLDER_A);
        uint256 gNatCold = gasleft();
        require(nativeToken.transfer(HOLDER_C, 250), "native cold transfer");
        emit GasUse("native-erc20-cold-transfer", gNatCold - gasleft());
        VM.prank(HOLDER_A);
        uint256 gNatWarm = gasleft();
        require(nativeToken.transfer(HOLDER_C, 50), "native warm transfer");
        emit GasUse("native-erc20-warm-transfer", gNatWarm - gasleft());
    }
}

