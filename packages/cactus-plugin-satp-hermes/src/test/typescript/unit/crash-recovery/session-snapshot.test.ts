/**
 * A gateway that restarts rebuilds its sessions from the snapshots in its
 * log. What it rebuilds has to be exactly what was written: a rebuilt
 * client sends its stored request again, and the server answers only a
 * request whose hash it knows.
 */
import "jest-extended";
import {
  create,
  equals,
  fromBinary,
  ScalarType,
  toBinary,
  type DescMessage,
  type Message,
} from "@bufbuild/protobuf";
import { stringify as safeStableStringify } from "safe-stable-stringify";
import { parseSessionSnapshot } from "../../../../main/typescript/core/crash-management/session-snapshot";
import {
  SATPMessagesSchema,
  SessionDataSchema,
  type SessionData,
} from "../../../../main/typescript/generated/proto/cacti/satp/v13/session/session_pb";
import { getHash } from "../../../../main/typescript/utils/gateway-utils";

/** One more than the largest integer a JSON number holds exactly. */
const ABOVE_SAFE_INTEGER = BigInt(2) ** BigInt(53) + BigInt(1);

const SCALAR_SAMPLES: Partial<Record<ScalarType, (name: string) => unknown>> = {
  // Quotes, a backslash and a long run of digits: none of it is a number.
  [ScalarType.STRING]: (name) => `${name} "12345678901234567890" \\ end`,
  [ScalarType.BOOL]: () => true,
  [ScalarType.INT32]: () => -7,
  [ScalarType.UINT32]: () => 7,
  [ScalarType.INT64]: () => -ABOVE_SAFE_INTEGER,
  [ScalarType.UINT64]: () => ABOVE_SAFE_INTEGER,
};

function sampleScalar(type: ScalarType, name: string): unknown {
  const sample = SCALAR_SAMPLES[type];
  if (!sample) {
    throw new Error(
      `field ${name} has scalar type ${ScalarType[type]}, which this test does not cover: check that a snapshot can carry it`,
    );
  }
  return sample(name);
}

/** A message of the given type with every field set, nested ones included. */
function filled(schema: DescMessage): Message {
  const init: Record<string, unknown> = {};
  for (const field of schema.fields) {
    if (field.oneof) {
      throw new Error(
        `${schema.typeName}.${field.name} is in a oneof, which a snapshot does not carry`,
      );
    }
    switch (field.fieldKind) {
      case "scalar":
        init[field.localName] = sampleScalar(field.scalar, field.localName);
        break;
      case "enum":
        init[field.localName] = field.enum.values.at(-1)!.number;
        break;
      case "message":
        init[field.localName] = filled(field.message);
        break;
      case "list":
        init[field.localName] = [
          field.listKind === "message"
            ? filled(field.message)
            : field.listKind === "enum"
              ? field.enum.values.at(-1)!.number
              : sampleScalar(field.scalar, field.localName),
        ];
        break;
      default:
        throw new Error(
          `${schema.typeName}.${field.name} is a ${field.fieldKind} field, which this test does not cover`,
        );
    }
  }
  return create(schema, init);
}

const rebuild = (sessionData: SessionData): SessionData =>
  parseSessionSnapshot(safeStableStringify(sessionData) as string);

describe("parseSessionSnapshot", () => {
  const written = filled(SessionDataSchema) as SessionData;

  it("rebuilds a session in which every field is set, exactly", () => {
    expect(written.senderAsset?.amount).toBe(ABOVE_SAFE_INTEGER);
    expect(written.lastSequenceNumber).toBe(-ABOVE_SAFE_INTEGER);

    const rebuilt = rebuild(written);

    expect(rebuilt.senderAsset?.amount).toBe(ABOVE_SAFE_INTEGER);
    expect(equals(SessionDataSchema, rebuilt, written)).toBeTrue();
  });

  it("rebuilds every stored protocol message so that it hashes the same after a trip over the wire", () => {
    const rebuilt = rebuild(written);
    const messagesOf = (sessionData: SessionData) =>
      sessionData.satpMessages as unknown as Record<
        string,
        Record<string, Message>
      >;
    const onTheWire = (schema: DescMessage, message: Message) =>
      getHash(fromBinary(schema, toBinary(schema, message)));

    const compared: string[] = [];
    for (const stage of SATPMessagesSchema.fields) {
      if (stage.fieldKind !== "message") {
        continue;
      }
      for (const slot of stage.message.fields) {
        if (slot.fieldKind !== "message") {
          continue;
        }
        const before = messagesOf(written)[stage.localName][slot.localName];
        const after = messagesOf(rebuilt)[stage.localName][slot.localName];
        expect(onTheWire(slot.message, after)).toBe(
          onTheWire(slot.message, before),
        );
        compared.push(slot.message.name);
      }
    }
    // Eight requests and eight responses.
    expect(compared).toHaveLength(16);
  });

  it("leaves digits inside a string alone", () => {
    const rebuilt = parseSessionSnapshot(
      '{"id":"a \\"98765432109876543210\\" b","lastSequenceNumber":9007199254740993}',
    );

    expect(rebuilt.id).toBe('a "98765432109876543210" b');
    expect(rebuilt.lastSequenceNumber).toBe(ABOVE_SAFE_INTEGER);
  });

  it("throws for a row that holds something else", () => {
    expect(() => parseSessionSnapshot("MOCK_LOCK_PROOF")).toThrow();
  });
});
