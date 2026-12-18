/*
 * The dependency of the chaincode package that the plugin does not install:
 * fabric-contract-api, with the fabric-shim-api it names. The parts the
 * chaincode uses are declared here, so that the suite can compile the
 * chaincode package (ares-chaincode-escrow.test.ts): a contract that does
 * not compile is caught there, and not on the day the package is built for
 * a Fabric network.
 *
 * These declarations stand for the Fabric libraries in a compile check only.
 * Nothing is run against them: running the contract needs the Fabric
 * chaincode libraries.
 *
 * Nothing is declared of js-sha3, which the plugin installs. A declaration
 * written here is what the whole package compiles against, the core
 * included: a member the library does not have would compile, and throw in
 * the chaincode at its first digest. Every compile check reads the typings
 * of the installed library, and the hashing and the tree of the chaincode
 * are run against the library itself (ares-chaincode-hashing.test.ts).
 */

declare module "fabric-shim-api" {
  /** The identity of the client whose transaction the chaincode runs. */
  export class ClientIdentity {
    getID(): string;
  }

  /** One key-value pair of a range query. */
  export interface QueryResult {
    key: string;
    value: Uint8Array;
  }

  /** One step of an iterator. */
  export interface QueryResponse {
    done: boolean;
    value: QueryResult;
  }

  export interface StateQueryIterator {
    next(): Promise<QueryResponse>;
    close(): Promise<void>;
  }

  export class ChaincodeStub {
    putState(key: string, value: Uint8Array): Promise<void>;
    getState(key: string): Promise<Uint8Array>;
    getStateByRange(
      startKey: string,
      endKey: string,
    ): Promise<StateQueryIterator>;
    getStateByPartialCompositeKey(
      objectType: string,
      attributes: string[],
    ): Promise<StateQueryIterator>;
    createCompositeKey(objectType: string, attributes: string[]): string;
    splitCompositeKey(compositeKey: string): {
      objectType: string;
      attributes: string[];
    };
    getTxID(): string;
  }
}

declare module "fabric-contract-api" {
  export class Context {
    stub: import("fabric-shim-api").ChaincodeStub;
    clientIdentity: import("fabric-shim-api").ClientIdentity;
  }

  export class Contract {
    constructor(name?: string);
  }

  export function Transaction(
    commit?: boolean,
  ): (target: object, propertyKey: string | symbol) => void;

  export function Returns(
    returnType?: string,
  ): (target: object, propertyKey: string | symbol) => void;

  export function Info(info?: object): (target: object) => void;
}
