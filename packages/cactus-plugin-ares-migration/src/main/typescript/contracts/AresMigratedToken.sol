// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

import {IMigratedState} from "./IMigratedState.sol";

/**
 * @title AresMigratedToken
 *
 * Target-side ERC-20 application contract backed by a committed
 * `IMigratedState` (`AresEscrow`) instance (Part G).
 *
 * - At `Packed` (`0`), and at `PackedDigest` (`2`) once a holder's key has been
 *   claimed on the escrow, each holder's migrated balance is read lazily from
 *   `ESCROW.finalGet(key)` on `balanceOf` and imported into `_balances` once
 *   (`_imported[holder] = true`) when present (`ESCROW.finalHas(key)`).
 * - At `Digest` (`1`), where `ESCROW.finalGet(key)` holds only the 32-byte leaf
 *   digest, a holder proves its plaintext decimal balance once via
 *   `activateDigestBalance(holder, layer, rawDecimalBalance)`, which checks
 *   `ESCROW.finalVerify(key, layer, rawDecimalBalance)`.
 * - Import state (`_imported`) is strictly separated from local balance touches:
 *   an un-imported holder at any granularity (`Packed`, `Digest`, or unclaimed
 *   `PackedDigest`) can receive zero or positive transfers and spend received
 *   tokens without losing the ability to import its migrated balance later; when
 *   imported, the migrated balance is added on top of `_balances[holder]`.
 * - Allowances are configuration/authorization state and are intentionally not
 *   migrated: spenders are re-authorized on the target via `approve()`.
 * - `totalSupply()` reads an optional `<namespacePrefix>totalSupply` entry from
 *   `ESCROW` when present at `Packed`/`PackedDigest`, or returns the declared
 *   `initialTotalSupply_` set at deployment.
 */
contract AresMigratedToken {
    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);
    event BalanceHydrated(address indexed holder, uint256 amount);

    error ZeroAddress();
    error EscrowNotCommitted();
    error InvalidBalanceProof();
    error AlreadyHydrated();
    error InsufficientBalance();
    error InsufficientAllowance();

    bytes16 private constant _HEX_DIGITS = "0123456789abcdef";

    IMigratedState public immutable ESCROW;
    uint256 private immutable _DECLARED_TOTAL_SUPPLY;
    bytes private _namespacePrefix;

    mapping(address => uint256) private _balances;
    mapping(address => bool) private _imported;
    mapping(address => mapping(address => uint256)) private _allowances;

    constructor(IMigratedState escrow_, string memory namespacePrefix_, uint256 initialTotalSupply_) {
        if (address(escrow_) == address(0)) {
            revert ZeroAddress();
        }
        ESCROW = escrow_;
        _namespacePrefix = bytes(namespacePrefix_);
        _DECLARED_TOTAL_SUPPLY = initialTotalSupply_;
    }

    function name() external pure returns (string memory) {
        return "Ares Migrated Token";
    }

    function symbol() external pure returns (string memory) {
        return "AMIG";
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    /** Total supply: reads `<prefix>totalSupply` from `ESCROW` if migrated in plaintext, else `_DECLARED_TOTAL_SUPPLY`. */
    function totalSupply() external view returns (uint256) {
        if (ESCROW.isCommitted() && ESCROW.granularity() != 1) {
            bytes memory supplyKey = abi.encodePacked(_namespacePrefix, "totalSupply");
            if (ESCROW.finalHas(supplyKey)) {
                return _parseDecimal(ESCROW.finalGet(supplyKey));
            }
        }
        return _DECLARED_TOTAL_SUPPLY;
    }

    /** True only once `holder`'s migrated balance has actually been imported from `ESCROW`. */
    function isImported(address holder) external view returns (bool) {
        return _imported[holder];
    }

    /** Alias for `isImported(holder)`. */
    function isHydrated(address holder) external view returns (bool) {
        return _imported[holder];
    }

    function balanceOf(address holder) external view returns (uint256) {
        uint256 local = _balances[holder];
        if (_imported[holder] || !ESCROW.isCommitted() || ESCROW.granularity() == 1) {
            return local;
        }
        bytes memory key = _scopeKey(holder);
        if (!ESCROW.finalHas(key)) {
            return local;
        }
        bytes memory raw = ESCROW.finalGet(key);
        if (raw.length == 0) {
            return local;
        }
        return local + _parseDecimal(raw);
    }

    function allowance(address owner, address spender) external view returns (uint256) {
        return _allowances[owner][spender];
    }

    /**
     * Explicitly imports a holder's migrated balance at `Packed` (`0`) or
     * claimed `PackedDigest` (`2`) once `ESCROW.finalHas(key)` holds, adding it
     * to any tokens already received locally.
     */
    function importBalance(address holder) external {
        if (holder == address(0)) {
            revert ZeroAddress();
        }
        if (!ESCROW.isCommitted()) {
            revert EscrowNotCommitted();
        }
        if (_imported[holder]) {
            revert AlreadyHydrated();
        }
        if (ESCROW.granularity() == 1) {
            revert InvalidBalanceProof();
        }
        bytes memory key = _scopeKey(holder);
        if (!ESCROW.finalHas(key)) {
            revert InvalidBalanceProof();
        }
        uint256 migrated = _parseDecimal(ESCROW.finalGet(key));
        _imported[holder] = true;
        _balances[holder] += migrated;
        emit BalanceHydrated(holder, migrated);
    }

    /**
     * Imports a holder's migrated balance at `Digest` (`granularity() == 1`) by
     * opening `(layer, rawDecimalBalance)` against `ESCROW.finalVerify`, adding
     * it to any tokens already received locally.
     */
    function activateDigestBalance(address holder, uint32 layer, bytes calldata rawDecimalBalance) external {
        if (holder == address(0)) {
            revert ZeroAddress();
        }
        if (!ESCROW.isCommitted()) {
            revert EscrowNotCommitted();
        }
        if (_imported[holder]) {
            revert AlreadyHydrated();
        }
        bytes memory key = _scopeKey(holder);
        if (!ESCROW.finalVerify(key, layer, rawDecimalBalance)) {
            revert InvalidBalanceProof();
        }
        uint256 amount = _parseDecimal(rawDecimalBalance);
        _imported[holder] = true;
        _balances[holder] += amount;
        emit BalanceHydrated(holder, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (spender == address(0)) {
            revert ZeroAddress();
        }
        _allowances[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = _allowances[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) {
                revert InsufficientAllowance();
            }
            unchecked {
                _allowances[from][msg.sender] = allowed - amount;
            }
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) private {
        if (from == address(0) || to == address(0)) {
            revert ZeroAddress();
        }
        if (!ESCROW.isCommitted()) {
            revert EscrowNotCommitted();
        }
        _tryImport(from);
        _tryImport(to);
        uint256 fromBalance = _balances[from];
        if (fromBalance < amount) {
            revert InsufficientBalance();
        }
        unchecked {
            _balances[from] = fromBalance - amount;
            _balances[to] += amount;
        }
        emit Transfer(from, to, amount);
    }

    /**
     * Imports `holder`'s migrated balance at `Packed` or claimed `PackedDigest`
     * ONLY when `ESCROW.finalHas(key)` is true. Never marks `_imported` at
     * `Digest` or before a `PackedDigest` key is claimed, so transfers to an
     * un-imported holder can never erase its migrated balance.
     */
    function _tryImport(address holder) private {
        if (_imported[holder] || ESCROW.granularity() == 1) {
            return;
        }
        bytes memory key = _scopeKey(holder);
        if (!ESCROW.finalHas(key)) {
            return;
        }
        _imported[holder] = true;
        bytes memory raw = ESCROW.finalGet(key);
        if (raw.length > 0) {
            uint256 migrated = _parseDecimal(raw);
            _balances[holder] += migrated;
            emit BalanceHydrated(holder, migrated);
        }
    }

    function _scopeKey(address holder) private view returns (bytes memory) {
        bytes memory addrHex = new bytes(42);
        addrHex[0] = "0";
        addrHex[1] = "x";
        uint160 value = uint160(holder);
        for (uint256 i = 41; i >= 2; i--) {
            addrHex[i] = _HEX_DIGITS[value & 0xf];
            value >>= 4;
        }
        if (_namespacePrefix.length == 0) {
            return addrHex;
        }
        return abi.encodePacked(_namespacePrefix, addrHex);
    }

    function _parseDecimal(bytes memory raw) private pure returns (uint256 result) {
        for (uint256 i = 0; i < raw.length; i++) {
            uint8 ch = uint8(raw[i]);
            require(ch >= 48 && ch <= 57, "AMIG: non-decimal balance");
            result = result * 10 + uint256(ch - 48);
        }
    }
}
