import { describe, it, expect } from "vitest";
import { encryptAesEcb, decryptAesEcb, aesEcbPaddedSize } from "../src/cdn/aes-ecb.js";

describe("aes-ecb", () => {
  it("round-trips a plaintext through AES-128-ECB", () => {
    const key = Buffer.from("0123456789abcdef", "utf-8"); // 16 bytes
    const plain = Buffer.from("hello hermitkit cdn", "utf-8");
    const enc = encryptAesEcb(plain, key);
    const dec = decryptAesEcb(enc, key);
    expect(dec).toEqual(plain);
  });

  it("pads to 16-byte boundary (PKCS7)", () => {
    expect(aesEcbPaddedSize(15)).toBe(16);
    expect(aesEcbPaddedSize(16)).toBe(32);
    expect(aesEcbPaddedSize(0)).toBe(16);
    expect(aesEcbPaddedSize(31)).toBe(32);
  });
});
