// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title AresEscrow
 *
 * The migration escrow of the Ares protocol: the contract on the target
 * ledger in which the writers stage the endorsed plan and through which the
 * plan is delivered by one commit transaction.
 *
 * The members are the members of the migration committee; the quorum and the
 * migration granularity are fixed at deployment. The granularity is what the
 * escrow stores for each entry of the plan: the latest value of each key
 * (Packed), the key and a digest of the value (Digest), or one bit per entry
 * that the user of the entry redeems (PackedDigest). The escrow has these
 * entry points and no other:
 *
 *  prepare()     a member's prepare of the endorsed tuple (c*, d*, leafCount,
 *            depth), once per member and tuple. The first tuple that the
 *            quorum of distinct members prepares the escrow; an prepare of any
 *            other tuple counts for nothing.
 *  stage()   stores one plan transaction if the escrow is prepared, the
 *            transaction carries the prepared labels, its leaf is free, its key
 *            is not written by another leaf, and a Merkle proof shows that
 *            its leaf is the one at `leafIndex` of the tree with root d*.
 *            The form of the Packed level, where a transaction holds one
 *            entry. Callable by anyone. A resubmission of the same
 *            transaction changes nothing.
 *  stageBatch()  stores a block of the plan with one proof, the form of the
 *            Digest and PackedDigest levels, where a transaction holds
 *            several entries. A block is aligned and complete: it starts at a
 *            multiple of its size, its size is a power of two, and it holds
 *            no leaf beyond the plan; with an odd last node paired with
 *            itself, it is one node of the tree, and its proof is the sibling
 *            path from the level of its size up to the root. At Digest the
 *            block carries the body of each of its entries, the bytes its
 *            leaf hashes, with the digest of the value in place of the value;
 *            the escrow hashes each body as it is, the leaves must build the
 *            root that the proof names, and the escrow keeps with each leaf
 *            the key that its body names: a key exchanged among the entries
 *            of a block breaks its proof. At PackedDigest it names its root
 *            only, and the escrow keeps one bit per entry. Callable by
 *            anyone.
 *  approve() records one approval of (c*, d*) per member.
 *  commit()  once the quorum is reached and every leaf of the plan is
 *            staged, makes the staged entries the final state. It does no
 *            work per entry, so its cost does not grow with the plan.
 *            Callable by anyone; it reverts otherwise.
 *  claim()   at PackedDigest only, after the commit: the user of an entry
 *            submits it with the proof of its leaf, and the escrow writes it
 *            as final. Callable by anyone; a resubmission of the same claim
 *            changes nothing.
 *
 * A leaf is keccak256(layer || key length || key || value), the two numbers
 * being uint32 in big-endian order. At Digest the value of a transaction is
 * the digest of the value it writes, as text, and the protocol core builds
 * the plan so. A parent is keccak256(left || right)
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
        Prepared,
        Committed
    }

    /**
     * What the escrow stores for each entry of the plan: the latest value of
     * each key (Packed), the key and a digest of the value (Digest), or one
     * bit per entry (PackedDigest). The constructor takes the code of the
     * level, an integer, so that one no level names reaches the escrow's own
     * refusal; the `granularity()` view returns it.
     */
    enum Granularity {
        Packed,
        Digest,
        PackedDigest
    }

    struct Entry {
        uint32 layer;
        bytes key;
        bytes value;
    }

    struct PrepareRecord {
        bytes32 cStar;
        bytes32 dStar;
        uint256 leafCount;
        uint256 depth;
        address[] members;
    }

    address[] private _members;
    mapping(address => bool) private _isMember;
    uint256 private _quorum;
    uint8 private immutable _GRANULARITY;

    Phase private _phase = Phase.Open;
    bytes32 private _cStar;
    bytes32 private _dStar;
    uint256 private _leafCount;
    uint256 private _depth;

    // The prepares, by the id of the tuple, and which member prepared which tuple.
    mapping(bytes32 => PrepareRecord) private _preparers;
    mapping(bytes32 => mapping(address => bool)) private _prepared;

    // The staged leaves: with an entry at Packed and Digest, with a bit only
    // at PackedDigest, where the claim of the user writes the entry.
    mapping(uint256 => Entry) private _entries;
    mapping(uint256 => bool) private _staged;
    uint256 private _stagedCount;
    // For each written key, by the hash of its bytes, the leaf that wrote it (1-based; 0 = none).
    mapping(bytes32 => uint256) private _keyLeaf;
    // At PackedDigest, the leaves whose entry the user claimed, and how many.
    // The claimed entries are delivered in the order of the leaf indices, as
    // the protocol core orders them: no order of the claims is kept.
    mapping(uint256 => bool) private _claimed;
    uint256 private _claimedTotal;

    mapping(address => bool) private _approved;
    address[] private _approvers;

    // What the escrow records when it commits is what it already holds:
    // the prepared tuple, the approvers and the size of the plan, readable
    // once the phase is Committed. The commit writes two slots and no
    // more, whatever the size of the plan.
    uint256 private _activations = 0;

    event MemberPrepared(address indexed member, bytes32 indexed tupleId, bytes32 cStar, bytes32 dStar, uint256 leafCount, uint256 depth);
    event Prepared(bytes32 indexed cStar, bytes32 indexed dStar, uint256 leafCount, uint256 depth);
    event Staged(uint256 indexed leafIndex, uint32 indexed layer, bytes key, bytes32 leaf);
    event BatchStaged(uint256 indexed firstIndex, uint256 blockSize, uint256 entries);
    event Claimed(uint256 indexed index, bytes key);
    event Approved(address indexed member, uint256 approvalCount);
    event Committed(bytes32 indexed cStar, bytes32 indexed dStar, address[] approvers, uint256 transactionCount);

    error InvalidCommittee();
    error InvalidGranularity();
    error AlreadyPrepared();
    error InvalidPrepare();
    error StagingAfterCommit();
    error StagingBeforePrepared();
    error CommitBeforePrepared();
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
    error InvalidBatch();
    error StageFormNotAllowed();
    error ClaimBeforeCommit();
    error AlreadyClaimed();

    /**
     * @param members  The keys of the migration committee; each prepares and approves once.
     * @param quorum   The number of distinct members that prepare the escrow, and of distinct approvals a commit needs.
     * @param granularityCode  What the escrow stores for each entry of the plan: the code of the level, 0, 1 or 2.
     */
    constructor(address[] memory members, uint256 quorum, uint8 granularityCode) {
        if (quorum < 1 || quorum > members.length) {
            revert InvalidCommittee();
        }
        if (granularityCode > uint8(Granularity.PackedDigest)) {
            revert InvalidGranularity();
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
        _GRANULARITY = granularityCode;
    }

    /**
     * @notice Records that the caller prepares the tuple. The first tuple that
     *         the quorum of distinct members prepares the escrow; an prepare
     *         of another tuple counts for nothing. Callable by a member,
     *         once per tuple.
     */
    function prepare(bytes32 cStar, bytes32 dStar, uint256 leafCount, uint256 depth) external {
        if (_phase == Phase.Committed) {
            revert StagingAfterCommit();
        }
        if (!_isMember[msg.sender]) {
            revert NotAMember();
        }
        if (leafCount < 1 || depth != _depthOf(leafCount)) {
            revert InvalidPrepare();
        }
        bytes32 id = _tupleId(cStar, dStar, leafCount, depth);
        if (_prepared[id][msg.sender]) {
            revert AlreadyPrepared();
        }
        _prepared[id][msg.sender] = true;
        PrepareRecord storage record = _preparers[id];
        if (record.members.length == 0) {
            record.cStar = cStar;
            record.dStar = dStar;
            record.leafCount = leafCount;
            record.depth = depth;
        }
        record.members.push(msg.sender);
        emit MemberPrepared(msg.sender, id, cStar, dStar, leafCount, depth);
        // Only while nothing prepared the escrow: a second tuple cannot re-prepare it.
        if (_phase == Phase.Open && record.members.length >= _quorum) {
            _phase = Phase.Prepared;
            _cStar = cStar;
            _dStar = dStar;
            _leafCount = leafCount;
            _depth = depth;
            emit Prepared(cStar, dStar, leafCount, depth);
        }
    }

    /**
     * @notice Stores one transaction of the plan after verifying that its
     *         leaf is the one at `leafIndex` of the tree with root d*.
     *         Callable by anyone, at Packed only. A resubmission of the same
     *         transaction changes nothing.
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
        if (_phase != Phase.Prepared) {
            revert StagingBeforePrepared();
        }
        if (cStar != _cStar || dStar != _dStar) {
            revert LabelsMismatch();
        }
        // One transaction with its own proof is the form of the Packed level.
        if (_GRANULARITY != uint8(Granularity.Packed)) {
            revert StageFormNotAllowed();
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

    /**
     * @notice Stores a block of the plan after verifying that its root is
     *         the node at the block's place in the tree with root d*. The
     *         form of the Digest and PackedDigest levels. Callable by anyone.
     *         A resubmission of a staged block changes nothing.
     * @param firstIndex  The index of the block's first leaf: a multiple of `blockSize`.
     * @param blockSize   The number of entries of the block: a power of two, none beyond the plan.
     * @param blockRoot   The root of the block.
     * @param entries     At Digest, the body of each of the block's transactions: the layer and the length of its key as uint32, then the key and its value, the bytes its leaf hashes; empty at PackedDigest.
     * @param proof       The sibling hashes, from the level of the block up to the root.
     */
    function stageBatch(
        bytes32 cStar,
        bytes32 dStar,
        uint256 firstIndex,
        uint256 blockSize,
        bytes32 blockRoot,
        bytes[] calldata entries,
        bytes32[] calldata proof
    ) external {
        if (_phase == Phase.Committed) {
            revert StagingAfterCommit();
        }
        if (_phase != Phase.Prepared) {
            revert StagingBeforePrepared();
        }
        if (cStar != _cStar || dStar != _dStar) {
            revert LabelsMismatch();
        }
        // A block with one proof is the form of the Digest and PackedDigest levels.
        if (_GRANULARITY == uint8(Granularity.Packed)) {
            revert StageFormNotAllowed();
        }
        if (_GRANULARITY == uint8(Granularity.Digest)) {
            _stageBatchOfDigest(firstIndex, blockSize, blockRoot, entries, proof);
        } else {
            // At PackedDigest the block names its root only.
            if (entries.length != 0) {
                revert InvalidBatch();
            }
            _stageBatchOfBits(firstIndex, blockSize, blockRoot, proof);
        }
    }

    /**
     * At PackedDigest the block names its root only: its proof shows that it
     * is a node of the plan, and the escrow keeps one bit per entry.
     */
    function _stageBatchOfBits(uint256 firstIndex, uint256 blockSize, bytes32 blockRoot, bytes32[] calldata proof) private {
        if (!_isAlignedBlock(firstIndex, blockSize)) {
            revert InvalidBatch();
        }
        if (!_verifyBlockProof(blockRoot, firstIndex, blockSize, proof)) {
            revert ProofInvalid();
        }
        uint256 stagedInBlock = _stagedInBlock(firstIndex, blockSize);
        if (stagedInBlock == blockSize) {
            // The block is staged: the proof ensured that the submission
            // repeats it, so the resubmission changes nothing.
            return;
        }
        if (stagedInBlock > 0) {
            // Part of the block is staged by another submission.
            revert AlreadyStaged();
        }
        for (uint256 i = 0; i < blockSize; i++) {
            _staged[firstIndex + i] = true;
        }
        _stagedCount += blockSize;
        emit BatchStaged(firstIndex, blockSize, blockSize);
    }

    /**
     * At Digest the block carries the body of each of its entries, the bytes
     * its leaf hashes. Its proof shows that its root is a node of the plan,
     * the leaves that the hashes of the bodies make must build that root,
     * and the escrow keeps, with the leaf of each body, the key that the body
     * names. A key exchanged for another among the entries changes the leaf
     * of its body, so the root of the block refuses it. The layer is bound by
     * the proof and is not recorded: a layer other than zero would write a
     * storage slot an entry.
     */
    function _stageBatchOfDigest(
        uint256 firstIndex,
        uint256 blockSize,
        bytes32 blockRoot,
        bytes[] calldata entries,
        bytes32[] calldata proof
    ) private {
        if (!_isAlignedBlock(firstIndex, blockSize) || entries.length != blockSize) {
            revert InvalidBatch();
        }
        // What the escrow is about to store: with each leaf of the block, the
        // key of the body that made it.
        bytes32[] memory leaves = new bytes32[](blockSize);
        bytes[] memory keys = new bytes[](blockSize);
        _readBodies(entries, leaves, keys);
        // The proof names the block among the nodes of its level.
        if (!_verifyBlockProof(blockRoot, firstIndex, blockSize, proof)) {
            revert ProofInvalid();
        }
        // The leaves must build the root the proof names.
        if (_blockRoot(leaves) != blockRoot) {
            revert ProofInvalid();
        }
        uint256 stagedInBlock = _stagedInBlock(firstIndex, blockSize);
        if (stagedInBlock == blockSize) {
            // The block is staged: a resubmission changes nothing when it
            // repeats what the escrow holds.
            if (!_entriesRepeat(firstIndex, leaves, keys)) {
                revert AlreadyStaged();
            }
            return;
        }
        if (stagedInBlock > 0) {
            // Part of the block is staged by another submission.
            revert AlreadyStaged();
        }
        _writeBlockOfDigest(firstIndex, leaves, keys);
        _stagedCount += blockSize;
        emit BatchStaged(firstIndex, blockSize, blockSize);
    }

    /**
     * Reads the bodies of a block: the leaf of each is the hash of its bytes
     * as they are, and a body names the length of its key in its bytes four
     * to eight, the key coming next; its layer is in its first four bytes.
     */
    function _readBodies(
        bytes[] calldata entries,
        bytes32[] memory leaves,
        bytes[] memory keys
    ) private pure {
        for (uint256 i = 0; i < entries.length; i++) {
            bytes calldata body = entries[i];
            // Eight bytes of header, and at least one of key.
            if (body.length < 9) {
                revert InvalidEntry();
            }
            uint256 keyLength = uint32(bytes4(body[4:8]));
            if (keyLength == 0 || keyLength > body.length - 8) {
                revert InvalidEntry();
            }
            // The leaf of the protocol core over the same bytes (readPlanBody of plan-digest.ts).
            // forge-lint: disable-next-line(asm-keccak256)
            leaves[i] = keccak256(body);
            keys[i] = body[8:8 + keyLength];
        }
    }

    /**
     * Writes a block at Digest: the leaf of each key is claimed for its own
     * leaf index, then the entries are stored. One key, one leaf, where the
     * keys are known. A refusal below undoes the writes above it: the call
     * reverts as a whole. The layer stored is zero: the proof of the body
     * binds the layer, and a value other than zero in that slot costs the
     * write of a slot an entry.
     */
    function _writeBlockOfDigest(
        uint256 firstIndex,
        bytes32[] memory leaves,
        bytes[] memory keys
    ) private {
        for (uint256 i = 0; i < keys.length; i++) {
            bytes32 keyId = _keyId(keys[i]);
            uint256 owner = _keyLeaf[keyId];
            if (owner != 0 && owner != firstIndex + i + 1) {
                revert DuplicateKey();
            }
            _keyLeaf[keyId] = firstIndex + i + 1;
        }
        for (uint256 i = 0; i < keys.length; i++) {
            _entries[firstIndex + i] = Entry({layer: 0, key: keys[i], value: abi.encodePacked(leaves[i])});
            _staged[firstIndex + i] = true;
        }
    }

    /** Whether a block starts at a multiple of its size, is a power of two of leaves, and holds no leaf beyond the plan. */
    function _isAlignedBlock(uint256 firstIndex, uint256 blockSize) private view returns (bool) {
        return blockSize >= 1 &&
            (blockSize & (blockSize - 1)) == 0 &&
            firstIndex % blockSize == 0 &&
            firstIndex + blockSize <= _leafCount;
    }

    /** The number of leaves of a block that are staged already. */
    function _stagedInBlock(uint256 firstIndex, uint256 blockSize) private view returns (uint256 stagedInBlock) {
        for (uint256 i = 0; i < blockSize; i++) {
            if (_staged[firstIndex + i]) {
                stagedInBlock += 1;
            }
        }
    }

    /** Whether the entries a staged block holds are those of the leaves it computed and of the keys submitted. */
    function _entriesRepeat(
        uint256 firstIndex,
        bytes32[] memory leaves,
        bytes[] memory keys
    ) private view returns (bool) {
        for (uint256 i = 0; i < leaves.length; i++) {
            Entry storage held = _entries[firstIndex + i];
            if (!(_sameBytes(held.key, keys[i]) && _sameBytes(held.value, abi.encodePacked(leaves[i])))) {
                return false;
            }
        }
        return true;
    }

    /** @notice Records the approval of the prepared pair by the caller, once per member. */
    function approve(bytes32 cStar, bytes32 dStar) external {
        if (_phase == Phase.Committed) {
            revert StagingAfterCommit();
        }
        if (_phase != Phase.Prepared) {
            revert StagingBeforePrepared();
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
        if (_phase != Phase.Prepared) {
            if (_phase == Phase.Committed) {
                revert AlreadyCommitted();
            }
            revert CommitBeforePrepared();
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

    /**
     * @notice At PackedDigest, after the commit, writes one entry of the plan
     *         as final after verifying that its leaf is the one at `leafIndex`
     *         of the tree with root d*. The call of the entry's user.
     *         Callable by anyone. A resubmission of the same claim changes
     *         nothing.
     */
    function claim(
        bytes32 cStar,
        bytes32 dStar,
        uint256 leafIndex,
        uint32 layer,
        bytes calldata key,
        bytes calldata value,
        bytes32[] calldata proof
    ) external {
        // The claim is the form of the PackedDigest level only.
        if (_GRANULARITY != uint8(Granularity.PackedDigest)) {
            revert StageFormNotAllowed();
        }
        if (_phase != Phase.Committed) {
            revert ClaimBeforeCommit();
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
        if (_claimed[leafIndex]) {
            Entry storage claimed = _entries[leafIndex];
            if (claimed.layer == layer && _sameBytes(claimed.key, key) && _sameBytes(claimed.value, value)) {
                return;
            }
            revert AlreadyClaimed();
        }
        // One key, one leaf: the claimed entries are delivered entries.
        uint256 owner = _keyLeaf[keyId];
        if (owner != 0 && owner != leafIndex + 1) {
            revert DuplicateKey();
        }
        bytes32 leaf = _leafHash(layer, key, value);
        if (!_verifyProof(leaf, leafIndex, proof)) {
            revert ProofInvalid();
        }
        _claimed[leafIndex] = true;
        _claimedTotal += 1;
        _entries[leafIndex] = Entry({layer: layer, key: key, value: value});
        _keyLeaf[keyId] = leafIndex + 1;
        emit Claimed(leafIndex, key);
    }

    // ---- views ---------------------------------------------------------------

    /** The lifecycle phase: 0 open, 1 prepared, 2 committed. */
    function phase() external view returns (Phase) {
        return _phase;
    }

    /** What the escrow stores for each entry of the plan: 0 packed, 1 digest, 2 packed digest. */
    function granularity() external view returns (uint8) {
        return _GRANULARITY;
    }

    /** The tuple the escrow was prepared with; zeros before that. */
    function preparedTuple() external view returns (bytes32 cStar_, bytes32 dStar_, uint256 leafCount_, uint256 depth_) {
        return (_cStar, _dStar, _leafCount, _depth);
    }

    /** The members that prepared the tuple, in order; none when no member did. */
    function preparers(bytes32 cStar, bytes32 dStar, uint256 leafCount, uint256 depth)
        external
        view
        returns (address[] memory)
    {
        return _preparers[_tupleId(cStar, dStar, leafCount, depth)].members;
    }

    function approvalQuorum() external view returns (uint256) {
        return _quorum;
    }

    function committee() external view returns (address[] memory) {
        return _members;
    }

    function isPrepared() external view returns (bool) {
        return _phase == Phase.Prepared;
    }

    function isCommitted() external view returns (bool) {
        return _phase == Phase.Committed;
    }

    /** Whether the leaf is staged: with an entry, or with a bit at packed digest. */
    function isStaged(uint256 leafIndex) external view returns (bool) {
        return _staged[leafIndex];
    }

    /** The number of staged leaves, with an entry or with a bit. */
    function stagedCount() external view returns (uint256) {
        return _stagedCount;
    }

    /** Whether every leaf of the plan is staged, i.e., the staged set is the plan. */
    function fullyStaged() external view returns (bool) {
        return _phase == Phase.Prepared && _stagedCount == _leafCount;
    }

    /** Whether the entry of a leaf was claimed; false under another granularity. */
    function isClaimed(uint256 leafIndex) external view returns (bool) {
        return _claimed[leafIndex];
    }

    /** The number of entries the users claimed; 0 under another granularity. */
    function claimedCount() external view returns (uint256) {
        return _claimedTotal;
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

    /**
     * The entry a leaf holds: its layer, key and value. At Digest the value
     * is the 32 bytes of the leaf, which commits to the value. At
     * PackedDigest a staged leaf holds a bit only: the entry is empty until
     * the user claims it.
     */
    function stagedEntry(uint256 leafIndex) external view returns (uint32 layer, bytes memory key, bytes memory value) {
        require(_staged[leafIndex], "escrow: leaf not staged");
        Entry storage entry = _entries[leafIndex];
        return (entry.layer, entry.key, entry.value);
    }

    /** The value held for a key (empty when no leaf holds it). */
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

    /**
     * The number of final entries: the number of the plan's transactions once
     * committed, 0 until then; at PackedDigest the number of claimed entries.
     */
    function finalCount() external view returns (uint256) {
        if (_phase != Phase.Committed) {
            return 0;
        }
        return _GRANULARITY == uint8(Granularity.PackedDigest) ? _claimedTotal : _leafCount;
    }

    /**
     * The key of the final entry at a position: of leaf `position` at Packed
     * and Digest; at PackedDigest, of the `position`-th claimed leaf, the
     * claimed leaves taken in the order of their indices. Nothing is final
     * before the commit.
     */
    function finalKeyAt(uint256 position) external view returns (bytes memory) {
        if (_GRANULARITY == uint8(Granularity.PackedDigest)) {
            require(_phase == Phase.Committed && position < _claimedTotal, "escrow: no final entry at that position");
            // The bits of the claimed leaves, one word for 256 leaves.
            uint256 seen = 0;
            for (uint256 leaf = 0; leaf < _leafCount; leaf += 1) {
                if (_claimed[leaf]) {
                    if (seen == position) {
                        return _entries[leaf].key;
                    }
                    seen += 1;
                }
            }
            revert("escrow: no final entry at that position");
        }
        require(_phase == Phase.Committed && position < _leafCount, "escrow: no final entry at that index");
        return _entries[position].key;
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

    /** The number of levels of a complete block of `blockSize` leaves. */
    function _blockLevels(uint256 blockSize) private pure returns (uint256 levels) {
        for (uint256 size = blockSize; size > 1; size /= 2) {
            levels += 1;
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

    /** The root of the tree over the leaves of a complete block, a power of two of them; the leaves are left as they are. */
    function _blockRoot(bytes32[] memory leaves) private pure returns (bytes32 root) {
        bytes32[] memory level = new bytes32[](leaves.length);
        for (uint256 i = 0; i < leaves.length; i++) {
            level[i] = leaves[i];
        }
        while (level.length > 1) {
            bytes32[] memory next = new bytes32[](level.length / 2);
            for (uint256 i = 0; i < next.length; i++) {
                next[i] = _hashPair(level[2 * i], level[2 * i + 1]);
            }
            level = next;
        }
        root = level[0];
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

    /**
     * Whether `blockRoot` is the node at the place of the block among the
     * nodes of its level in the tree with root d*. An odd last node of a
     * level is paired with itself.
     */
    function _verifyBlockProof(bytes32 blockRoot, uint256 firstIndex, uint256 blockSize, bytes32[] calldata proof)
        private
        view
        returns (bool)
    {
        uint256 levels = _blockLevels(blockSize);
        if (proof.length != _depth - levels) {
            return false;
        }
        bytes32 current = blockRoot;
        uint256 cursor = firstIndex / blockSize;
        uint256 size = _leafCount;
        for (uint256 level = 0; level < levels; level++) {
            size = (size + 1) / 2;
        }
        for (uint256 level = 0; level < proof.length; level++) {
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
