import { describe, it, expect } from "vitest";
import { stringifyWithBigInt } from "../src/util/json.js";

describe("stringifyWithBigInt", () => {
  it("serializes BigInt as bare JSON integers (no precision loss)", () => {
    const out = stringifyWithBigInt({ id: 7462839278532355464n });
    expect(out).toBe('{"id":7462839278532355464}');
  });

  it("handles nested BigInts", () => {
    const out = stringifyWithBigInt({ msg: { message_id: 12345678901234567890n } });
    expect(out).toBe('{"msg":{"message_id":12345678901234567890}}');
  });

  it("leaves plain JSON untouched", () => {
    const out = stringifyWithBigInt({ a: 1, b: "x" });
    expect(out).toBe('{"a":1,"b":"x"}');
  });

  it("does not mangle numbers that merely look like the sentinel", () => {
    const out = stringifyWithBigInt({ a: "\\u0000bigint\\u00005" });
    // The literal 6-char escape sequence in a string must survive unchanged.
    expect(JSON.parse(out).a).toBe("\\u0000bigint\\u00005");
  });
});
