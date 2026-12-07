import { fromJson } from "@bufbuild/protobuf";
import {
  SessionDataSchema,
  type SessionData,
} from "../../generated/proto/cacti/satp/v13/session/session_pb";

// A JSON string literal, or a JSON number. Matching the strings keeps the
// digits inside them out of reach.
const STRING_OR_NUMBER = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const INTEGER = /^-?\d+$/;

/**
 * Reads a session snapshot as the forward flow writes it,
 * `safeStableStringify(sessionData)`, without losing anything.
 *
 * That form writes a 64-bit field as a bare number, and `JSON.parse` rounds
 * a number above 2^53. An asset amount in a token's smallest unit is often
 * larger. Such integers are therefore quoted before parsing; proto JSON
 * reads a quoted 64-bit value exactly.
 *
 * The form also carries protobuf-es keys such as `$typeName`, which
 * canonical proto JSON rejects: hence `ignoreUnknownFields`.
 *
 * @throws When the text is not JSON or does not fit `SessionData`.
 */
export function parseSessionSnapshot(snapshot: string): SessionData {
  const exact = snapshot.replace(STRING_OR_NUMBER, (token) =>
    INTEGER.test(token) && !Number.isSafeInteger(Number(token))
      ? `"${token}"`
      : token,
  );
  return fromJson(SessionDataSchema, JSON.parse(exact), {
    ignoreUnknownFields: true,
  });
}
