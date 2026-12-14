/*
 * The building blocks of the EVM target ledger, without a node: RLP
 * (vectors of the Ethereum wiki), legacy transactions under EIP-155 (the
 * example of the EIP), the ABI encoding (the examples of the Solidity
 * specification), the calls of the escrow (checked against the ABI that
 * Foundry compiles), and the JSON-RPC client over a fake transport.
 */

import secp256k1 from "secp256k1";
import { existsSync, readFileSync } from "fs";
import { createServer } from "http";
import { AddressInfo } from "net";
import { resolve } from "path";

import { ESCROW_VIOLATIONS } from "../../../main/typescript/migration/escrow-rules";
import {
  ESCROW_SIGNATURES,
  decodeAddressList,
  decodePreparedTuple,
  decodeBool,
  decodeBytes,
  decodeCommitRecord,
  decodeGranularity,
  decodePhase,
  decodeStagedEntry,
  decodeUint,
  encodeApprove,
  encodeClaim,
  encodePrepare,
  encodePreparers,
  encodeCommit,
  encodeDeployment,
  encodeStage,
  encodeStageBatch,
  encodeStagedGet,
  encodeView,
} from "../../../main/typescript/ledgers/evm/escrow-calls";
import { describeRevert } from "../../../main/typescript/ledgers/evm/json-rpc-escrow";
import {
  decodeOutput,
  encodeArguments,
  encodeCall,
  functionSelector,
  parseAbiParameter,
  parseAbiSignature,
} from "../../../main/typescript/ledgers/evm/abi";
import {
  bytesToHex,
  fromQuantity,
  hexToBytes,
  isAddress,
  toQuantity,
} from "../../../main/typescript/ledgers/evm/hex";
import {
  FetchLike,
  JsonRpcClient,
  MAX_BATCH_SIZE,
  JsonRpcError,
  bytesOf,
  quantityOf,
} from "../../../main/typescript/ledgers/evm/json-rpc-client";
import {
  addressFromPrivateKey,
  addressFromPublicKey,
  contractAddress,
  keccak256,
  signLegacyTransaction,
} from "../../../main/typescript/ledgers/evm/legacy-transaction";
import {
  RlpItem,
  bytesToNumber,
  minimalBytes,
  numberToBytes,
  rlpEncode,
  rlpEncodeList,
} from "../../../main/typescript/ledgers/evm/rlp";

const bytes = (hex: string): Uint8Array => hexToBytes(hex);
/** The compiled escrow, when `yarn run build:contracts` has run. */
const ARTIFACT_PATH = resolve(
  __dirname,
  "../../../../dist/foundry/out/AresEscrow.sol/AresEscrow.json",
);

describe("RLP encoding", () => {
  const cases: ReadonlyArray<[string, RlpItem]> = [
    ["0x80", bytes("0x")],
    ["0x00", bytes("0x00")],
    ["0x0f", bytes("0x0f")],
    ["0x83646f67", bytes("0x646f67")],
    ["0x820400", bytes("0x0400")],
    [
      `0xb838${Buffer.from(
        "Lorem ipsum dolor sit amet, consectetur adipisicing elit",
        "utf8",
      ).toString("hex")}`,
      new Uint8Array(
        Buffer.from(
          "Lorem ipsum dolor sit amet, consectetur adipisicing elit",
          "utf8",
        ),
      ),
    ],
    ["0xc0", []],
    ["0xc88363617483646f67", [bytes("0x636174"), bytes("0x646f67")]],
    ["0xc7c0c1c0c3c0c1c0", [[], [[]], [[], [[]]]]],
  ];

  test("the vectors of the Ethereum wiki", () => {
    for (const [expected, item] of cases) {
      expect(bytesToHex(rlpEncode(item))).toBe(expected);
    }
  });

  test("a string of 1024 bytes has a two-byte length", () => {
    const long = new Uint8Array(1024);
    expect(bytesToHex(rlpEncode(long))).toBe(`0xb90400${"00".repeat(1024)}`);
  });

  test("integers take the shortest byte string, zero the empty one", () => {
    expect(Array.from(numberToBytes(0))).toEqual([]);
    expect(Array.from(numberToBytes(15))).toEqual([15]);
    expect(Array.from(numberToBytes(1024))).toEqual([4, 0]);
    expect(Array.from(numberToBytes(2n ** 64n - 1n))).toEqual(
      Array(8).fill(255),
    );
    expect(() => numberToBytes(-1)).toThrow("negative");
    expect(
      Array.from(
        minimalBytes(
          bytes(
            "0x0000000000000000000000000000000000000000000000000000000000000001",
          ),
        ),
      ),
    ).toEqual([1]);
    expect(minimalBytes(new Uint8Array(32)).length).toBe(0);
    expect(bytesToNumber(bytes("0x0100"))).toBe(256n);
  });

  test("a list of 56 bytes or more has the long prefix", () => {
    const list = [new Uint8Array(56)];
    const encoded = bytesToHex(rlpEncodeList(list));
    expect(encoded.startsWith("0xf83ab838")).toBe(true);
    expect(bytesToHex(rlpEncodeList([new Uint8Array(55)]))).toMatch(
      /^0xf838b7/,
    );
  });
});

describe("Legacy transactions (EIP-155)", () => {
  // The example of EIP-155, "Example", with the private key 0x46...46.
  const privateKey = bytes(`0x${"46".repeat(32)}`);

  test("the address of the key, and the signature that Foundry's cast gives", () => {
    expect(addressFromPrivateKey(privateKey)).toBe(
      "0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4f",
    );
    const tx = {
      nonce: 9n,
      gasPrice: 20_000_000_000n,
      gasLimit: 21_000n,
      to: "0x3535353535353535353535353535353535353535",
      value: 1_000_000_000_000_000_000n,
      data: new Uint8Array(),
    };
    const signed = signLegacyTransaction(tx, 1, privateKey);
    // The signing hash is the one of the example of EIP-155.
    const signingPayload = rlpEncodeList([
      numberToBytes(tx.nonce),
      numberToBytes(tx.gasPrice),
      numberToBytes(tx.gasLimit),
      hexToBytes(tx.to),
      numberToBytes(tx.value),
      tx.data,
      numberToBytes(1),
      new Uint8Array(),
      new Uint8Array(),
    ]);
    expect(bytesToHex(keccak256(signingPayload))).toBe(
      "0xdaf5a779ae972f972197303d7b574746c7ef83eadac0f2791ad23db92e4c8e53",
    );
    // `cast wallet sign --no-hash` over that hash, with the same key.
    const r =
      "28ef61340bd939bc2195fe537567866003e1a15d3c71ff63e1590620aa636276";
    const sSig =
      "67cbe9d8997f761aecb703304b3800ccf555c9f3dc64214b297fb1966a3b6d83";
    // v = 35 + 2 * 1 + 0: the recovery bit of the signature of cast (27).
    expect(signed.raw).toBe(
      "0xf86c098504a817c800825208943535353535353535353535353535353535353535880de0b6b3a76400008025" +
        `a0${r}a0${sSig}`,
    );
    expect(signed.from).toBe("0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4f");
    // The signature recovers to the address of the signer.
    const raw = hexToBytes(signed.raw);
    // The raw transaction ends with v, then a0 and r, then a0 and s.
    const rBytes = raw.slice(raw.length - 65, raw.length - 33);
    const sBytes = raw.slice(raw.length - 32);
    const signature = concatAll([rBytes, sBytes]);
    const publicKey = secp256k1.publicKeyCreate(Buffer.from(privateKey), false);
    expect(
      secp256k1.ecdsaVerify(
        Buffer.from(signature),
        Buffer.from(keccak256(signingPayload)),
        publicKey,
      ),
    ).toBe(true);
    // Under another message, the same signature does not verify.
    expect(
      secp256k1.ecdsaVerify(
        Buffer.from(signature),
        Buffer.from(keccak256(signingPayload)),
        secp256k1.publicKeyCreate(
          Buffer.from(new Uint8Array(32).fill(7)),
          false,
        ),
      ),
    ).toBe(false);
  });

  test("the recovery id and the chain identifier make v", () => {
    const tx = {
      nonce: 0n,
      gasPrice: 1n,
      gasLimit: 21_000n,
      to: null,
      value: 0n,
      data: new Uint8Array(),
    };
    // v = 35 + 2 * chainId + recid; it precedes the 64 bytes of r and s.
    const lastByteOfV = (chainId: number): bigint => {
      const signed = signLegacyTransaction(tx, chainId, privateKey);
      return BigInt(Number.parseInt(signed.raw.slice(-134, -132), 16));
    };
    expect([37n, 38n]).toContain(lastByteOfV(1));
    expect([73n, 74n]).toContain(lastByteOfV(19));
    expect([135n, 136n]).toContain(lastByteOfV(33202));
  });

  test("a transaction carries data and a recipient when it calls a contract", () => {
    const signed = signLegacyTransaction(
      {
        nonce: 1n,
        gasPrice: 7n,
        gasLimit: 100_000n,
        to: "0x00000000000000000000000000000000000000aB",
        value: 0n,
        data: bytes("0xdeadbeef"),
      },
      1337,
      privateKey,
    );
    expect(signed.raw.startsWith("0xf8")).toBe(true);
    expect(signed.raw.endsWith("deadbeef")).toBe(false); // r and s follow the data
    expect(signed.raw).toContain("deadbeef");
  });

  test("r and s are integers without leading zeros, as RLP requires", () => {
    // A decoder of a list of byte strings, to read back what was encoded.
    const decode = (raw: Uint8Array): Uint8Array[] => {
      const prefix = raw[0] ?? 0;
      expect(prefix).toBeGreaterThanOrEqual(0xc0); // a list
      let cursor = 1;
      if (prefix > 0xf7) {
        cursor += prefix - 0xf7;
      } else if (prefix > 0xc0 + 55) {
        throw new Error("unexpected long list");
      }
      const items: Uint8Array[] = [];
      while (cursor < raw.length) {
        const p = raw[cursor] ?? 0;
        if (p < 0x80) {
          items.push(raw.slice(cursor, cursor + 1));
          cursor += 1;
        } else if (p <= 0xb7) {
          const length = p - 0x80;
          items.push(raw.slice(cursor + 1, cursor + 1 + length));
          cursor += 1 + length;
        } else {
          const lengthLength = p - 0xb7;
          let length = 0n;
          for (let i = 0; i < lengthLength; i += 1) {
            length = (length << 8n) | BigInt(raw[cursor + 1 + i] ?? 0);
          }
          items.push(
            raw.slice(
              cursor + 1 + lengthLength,
              cursor + 1 + lengthLength + Number(length),
            ),
          );
          cursor += 1 + lengthLength + Number(length);
        }
      }
      return items;
    };
    const tx = {
      nonce: 0n,
      gasPrice: 1n,
      gasLimit: 21_000n,
      to: null,
      value: 0n,
      data: new Uint8Array(),
    };
    // Find a key whose signature over this transaction has r or s below 2^248.
    let found = 0;
    for (let k = 1; k < 5000 && found === 0; k += 1) {
      const key = new Uint8Array(32);
      new DataView(key.buffer).setUint32(28, k);
      const signed = signLegacyTransaction(tx, 1, key);
      const items = decode(hexToBytes(signed.raw));
      expect(items).toHaveLength(9);
      const v = items[6];
      const r = items[7];
      const s = items[8];
      if (v === undefined || r === undefined || s === undefined) {
        throw new Error("undecodable");
      }
      // Every integer is minimal: empty, or without a leading zero.
      for (const integer of [items[0], items[1], items[2], items[4], v, r, s]) {
        expect(
          integer === undefined || integer.length === 0 || integer[0] !== 0,
        ).toBe(true);
      }
      if (r.length < 32 || s.length < 32) {
        found = k;
        // The padded values still verify against the key.
        const padded = (bytes: Uint8Array): Uint8Array => {
          const out = new Uint8Array(32);
          out.set(bytes, 32 - bytes.length);
          return out;
        };
        const signingPayload = rlpEncodeList([
          new Uint8Array(),
          numberToBytes(1n),
          numberToBytes(21_000n),
          new Uint8Array(),
          new Uint8Array(),
          new Uint8Array(),
          numberToBytes(1),
          new Uint8Array(),
          new Uint8Array(),
        ]);
        expect(
          secp256k1.ecdsaVerify(
            Buffer.from(concatAll([padded(r), padded(s)])),
            Buffer.from(keccak256(signingPayload)),
            secp256k1.publicKeyCreate(Buffer.from(key), false),
          ),
        ).toBe(true);
      }
    }
    expect(found).toBeGreaterThan(0);
  });

  test("the address of a contract follows from the sender and the nonce", () => {
    const sender = "0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0";
    expect(contractAddress(sender, 0n)).toBe(
      "0xcd234a471b72ba2f1ccf0a70fcaba648a5eecd8d",
    );
    expect(contractAddress(sender, 1n)).toBe(
      "0x343c43a37d37dff08ae8c4a11544c718abb4fcf8",
    );
    expect(contractAddress(sender, 2n)).toBe(
      "0xf778b86fa74e846c4f0a1fbd1335fe81c00a0c91",
    );
  });

  test("malformed transactions and keys are refused", () => {
    const tx = {
      nonce: 0n,
      gasPrice: 1n,
      gasLimit: 21_000n,
      to: null,
      value: 0n,
      data: new Uint8Array(),
    };
    expect(() => signLegacyTransaction(tx, 0, privateKey)).toThrow(
      "chain identifier",
    );
    expect(() => signLegacyTransaction(tx, 1, new Uint8Array(31))).toThrow(
      "32 bytes",
    );
    expect(() =>
      signLegacyTransaction({ ...tx, nonce: -1n }, 1, privateKey),
    ).toThrow("negative nonce");
    expect(() =>
      signLegacyTransaction({ ...tx, to: "0x1234" }, 1, privateKey),
    ).toThrow("not an address");
    expect(() => addressFromPublicKey(new Uint8Array(64))).toThrow("65-byte");
  });
});

describe("Hexadecimal quantities", () => {
  test("quantities are minimal and byte strings even", () => {
    expect(toQuantity(0n)).toBe("0x0");
    expect(toQuantity(255n)).toBe("0xff");
    expect(toQuantity(1_000_000_000_000_000_000n)).toBe("0xde0b6b3a7640000");
    expect(fromQuantity("0x0de0b6b3a7640000")).toBe(1_000_000_000_000_000_000n);
    expect(fromQuantity("0x")).toBe(0n);
    expect(() => toQuantity(-1n)).toThrow("negative");
    expect(() => fromQuantity("10")).toThrow("not a quantity");
    expect(() => hexToBytes("0xabc")).toThrow("even length");
    expect(() => hexToBytes("abc")).toThrow("0x-prefixed");
    expect(isAddress("0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4f")).toBe(true);
    expect(isAddress("0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4")).toBe(false);
    expect(bytesToHex(bytes("0x00ff"))).toBe("0x00ff");
  });
});

describe("ABI encoding and decoding", () => {
  test("selectors of known functions", () => {
    expect(bytesToHex(functionSelector("transfer(address,uint256)"))).toBe(
      "0xa9059cbb",
    );
    expect(bytesToHex(functionSelector("balanceOf(address)"))).toBe(
      "0x70a08231",
    );
    expect(bytesToHex(functionSelector("baz(uint32,bool)"))).toBe("0xcdcd77c0");
    expect(bytesToHex(functionSelector("sam(bytes,bool,uint256[])"))).toBe(
      "0xa5643bf2",
    );
    expect(
      bytesToHex(functionSelector("f(uint256,uint32[],bytes10,bytes)")),
    ).toBe("0x8be65246");
  });

  test("the examples of the Solidity specification", () => {
    expect(bytesToHex(encodeCall("baz(uint32,bool)", [69n, true]))).toBe(
      "0xcdcd77c000000000000000000000000000000000000000000000000000000000000000450000000000000000000000000000000000000000000000000000000000000001",
    );
    // The layout of the example, restated word by word: the offset of the
    // bytes, the boolean, the offset of the array, then the data.
    const w = (hex: string): string => hex.padStart(64, "0");
    expect(
      bytesToHex(
        encodeCall("sam(bytes,bool,uint256[])", [
          new Uint8Array(Buffer.from("dave", "utf8")),
          true,
          [1n, 2n, 3n],
        ]),
      ),
    ).toBe(
      [
        "0xa5643bf2",
        w("60"),
        w("1"),
        w("a0"),
        w("4"),
        `${Buffer.from("dave", "utf8").toString("hex")}${"00".repeat(28)}`,
        w("3"),
        w("1"),
        w("2"),
        w("3"),
      ].join(""),
    );
  });

  test("the arguments of a constructor are the calldata without a selector", () => {
    const encoded = bytesToHex(
      encodeArguments("constructor(address[],uint256)", [
        ["0x0000000000000000000000000000000000000001"],
        2n,
      ]),
    );
    // The head: the offset of the array and the quorum; the tail: the length and the member.
    expect(encoded).toBe(
      "0x" +
        "0000000000000000000000000000000000000000000000000000000000000040" +
        "0000000000000000000000000000000000000000000000000000000000000002" +
        "0000000000000000000000000000000000000000000000000000000000000001" +
        "0000000000000000000000000000000000000000000000000000000000000001",
    );
    expect(encoded.length).toBe(2 + 64 * 4);
  });

  test("outputs decode to values", () => {
    const data = encodeArguments("constructor(address[],uint256)", [
      [
        "0x0000000000000000000000000000000000000001",
        "0x0000000000000000000000000000000000000002",
      ],
      7n,
    ]);
    expect(decodeOutput("address[],uint256", data)).toEqual([
      [
        "0x0000000000000000000000000000000000000001",
        "0x0000000000000000000000000000000000000002",
      ],
      7n,
    ]);
    const pair = decodeOutput(
      "bytes32,bytes32",
      encodeArguments("prepare(bytes32,bytes32,uint256,uint256)", [
        new Uint8Array(32).fill(1),
        new Uint8Array(32).fill(2),
        3n,
        4n,
      ]),
    ).slice(0, 2);
    expect(pair[0]).toEqual(new Uint8Array(32).fill(1));
    expect(pair[1]).toEqual(new Uint8Array(32).fill(2));
    const packed = encodeArguments("f(bytes,bool,uint256[])", [
      new Uint8Array(Buffer.from("dave", "utf8")),
      true,
      [1n, 2n, 3n],
    ]);
    const decoded = decodeOutput("bytes,bool,uint256[]", packed);
    expect(Buffer.from(decoded[0] as Uint8Array).toString("utf8")).toBe("dave");
    expect(decoded[1]).toBe(true);
    expect(decoded[2]).toEqual([1n, 2n, 3n]);
  });

  test("an array of bytes: its length, the offset of each element, then the data of the elements", () => {
    const bytes = (value: string): Uint8Array =>
      new Uint8Array(Buffer.from(value, "utf8"));
    const w = (hex: string): string => hex.padStart(64, "0");
    const padded = (value: string): string =>
      `${Buffer.from(value, "utf8").toString("hex")}${"00".repeat(32 - value.length)}`;
    const texts = ["one", "two", "three"];
    // The offsets are relative to the start of the array, after its length
    // and its three offset words.
    expect(bytesToHex(encodeCall("g(bytes[])", [texts.map(bytes)]))).toBe(
      [
        "0xec259696",
        w("20"),
        w("3"),
        w("60"),
        w("a0"),
        w("e0"),
        w("3"),
        padded("one"),
        w("3"),
        padded("two"),
        w("5"),
        padded("three"),
      ].join(""),
    );
    expect(
      decodeOutput(
        "bytes[]",
        encodeArguments("g(bytes[])", [texts.map(bytes)]),
      ),
    ).toEqual([texts.map(bytes)]);
    // A string is encoded like bytes, in an array as on its own.
    expect(bytesToHex(functionSelector("g(string[])"))).toBe("0xff1e233f");
    expect(bytesToHex(encodeArguments("g(string[])", [texts.map(bytes)]))).toBe(
      bytesToHex(encodeArguments("g(bytes[])", [texts.map(bytes)])),
    );
    // The selector of a form of words, arrays of bytes and arrays of words.
    expect(
      bytesToHex(functionSelector("f(bytes32,bytes32[],bytes[],bytes32[])")),
    ).toBe("0x293121e4");
    // Arrays of words, empty arrays, and empty elements.
    const words = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];
    expect(
      decodeOutput("bytes32[]", encodeArguments("g(bytes32[])", [words])),
    ).toEqual([words]);
    expect(
      decodeOutput("bytes[]", encodeArguments("g(bytes[])", [[]])),
    ).toEqual([[]]);
    const empty = new Uint8Array(0);
    expect(
      decodeOutput("bytes[]", encodeArguments("g(bytes[])", [[empty, empty]])),
    ).toEqual([[empty, empty]]);
    // Several arrays follow one another, each at the offset its word names.
    const both = encodeArguments("f(bytes[],bytes[])", [
      texts.map(bytes),
      [bytes("four")],
    ]);
    expect(decodeOutput("bytes[],bytes[]", both)).toEqual([
      texts.map(bytes),
      [bytes("four")],
    ]);
    // Words, then arrays of words and arrays of bytes, in one form.
    const form = "f(bytes32,bytes32[],bytes[],bytes32[])";
    const block = encodeArguments(form, [
      words[0] as Uint8Array,
      words,
      texts.map(bytes),
      [],
    ]);
    expect(decodeOutput("bytes32,bytes32[],bytes[],bytes32[]", block)).toEqual([
      words[0],
      words,
      texts.map(bytes),
      [],
    ]);
    // A list is a list: a bytes value is refused where an array is expected.
    expect(() => encodeCall("g(bytes[])", [bytes("one")])).toThrow(
      "an array argument is a list",
    );
    expect(() => encodeCall("g(bytes[])", [[1n]])).toThrow(
      "a bytes argument holds bytes",
    );
    // Truncated data is refused, never read past its end.
    const data = encodeArguments("g(bytes[])", [texts.map(bytes)]);
    expect(() =>
      decodeOutput("bytes[]", data.slice(0, data.length - 32)),
    ).toThrow("outside the data");
    const tampered = Buffer.from(data);
    // The offset of an element points beyond the data.
    tampered.writeUInt32BE(0xff, 4 * 32);
    expect(() => decodeOutput("bytes[]", new Uint8Array(tampered))).toThrow(
      "outside the data",
    );
  });

  test("what does not fit or is not supported is refused", () => {
    expect(() => encodeCall("baz(uint32,bool)", [69n])).toThrow("takes 2");
    expect(() => encodeCall("baz(uint32,bool)", [2n ** 32n, true])).toThrow(
      "does not fit",
    );
    expect(() => encodeCall("baz(uint32,bool)", [1n, 1n])).toThrow(
      "a bool argument",
    );
    expect(() => encodeCall("f(address)", ["0x1234"])).toThrow(
      "an address argument",
    );
    expect(() => parseAbiParameter("bytes16")).toThrow(
      "unsupported parameter type",
    );
    // A string is encoded like bytes: the UTF-8 bytes of the text.
    const key = new Uint8Array(Buffer.from("k1", "utf8"));
    const value = new Uint8Array(Buffer.from("10", "utf8"));
    expect(
      bytesToHex(encodeArguments("put(string,string)", [key, value])),
    ).toBe(bytesToHex(encodeArguments("f(bytes,bytes)", [key, value])));
    expect(parseAbiParameter("bytes[]")).toEqual({
      type: "bytes",
      bits: 0,
      isArray: true,
    });
    expect(() => parseAbiParameter("uint7")).toThrow("integer width");
    expect(() => parseAbiSignature("no parentheses")).toThrow("malformed");
    expect(() => decodeOutput("uint256", new Uint8Array(31))).toThrow(
      "shorter",
    );
    expect(() => decodeOutput("bytes", new Uint8Array(64).fill(0xff))).toThrow(
      "offset of a dynamic output outside the data",
    );
    expect(
      Buffer.from(decodeOutput("bytes", new Uint8Array(64))[0] as Uint8Array),
    ).toEqual(Buffer.alloc(0));
  });
});

describe("Calls of the escrow", () => {
  const cStar = new Uint8Array(32).fill(0xab);
  const dStar = new Uint8Array(32).fill(0xcd);
  const proof = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];

  test("the entry points encode to words preceded by their selector", () => {
    const prepare = encodePrepare(cStar, dStar, 5, 3);
    expect(prepare.length).toBe(4 + 32 * 4);
    expect(bytesToHex(prepare.slice(4, 36))).toBe(`0x${"ab".repeat(32)}`);
    const stage = encodeStage(
      cStar,
      dStar,
      2,
      1,
      new Uint8Array(Buffer.from("k1")),
      new Uint8Array(Buffer.from("10")),
      proof,
    );
    expect(stage.length).toBe(4 + 32 * 7 + 64 + 64 + 32 * (1 + 2));
    expect(stage.slice(0, 4)).toEqual(
      functionSelector(ESCROW_SIGNATURES.stage),
    );
    expect(encodeApprove(cStar, dStar).length).toBe(4 + 64);
    // The commit takes no argument: its selector alone.
    expect(encodeCommit().length).toBe(4);
    expect(encodePreparers(cStar, dStar, 5, 3).length).toBe(4 + 32 * 4);
    // The offset, the length, and the key padded to a word.
    expect(encodeStagedGet(new Uint8Array(Buffer.from("k1"))).length).toBe(
      4 + 32 * 3,
    );
    // A view without arguments is its selector alone.
    expect(bytesToHex(encodeView(ESCROW_SIGNATURES.fullyStaged))).toBe(
      bytesToHex(functionSelector(ESCROW_SIGNATURES.fullyStaged)),
    );
  });

  test("a block and a claim encode as the contract reads them", () => {
    const root = new Uint8Array(32).fill(0xef);
    const label = (value: number): string =>
      `0x${value.toString(16).padStart(2, "0").repeat(32)}`;
    const keys = [
      new Uint8Array(Buffer.from("k1")),
      new Uint8Array(Buffer.from("k2")),
    ];
    // The body of an entry as a block carries it: the layer and the length
    // of the key as uint32 in big-endian order, then the key and the value.
    const body = (layer: number, key: string, value: string): Uint8Array =>
      new Uint8Array(
        Buffer.concat([
          Buffer.from([0, 0, 0, layer, 0, 0, 0, key.length]),
          Buffer.from(key, "utf8"),
          Buffer.from(value, "utf8"),
        ]),
      );
    const bodies = [body(0, "k1", "10"), body(1, "k2", "20")];
    // A block carries its proof as 0x-prefixed words, and its bodies as 0x-prefixed bytes.
    const hexProof = proof.map(bytesToHex);
    const blockForm =
      "bytes32,bytes32,uint256,uint256,bytes32,bytes[],bytes32[]";
    const block = encodeStageBatch(cStar, dStar, {
      firstIndex: 4,
      blockSize: 2,
      blockRoot: label(0xef),
      entries: bodies.map(bytesToHex),
      proof: hexProof,
    });
    expect(block.slice(0, 4)).toEqual(
      functionSelector(ESCROW_SIGNATURES.stageBatch),
    );
    // Seven words in the head; the data of the two arrays follows.
    expect(decodeOutput(blockForm, block.slice(4))).toEqual([
      cStar,
      dStar,
      4n,
      2n,
      root,
      bodies,
      proof,
    ]);
    // At packed digest, a block carries its root and its proof only.
    const bits = encodeStageBatch(cStar, dStar, {
      firstIndex: 4,
      blockSize: 2,
      blockRoot: label(0xef),
      entries: [],
      proof: hexProof,
    });
    expect(decodeOutput(blockForm, bits.slice(4))).toEqual([
      cStar,
      dStar,
      4n,
      2n,
      root,
      [],
      proof,
    ]);
    const value = new Uint8Array(Buffer.from("10"));
    const claim = encodeClaim(
      cStar,
      dStar,
      2,
      1,
      keys[0] as Uint8Array,
      value,
      proof,
    );
    expect(claim.slice(0, 4)).toEqual(
      functionSelector(ESCROW_SIGNATURES.claim),
    );
    expect(
      decodeOutput(
        "bytes32,bytes32,uint256,uint32,bytes,bytes,bytes32[]",
        claim.slice(4),
      ),
    ).toEqual([cStar, dStar, 2n, 1n, keys[0], value, proof]);
    // The granularity views: a code of the enum, and nothing else.
    const code = (value: bigint): Uint8Array => {
      const out = new Uint8Array(32);
      out[31] = Number(value);
      return out;
    };
    expect(decodeGranularity(code(0n))).toBe(0);
    expect(decodeGranularity(code(2n))).toBe(2);
    expect(() => decodeGranularity(code(3n))).toThrow("unknown granularity");
  });

  test("the views decode", () => {
    const word = (value: bigint): Uint8Array => {
      const out = new Uint8Array(32);
      new DataView(out.buffer).setBigUint64(24, value);
      return out;
    };
    expect(decodePhase(word(0n))).toBe("OPEN");
    expect(decodePhase(word(1n))).toBe("PREPARED");
    expect(decodePhase(word(2n))).toBe("COMMITTED");
    expect(() => decodePhase(word(3n))).toThrow("unknown phase");
    const tuple = decodePreparedTuple(
      concatAll([cStar, dStar, word(5n), word(3n)]),
    );
    expect(bytesToHex(tuple.cStar)).toBe(bytesToHex(cStar));
    expect(bytesToHex(tuple.dStar)).toBe(bytesToHex(dStar));
    expect(tuple.leafCount).toBe(5n);
    expect(tuple.depth).toBe(3n);
    expect(decodeUint(word(42n))).toBe(42n);
    expect(decodeBool(word(1n))).toBe(true);
    expect(decodeBool(word(0n))).toBe(false);
    const addresses = encodeArguments("f(address[])", [
      ["0x0000000000000000000000000000000000000001"],
    ]);
    expect(decodeAddressList(addresses)).toEqual([
      "0x0000000000000000000000000000000000000001",
    ]);
    const rawBytes = encodeArguments("f(bytes)", [
      new Uint8Array(Buffer.from("value", "utf8")),
    ]);
    expect(Buffer.from(decodeBytes(rawBytes)).toString("utf8")).toBe("value");
    // The escrow records what it could verify itself: no checkpoint.
    const record = encodeArguments("f(bytes32,bytes32,address[],uint256)", [
      cStar,
      dStar,
      ["0x0000000000000000000000000000000000000003"],
      12n,
    ]);
    expect(decodeCommitRecord(record)).toEqual({
      cStar,
      dStar,
      approvers: ["0x0000000000000000000000000000000000000003"],
      transactionCount: 12n,
    });
    const entry = encodeArguments("f(uint32,bytes,bytes)", [
      3n,
      new Uint8Array(Buffer.from("k")),
      new Uint8Array(Buffer.from("v")),
    ]);
    expect(decodeStagedEntry(entry)).toEqual({
      layer: 3,
      key: new Uint8Array(Buffer.from("k")),
      value: new Uint8Array(Buffer.from("v")),
    });
  });

  test("the deployment data is the bytecode followed by the constructor arguments", () => {
    const bytecode = bytes("0x6080");
    const data = encodeDeployment(
      bytecode,
      ["0x0000000000000000000000000000000000000001"],
      1,
      2,
    );
    expect(bytesToHex(data).startsWith("0x6080")).toBe(true);
    // The list: its offset, its length and its one address; the quorum; the granularity.
    expect(data.length).toBe(bytecode.length + 32 * 5);
    const argumentsData = data.subarray(bytecode.length);
    expect(decodeOutput("address[],uint256,uint8", argumentsData)).toEqual([
      ["0x0000000000000000000000000000000000000001"],
      1n,
      2n,
    ]);
  });

  test("the signatures are those of the compiled contract", () => {
    const artifactPath = ARTIFACT_PATH;
    if (!existsSync(artifactPath)) {
      return;
    }
    const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as {
      readonly abi: readonly {
        readonly type: string;
        readonly name?: string;
        readonly inputs: readonly { readonly type: string }[];
      }[];
      readonly methodIdentifiers: Readonly<Record<string, string>>;
    };
    const declared = new Set<string>(Object.values(ESCROW_SIGNATURES));
    for (const entry of artifact.abi) {
      const types = entry.inputs.map((input) => input.type).join(",");
      if (entry.type !== "function" && entry.type !== "constructor") {
        continue;
      }
      const name =
        entry.type === "constructor" ? "constructor" : entry.name ?? "";
      const signature = `${name}(${types})`;
      expect(declared.has(signature)).toBe(true);
      if (entry.type === "constructor") {
        continue;
      }
      expect(bytesToHex(functionSelector(signature))).toBe(
        `0x${artifact.methodIdentifiers[signature]}`,
      );
    }
    const callable = artifact.abi.filter(
      (entry) => entry.type === "function" || entry.type === "constructor",
    );
    expect(declared.size).toBe(callable.length);
  });
});

function concatAll(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe("What a contract reverted with", () => {
  /** The four bytes of the selector of a signature. */
  const selectorOf = (signature: string): Uint8Array =>
    keccak256(new Uint8Array(Buffer.from(signature, "utf8"))).slice(0, 4);

  /** A word of 32 bytes. */
  const word = (value: bigint): Uint8Array => {
    const out = new Uint8Array(32);
    new DataView(out.buffer).setBigUint64(24, value);
    return out;
  };

  /** Error(string) as the Solidity runtime encodes it: the offset, the length, the bytes padded to a word. */
  const errorString = (message: string): Uint8Array => {
    const text = new Uint8Array(Buffer.from(message, "utf8"));
    const padded = new Uint8Array(32 * Math.ceil(text.length / 32));
    padded.set(text);
    return concatAll([
      selectorOf("Error(string)"),
      word(32n),
      word(BigInt(text.length)),
      padded,
    ]);
  };

  test("a custom error of the escrow names the violation of the discipline", () => {
    for (const violation of ESCROW_VIOLATIONS) {
      const name = violation
        .split("-")
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join("");
      const described = describeRevert(selectorOf(`${name}()`));
      expect(described).toEqual({
        kind: "violation",
        violation,
        reason: violation,
      });
    }
    // A name the escrow does not declare is no violation of the discipline.
    expect(describeRevert(selectorOf("NotAViolation()")).kind).toBe("unknown");
  });

  test("Error(string) is read at the offset the ABI states, which follows the four bytes of the selector", () => {
    const message = "escrow not committed";
    const described = describeRevert(errorString(message));
    expect(described).toEqual({ kind: "message", reason: message });
    // A longer message, and one of 32 bytes exactly.
    const long = "x".repeat(40);
    expect(describeRevert(errorString(long))).toEqual({
      kind: "message",
      reason: long,
    });
    expect(describeRevert(errorString("y".repeat(32)))).toEqual({
      kind: "message",
      reason: "y".repeat(32),
    });
  });

  test("Panic(uint256) is read by its code", () => {
    expect(
      describeRevert(concatAll([selectorOf("Panic(uint256)"), word(0x11n)])),
    ).toEqual({
      kind: "panic",
      code: 17n,
      reason: "panic 0x11: an arithmetic overflow",
    });
    expect(
      describeRevert(concatAll([selectorOf("Panic(uint256)"), word(0x1n)])),
    ).toMatchObject({
      kind: "panic",
      reason: "panic 0x1: an assertion failed",
    });
    // A code the runtime does not document.
    expect(
      describeRevert(concatAll([selectorOf("Panic(uint256)"), word(0x77n)])),
    ).toMatchObject({
      kind: "panic",
      reason: "panic 0x77: an undocumented panic",
    });
  });

  test("anything else is unknown, and carries its data; nothing throws", () => {
    expect(describeRevert(new Uint8Array())).toEqual({
      kind: "unknown",
      reason: "revert data 0x",
    });
    expect(
      describeRevert(new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
    ).toMatchObject({ kind: "unknown" });
    // Error(string) whose data is too short, or whose offset points outside.
    expect(describeRevert(selectorOf("Error(string)"))).toMatchObject({
      kind: "unknown",
    });
    expect(
      describeRevert(concatAll([selectorOf("Error(string)"), word(0xffffn)])),
    ).toMatchObject({ kind: "unknown" });
    // Panic(uint256) with no argument.
    expect(describeRevert(selectorOf("Panic(uint256)"))).toMatchObject({
      kind: "unknown",
    });
  });
});

describe("JSON-RPC client", () => {
  function transport(
    respond: (init: Readonly<{ body: string; signal: AbortSignal }>) => {
      ok: boolean;
      status: number;
      text: string;
    },
  ) {
    const seen: string[] = [];
    const fetchImpl = async (
      _url: string,
      init: Readonly<{
        method: string;
        headers: Record<string, string>;
        body: string;
        signal: AbortSignal;
      }>,
    ) => {
      seen.push(`${init.method} ${init.headers["Content-Type"]} ${init.body}`);
      const answer = respond(init);
      return {
        ok: answer.ok,
        status: answer.status,
        text: async () => answer.text,
      };
    };
    return { fetchImpl, seen };
  }

  test("a call is a POST of a JSON envelope and returns the result", async () => {
    const { fetchImpl, seen } = transport(() => ({
      ok: true,
      status: 200,
      text: JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1a" }),
    }));
    const client = new JsonRpcClient({
      url: "http://node.test:8545",
      fetchImpl,
    });
    const result: unknown = await client.call("eth_blockNumber");
    expect(result).toBe("0x1a");
    expect(seen).toEqual([
      'POST application/json {"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}',
    ]);
    expect(quantityOf("0x1a", "the block number")).toBe(26n);
  });

  test("the parameters travel with the call and the identifiers increase", async () => {
    const { fetchImpl, seen } = transport((init) => ({
      ok: true,
      status: 200,
      text: JSON.stringify({
        jsonrpc: "2.0",
        id: (JSON.parse(init.body) as { id: number }).id,
        result: "0x1",
      }),
    }));
    const client = new JsonRpcClient({ url: "http://node.test", fetchImpl });
    await client.call("eth_getBalance", [
      "0x0000000000000000000000000000000000000001",
      "latest",
    ]);
    await client.call("eth_chainId");
    const second = seen[1] ?? "";
    expect(JSON.parse(second.slice(second.indexOf("{")))).toEqual({
      jsonrpc: "2.0",
      id: 2,
      method: "eth_chainId",
      params: [],
    });
  });

  test("the error of a node is an exception with its code and data", async () => {
    const { fetchImpl } = transport(() => ({
      ok: true,
      status: 200,
      text: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32000, message: "already known", data: "0x" },
      }),
    }));
    const client = new JsonRpcClient({ url: "http://node.test", fetchImpl });
    await expect(
      client.call("eth_sendRawTransaction", ["0xdead"]),
    ).rejects.toMatchObject({
      name: "JsonRpcError",
      code: -32000,
      data: "0x",
    });
  });

  test("a transport failure, a bad status, a body that is not JSON and a wrong identifier are exceptions", async () => {
    const failing = async (): Promise<never> => {
      throw new Error("connect ECONNREFUSED");
    };
    await expect(
      new JsonRpcClient({ url: "http://node.test", fetchImpl: failing }).call(
        "eth_chainId",
      ),
    ).rejects.toThrow("could not reach");
    const http = transport(() => ({ ok: false, status: 503, text: "busy" }));
    await expect(
      new JsonRpcClient({
        url: "http://node.test",
        fetchImpl: http.fetchImpl,
      }).call("eth_chainId"),
    ).rejects.toThrow("HTTP 503");
    const notJson = transport(() => ({
      ok: true,
      status: 200,
      text: "<html>",
    }));
    await expect(
      new JsonRpcClient({
        url: "http://node.test",
        fetchImpl: notJson.fetchImpl,
      }).call("eth_chainId"),
    ).rejects.toThrow("not JSON");
    const wrongId = transport(() => ({
      ok: true,
      status: 200,
      text: JSON.stringify({ jsonrpc: "2.0", id: 99, result: "0x1" }),
    }));
    await expect(
      new JsonRpcClient({
        url: "http://node.test",
        fetchImpl: wrongId.fetchImpl,
      }).call("eth_chainId"),
    ).rejects.toThrow("request 99");
    const silent = transport(() => ({
      ok: true,
      status: 200,
      text: JSON.stringify({ jsonrpc: "2.0", id: 1 }),
    }));
    await expect(
      new JsonRpcClient({
        url: "http://node.test",
        fetchImpl: silent.fetchImpl,
      }).call("eth_chainId"),
    ).rejects.toThrow("neither a result nor an error");
  });

  /**
   * A transport over which the node answers the requests of a batch by
   * identifier, in the order `answerIn` names, with an error for the
   * requests `fail` names and `0x<identifier>` for the others. A request
   * alone is answered alone.
   */
  function batchTransport(
    answerIn: (ids: number[]) => number[],
    fail: readonly number[] = [],
  ) {
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      seen.push(init.body);
      const parsed = JSON.parse(init.body) as { id: number } | { id: number }[];
      const batched = Array.isArray(parsed);
      const requests = batched ? parsed : [parsed];
      const envelope = (id: number) =>
        fail.includes(id)
          ? {
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: `failed ${id}` },
            }
          : { jsonrpc: "2.0", id, result: `0x${id.toString(16)}` };
      const envelopes = batched
        ? answerIn(requests.map((request) => request.id)).map(envelope)
        : envelope(requests[0]?.id ?? 0);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(envelopes),
      };
    };
    return { fetchImpl, seen };
  }

  test("a batch is a POST of a JSON array, and the results come back in the order of the requests whatever the order the node answered in", async () => {
    const { fetchImpl, seen } = batchTransport((ids) => [...ids].reverse());
    const client = new JsonRpcClient({ url: "http://node.test", fetchImpl });
    const results: unknown[] = await client.callBatch([
      { method: "eth_blockNumber" },
      { method: "eth_chainId" },
      {
        method: "eth_getBalance",
        params: ["0x0000000000000000000000000000000000000001", "latest"],
      },
    ]);
    expect(results).toEqual(["0x1", "0x2", "0x3"]);
    expect(seen).toEqual([
      '[{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]},{"jsonrpc":"2.0","id":2,"method":"eth_chainId","params":[]},{"jsonrpc":"2.0","id":3,"method":"eth_getBalance","params":["0x0000000000000000000000000000000000000001","latest"]}]',
    ]);
  });

  test("a long batch is cut in requests of the size given, a hundred at most; nothing is sent for no request; the identifiers go on from those of the calls", async () => {
    const sizeOf = async (size: number): Promise<number[]> => {
      const { fetchImpl, seen } = batchTransport((ids) => ids);
      const client = new JsonRpcClient({ url: "http://node.test", fetchImpl });
      await client.call("eth_chainId");
      const requests = Array.from({ length: 250 }, () => ({
        method: "eth_blockNumber" as const,
      }));
      expect(await client.callBatch(requests, size)).toHaveLength(250);
      return seen
        .slice(1)
        .map((body) => (JSON.parse(body) as unknown[]).length);
    };
    expect(await sizeOf(100)).toEqual([100, 100, 50]);
    // More than a hundred is a hundred, as a hundred is the most a batch carries.
    expect(await sizeOf(MAX_BATCH_SIZE * 10)).toEqual([100, 100, 50]);
    // A size under one is a request a view.
    const { fetchImpl, seen } = batchTransport((ids) => ids);
    const client = new JsonRpcClient({ url: "http://node.test", fetchImpl });
    await client.callBatch(
      [{ method: "eth_chainId" }, { method: "eth_gasPrice" }],
      0,
    );
    expect(seen).toEqual([
      '[{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}]',
      '[{"jsonrpc":"2.0","id":2,"method":"eth_gasPrice","params":[]}]',
    ]);
    expect(await client.callBatch([])).toEqual([]);
    expect(seen).toHaveLength(2);
  });

  test("the error of one request of a batch is the failure of the batch, the first in the order of the requests; an answer left out and a wrong count of answers are exceptions too", async () => {
    const failing = batchTransport((ids) => [...ids].reverse(), [1, 3]);
    await expect(
      new JsonRpcClient({
        url: "http://node.test",
        fetchImpl: failing.fetchImpl,
      }).callBatch([
        { method: "eth_chainId" },
        { method: "eth_gasPrice" },
        { method: "eth_blockNumber" },
      ]),
      // The failure names the method of the request that failed.
    ).rejects.toMatchObject({
      name: "JsonRpcError",
      code: -32000,
      message: "json-rpc: eth_chainId failed: failed 1",
    });
    const short = batchTransport((ids) => ids.slice(1));
    await expect(
      new JsonRpcClient({
        url: "http://node.test",
        fetchImpl: short.fetchImpl,
      }).callBatch([
        { method: "eth_chainId" },
        { method: "eth_gasPrice" },
        { method: "eth_blockNumber" },
      ]),
    ).rejects.toThrow(
      "json-rpc: the node answered 2 requests of a batch of 3 requests",
    );
    const twice = batchTransport((ids) => [
      ids[0] ?? 0,
      ids[0] ?? 0,
      ids[2] ?? 0,
    ]);
    await expect(
      new JsonRpcClient({
        url: "http://node.test",
        fetchImpl: twice.fetchImpl,
      }).callBatch([
        { method: "eth_chainId" },
        { method: "eth_gasPrice" },
        { method: "eth_blockNumber" },
      ]),
    ).rejects.toThrow(
      "json-rpc: the node answered nothing for request 2 of a batch of 3 requests (eth_gasPrice)",
    );
    // A node that answers a batch with a single envelope, as to a request alone.
    const alone: FetchLike = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }),
    });
    await expect(
      new JsonRpcClient({
        url: "http://node.test",
        fetchImpl: alone,
      }).callBatch([{ method: "eth_chainId" }, { method: "eth_gasPrice" }]),
    ).rejects.toThrow(
      "json-rpc: the node answered no requests of a batch of 2 requests",
    );
  });

  /** A node over http that answers every request of a body by its identifier; what each request carried is kept. */
  async function nodeOverHttp(
    /** What the node answers; null: nothing, the request hangs. */
    answer: (
      status: number,
      body: string,
    ) => { readonly status: number; readonly text: string } | null = (
      _status,
      body,
    ) => ({ status: 200, text: body }),
  ) {
    const received: {
      readonly method: string;
      readonly type: string;
      readonly length: string;
      readonly body: string;
    }[] = [];
    let connections = 0;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        received.push({
          method: request.method ?? "",
          type: String(request.headers["content-type"]),
          length: String(request.headers["content-length"]),
          body,
        });
        const requests = JSON.parse(body) as { id: number }[];
        const envelopes = (Array.isArray(requests) ? requests : [requests]).map(
          (request) => ({
            jsonrpc: "2.0",
            id: request.id,
            result: `0x${request.id.toString(16)}`,
          }),
        );
        const sent = answer(
          response.statusCode ?? 200,
          JSON.stringify(Array.isArray(requests) ? envelopes : envelopes[0]),
        );
        if (sent === null) {
          return;
        }
        response.writeHead(sent.status, {
          "content-type": "application/json",
        });
        response.end(sent.text);
      });
    });
    server.on("connection", () => {
      connections += 1;
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      received,
      connections: () => connections,
      close: () => {
        server.close();
        server.closeAllConnections();
      },
    };
  }

  test("over the connections the http module keeps, a call is the request the global fetch carries, on one connection from the first to the last, and a batch is one of them", async () => {
    const node = await nodeOverHttp();
    try {
      const client = new JsonRpcClient({ url: node.url, transport: "http" });
      const results: unknown[] = [];
      for (let call = 0; call < 5; call += 1) {
        results.push(await client.call("eth_blockNumber"));
      }
      expect(results).toEqual(["0x1", "0x2", "0x3", "0x4", "0x5"]);
      expect(node.received).toEqual(
        [1, 2, 3, 4, 5].map((id) => ({
          method: "POST",
          type: "application/json",
          length: String(
            Buffer.byteLength(
              `{"jsonrpc":"2.0","id":${id},"method":"eth_blockNumber","params":[]}`,
            ),
          ),
          body: `{"jsonrpc":"2.0","id":${id},"method":"eth_blockNumber","params":[]}`,
        })),
      );
      expect(
        await client.callBatch([
          { method: "eth_chainId" },
          { method: "eth_gasPrice" },
        ]),
      ).toEqual(["0x6", "0x7"]);
      expect(JSON.parse(node.received[5]?.body ?? "")).toHaveLength(2);
      // Five calls and a batch over one connection.
      expect(node.connections()).toBe(1);
    } finally {
      node.close();
    }
  });

  test("over the kept connections, a bad status, a node that cannot be reached and a request that times out are the exceptions of a client", async () => {
    const busy = await nodeOverHttp(() => ({ status: 503, text: "busy" }));
    try {
      await expect(
        new JsonRpcClient({ url: busy.url, transport: "http" }).call(
          "eth_chainId",
        ),
      ).rejects.toThrow("HTTP 503: busy");
    } finally {
      busy.close();
    }
    await expect(
      new JsonRpcClient({ url: "http://127.0.0.1:9", transport: "http" }).call(
        "eth_chainId",
      ),
    ).rejects.toThrow("could not reach");
    const hanging = await nodeOverHttp(() => null);
    try {
      await expect(
        new JsonRpcClient({
          url: hanging.url,
          transport: "http",
          timeoutMs: 200,
        }).call("eth_chainId"),
      ).rejects.toThrow("could not reach");
    } finally {
      hanging.close();
    }
  });

  test("an address of another protocol than http is left to the global fetch, whatever the transport named", async () => {
    const envelope = JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" });
    const global = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(envelope, { status: 200 }));
    try {
      const client = new JsonRpcClient({
        url: "ftp://node.test",
        transport: "http",
      });
      expect(await client.call("eth_chainId")).toBe("0x1");
      expect(global).toHaveBeenCalledTimes(1);
    } finally {
      global.mockRestore();
    }
  });

  test("the readers of results check what the node returned", () => {
    expect(quantityOf("0x10", "gas")).toBe(16n);
    expect(() => quantityOf("16", "gas")).toThrow("expected a quantity");
    expect(bytesToHex(bytesOf("0x00ff", "data"))).toBe("0x00ff");
    expect(() => bytesOf("0x0zz", "data")).toThrow("expected bytes");
    expect(() => bytesOf("0xabc", "data")).toThrow("expected bytes");
    expect(new JsonRpcError("x").code).toBeNull();
  });
});
