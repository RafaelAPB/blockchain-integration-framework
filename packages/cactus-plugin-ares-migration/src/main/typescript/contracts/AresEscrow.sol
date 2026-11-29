// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title AresEscrow
 *
 * The migration escrow of the Ares protocol: the contract on the target
 * ledger in which the writers stage the endorsed plan and through which the
 * plan is delivered by one commit transaction.
 *
 * The members are the members of the migration committee, and the quorum is
 * fixed at deployment. The escrow has four entry points and no other:
 *
 *  arm()     a member's arm of the endorsed tuple (c*, d*, leafCount,
 *            depth), once per member and tuple. The first tuple that the
 *            quorum of distinct members arms arms the escrow; an arm of any
 *            other tuple counts for nothing.
 *  stage()   stores one plan transaction if the escrow is armed, the
 *            transaction carries the armed labels, its leaf is free, its key
 *            is not written by another leaf, and a Merkle proof shows that
 *            its leaf is the one at `leafIndex` of the tree with root d*.
 *            Callable by anyone. A resubmission of the same transaction
 *            changes nothing.
 *  approve() records one approval of (c*, d*) per member.
 *  commit()  once the quorum is reached and every leaf of the plan is
 *            staged, makes the staged entries the final state. It does no
 *            work per entry, so its cost does not grow with the plan.
 *            Callable by anyone; it reverts otherwise.
 *
 * A leaf is keccak256(layer || key length || key || value), the two numbers
 * being uint32 in big-endian order. A parent is keccak256(left || right)
 * over 32-byte operands, and an odd last node of a level is paired with
 * itself. This is the construction of the protocol core (plan-digest.ts)
 * and of the chaincode; the differential fixtures check the three against
 * each other.
 *
 * The contract has no owner and no upgrade path. Every revert carries the
 * name of a violation of the escrow discipline, the name the protocol core
 * returns as well (escrow-rules.ts).
 */
contract AresEscrow {
    enum Phase {
        Open,
        Armed,
        Committed
    }

    struct Entry {
        uint32 layer;
        bytes key;
        bytes value;
    }

    struct ArmRecord {
        bytes32 cStar;
        bytes32 dStar;
        uint256 leafCount;
        uint256 depth;
        address[] members;
    }

    address[] private _members;
    mapping(address => bool) private _isMember;
    uint256 private _quorum;

    Phase private _phase = Phase.Open;
    bytes32 private _cStar;
    bytes32 private _dStar;
    uint256 private _leafCount;
    uint256 private _depth;

    // The arms, by the id of the tuple, and which member armed which tuple.
    mapping(bytes32 => ArmRecord) private _arms;
    mapping(bytes32 => mapping(address => bool)) private _armed;

    // The staged entries: written when staged, final once committed.
    mapping(uint256 => Entry) private _entries;
    mapping(uint256 => bool) private _staged;
    uint256 private _stagedCount;
    // For each staged key, by the hash of its bytes, the leaf that staged it (1-based; 0 = none).
    mapping(bytes32 => uint256) private _keyLeaf;

    mapping(address => bool) private _approved;
    address[] private _approvers;

    // What the escrow records when it commits is what it already holds:
    // the armed tuple, the approvers and the size of the plan, readable
    // once the phase is Committed. The commit writes two slots and no
    // more, whatever the size of the plan.
    uint256 private _activations = 0;

    event MemberArmed(address indexed member, bytes32 indexed tupleId, bytes32 cStar, bytes32 dStar, uint256 leafCount, uint256 depth);
    event Armed(bytes32 indexed cStar, bytes32 indexed dStar, uint256 leafCount, uint256 depth);
    event Staged(uint256 indexed leafIndex, uint32 indexed layer, bytes key, bytes32 leaf);
    event Approved(address indexed member, uint256 approvalCount);
    event Committed(bytes32 indexed cStar, bytes32 indexed dStar, address[] approvers, uint256 transactionCount);

    error InvalidCommittee();
    error AlreadyArmed();
    error InvalidArm();
    error StagingAfterCommit();
    error StagingBeforeArmed();
    error CommitBeforeArmed();
    error AlreadyCommitted();
    error LabelsMismatch();
    error InvalidEntry();
    error IndexOutOfRange();
    error AlreadyStaged();
    error DuplicateKey();
    error ProofInvalid();
    error NotAMember();
    error AlreadyApproved();
    error CommitWithoutQuorum();
    error PlanNotFullyStaged();

    /**
     * @param members  The keys of the migration committee; each arms and approves once.
     * @param quorum   The number of distinct arms that arms the escrow, and of distinct approvals a commit needs.
     */
    constructor(address[] memory members, uint256 quorum) {
        if (quorum < 1 || quorum > members.length) {
            revert InvalidCommittee();
        }
        for (uint256 i = 0; i < members.length; i++) {
            address member = members[i];
            if (member == address(0) || _isMember[member]) {
                revert InvalidCommittee();
            }
            _isMember[member] = true;
            _members.push(member);
        }
        _quorum = quorum;
    }

    /**
     * @notice Records that the caller arms the tuple. The first tuple that
     *         the quorum of distinct members arms arms the escrow; an arm
     *         of another tuple counts for nothing. Callable by a member,
     *         once per tuple.
     */
    function arm(bytes32 cStar, bytes32 dStar, uint256 leafCount, uint256 depth) external {
        if (_phase == Phase.Committed) {
            revert StagingAfterCommit();
        }
        if (!_isMember[msg.sender]) {
            revert NotAMember();
        }
        if (leafCount < 1 || depth != _depthOf(leafCount)) {
            revert InvalidArm();
        }
        bytes32 id = _tupleId(cStar, dStar, leafCount, depth);
        if (_armed[id][msg.sender]) {
            revert AlreadyArmed();
        }
        _armed[id][msg.sender] = true;
        ArmRecord storage record = _arms[id];
        if (record.members.length == 0) {
            record.cStar = cStar;
            record.dStar = dStar;
            record.leafCount = leafCount;
            record.depth = depth;
        }
        record.members.push(msg.sender);
        emit MemberArmed(msg.sender, id, cStar, dStar, leafCount, depth);
        // Only while nothing armed the escrow: a second tuple cannot re-arm it.
        if (_phase == Phase.Open && record.members.length >= _quorum) {
            _phase = Phase.Armed;
            _cStar = cStar;
            _dStar = dStar;
            _leafCount = leafCount;
            _depth = depth;
            emit Armed(cStar, dStar, leafCount, depth);
        }
    }

    /**
     * @notice Stores one transaction of the plan after verifying that its
     *         leaf is the one at `leafIndex` of the tree with root d*.
     *         Callable by anyone. A resubmission of the same transaction
     *         changes nothing.
     */
    function stage(
        bytes32 cStar,
        bytes32 dStar,
        uint256 leafIndex,
        uint32 layer,
        bytes calldata key,
        bytes calldata value,
        bytes32[] calldata proof
    ) external {
        if (_phase == Phase.Committed) {
            revert StagingAfterCommit();
        }
        if (_phase != Phase.Armed) {
            revert StagingBeforeArmed();
        }
        if (cStar != _cStar || dStar != _dStar) {
            revert LabelsMismatch();
        }
        if (key.length == 0) {
            revert InvalidEntry();
        }
        if (leafIndex >= _leafCount) {
            revert IndexOutOfRange();
        }
        bytes32 keyId = _keyId(key);
        if (_staged[leafIndex]) {
            Entry storage staged = _entries[leafIndex];
            if (staged.layer == layer && _sameBytes(staged.key, key) && _sameBytes(staged.value, value)) {
                return;
            }
            revert AlreadyStaged();
        }
        // One key, one leaf: the staged entries are the delivered entries.
        uint256 owner = _keyLeaf[keyId];
        if (owner != 0 && owner != leafIndex + 1) {
            revert DuplicateKey();
        }
        bytes32 leaf = _leafHash(layer, key, value);
        if (!_verifyProof(leaf, leafIndex, proof)) {
            revert ProofInvalid();
        }
        _staged[leafIndex] = true;
        _stagedCount += 1;
        _entries[leafIndex] = Entry({layer: layer, key: key, value: value});
        _keyLeaf[keyId] = leafIndex + 1;
        emit Staged(leafIndex, layer, key, leaf);
    }

    /** @notice Records the approval of the armed pair by the caller, once per member. */
    function approve(bytes32 cStar, bytes32 dStar) external {
        if (_phase == Phase.Committed) {
            revert StagingAfterCommit();
        }
        if (_phase != Phase.Armed) {
            revert StagingBeforeArmed();
        }
        if (cStar != _cStar || dStar != _dStar) {
            revert LabelsMismatch();
        }
        if (!_isMember[msg.sender]) {
            revert NotAMember();
        }
        if (_approved[msg.sender]) {
            revert AlreadyApproved();
        }
        _approved[msg.sender] = true;
        _approvers.push(msg.sender);
        emit Approved(msg.sender, _approvers.length);
    }

    /**
     * @notice The single activation of the staged plan: the staged entries
     *         become the final state. Callable by anyone once the quorum is
     *         reached and every leaf of the plan is staged; it reverts
     *         otherwise. No work is done per entry: the commit reads the
     *         quorum and the size of the plan, writes the phase and the
     *         activation, and costs the same for a plan of one transaction
     *         and a plan of a thousand.
     */
    function commit() external {
        if (_phase != Phase.Armed) {
            if (_phase == Phase.Committed) {
                revert AlreadyCommitted();
            }
            revert CommitBeforeArmed();
        }
        if (_approvers.length < _quorum) {
            revert CommitWithoutQuorum();
        }
        if (_stagedCount != _leafCount) {
            revert PlanNotFullyStaged();
        }
        _phase = Phase.Committed;
        _activations += 1;
        emit Committed(_cStar, _dStar, _approvers, _leafCount);
    }

    // ---- views ---------------------------------------------------------------

    /** The lifecycle phase: 0 open, 1 armed, 2 committed. */
    function phase() external view returns (Phase) {
        return _phase;
    }

    /** The tuple the escrow was armed with; zeros before that. */
    function armedTuple() external view returns (bytes32 cStar_, bytes32 dStar_, uint256 leafCount_, uint256 depth_) {
        return (_cStar, _dStar, _leafCount, _depth);
    }

    /** The members that armed the tuple, in order; none when no member did. */
    function arms(bytes32 cStar, bytes32 dStar, uint256 leafCount, uint256 depth)
        external
        view
        returns (address[] memory)
    {
        return _arms[_tupleId(cStar, dStar, leafCount, depth)].members;
    }

    function approvalQuorum() external view returns (uint256) {
        return _quorum;
    }

    function committee() external view returns (address[] memory) {
        return _members;
    }

    function isArmed() external view returns (bool) {
        return _phase == Phase.Armed;
    }

    function isCommitted() external view returns (bool) {
        return _phase == Phase.Committed;
    }

    function isStaged(uint256 leafIndex) external view returns (bool) {
        return _staged[leafIndex];
    }

    function stagedCount() external view returns (uint256) {
        return _stagedCount;
    }

    /** Whether every leaf of the plan is staged, i.e., the staged set is the plan. */
    function fullyStaged() external view returns (bool) {
        return _phase == Phase.Armed && _stagedCount == _leafCount;
    }

    function isApproved(address member) external view returns (bool) {
        return _approved[member];
    }

    function approvalCount() external view returns (uint256) {
        return _approvers.length;
    }

    function approvers() external view returns (address[] memory) {
        return _approvers;
    }

    /** The staged transaction at a leaf: its layer, key and value. */
    function stagedEntry(uint256 leafIndex) external view returns (uint32 layer, bytes memory key, bytes memory value) {
        require(_staged[leafIndex], "escrow: leaf not staged");
        Entry storage entry = _entries[leafIndex];
        return (entry.layer, entry.key, entry.value);
    }

    /** The value staged for a key (empty when no leaf staged it). */
    function stagedGet(bytes calldata key) external view returns (bytes memory) {
        uint256 owner = _keyLeaf[_keyId(key)];
        if (owner == 0) {
            return "";
        }
        return _entries[owner - 1].value;
    }

    /** The final value of a key (empty when absent, and until the commit). */
    function finalGet(bytes calldata key) external view returns (bytes memory) {
        if (_phase != Phase.Committed) {
            return "";
        }
        uint256 owner = _keyLeaf[_keyId(key)];
        if (owner == 0) {
            return "";
        }
        return _entries[owner - 1].value;
    }

    /** The number of final entries: the number of the plan's transactions once committed, 0 until then. */
    function finalCount() external view returns (uint256) {
        return _phase == Phase.Committed ? _leafCount : 0;
    }

    /** The key of the final entry at a leaf index; nothing is final before the commit. */
    function finalKeyAt(uint256 leafIndex) external view returns (bytes memory) {
        require(_phase == Phase.Committed && leafIndex < _leafCount, "escrow: no final entry at that index");
        return _entries[leafIndex].key;
    }

    /** What the escrow recorded when it committed: the labels, the approvers and the count; nothing else. */
    function commitRecord()
        external
        view
        returns (bytes32 cStar_, bytes32 dStar_, address[] memory approvers_, uint256 transactionCount)
    {
        require(_phase == Phase.Committed, "escrow not committed");
        return (_cStar, _dStar, _approvers, _leafCount);
    }

    function activationCount() external view returns (uint256) {
        return _activations;
    }

    // ---- internals -----------------------------------------------------------

    /** The number of levels of the tree of `leafCount` leaves. */
    function _depthOf(uint256 leafCount) private pure returns (uint256 depth) {
        for (uint256 size = leafCount; size > 1; size = (size + 1) / 2) {
            depth += 1;
        }
    }

    /**
     * The id of a tuple: keccak256(abi.encode(cStar, dStar, leafCount, depth)),
     * four words of 32 bytes.
     */
    function _tupleId(bytes32 cStar, bytes32 dStar, uint256 leafCount, uint256 depth)
        private
        pure
        returns (bytes32 result)
    {
        // Four words of 32 bytes, hashed as one string.
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, cStar)
            mstore(add(ptr, 32), dStar)
            mstore(add(ptr, 64), leafCount)
            mstore(add(ptr, 96), depth)
            result := keccak256(ptr, 128)
        }
    }

    /** The id of a key: keccak256 of its bytes. */
    function _keyId(bytes memory key) private pure returns (bytes32) {
        // The hash of the protocol core over the same bytes (keyIdOf of escrow-rules.ts).
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(key);
    }

    /** The leaf of a transaction: keccak256(layer || key length || key || value), the numbers uint32. */
    function _leafHash(uint32 layer, bytes memory key, bytes memory value) private pure returns (bytes32) {
        // The leaf of the protocol core (planLeafHash of plan-digest.ts), byte for byte.
        // forge-lint: disable-next-line(asm-keccak256)
        return keccak256(abi.encodePacked(layer, uint32(key.length), key, value));
    }

    /** keccak256(left || right) over the two operands of 32 bytes. */
    function _hashPair(bytes32 left, bytes32 right) private pure returns (bytes32 result) {
        // Two words of 32 bytes, hashed as one string.
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, left)
            mstore(add(ptr, 32), right)
            result := keccak256(ptr, 64)
        }
    }

    function _sameBytes(bytes memory left, bytes memory right) private pure returns (bool) {
        if (left.length != right.length) {
            return false;
        }
        for (uint256 i = 0; i < left.length; i++) {
            if (left[i] != right[i]) {
                return false;
            }
        }
        return true;
    }

    /**
     * Whether `leaf` is the node at `index` among the leaves of the tree
     * of `_depth` levels with root d*. An odd last node of a level is
     * paired with itself.
     */
    function _verifyProof(bytes32 leaf, uint256 index, bytes32[] calldata proof) private view returns (bool) {
        if (proof.length != _depth) {
            return false;
        }
        bytes32 current = leaf;
        uint256 cursor = index;
        uint256 size = _leafCount;
        for (uint256 level = 0; level < _depth; level++) {
            if (cursor % 2 == 0) {
                bytes32 sibling = cursor + 1 < size ? proof[level] : current;
                current = _hashPair(current, sibling);
            } else {
                current = _hashPair(proof[level], current);
            }
            cursor /= 2;
            size = (size + 1) / 2;
        }
        return current == _dStar;
    }
}
