// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

/**
 * @title AresRevertProbe
 *
 * A contract of the tests that reverts the three ways a call can: with a
 * custom error, with a require, and with a panic. The escrow itself reverts
 * only with its custom errors; the probe lets a node produce the other two,
 * to check that the adapter reports them as what they are.
 */
contract AresRevertProbe {
    error ProbeRefused();

    /** Reverts with a custom error that is not one of the escrow's. */
    function asCustomError() external pure {
        revert ProbeRefused();
    }

    /** Reverts with a require: Error(string). */
    function asMessage() external pure {
        revert("probe: refused");
    }

    /** Reverts with Panic(uint256) when `divisor` is zero. */
    function asPanic(uint256 divisor) external pure returns (uint256) {
        return 1 / divisor;
    }

    /** Accepts: returns its argument. */
    function accept(uint256 value) external pure returns (uint256) {
        return value;
    }
}
