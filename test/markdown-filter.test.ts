import { describe, it, expect } from "vitest";
import { StreamingMarkdownFilter } from "../src/messaging/markdown-filter.js";

function filterAll(text: string): string {
  const f = new StreamingMarkdownFilter();
  return f.feed(text) + f.flush();
}

describe("StreamingMarkdownFilter", () => {
  it("passes through plain text unchanged", () => {
    expect(filterAll("hello world")).toBe("hello world");
  });

  it("strips CJK italic markers but keeps the content", () => {
    expect(filterAll("*你好*")).toBe("你好");
    expect(filterAll("_你好_")).toBe("你好");
  });

  it("preserves italic wrapping non-CJK content", () => {
    expect(filterAll("*hello*")).toBe("*hello*");
    expect(filterAll("_hello_")).toBe("_hello_");
  });

  it("preserves bold markers", () => {
    expect(filterAll("**bold**")).toBe("**bold**");
  });

  it("preserves fenced code blocks verbatim", () => {
    const code = "```js\nconst x = 1;\n```";
    expect(filterAll(code)).toBe(code);
  });

  it("removes images entirely", () => {
    expect(filterAll("![alt](https://x.com/a.png)")).toBe("");
  });

  it("strips H5/H6 heading markers", () => {
    expect(filterAll("##### title")).toBe("title");
    expect(filterAll("###### title")).toBe("title");
  });

  it("keeps H1-H4 heading markers", () => {
    expect(filterAll("# title")).toBe("# title");
    expect(filterAll("#### title")).toBe("#### title");
  });

  it("keeps blockquote marker (original behavior)", () => {
    // The '>' SOL branch flips out of start-of-line but does not consume the
    // char, so the marker is preserved in the output.
    expect(filterAll("> quote")).toBe("> quote");
  });

  it("preserves tables", () => {
    const table = "| a | b |\n|---|---|\n| 1 | 2 |";
    expect(filterAll(table)).toBe(table);
  });
});
