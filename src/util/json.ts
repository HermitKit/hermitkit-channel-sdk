/**
 * JSON.stringify replacement that serialises BigInt values as JSON integers
 * (not strings), preserving full uint64 precision in the wire format.
 *
 * Standard JSON.stringify throws TypeError for BigInt values. This function
 * uses a replacer to convert each BigInt to a sentinel-prefixed string, then
 * strips the surrounding quotes so the server receives a bare JSON integer.
 *
 * Example:
 *   stringifyWithBigInt({ id: 7462839278532355464n })
 *   => '{"id":7462839278532355464}'    // no precision loss
 */

// Sentinel uses null bytes (\u0000) so it can never appear in real message payloads.
// JSON.stringify escapes each null byte as the 6-char sequence \u0000, so the regex
// must match the escaped form rather than the raw null byte character.
const BIGINT_SENTINEL = "\u0000bigint\u0000";
const BIGINT_RE = /"\\u0000bigint\\u0000(\d+)"/g;

export function stringifyWithBigInt(value: unknown): string {
  const serialised = JSON.stringify(value, (_key, val) =>
    typeof val === "bigint" ? `${BIGINT_SENTINEL}${val}` : val,
  );
  return serialised.replace(BIGINT_RE, "$1");
}
