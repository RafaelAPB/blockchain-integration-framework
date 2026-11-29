/*
 * Rewrites the differential fixtures of the migration escrow
 * (src/test/solidity/fixtures/escrow-differential.json) with what the
 * protocol core computes. Run it after a change of the plans or of the plan
 * digest; the fixture test then passes again, and the Foundry suite and the
 * chaincode tests read the new file.
 *
 *   yarn run write:escrow-fixture
 */

import { writeEscrowFixture } from "../src/test/typescript/utils/escrow-fixture";

writeEscrowFixture();
