import { describe, it, expect } from "vitest";
import { normalizeAccountId } from "../src/auth/accounts.js";

describe("normalizeAccountId", () => {
  it("normalizes a raw ilink_bot_id to a filesystem-safe key", () => {
    expect(normalizeAccountId("hex@im.bot")).toBe("hex-im-bot");
    expect(normalizeAccountId("b0f5860fdecb@im.wechat")).toBe("b0f5860fdecb-im-wechat");
  });

  it("lowercases and collapses invalid chars to dashes", () => {
    expect(normalizeAccountId("HEX@IM.BOT")).toBe("hex-im-bot");
    expect(normalizeAccountId("a b.c:d")).toBe("a-b-c-d");
  });

  it("strips leading/trailing dashes", () => {
    expect(normalizeAccountId("@im.bot")).toBe("im-bot");
    expect(normalizeAccountId("hex@")).toBe("hex");
  });

  it("caps length at 64", () => {
    const long = "a".repeat(100);
    expect(normalizeAccountId(long).length).toBe(64);
  });

  it("returns 'default' for empty / blocked keys", () => {
    expect(normalizeAccountId("")).toBe("default");
    expect(normalizeAccountId(undefined)).toBe("default");
    expect(normalizeAccountId(null)).toBe("default");
    expect(normalizeAccountId("__proto__")).toBe("default");
    expect(normalizeAccountId("constructor")).toBe("default");
    expect(normalizeAccountId("prototype")).toBe("default");
  });
});
