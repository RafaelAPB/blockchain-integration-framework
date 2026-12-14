// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.20;

// Compatibility alias of IMigratable for callers and contracts that import the
// original source-capability interface name.
// forge-lint: disable-next-line(unused-import)
import {IMigratable as IMigrationCapable, WriteAfterDecommission, WriteWhileFrozen} from "./IMigratable.sol";
